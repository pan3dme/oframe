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

    def test_find_after_phone_switch_without_sync(self):
        b, c = self.b, self.c
        b._start_notify()
        self.write({'syncing':True})
        c._queue_ble_reply('old phone only')
        self.tick()
        b._stop_notify()
        b._start_notify()
        self.peer += '2'
        self.write({'syncing':False})
        self.idle()
        self.assertFalse(self.sent)
        self.assertTrue(b._notifying)
        self.assertFalse(c.ble_push_enabled)
        self.write({'cmd':'raw','value':'find','deviceId':b.adv_name,'time':0})
        c.radio = SimpleNamespace(send_frame=lambda payload: None, wake=lambda: None)
        c.service_raw_broadcast()
        c.on_lora_tx_done()
        for name, rssi, snr in [('v3-104',-87,14),('v3-114',-68,13)]:
            c.on_lora_rx(encode_wire('name|'+name),rssi,snr)
            self.tick()
            self.idle()
            self.assertIn('[ALLINFO] name|%s rssi=%d snr=%d' % (name,rssi,snr), self.sent)
        self.now += 7100
        c.service_getallinfo()
        self.assertTrue(c.get_all_info_active)
        self.now += 3000
        c.service_getallinfo()
        for _ in range(10):
            self.tick()
            self.idle()
        lists = [json.loads(s) for s in self.sent if s.startswith('{"cmd":"rlist"')]
        self.assertEqual(lists, [dict(cmd='rlist',info=[['v3-104',-87,14],['v3-114',-68,13]])])
        self.assertNotIn('old phone only',self.sent)
        self.assertFalse(c.ble_force_queue)
        self.assertEqual(sum('rlist 已提交' in l for l in self.logs),1)

    def test_second_writer_cannot_take_over_and_old_callback_is_dropped(self):
        self.b._start_notify()
        self.write({'syncing':True})
        self.c._force_queue_text('previous')
        self.tick()
        old_peer = self.peer
        self.peer += '2'
        self.assertFalse(self.b._written(b'{"syncing":false}',self.peer))
        self.assertEqual(self.b._peer,old_peer)
        self.assertTrue(self.c.ble_push_enabled)
        self.b._on_bluez_props('org.bluez.Device1',{'Connected':False},[],old_peer)
        self.b._start_notify()
        self.assertTrue(self.b._written(b'{"syncing":false}',self.peer))
        self.idle()
        self.c.service_ble_rx()
        self.c._force_queue_text('current')
        self.tick()
        self.idle()
        self.assertEqual(self.sent,['current'])
        self.assertTrue(self.b._notifying)
        self.assertFalse(self.c.ble_push_enabled)

    def test_no_fake_subscription_and_no_stale_rescan(self):
        self.write({'syncing':True})
        self.b._sync_link(False)
        self.peer += '2'
        self.write({'syncing':False})
        self.assertFalse(self.b._notifying)
        self.c._log('{"cmd":"rlist","info":[["old",-90,0]]}')
        self.c._log('[RELAY] keep')
        self.c._log('[ALLINFO] name|old rssi=-90 snr=0')
        self.tick()
        self.assertFalse(self.sent)
        self.write({'cmd':'raw','value':'find','deviceId':self.b.adv_name})
        self.assertEqual(list(self.c.ble_force_queue),['[RELAY] keep'])
        self.b._start_notify()
        self.tick()
        self.idle()
        self.assertEqual(self.sent,['[RELAY] keep'])

    def fake_advertiser(self):
        calls = []
        self.b._adv_registered = True
        self.b._adv_path = '/test/adv'
        self.b._adv_manager = SimpleNamespace(
            RegisterAdvertisement=lambda path,props,**kw: calls.append(('on',kw)),
            UnregisterAdvertisement=lambda path,**kw: calls.append(('off',kw)))
        return calls

    def test_advertising_hides_on_first_phone_and_restores_after_unsubscribe(self):
        calls = self.fake_advertiser()
        self.b._start_notify()
        self.write({'syncing':False})
        self.assertEqual([op for op,kw in calls],['off'])
        calls.pop()[1]['reply_handler']()
        self.assertFalse(self.b._adv_registered)
        self.assertFalse(self.b._written(b'{"cmd":"reset"}',self.peer+'2'))
        self.assertTrue(self.b._notifying)
        self.b._stop_notify()
        self.assertEqual([op for op,kw in calls],['on'])
        calls.pop()[1]['reply_handler']()
        self.assertTrue(self.b._adv_registered)
        self.assertTrue(self.b._written(b'{"syncing":false}',self.peer+'2'))
        self.assertEqual(calls[0][0],'off')

    def test_adv_race_disconnect_while_hiding(self):
        calls = self.fake_advertiser()
        self.write({'syncing':True})
        self.b._start_notify()
        self.b._on_bluez_props('org.bluez.Device1',{'Connected':False},[],self.peer)
        self.assertEqual(len(calls),1)
        calls[0][1]['reply_handler']()
        self.assertEqual([op for op,kw in calls],['off','on'])
        calls[1][1]['reply_handler']()
        self.assertTrue(self.b._adv_registered)
        self.assertFalse(self.b._link_state)

    def test_adv_failure_recovers_without_resetting_gatt(self):
        calls = self.fake_advertiser()
        self.b._start_notify()
        calls[0][1]['error_handler'](RuntimeError('busy'))
        self.assertFalse(self.b.error)
        self.b._adv_retry_at = 0
        self.b._update_advertising()
        self.assertEqual(calls[1][0],'off')
        calls[1][1]['reply_handler']()
        self.assertFalse(self.b._adv_registered)
        self.assertTrue(self.b._notifying)

    def test_incomplete_connection_releases_advertisement(self):
        calls = self.fake_advertiser()
        self.b._bus = object()
        self.b._start_notify()
        calls[0][1]['reply_handler']()
        self.b._connected_at -= 16
        self.b._poll_link_idle()
        self.assertEqual(calls[1][0],'on')
        self.assertFalse(self.b._link_state)

    def test_rlist_survives_burst(self):
        self.write({'syncing':False})
        for i in range(32):
            self.c._log('[ALLINFO] name|v3-101 rssi=-92 snr=5')
        summary = '{"cmd":"rlist","info":[["v3-101",-92,5]]}'
        self.c._log(summary)
        self.assertIn(summary,self.c.ble_force_queue)

    def test_incomplete_scan_does_not_cross_sessions(self):
        self.b._start_notify()
        self.write({'cmd':'raw','value':'find','deviceId':self.b.adv_name})
        self.c.on_lora_rx(encode_wire('name|v3-104'),-87,14)
        self.b._stop_notify()
        self.b._start_notify()
        self.peer += '2'
        self.write({'syncing':False})
        self.now += 7100
        self.c.service_getallinfo()
        self.tick()
        self.idle()
        self.assertFalse(self.sent)
        self.assertFalse(self.c.get_all_info_active)
        self.assertFalse(self.c.found_names)
        self.assertFalse(self.c.raw_tx)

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
        self.now += 3499
        self.c.service_getallinfo()
        self.assertTrue(self.c.get_all_info_active)
        self.now += 1
        self.c.service_getallinfo()
        self.assertIn('{"cmd":"rlist","info":[["v3-111",-75,7]]}',self.c.ble_force_queue)

    def test_esp32_replay_over_ble_without_sync(self):
        self.b._start_notify()
        self.write({'syncing':False})
        from crowui.centen_core import RELAY_CHUNK_MAX
        text = '2|v3-6|1798509990|84|65 dev=v3-114 t=1798509999'
        parts = (len(text) + RELAY_CHUNK_MAX - 1) // RELAY_CHUNK_MAX
        for i in (1,0,0):
            msg = '3|5|A|%d/%d|%s' % (i+1, parts,
                                     text[RELAY_CHUNK_MAX*i:RELAY_CHUNK_MAX*(i+1)])
            self.c.on_lora_rx(encode_wire(msg),-87,7)
            self.now += 1200
            self.tick()
            self.idle()
        self.assertEqual(self.sent, ['[RELAY] '+text+' rssi=-87 snr=7'])
        self.assertFalse(self.c.rx_cache)

    def test_relay_late_fragment_wrap_and_bad_crc(self):
        self.now = 0xffffff00
        self.b._start_notify()
        self.write({'syncing':False})
        from crowui.centen_core import RELAY_CHUNK_MAX
        first = encode_wire('3|1|0|1/2|'+'x'*RELAY_CHUNK_MAX)
        tail = encode_wire('3|1|0|2/2|end')
        self.c.on_lora_rx(first,-70,5)
        self.c.on_lora_rx(tail[:-1]+bytes([tail[-1]^1]),-70,5)
        self.assertEqual(self.c.stats['rejected'],1)
        self.now += 3800
        self.c.service_relay_reasm()
        self.assertFalse(self.c.ble_force_queue)
        self.c.on_lora_rx(tail,-70,5)
        self.tick()
        self.idle()
        self.assertEqual(self.sent,['[RELAY] '+'x'*RELAY_CHUNK_MAX+'end rssi=-70 snr=5'])

    def test_relay_utf8_split_and_interleaved_devices(self):
        from crowui.centen_core import RELAY_CHUNK_MAX
        self.b._start_notify()
        self.write({'syncing':False})
        for i in range(2):
            for sid in '12':
                text = sid * (RELAY_CHUNK_MAX - 1) + 'ab'
                self.c.on_lora_rx(encode_wire('3|%s|A|%d/2|%s' % (
                    sid, i+1, text[RELAY_CHUNK_MAX*i:RELAY_CHUNK_MAX*(i+1)])), -88, 8)
                self.tick()
                self.idle()
        self.assertEqual(self.sent,['[RELAY] '+sid*(RELAY_CHUNK_MAX-1)+'ab rssi=-88 snr=8' for sid in '12'])

    def test_relay_missing_fragments_do_not_stop_worker(self):
        from crowui.centen_core import RELAY_CHUNK_MAX, RELAY_TIMEOUT_MS
        for token in '0123456789':
            self.c.on_lora_rx(encode_wire('3|1|%s|1/2|%s' % (token,'x'*RELAY_CHUNK_MAX)), -85, 3)
            self.now += 1
        self.now += RELAY_TIMEOUT_MS + 1
        self.c.service_relay_reasm()
        self.assertFalse(any(self.c.relay_reasm))
        self.assertTrue(any('missing=2 total=2' in line for line in self.logs))
        self.c.ble_linked=True
        self.c.on_lora_rx(encode_wire('3|1|A|1/2|'+'y'*RELAY_CHUNK_MAX), -85, 3)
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
