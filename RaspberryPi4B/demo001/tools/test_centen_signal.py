"""PI 本机对时、蓝牙显示名称与原始 LoRa 信号隔离。"""
from io import StringIO
import json
import unittest
from unittest.mock import patch

from crowui import centen_wifi
from crowui.centen_ble import CentenBleServer
from crowui.centen_core import (CentenCore, encode_wire, relay_info_frame,
                                uplink_filter_accept, uplink_filter_valid)


class RelaySignalTest(unittest.TestCase):
    def setUp(self):
        self.sent = []
        self.c = CentenCore(name='v3-113', config='10,0M,0M', freq_hz=433000000,
                            log=lambda s: None, uplink=lambda *a: self.sent.append(a))

    def read(self, line, carrier='1'):
        with patch('builtins.open', side_effect=[StringIO(carrier), StringIO(line)]):
            return centen_wifi.wifi_rssi()

    def test_level_not_quality(self):
        self.assertEqual(self.read('wlan1: 0000 70. -29. -256\n wlan0: 0000 39. -71. -256'), -71)
        self.assertEqual(self.read(' wlan0: 0000 64 -46 -256'), -46)

    def test_disconnected_or_invalid(self):
        self.assertEqual(self.read('wlan0: 0000 39. -71. -256', '0'), 0)
        for line in ('', 'wlan0: 0', 'wlan1: 0000 33 -78',
                     'wlan0: 0 0 -256', 'wlan0: 0 0 255', 'wlan0: 0 0 err'):
            self.assertEqual(self.read(line), 0)
        with patch('builtins.open', side_effect=OSError):
            self.assertEqual(centen_wifi.wifi_rssi(), 0)

    def test_boot_periodic_and_ble(self):
        c = self.c
        c.csq = 18
        c.now_ms = lambda: 1000
        c.start()
        c.cloud_ready = True
        c.set_ble_linked(True)
        c._set_sync(True)
        with patch.object(centen_wifi, 'wifi_rssi', side_effect=[-71, -56, 0]) as sample:
            c.service_sync_report()
            self.assertEqual(self.sent[0][1:3], (-71, 0))
            self.assertEqual(self.sent[1][1], 18)
            self.assertEqual(json.loads(c.ble_queue[0])['params']['rssi'], -71)
            self.assertIn(' rssi=-71 snr=0', c.ble_queue[1])
            c.service_periodic_report()
            c.now_ms = lambda: 601000
            c.service_periodic_report()
            self.assertEqual(self.sent[-1][1:3], (-56, 0))
            reports = [s for s in c.ble_queue if s.startswith('[LORA RX] 2|v3-113|')]
            self.assertIn(' rssi=-56 snr=0', reports[-1])
            c.now_ms = lambda: 1201000
            c.service_periodic_report()
            self.assertEqual(self.sent[-1][1], 0)
            self.assertEqual(sample.call_count, 3)
            self.assertTrue(self.sent[-1][0].startswith('2|v3-113|'))
            self.assertEqual(c.csq, 18)

    def test_forwarded_signal(self):
        with patch.object(centen_wifi, 'wifi_rssi') as sample:
            self.c.on_lora_rx(encode_wire('2|v3-105|1798220000|90|1'), -108, 4)
            sample.assert_not_called()
        self.assertEqual(self.sent[-1][1:3], (-108, 4))
        self.assertIn(' rssi=-108 snr=4', self.c.rx_cache[-1]['text'])

    def test_names_keep_band(self):
        for band in (433, 915):
            c = self.c
            c.freq_hz = band * 1000000
            ble = CentenBleServer(c)
            self.assertEqual(ble.adv_name, 'v3-113（%d）' % band)
            c.set_ble_alias(ble.adv_name)
            self.assertTrue(c.ble_alias_match(ble.adv_name))
            wire = ''.join(chr(ord(ch) & 0xFF) for ch in ble.adv_name)
            self.assertTrue(c.ble_alias_match(wire))
            other = 915 if band == 433 else 433
            for wrong in ('v3-113(%d)' % band, 'v3-113(pi%d)' % band,
                          'v3-113-PI（%d）' % band, 'v3-113-PI',
                          'v3-113（%d）' % other, 'v3-114（%d）' % band):
                self.assertFalse(c.ble_alias_match(wrong))
            self.assertEqual(c.name, 'v3-113')

    def test_info_current_band_only(self):
        for band in (433, 915):
            with self.subTest(band=band):
                replies, logs = [], []
                c = CentenCore(name='v3-113', freq_hz=band * 1000000,
                               ble_notify=replies.append, log=logs.append,
                               uplink=lambda *a: None)
                c.set_ble_alias(CentenBleServer(c).adv_name)
                tick = 10000
                c.now_ms = lambda: tick
                c.enqueue_ble_link(True)
                raw = json.dumps(dict(cmd='info', value='0', time=0,
                                      deviceId=c.ble_alias), ensure_ascii=False,
                                 separators=(',', ':')).encode('utf-8')
                cut = raw.index('（'.encode('utf-8')) + 1
                c.enqueue_ble_rx(raw[:cut])
                c.enqueue_ble_rx(raw[cut:])
                c.service_ble_rx()
                for _ in range(14):
                    c.service_relay_info()
                    c.service_ble_notify()
                    tick += 2000
                self.assertNotIn('[CMD] bad cmd', logs)
                self.assertFalse(c.ble_push_enabled)
                frames = [json.loads(s)['params']['lorainfo'] for s in replies]
                self.assertEqual([f.split('|')[2] for f in frames],
                                 ['INFO','ICCID','IMSI','state','rssi','cfg','cent',
                                  'txrx','err','cache','batch','dtu','filt'])
                self.assertIn('|%dHZ|' % band, frames[0])
                self.assertEqual(c.freq_hz, band * 1000000)
                self.assertEqual(c.ble_alias, 'v3-113（%d）' % band)

    def test_pi_name_info_over_ble(self):
        c = self.c
        c.set_ble_alias(CentenBleServer(c).adv_name)
        raw = json.dumps(dict(cmd='info', value='1', time=0, deviceId=c.ble_alias))
        self.assertIsNone(c.parse_command(raw, with_scope=False))
        self.assertTrue(c.process_command_frame(raw, True))
        self.assertTrue(self.sent[-1][0].startswith('8|v3-113|INFO|0T|433HZ|'))

    def test_cached_name_only_for_this_ble_relay(self):
        c = self.c
        c.set_ble_alias(CentenBleServer(c).adv_name)
        cmd = dict(cmd='info', value='1', time=0, deviceId=c.ble_alias)
        self.assertIsNone(c.parse_command(json.dumps(cmd), with_scope=False))
        self.assertIsNotNone(c.parse_command(json.dumps(cmd), with_scope=True))
        for wrong in ('v3-114（433）', 'v3-113-PI（915）', 'v3-113（915）extra'):
            self.assertIsNone(c.parse_command(json.dumps(dict(cmd, deviceId=wrong)), True))
        c.name = 'v3-212'
        c.set_ble_alias(CentenBleServer(c).adv_name)
        self.assertIsNone(c.parse_command(json.dumps(cmd), True))

    def test_uplink_filter(self):
        self.assertTrue(uplink_filter_valid('') and uplink_filter_valid('v3'))
        self.assertFalse(uplink_filter_valid('v3|4'))
        self.assertFalse(uplink_filter_valid('12345678'))
        self.assertTrue(uplink_filter_accept('2|v4-1|1|', ''))
        self.assertTrue(uplink_filter_accept('2|v3-108|1|', 'v3'))
        self.assertTrue(uplink_filter_accept('2|V3-108|1|', 'v3'))
        self.assertFalse(uplink_filter_accept('2|v4-108|1|', 'v3'))
        self.assertFalse(uplink_filter_accept('2|v|1|', 'v3'))
        self.assertTrue(uplink_filter_accept('name|v4-1', 'v3'))
        c = self.c
        c.now_ms = lambda: 1000
        c.process_command_frame(json.dumps(dict(deviceId='v3-113', cmd='filt', value='v3', time=0)))
        self.assertEqual(c.filt, 'v3')
        self.assertEqual(self.sent[-1][0], '8|v3-113|filt|v3|')
        self.assertEqual(c._report_view()['filt'], 'v3')
        self.assertEqual(relay_info_frame(13, c._report_view(), c.stats),
                         '8|v3-113|filt|v3|')
        self.sent.clear()
        c.on_lora_rx(encode_wire('2|v4-5|1798220000|90|1'), -90, 5)
        self.assertEqual(self.sent, [])
        self.assertEqual(c.stats['uplinks'], 0)
        c.on_lora_rx(encode_wire('2|v3-5|1798220000|90|1'), -90, 5)
        self.assertEqual(len(self.sent), 1)
        self.assertTrue(self.sent[0][0].startswith('2|v3-5|'))
        self.assertEqual(c.stats['uplinks'], 1)
        self.sent.clear()
        c.process_command_frame(json.dumps(dict(deviceId='v3-113', cmd='filt', value='', time=0)))
        self.assertEqual(c.filt, '')
        self.assertEqual(self.sent[-1][0], '8|v3-113|filt||')
        c.on_lora_rx(encode_wire('2|v4-5|1798220000|90|1'), -90, 5)
        self.assertEqual(len(self.sent), 2)
        self.assertEqual(c.stats['uplinks'], 2)
        c.process_command_frame(json.dumps(dict(deviceId='v3-113', cmd='filt', value='v3|4', time=0)))
        self.assertEqual(c.filt, '')

    def test_rename_from_ble(self):
        c = self.c
        c.set_ble_alias(CentenBleServer(c).adv_name)
        cmd = dict(deviceId=c.ble_alias, cmd='ren', value='v3-113=v3-212')
        self.assertTrue(c.process_command_frame(json.dumps(cmd), True))
        self.assertEqual(c.name, 'v3-212')
