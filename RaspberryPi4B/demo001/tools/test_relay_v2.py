"""Offline cross-platform regression tests. No real GPIO, network or Bluetooth."""
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from crowui.centen_core import CentenCore, encode_wire, decode_wire, config_valid, u32
from crowui.lora_bin_codec import decode, encode_capped


class RelayV2(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.wire, self.logs, self.actions, self.cloud = [], [], [], []
        radio = SimpleNamespace(send_frame=self.wire.append, wake=lambda:self.actions.append('wake'),
                                sleep=lambda:self.actions.append('sleep'), reinit=lambda:self.actions.append('reset'))
        self.c = CentenCore(name='v3-108', radio=radio, log=self.logs.append, uplink=lambda *a:self.cloud.append(a))
        self.c.now_ms = lambda:self.now
        self.c.boot_ms = 0

    def receive(self, text, power=-90):
        self.c.on_lora_rx(encode_wire(text), power, 7)

    def delivered(self):
        return [t[8:].rsplit(' rssi=',1)[0] for t in self.logs if t.startswith('[RELAY] ')]

    def test_compat(self):
        for n in (1,22,27,28,29,55,56,57,95,96,110,111,112,113,119):
            for step in (22,28):
                text = ('|12|'*30)[:n]
                parts = [text[i:i+step] for i in range(0,n,step)]
                for i in reversed(range(len(parts))):
                    line = '3|Z|9|%d/%d|%s'%(i+1,len(parts),parts[i])
                    packet = encode_wire(line)
                    self.assertEqual((packet[0],len(packet)),(0xa3,8+len(parts[i])))
                    self.receive(line)
                self.assertEqual(self.delivered()[-1],text)
        for i in range(8):
            self.receive('3|0|0|%d/8|x'%(i+1))
        self.assertEqual(self.delivered()[-1],'xxxxxxxx')
        for line in ['3|A|0|2/1|a','3|a|0|1/1|b','3|1|2|0/2|x','3|1|2|1/1|','3|1|2|1/1|'+'x'*29,'x'*33]:
            self.assertFalse(encode_wire(line))
        self.assertIsNone(encode_capped('9|abc|foo|'+'a'*31,36))
        self.assertIsNone(decode(b'\xa3\0\0\0\1\1badcrc')[0])

    def test_sender_commit_and_utf8(self):
        for n in (95,96):
            self.c.rx_cache.clear()
            body = '8|dev|' + 'a'*21 + '羊' + 'b'*(n-30)
            self.c.rx_cache.append(dict(text=body,epoch=1798761600))
            self.receive('v3-108|pull')
            self.wire.clear()
            for _ in range(8):
                self.c.service_onebyone()
                if self.c.radio_tx_active:
                    self.assertEqual(len(self.c.cache_snapshot()),1)
                    self.c.on_lora_tx_done()
                self.now += 1500
            if n == 95:
                self.assertEqual([len(x) for x in self.wire],[36,36,36,36,15])
                for x in self.wire:
                    self.c.on_lora_rx(x,-80,7)
                self.assertEqual(self.delivered(),[body+' dev=v3-108 t=1798761600'])
                self.assertFalse(self.c.cache_snapshot())
            else:
                self.assertFalse(self.wire)
                self.assertEqual(self.c.cache_snapshot()[0]['text'],body)

    def test_conflict_expiry_and_sender(self):
        c = self.c
        self.receive('3|A|B|1/2|bad')
        self.receive('3|A|B|1/2|different')
        self.assertFalse(any(c.relay_reasm))
        self.receive('3|A|B|1/2|bad')
        self.now = 5999
        self.receive('3|A|B|1/2|bad')
        self.now = 6000
        self.receive('3|A|B|2/2|tail')
        self.assertFalse(self.delivered())
        c._expect('v3-114')
        self.receive('3|A|B|1/1|data dev=v3-109 t=1')
        self.assertFalse(self.delivered())
        self.receive('3|A|B|1/1|data dev=v3-114 t=1')
        self.assertEqual(self.delivered(),['data dev=v3-114 t=1'])

    def test_scan_queue_and_collection(self):
        c = self.c
        for kind in ('raw','scan'):
            c.protect_rx = True
            c.uplink_ms = self.now
            if kind == 'raw':
                c.schedule_raw_broadcast('find',True)
                poll = c.service_raw_broadcast
            else:
                c.process_command_frame('{"cmd":"scan","value":""}',True)
                poll = c.service_callname
            poll()
            self.assertFalse(c.get_all_info_active)
            self.now += 4500
            c.service_relay_fwd()
            poll()
            self.assertEqual(decode_wire(self.wire[-1])[0],'find')
            self.assertFalse(c.get_all_info_active)
            self.now += 800
            c.on_lora_tx_done()
            self.now += 9500
            for i in range(16):
                self.receive('name|v3-%012d'%i)
            self.receive('name|v3-%012d'%0,-60)
            self.receive('name|v3-%012d'%0,-70)
            self.assertEqual(c.found_names[0]['rssi'],-60)
            self.now += 500
            c.service_getallinfo()
            self.assertFalse(c.get_all_info_active)
            pages = [l for l in self.logs if l.startswith('{"cmd":"rlist"')]
            self.assertEqual(sum(len(json.loads(x)['info']) for x in pages),16)
            self.assertTrue(all(len(x.encode())<=150 for x in pages))
            self.logs.clear()

    def test_two_replies(self):
        self.now = 0xffffff00
        with patch('crowui.centen_core.random.randrange',side_effect=[3000,2000]):
            self.receive('find')
            self.now = u32(self.now+5900)
            self.receive('find')
            self.c.service_callname()
            self.assertFalse(self.wire)
            self.now += 100
            self.c.service_callname()
            self.now += 1200
            self.c.on_lora_tx_done()
            self.now += 2999
            self.c.service_callname()
            self.assertEqual(len(self.wire),1)
            self.now += 1
            self.c.service_callname()
            self.assertEqual([decode_wire(x)[0] for x in self.wire],['name|v3-108']*2)

    def test_windows_and_rollover(self):
        c = self.c
        c.config='10,3E,3E,5'
        self.assertTrue(config_valid(c.config))
        self.assertFalse(config_valid('10,3E,3E,61'))
        c.apply_nettime(1798761600)
        for self.now in [120000,3599999]:
            self.assertTrue(c.radio_enabled())
        self.now=3600000
        c.service_windows()
        self.assertFalse(c.radio_enabled())
        self.assertTrue(c.cloud_allowed)  # first five minutes of the hour
        self.assertEqual(self.actions,['sleep'])
        self.now+=300000
        c.service_windows()
        self.assertFalse(c.cloud_allowed)
        c.send_to_dtu('2|v3-108|42|99|')
        self.assertFalse(self.cloud)
        self.now=11*3600000
        c.service_windows()
        self.assertTrue(c.radio_enabled())
        self.assertEqual(self.actions[-1],'wake')
        self.now=25*3600000
        c.service_windows()
        self.assertFalse(c.radio_enabled())
        self.now=0xffffff00
        c.apply_nettime(1798761600)
        c.last_sec_check=self.now
        self.now=1000
        c.service_windows()
        self.assertEqual(c.now_sec(),1798761601)
        self.assertEqual(c.last_sec_check,1000)
        self.assertFalse(c.radio_enabled())

    def test_sleep_and_reject_keep_cache(self):
        for fail in (False, True):
            self.setUp()
            c = self.c
            c.config='10,3E,3E'
            c.apply_nettime(1798761600)
            c._cache_lora_rx('[LORA RX] 2|v3-1|123|88|1| dev=v3-108 t=0')
            self.receive('v3-108|pull')
            if fail:
                c.radio.send_frame=lambda payload:False
            c.service_onebyone()
            if not fail:
                c.on_lora_tx_done()
                self.now=3600000
                c.service_windows()
            self.assertFalse(c.one_by_one_active)
            self.assertEqual(len(c.cache_snapshot()),1)


if __name__ == '__main__':
    unittest.main()
