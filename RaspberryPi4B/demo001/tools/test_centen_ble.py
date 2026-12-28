"""Run from demo001: python -B -m unittest discover -s tools -p test_centen_ble.py"""
import json
import unittest
from types import SimpleNamespace

from crowui.centen_ble import CentenBleServer
from crowui.centen_core import (CentenCore, encode_wire, decode_wire, batch_for_uplink, batch_reply, batch_set,
                                fwd_batch, fwd_receive_batch, rm_parse, u32)


class RelayTest(unittest.TestCase):
    def setUp(self):
        self.now = 10000
        self.logs, self.sent, self.callbacks = [], [], []
        self.c = CentenCore(name='v3-113', freq_hz=433000000, log=self.logs.append)
        self.c.now_ms = lambda: u32(self.now)
        self.b = CentenBleServer(self.c, self.logs.append)
        self.b._adapter = '/org/bluez/hci0'
        self.peer = self.b._adapter + '/dev_phone'
        self.b._started = True
        self.b._owner = SimpleNamespace(send_notify=self.sent.append)
        self.b._glib = SimpleNamespace(idle_add=lambda f,*args: self.callbacks.append((f,args)))
        self.c.ble_notify_ext = self.b.notify_text
        self.c.set_ble_alias(self.b.adv_name)

    def write(self, obj):
        self.b._written(json.dumps(obj, ensure_ascii=False).encode(), self.peer)
        self.c.service_ble_rx()

    def idle(self):
        while self.callbacks:
            f,args = self.callbacks.pop(0)
            f(*args)
        self.c.service_ble_notify()

    def tick(self, ms=31):
        self.now += ms
        self.c.service_ble_notify()

    def test_split_utf8_and_multiple_frames(self):
        calls = []
        self.c.process_command_frame = lambda raw,from_ble: calls.append(json.loads(raw))
        a = {'deviceId':self.b.adv_name, 'cmd':'info','value':'1', 'test':{'quoted':'a}\\"{'}}
        b = {'syncing':True, 'time':'2026/12/28 16:00:00'}
        raw = (json.dumps(a,ensure_ascii=False) + '\r\n' + json.dumps(b)).encode()
        for i in range(0,len(raw),2):
            self.b._written(raw[i:i+2],self.peer)
            self.c.service_ble_rx()
        self.assertEqual(calls, [a,b])
        self.assertTrue(self.c.ble_push_enabled)
        self.b._written(raw,self.peer)
        self.c.service_ble_rx()
        self.assertEqual(calls,[a,b,a,b])

    def test_partial_timeout_and_capacity(self):
        self.b._written(b'{"value":"',self.peer)
        self.now += 3100
        self.write({'cmd':'cache','value':25})
        self.assertEqual(self.c.cache_limit,25)
        self.write({'cmd':'cache','value':22,'huge':'x'*600})
        self.assertEqual(self.c.cache_limit,25)

    def test_offline_replay_only_consumed_after_notify(self):
        line = '[LORA RX] 2|v3-1|123|1 dev=v3-113 t=0 rssi=-97 snr=3'
        self.c._log(line)
        self.write({'syncing':True})
        self.tick()
        self.assertEqual(len(self.c.rx_cache),1)
        self.b._set_notify(True)
        self.tick(501)
        self.assertEqual(len(self.c.rx_cache),1)
        self.idle()
        self.assertEqual(len(self.c.rx_cache),0)
        self.assertEqual(len(self.sent),1)
        self.assertIn('rssi=-97', self.sent[0])

    def test_disconnect_reconnect_before_glib_dispatch(self):
        self.b._set_notify(True)
        self.write({'syncing':True})
        self.c._log('[LORA RX] 2|v3-5|123|5')
        self.tick()
        self.b._sync_link(False)
        self.b._set_notify(True)
        self.write({'syncing':False})
        self.idle()
        self.assertFalse(self.sent)
        self.assertEqual(len(self.c.rx_cache),1)
        self.assertFalse(self.c.ble_push_enabled)
        self.write({'syncing':True})
        self.tick(501)
        self.idle()
        self.assertEqual(len(self.sent),1)

    def test_stop_subscribe_and_retry_after_failure(self):
        self.write({'syncing':True})
        self.c._log('[LORA RX] 2|v3-5|123|5')
        self.b._set_notify(True)
        self.tick()
        self.b._set_notify(False)
        self.idle()
        self.assertTrue(self.c.ble_linked)
        self.assertFalse(self.sent)
        self.b._set_notify(True)
        self.b._owner.send_notify = lambda line: 1/0
        self.tick(501)
        self.idle()
        self.assertEqual(len(self.c.rx_cache),1)
        self.b._owner.send_notify = self.sent.append
        self.tick(501)
        self.idle()
        self.assertEqual(len(self.sent),1)

    def test_only_phone_controls_link(self):
        self.write({'syncing':False})
        seq = self.b._refresh_seq
        self.b._on_bluez_props('org.bluez.Device1',{'Connected':False},[],self.peer+'2')
        self.write({'syncing':True})
        self.b._on_managed_objects({},seq)
        self.assertTrue(self.b._link_state)
        self.b._on_managed_objects({self.peer+'2':{'org.bluez.Device1':{'Connected':True}}},
                                  self.b._refresh_seq)
        self.c.service_ble_rx()
        self.assertFalse(self.c.ble_linked)

    def test_no_old_writes_after_disconnect(self):
        self.b._written(b'{"cmd":"cache","value":20}{"cmd":"',self.peer)
        self.b._sync_link(False)
        self.b._written(b'cache","value":30}',self.peer)
        self.c.service_ble_rx()
        self.assertEqual(self.c.cache_limit,100)

    def test_reply_before_subscribe_and_privacy(self):
        # 离线测试没有可核验的 BlueZ 配对设备，必须拒绝且不回显密码。
        self.write({'cmd':'wifi','ssid':'test','pass':'test-redact'})
        self.tick()
        self.assertTrue(self.c.ble_reply_queue)
        self.b._set_notify(True)
        self.tick()
        self.idle()
        self.assertTrue(self.sent[0].startswith('[WIFI]'))
        self.assertIn('failed',self.sent[0])
        self.assertNotIn('test-redact',' '.join(self.logs+self.sent))

    def test_bounded_cache_and_info(self):
        self.write({'cmd':'cache','value':'10'})
        for _ in range(20):
            self.c.report_relay_item(10,True)
        self.assertEqual(len(self.c.rx_cache),10)
        self.assertIn('|cache|', self.c.cache_peek_status())
        self.assertTrue(rm_parse('R|v3-113|info|1',23))
        for i in (2,3):
            self.assertIsNone(rm_parse('R|v3-113|info|'+str(i),23))

    def test_batch_matches_mini_program(self):
        self.write({'cmd':'batch','value':'cfg,30,0M,0M','time':30})
        batch = self.c.batch
        gen = batch_for_uplink(batch,self.now,'v3-1',36)
        out = []
        self.assertTrue(batch_reply(batch,gen,self.now,'v3-1',36,out))
        self.assertEqual(out,['9|v3-1|cfg|30,0M,0M'])
        self.assertTrue(batch_for_uplink(batch,self.now,'v3-1',36))
        self.assertFalse(batch_set(batch,'cfg,2',15,self.now))
        self.assertFalse(batch_set(batch,'off',30,self.now))
        self.assertTrue(batch_set(batch,'off',0,self.now))
        self.assertTrue(batch_set(batch,'pwr,9',60,self.now))
        self.assertFalse(batch_reply(batch,gen,self.now,'v3-1',36,out))
        self.assertFalse(batch_for_uplink(batch,self.now+3600000,'v3-1',36))

    def test_batch_replay_and_deadline(self):
        seen={'next':0}
        first=fwd_batch(1,400,'pwr,9')
        self.assertEqual(fwd_receive_batch(self.c.batch,seen,first,0),1)
        self.assertEqual(fwd_receive_batch(self.c.batch,seen,'7|B|0|off',500),1)
        self.assertEqual(fwd_receive_batch(self.c.batch,seen,first,600),2)
        self.assertFalse(self.c.batch['active'])
        self.assertEqual(fwd_receive_batch(self.c.batch,seen,first,30000),1)
        self.assertEqual(self.c.batch['duration'],400000)

    def test_forward_only_twice(self):
        self.write({'cmd':'batch','value':'cfg,30,0M,0M','time':30,'fwd':1})
        tx=[]
        self.c.send_lora_now=tx.append
        for _ in range(20):
            self.c.service_relay_fwd()
            self.now += 1000
        self.assertEqual(len(tx),2)
        self.assertTrue(all(t.startswith('7|B|') for t in tx))

    def test_pan3029_find_reply_and_gatt_list(self):
        actions = []
        pkt = dict(payload=encode_wire('name|v3-111'), rssi=-75, snr=7)
        self.c.radio = SimpleNamespace(
            send_frame=lambda b: actions.append(decode_wire(b)[0]),
            poll_tx_done=lambda: actions.append('tx_done') or True,
            wake=lambda:actions.append('rx_on'),
            poll_once=lambda: actions.append('rx_done') or pkt)
        self.write({'cmd':'raw', 'value':'find', 'deviceId':self.b.adv_name, 'time':0})
        self.c.service_raw_broadcast()
        self.now += 800
        self.c.poll_radio()
        self.assertEqual(actions,['find','tx_done','rx_on'])
        self.now += 6500
        self.c.service_getallinfo()
        self.c.poll_radio()
        self.assertEqual(actions[-1],'rx_done')
        self.assertEqual(self.c.found_names,[dict(name='v3-111',rssi=-75,snr=7)])
        self.now += 501
        self.c.service_getallinfo()
        self.assertIn('{"cmd":"rlist","info":[["v3-111",-75,7]]}',self.c.ble_force_queue)

    def test_relay_missing_fragments_do_not_stop_worker(self):
        for token in '0123456789':
            self.c.on_lora_rx(encode_wire('3|1|%s|1/2|%s' % (token,'x'*22)), -85, 3)
            self.now += 1
        self.now += 3001
        self.c.service_relay_reasm()
        self.assertFalse(any(self.c.relay_reasm))
        self.c.ble_linked=True
        self.c.on_lora_rx(encode_wire('3|1|A|1/2|'+'y'*22), -85, 3)
        self.c.on_lora_rx(encode_wire('3|1|A|2/2|last'), -85, 3)
        self.assertIn('last rssi=-85',self.c.ble_force_queue[-1])

    def test_notify_session_diagnostics(self):
        self.write({'syncing':False})
        self.assertIn('等待通知订阅',self.b.session_status)
        self.b._set_notify(True)
        self.c._queue_ble_reply('ok')
        self.tick()
        self.idle()
        self.assertIn('收 1 发 1',self.b.session_status)
        self.b._set_notify(False)
        self.b._sync_link(False)
        self.assertIn('已订阅',self.b.session_status)
        self.write({'syncing':False})
        self.b._sync_link(False)
        self.assertIn('未订阅',self.b.session_status)

    def test_radio_timeout_and_onebyone(self):
        calls=[]
        self.c.radio=SimpleNamespace(poll_tx_done=lambda:True, wake=lambda:calls.append('wake'),
                                     reinit=lambda:calls.append('recover'))
        self.c.one_by_one_active=True
        self.c.radio_tx_active=True
        self.c.poll_radio()
        self.assertEqual(calls,[])
        self.c.service_onebyone()
        self.assertEqual(calls,['wake'])
        self.c.radio_tx_active=True
        self.c.on_lora_tx_timeout()
        self.assertEqual(calls,['wake','recover'])
        self.assertFalse(self.c.radio_tx_active)

    def test_cache_priority_and_tick_wrap(self):
        self.now = 0xfffffff0
        self.write({'syncing':True})
        self.c.ble_notify_ext=self.sent.append
        self.c._log('[LORA RX] 2|v3-1|123|5')
        self.c._queue_ble_reply('reply')
        self.c._force_queue_text('force')
        self.tick(0)
        self.tick(31)
        self.tick(31)
        self.assertEqual(self.sent[:2],['force','reply'])
        self.assertTrue(self.sent[2].startswith('[LORA RX]'))


if __name__ == '__main__':
    unittest.main()
