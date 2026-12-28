"""Fake NetworkManager only. No Wi-Fi changes, even when run on the Pi."""
import json
import threading
import unittest
from unittest.mock import patch

from crowui import centen_wifi as wifi
from crowui.centen_core import CentenCore


class Stub:
    def __init__(self):
        self.calls = []
        self.old = ('/old','farm','192.0.2.42','192.0.2.1')
        self.allowed = True
        self.problem = ''

    def paired(self, peer):
        return self.allowed

    def preflight(self, ssid, password):
        if self.problem == 'no-ap':
            raise wifi.WifiError('no-ap')
        return 'wpa-psk' if password else ''

    def current(self):
        return self.old

    def create(self, ssid, password, security):
        self.calls.append(('create',security))
        return '/trial'

    def activate(self, profile):
        self.calls.append(('activate',profile))

    def wait(self, profile, ssid, seconds):
        self.calls.append(('wait',profile))
        if self.problem in ('auth','timeout') and profile == '/trial':
            raise wifi.WifiError(self.problem)
        return '192.0.2.21'

    def save(self, profile):
        self.calls.append(('save',profile))
        if self.problem == 'save':
            raise RuntimeError('test-password')

    def discard(self, profile):
        self.calls.append(('discard',profile))

    def restore(self, previous, name):
        self.activate(previous)
        self.wait(previous, name, 30)


class WifiTest(unittest.TestCase):
    def setUp(self):
        self.req = {'cmd':'wifi','ssid':'牧场 2','pass':'test-password','deviceId':'v3-113(PI433)'}
        self.net = Stub()
        self.log = []
        self.c = CentenCore(name='v3-113', log=self.log.append)
        self.c.set_ble_alias('v3-113(PI433)')
        self.c.wifi_peer = lambda:'/org/bluez/hci0/dev_TEST'
        self.c.enqueue_ble_link(True)
        self.c.service_ble_rx()

    def submit(self, req):
        self.c.enqueue_ble_rx(json.dumps(req, ensure_ascii=False))
        self.c.service_ble_rx()

    def test_auto_never_changes_network(self):
        with patch.object(self.c,'_start_wifi') as start:
            for value in (1,True,'1','unexpected',None):
                self.submit(dict(self.req,auto=value))
            self.assertFalse(start.called)
            self.assertFalse(self.c.ble_reply_queue)
            self.submit(self.req)
            self.assertEqual(start.call_count,1)

    def test_bad_input_and_wrong_target(self):
        with patch.object(self.c,'_start_wifi') as start:
            for invalid in ({'ssid':'牛'*11},{'pass':'short'},{'pass':'a'*64},
                            {'ssid':'x|y'},{'deviceId':'v3-110'},{'pass':None}):
                self.submit({**self.req,**invalid})
                self.assertIn('[WIFI] failed', self.c.ble_reply_queue.pop())
            self.c.enqueue_cloud_rx(json.dumps(self.req))
            self.c.service_cloud_rx()
            self.assertFalse(start.called)

    def test_unpaired_device_or_unknown_network(self):
        self.net.allowed = False
        with self.assertRaises(wifi.WifiError):
            wifi.provision(self.net,self.req)
        self.net.allowed = True
        self.net.problem = 'no-ap'
        with self.assertRaisesRegex(wifi.WifiError,'no-ap'):
            wifi.provision(self.net,self.req)
        self.assertFalse(self.net.calls)

    def test_save_only_after_success_and_support_open_network(self):
        result = wifi.provision(self.net,{**self.req,'pass':''})
        self.assertEqual(result,('connected','牧场 2','192.0.2.21'))
        self.assertEqual(self.net.calls,[('create',''),('activate','/trial'),
                                         ('wait','/trial'),('save','/trial')])

    def test_same_ssid_new_password_is_checked(self):
        result = wifi.provision(self.net,{**self.req,'ssid':'farm'})
        self.assertEqual(result[0],'connected')
        self.assertEqual(self.net.calls[0],('create','wpa-psk'))

    def test_failed_trial_reactivates_original_without_replacing_it(self):
        for problem in ('auth','timeout','save'):
            net = Stub()
            net.problem = problem
            result = wifi.provision(net,self.req)
            self.assertEqual(result[0],'failed')
            self.assertIn('已恢复原网络',result[2])
            self.assertNotIn(self.req['pass'],result[2])
            self.assertEqual(net.calls[-3:],[('discard','/trial'),('activate','/old'),('wait','/old')])

    def test_offline_no_previous_connection(self):
        self.net.old = ('/','','','')
        self.net.problem = 'auth'
        result = wifi.provision(self.net,self.req)
        self.assertEqual(result[2],'auth')
        self.assertEqual(self.net.calls[-1],('discard','/trial'))

    def test_restore_not_confirmed(self):
        self.net.problem = 'timeout'
        with patch.object(self.net,'restore',side_effect=Exception('test-password')):
            result=wifi.provision(self.net,self.req)
        self.assertIn('未能确认',result[2])
        self.assertNotIn(self.req['pass'],result[2])

    def test_busy_and_stale_session(self):
        gate=threading.Event()
        def attempt(req):
            gate.wait(2)
            return 'connected',req['ssid'],'192.0.2.3'
        with patch.object(wifi,'request',side_effect=attempt) as send:
            self.submit(self.req)
            self.assertIn('connecting',self.c.ble_reply_queue[-1])
            self.submit(self.req)
            self.assertIn('正在配网',self.c.ble_reply_queue[-1])
            self.c.enqueue_ble_link(False)
            self.c.enqueue_ble_link(True)
            self.c.service_ble_rx()
            gate.set()
            self.c._wifi_future[1].result(2)
            self.c.service_wifi()
            self.assertEqual(send.call_count,1)
            self.assertFalse(self.c.ble_reply_queue)

    def test_manual_result_ble_and_no_password_in_log(self):
        with patch.object(wifi,'request',return_value=('connected','牧场 2','192.0.2.2')):
            self.submit(self.req)
            self.c._wifi_future[1].result(2)
            self.c.service_wifi()
            self.assertEqual(self.c.ble_reply_queue[-1],'[WIFI] connected|牧场 2|192.0.2.2')
            self.assertNotIn(self.req['pass'],''.join(self.log+list(self.c.ble_reply_queue)))

    def test_secret_not_in_process_arguments(self):
        with patch.object(wifi.subprocess,'run') as run:
            run.return_value.stdout=b'["failed","","no-ap"]'
            wifi.request(self.req)
            self.assertNotIn(self.req['pass'],str(run.call_args.args))
            self.assertIn(self.req['pass'].encode(),run.call_args.kwargs['input'])


if __name__ == '__main__':
    unittest.main()
