#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""BlueZ 配对 Agent：NoInputNoOutput / Just Works 自动接受配对请求。
对标 ESP32 NimBLE 免配对直连，避免小程序连接时手机弹配对而 PI 无应答。"""
import sys
sys.path.append('/usr/lib/python3/dist-packages')
import dbus
import dbus.service
import dbus.mainloop.glib
from gi.repository import GLib

dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
bus = dbus.SystemBus()
AGENT_PATH = '/com/centen/btagent'


class Agent(dbus.service.Object):
    def __init__(self, bus, path):
        super().__init__(bus, path)

    @dbus.service.method('org.bluez.Agent1', in_signature='', out_signature='')
    def Release(self):
        pass

    @dbus.service.method('org.bluez.Agent1', in_signature='o', out_signature='s')
    def RequestPinCode(self, device):
        return '0000'

    @dbus.service.method('org.bluez.Agent1', in_signature='o', out_signature='u')
    def RequestPasskey(self, device):
        return dbus.UInt32(0)

    @dbus.service.method('org.bluez.Agent1', in_signature='ouq', out_signature='')
    def DisplayPasskey(self, device, passkey, entered):
        pass

    @dbus.service.method('org.bluez.Agent1', in_signature='os', out_signature='')
    def DisplayPinCode(self, device, pincode):
        pass

    @dbus.service.method('org.bluez.Agent1', in_signature='ou', out_signature='')
    def RequestConfirmation(self, device, passkey):
        pass  # Just Works 自动确认

    @dbus.service.method('org.bluez.Agent1', in_signature='o', out_signature='')
    def RequestAuthorization(self, device):
        pass

    @dbus.service.method('org.bluez.Agent1', in_signature='os', out_signature='')
    def AuthorizeService(self, device, uuid):
        pass

    @dbus.service.method('org.bluez.Agent1', in_signature='', out_signature='')
    def Cancel(self):
        pass


agent = Agent(bus, AGENT_PATH)
mgr = dbus.Interface(bus.get_object('org.bluez', '/org/bluez'), 'org.bluez.AgentManager1')
mgr.RegisterAgent(AGENT_PATH, 'NoInputNoOutput')
mgr.RequestDefaultAgent(AGENT_PATH)
print('[BT-AGENT] registered NoInputNoOutput default agent', flush=True)
GLib.MainLoop().run()
