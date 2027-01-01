"""Offline protocol test. No radio hardware."""
import json
from types import SimpleNamespace
from crowui.centen_core import decode_wire
import unittest
from crowui.centen_core import CentenCore, select_pull_pair, encode_wire


class PullTest(unittest.TestCase):
    def setUp(self):
        self.c = CentenCore(name='v3-108', log=lambda line:None)
        self.c.now_ms = lambda:10000

    def choose(self,*rows):
        return [r for r,t in select_pull_pair([(s,0) for s in rows])]

    def test_fallback(self):
        for bad in ['0.0,0.0','-0.0,+0.00','123,45','90.1,100.0','26.0,181.1',
                    '26.1,109.2oops','nan,109.2','0,0','']:
            self.assertEqual(self.choose('1|a|'+bad+'|','2|a|3','5|a|0.0,0.0','2|a|2','2|a|1'),
                             ['2|a|3','2|a|2'])
        self.assertEqual(self.choose('5|a|0.0,0.0','8|a|info'),[])
        self.assertEqual(self.choose('2|a|9','1|a|0.0,0.0'),['2|a|9'])

    def test_latest_with_gps(self):
        a,b='5|a|26.1,109.2|91','1|a|26.2,109.1|90'
        self.assertEqual(self.choose('2|a|3','2|a|2',a,b),['2|a|3',a])
        self.assertEqual(self.choose(a,'2|a|2',b),[a,b])
        self.assertEqual(self.choose(a,'2|a|2'),[a,'2|a|2'])
        self.assertEqual(self.choose('1|a|0.0,0.0','2|a|1',a),['1|a|0.0,0.0',a])
        self.assertEqual(self.choose(a),[a])
        rows=['2|v3-%d|%d'%(i%20,i) for i in range(100)]
        self.assertEqual(self.choose(*rows),rows[:40])

    def test_air(self):
        c=self.c
        rows=['2|a|1|90|','1|b|26.1,109.1|80|','2|a|2|88|','2|b|3|82|',
              '2|a|4|85|','5|a|0.0,0.0|70|','2|b|5|88|','8|b|diag|']
        for i,s in enumerate(rows):
            c._cache_lora_rx('[LORA RX] '+s+' dev=v3-108 t=0 rssi=-87 snr=4')
            c.rx_cache[-1]['epoch']=i+1
        for name in ('v3-10|pull|2','v3-108|pull|20','v3-108|pull|2|'):
            c.on_lora_rx(encode_wire(name),-88,4)
            self.assertFalse(c.one_by_one_active)
        c.on_lora_rx(encode_wire('v3-108|pull|2'),-88,4)
        c._cache_lora_rx('[LORA RX] 2|new|99|1 dev=v3-108 t=0')
        wire=[]
        c.radio = SimpleNamespace(send_frame=lambda data:wire.append(decode_wire(data)[0]),wake=lambda:None)
        for i in range(80):
            c.now_ms=lambda:10000+i*300
            c.service_onebyone()
            if c.radio_tx_active:
                c.on_lora_tx_done()
            if not c.one_by_one_active:
                break
        self.assertFalse(c.one_by_one_active)
        result=[]
        for s in wire:
            self.assertLessEqual(len(encode_wire(s)),36)
            tag,sid,rec,part,frag=s.split('|',4)
            if part.startswith('1/'):
                result.append('')
            result[-1]+=frag
        self.assertEqual(result,[rows[i]+' dev=v3-108 t='+str(1+i)+' rrssi=-87 rsnr=4' for i in (6,4,2,1)])
        self.assertEqual(c.cache_pop_frame()[0],'2|new|99|1')
        self.assertFalse(c.rx_cache)

    def test_commands(self):
        self.c.found_names=[{'name':'v3-107'}]
        for filt,suffix in [(None,''),('125','|125'),('2','|2')]:
            req={'cmd':'pull','value':'v3-107'}
            if filt:
                req['filter']=filt
            self.assertTrue(self.c.process_command_frame(json.dumps(req),True))
            self.assertEqual(self.c.callname_send_text,'v3-107|pull'+suffix)
            self.c.process_command_frame(json.dumps({'cmd':'scan'}),True)
            self.assertIn('[SCAN] busy/off',self.c.ble_reply_queue)
            self.assertEqual(self.c.callname_send_text,'v3-107|pull'+suffix)
            self.c.callname_send_pending=0
        self.assertIsNone(self.c.parse_command('{"cmd":"pull","filter":"12"}',True))
        self.c.callname_send_pending=0
        self.assertTrue(self.c.process_command_frame('{"cmd":"raw","value":"v3-107|pull|2"}',True))
        self.assertEqual(self.c.raw_tx,'v3-107|pull|2')
