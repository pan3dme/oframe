"""故障模拟。只用临时文件和模拟射频，不接触 GPIO、云端或系统服务。"""
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

from crowui.centen_ble import CentenBleServer
from crowui.centen_radio import CentenRadio
from crowui.centen_core import CentenCore, encode_wire
from crowui.centen_health import (RelayHealth, RadioGuard, AppWatchdog, restart_reason,
                                  atomic_save, REASONS)


class RelayHealthTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.logs = []
        self.h = None
        self.open()
        self.addCleanup(self.shutdown)

    def shutdown(self, status='stopped'):
        if self.h is not None:
            self.assertTrue(self.h.close(self.c, status))
            self.h = None

    def open(self, boot='bootA', name='v3-113', freq=433000000, requested=''):
        self.shutdown()
        self.h = RelayHealth(self.path, self.logs.append, requested, boot)
        self.c = CentenCore(name=name, freq_hz=freq, radio=Mock(), log=self.logs.append)
        self.h.attach(self.c)
        self.c.start()

    def row(self, value):
        self.c._cache_lora_rx('[LORA RX] 2|a|%d|98| dev=v3-113 t=0 rssi=-66 snr=7' % value)

    def rows(self):
        return [int(r['text'].split('|')[2]) for r in self.c.cache_snapshot()]

    def test_session(self):
        self.assertEqual(self.h.reason, 'normal')
        self.open()
        self.assertEqual(self.h.reason, 'normal')
        self.shutdown('running')
        self.open()
        self.assertEqual(self.h.reason, 'unclean')
        self.shutdown('worker_error')
        self.open()
        self.assertEqual(self.h.reason, 'worker_error')
        self.open(boot='bootB')
        self.assertEqual(self.h.reason, 'pi_boot')
        self.assertEqual(self.h.counts['abnormal'], 2)
        self.assertEqual(restart_reason({'exit':'running'}, '', 'ui_stall'), 'ui_stall')

    def test_commands_report_once(self):
        for cmd, value in [('reset',''), ('freq','915'), ('ren','v3-113=v3-115')]:
            self.open()
            reasons = []
            self.c.reboot_ext = reasons.append
            self.c.process_command_frame(json.dumps(dict(cmd=cmd, value=value)), False)
            self.assertEqual(reasons, [cmd])
            self.open(requested=cmd)
            c = self.c
            sent = []
            c.uplink = lambda text, *args: sent.append(text)
            c.reboot_reason = REASONS[self.h.reason]
            c.cloud_ready = True
            c.service_sync_report()
            c.report_boot_reason()
            self.assertTrue(sent[0].startswith('2|'))
            self.assertEqual(sent[1], '8|v3-113|RECBOOT|6|')
            self.assertEqual(sum('RECBOOT' in s for s in sent), 1)

    def test_cache_and_bind(self):
        self.row(1)
        self.c.process_command_frame('{"cmd":"bind","value":"v3-115"}', False)
        self.assertEqual(self.rows(), [])
        self.row(2)
        self.open()
        self.assertEqual(self.rows(), [1])
        self.open(freq=915000000)
        self.assertEqual(self.rows(), [])
        self.open(name='v3-115')
        self.assertEqual(self.rows(), [2])

    def test_clock_and_limit(self):
        self.c.time_valid = False
        self.c.now_ms = lambda: 0xfffffc18
        self.row(2)
        self.c.cache_time_sync(2000000000, 1000)
        self.assertEqual(self.c.rx_cache[-1]['epoch'], 1999999998)
        self.row(3)
        self.open(boot='bootB')
        self.assertEqual(self.c.rx_cache[-1]['epoch'], 0)
        self.assertIn(' t=0 ', self.c.rx_cache[-1]['text'])
        self.assertEqual(self.c.rx_cache[0]['epoch'], 1999999998)
        for i in range(20):
            self.row(i)
        self.c.process_command_frame('{"cmd":"cache","value":"10"}', False)
        self.open(boot='bootB')
        self.assertEqual(self.rows(), list(range(10,20)))

    def test_mid_pull_and_timeout(self):
        for suffix in ('', '|125', '|2'):
            c = self.c
            c.rx_cache.clear()
            for i in range(3):
                self.row(i)
            c.on_lora_rx(encode_wire('v3-113|pull' + suffix), -70, 4)
            c.service_onebyone()
            expected = [1,2] if suffix else [0,1,2]
            if suffix == '|125':
                expected = [0,1,2]
            self.assertTrue(c.radio_tx_active)
            self.assertEqual(self.rows(), expected)
            c.on_lora_tx_timeout()
            self.assertFalse(c.one_by_one_active)
            self.assertEqual(self.rows(), expected)
            c.on_lora_rx(encode_wire('v3-113|pull' + suffix), -70, 4)
            c.service_onebyone()
            self.open()
            self.assertEqual(self.rows(), expected)

    def test_last_fragment_and_new_arrival(self):
        for i in range(4):
            self.row(i)
        c = self.c
        c.on_lora_rx(encode_wire('v3-113|pull|2'), -70, 4)
        self.row(4)
        for _ in range(12):
            c.now_ms = lambda: c.one_by_one_due
            c.service_onebyone()
            if not c.one_by_one_active:
                break
            self.assertTrue(c.radio_tx_active)
            size = len(self.rows())
            last = c._pull_last_tx
            c.on_lora_tx_done()
            self.assertEqual(len(self.rows()), size - int(last))
        self.assertFalse(c.one_by_one_active)
        self.open()
        self.assertEqual(self.rows(), [4])

    def test_notify_and_restart(self):
        from concurrent.futures import Future
        self.row(1)
        self.row(2)
        future = Future()
        self.c.ble_notify_ext = lambda _: future
        self.c._submit_notify(self.c.rx_cache, 0)
        self.h.checkpoint(self.c)
        self.assertEqual(self.rows(), [1,2])
        future.set_result(True)
        self.c._finish_notify()
        self.open()
        self.assertEqual(self.rows(), [2])

    def test_atomic_failure(self):
        path = self.path / 'test.json'
        atomic_save(path, [1])
        with patch('crowui.centen_health.os.replace', side_effect=OSError('full')):
            with self.assertRaises(OSError):
                atomic_save(path, [2])
        self.assertEqual(json.loads(path.read_text()), [1])

    def test_storage_retry(self):
        self.row(5)
        with patch('crowui.centen_health.atomic_save', side_effect=OSError('full')):
            self.h.checkpoint(self.c)
            for _ in range(100):
                if self.h.writer.error:
                    break
                time.sleep(.01)
            self.assertTrue(self.h.writer.error)
        self.open()
        self.assertEqual(self.rows(), [5])

    def test_bad_cache(self):
        path = self.h.cache_path
        self.shutdown()
        path.write_text('{')
        self.open()
        self.assertEqual(self.rows(), [])
        self.row(7)
        self.open()
        self.assertEqual(self.rows(), [7])

    def test_ble_health(self):
        b = CentenBleServer(self.c, self.logs.append)
        b._started = True
        b._pulse = 10
        self.assertFalse(b.needs_repair(24))
        b._owner_changed('org.bluez', 'old', '')
        self.assertTrue(b.needs_repair(24))
        b._error = ''
        self.assertTrue(b.needs_repair(26))
        b._sync_link(True)
        b._connected_at -= 72
        b._sync_link(False)
        self.h.observe(b)
        self.open()
        self.assertEqual(self.h.counts['ble_sessions'], 1)
        self.assertEqual(self.h.counts['ble_seconds'], 72)

    def test_ble_retry_and_stop(self):
        b = CentenBleServer(self.c, self.logs.append)
        waits = []
        b.start = Mock(side_effect=[False, True])
        def wait(seconds):
            waits.append(seconds)
            if len(waits) == 2:
                b._stopping.set()
                return True
            return False
        b._stopping.wait = wait
        b._serve()
        self.assertEqual(waits, [5,1])
        self.assertEqual(list(b.events), ['ble_fault','ble_recovered'])

    def test_watchdog(self):
        stop = threading.Event()
        w = AppWatchdog(stop, self.logs.append)
        w.last = -1000
        w.ui = w.relay = 100
        self.assertFalse(w.stalled(189))
        w.ui = 190
        self.assertEqual(w.stalled(190), 'relay_stall')
        w.relay = 300
        self.assertEqual(w.stalled(300), 'ui_stall')
        w.last = 300
        self.assertFalse(w.stalled(800))
        stop.set()
        self.assertFalse(w.stalled(1200))

    def test_rf_recovery(self):
        guard = RadioGuard(self.h)
        c, r = self.c, self.c.radio
        r.rx_error = False
        r.reset_mock()
        for attr, value in [('lora_sw', False), ('radio_tx_active', True), ('one_by_one_active', True)]:
            setattr(c, attr, value)
            guard.check(c, 1)
            setattr(c, attr, not value)
        r.rx_ready.assert_not_called()
        r.rx_ready.side_effect = [True, False, False, OSError('spi'), False, True]
        for now in [1,16,19,22,25,85]:
            guard.check(c, now)
        r.wake.assert_called_once()
        r.reinit.assert_called_once()
        r.close.assert_called_once()
        r.open.assert_called_once()
        self.assertEqual(self.h.counts['rf_recovered'], 1)

    def test_rx_poll_fault(self):
        radio = CentenRadio()
        radio.radio = Mock()
        radio.log_cb = self.logs.append
        radio.radio.poll_once.side_effect = [OSError('irq'), None]
        with patch('crowui.centen_radio.time.monotonic', side_effect=[10, 10.1, 12]):
            self.assertIsNone(radio.poll_once())
            self.assertTrue(radio.rx_error)
            self.assertIsNone(radio.poll_once())
            self.assertTrue(radio.rx_error)
            self.assertIsNone(radio.poll_once())
            self.assertFalse(radio.rx_error)
