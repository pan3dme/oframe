# -*- coding: utf-8 -*-
"""Pi 蓝牙 GATT 服务端：复刻 ESP32 CENTEN 的 BLE 特征值协议。

与小程序 utils/ble-manager.js 对接：
  Service    UUID 0000ffe0-0000-1000-8000-00805f9b34fb
  Character  UUID 0000ffe1-0000-1000-8000-00805f9b34fb (READ/WRITE/NOTIFY + CCCD 2902)
  广播名     <中继名>（433）或 <中继名>（915），与 ESP32 完全一致

依赖 BlueZ D-Bus（Raspberry Pi OS 自带 python3-dbus + python3-gi + bluez）。
线程模型：所有 D-Bus 收发都在调用方线程里完成，主循环每次 tick 调 pump()
推进 GLib 主上下文（不另开 GLib 线程），与 CentenCore 同线程无数据竞争。
无蓝牙/无 BlueZ 时优雅降级为仅日志，不影响 LoRa 中继运行。
"""

import os
import sys
import time

SERVICE_UUID = '0000ffe0-0000-1000-8000-00805f9b34fb'
CHAR_UUID = '0000ffe1-0000-1000-8000-00805f9b34fb'
CCCD_UUID = '00002902-0000-1000-8000-00805f9b34fb'
APP_PATH = '/centen/ble'
SERVICE_PATH = APP_PATH + '/service0'
CHAR_PATH = SERVICE_PATH + '/char0'
CCCD_PATH = CHAR_PATH + '/desc0'
ADV_PATH = APP_PATH + '/adv0'
BUS_NAME = 'org.centen.PiRelay'

DBUS_PROP_IFACE = 'org.freedesktop.DBus.Properties'
GATT_SVC_IFACE = 'org.bluez.GattService1'
GATT_CHR_IFACE = 'org.bluez.GattCharacteristic1'
GATT_DSC_IFACE = 'org.bluez.GattDescriptor1'
ADV_IFACE = 'org.bluez.LEAdvertisement1'


def _bytes_to_dbus(value):
    import dbus
    if isinstance(value, str):
        value = value.encode('utf-8', errors='replace')
    return dbus.Array([dbus.Byte(b) for b in value], signature='y')


class CentenBleServer:
    """BlueZ GATT peripheral；把 BLE 写入交给 CentenCore，把 BLE notify 交给小程序。"""

    def __init__(self, core, log=None):
        self.core = core
        self.log_cb = log
        self._bus = None
        self._owner = None
        self._adapter = None
        self._objs = []
        self._gatt_registered = False
        self._adv_registered = False
        self._started = False
        self._matches = []
        self._poll_src = None
        self._notifying = False
        self._error = ''
        self._glib = None
        self._ctx = None
        self._pumping = False
        self._pump_self = False

    def _log(self, text):
        try:
            if self.log_cb:
                self.log_cb(text)
            else:
                print(text, flush=True)
        except Exception:
            pass

    @property
    def adv_name(self):
        suffix = '（433）' if self.core.freq_hz < 600000000 else '（915）'
        return self.core.name + suffix

    @property
    def available(self):
        return not self._error

    @property
    def connected(self):
        return bool(self.core.ble_linked)

    @property
    def error(self):
        return self._error

    def pump(self, max_iter=32):
        """在调用方线程里推进 GLib 主上下文，分派 BlueZ 的 D-Bus 请求。"""
        if self._ctx is None or self._pumping:
            return
        self._pumping = True
        try:
            for _ in range(max_iter):
                if not self._ctx.iteration(False):
                    break
        except Exception:
            pass
        finally:
            self._pumping = False

    def _call_async(self, fn, *args, timeout=6.0):
        """异步发 D-Bus 调用并在此线程 pump 等结果，避免注册时与 BlueZ 互相等待。"""
        state = {'done': False, 'err': None}

        def on_ok(*_a):
            state['done'] = True

        def on_err(exc):
            state['err'] = exc
            state['done'] = True

        fn(*args, reply_handler=on_ok, error_handler=on_err, timeout=timeout)
        deadline = time.time() + timeout + 0.5
        while not state['done'] and time.time() < deadline:
            if self._pump_self:
                self.pump()
            else:
                # 应用里由 Qt 主线程的 GLib 主循环分派 D-Bus 回调；这里只等待
                time.sleep(0.004)
        if state['err'] is not None:
            raise state['err']
        if not state['done']:
            raise RuntimeError('D-Bus 调用超时')

    def notify_text(self, text):
        """由 CentenCore.service_ble_notify 回调：向已订阅的中心设备发 NOTIFY。

        core.loop 在 QThread 里执行，而 D-Bus 收发由 Qt 主线程的 GLib 主循环分派，
        所以用 GLib.idle_add 把 PropertiesChanged 发射切回 GLib 主线程。
        """
        if not self._notifying or not self._owner:
            return
        line = text.rstrip('\r\n')
        glib = self._glib
        if glib is not None:
            try:
                glib.idle_add(self._send_notify_idle, line)
                return
            except Exception:
                pass
        try:
            self._owner.send_notify(line)
        except Exception as exc:
            self._log('[BLE] notify 失败: %s' % exc)

    def _send_notify_idle(self, line):
        if self._started and self._notifying and self._owner:
            try:
                self._owner.send_notify(line)
            except Exception as exc:
                self._log('[BLE] notify 失败: %s' % exc)
        return False

    def start(self):
        if self._started:
            return True
        self._error = ''
        try:
            import dbus
            import dbus.service
            import dbus.mainloop.glib
        except ImportError:
            # venv 未继承系统 dist-packages（python3-dbus / python3-gi 装在
            # /usr/lib/python3/dist-packages，且与 venv 同版本时可直接复用）
            dist = '/usr/lib/python3/dist-packages'
            if os.path.isdir(dist) and dist not in sys.path:
                sys.path.append(dist)
            try:
                import dbus
                import dbus.service
                import dbus.mainloop.glib
            except ImportError:
                self._error = '缺少 python3-dbus：sudo apt install python3-dbus python3-gi'
                self._log('[BLE] %s' % self._error)
                return False

        from gi.repository import GLib
        dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
        try:
            dbus.mainloop.glib.threads_init()
        except Exception:
            pass
        owner = self
        core = self.core

        class BaseObj(dbus.service.Object):
            IFACE = None

            def __init__(self, bus, path):
                super().__init__(bus, path)
                self._path = dbus.ObjectPath(path)
                self._props = {}

            @dbus.service.method(DBUS_PROP_IFACE, in_signature='s', out_signature='a{sv}')
            def GetAll(self, interface):
                if self.IFACE and interface != self.IFACE:
                    return {}
                return dict(self._props)

            @dbus.service.method(DBUS_PROP_IFACE, in_signature='ss', out_signature='v')
            def Get(self, interface, name):
                return self._props.get(name)

        class GattChar(BaseObj):
            IFACE = GATT_CHR_IFACE

            def __init__(self, bus, path):
                super().__init__(bus, path)
                self.value = _bytes_to_dbus('CENTEN-PI')
                self._props = {
                    'UUID': dbus.String(CHAR_UUID),
                    'Service': dbus.ObjectPath(SERVICE_PATH),
                    'Flags': dbus.Array(['read', 'write', 'notify'], signature='s'),
                }

            @dbus.service.method(GATT_CHR_IFACE, in_signature='a{sv}', out_signature='ay')
            def ReadValue(self, options):
                return self.value

            @dbus.service.method(GATT_CHR_IFACE, in_signature='aya{sv}')
            def WriteValue(self, value, options):
                text = bytes(value).decode('utf-8', errors='replace')
                # 入队交给主循环执行（对标 ESP32 service_ble_rx）
                core.enqueue_ble_rx(text)

            @dbus.service.method(GATT_CHR_IFACE, in_signature='')
            def StartNotify(self):
                owner._notifying = True
                core.enqueue_ble_link(True)

            @dbus.service.method(GATT_CHR_IFACE, in_signature='')
            def StopNotify(self):
                owner._notifying = False
                core.enqueue_ble_link(False)

            @dbus.service.signal(DBUS_PROP_IFACE, signature='sa{sv}as')
            def PropertiesChanged(self, interface, changed, invalidated):
                pass

            def send_notify(self, text):
                self.value = _bytes_to_dbus(text)
                self.PropertiesChanged(GATT_CHR_IFACE, {'Value': self.value}, [])

        class GattService(BaseObj):
            IFACE = GATT_SVC_IFACE

            def __init__(self, bus, path):
                super().__init__(bus, path)
                self._props = {
                    'UUID': dbus.String(SERVICE_UUID),
                    'Primary': dbus.Boolean(True),
                    'Characteristics': dbus.Array([dbus.ObjectPath(CHAR_PATH)], signature='o'),
                }

        class GattApp(dbus.service.Object):
            def __init__(self, bus, path, children):
                super().__init__(bus, path)
                self._children = children

            @dbus.service.method('org.freedesktop.DBus.ObjectManager',
                                 out_signature='a{oa{sa{sv}}}')
            def GetManagedObjects(self):
                out = {}
                for obj in self._children:
                    out[dbus.ObjectPath(obj._path)] = {obj.IFACE: dict(obj._props)}
                return out

        class Advertisement(dbus.service.Object):
            def __init__(self, bus, path, name):
                super().__init__(bus, path)
                self._props = {
                    ADV_IFACE: {
                        'Type': dbus.String('peripheral'),
                        'Discoverable': dbus.Boolean(True),
                        'LocalName': dbus.String(name),
                        'ServiceUUIDs': dbus.Array([dbus.String(SERVICE_UUID)], signature='s'),
                    }
                }

            @dbus.service.method(DBUS_PROP_IFACE, in_signature='s', out_signature='a{sv}')
            def GetAll(self, interface):
                return self._props.get(interface, {})

            @dbus.service.method(ADV_IFACE, in_signature='')
            def Release(self):
                pass

        try:
            bus = dbus.SystemBus()
            obj_mgr = dbus.Interface(bus.get_object('org.bluez', '/'),
                                     'org.freedesktop.DBus.ObjectManager')
            adapter_path = None
            for path, ifaces in obj_mgr.GetManagedObjects().items():
                if 'org.bluez.Adapter1' in ifaces:
                    adapter_path = path
                    break
            if not adapter_path:
                raise RuntimeError('未找到蓝牙适配器（hciconfig 检查）')

            try:
                dbus.service.BusName(BUS_NAME, bus)
            except Exception:
                # 系统总线默认禁止非 root 占用名字；BlueZ 用调用方唯一名即可
                pass
            # dbus.SystemBus() 是进程内共享连接；若上次 worker 异常/停止时残留了
            # 同名 object path，先清掉，避免再次注册时报 already a handler。
            self._objs = []
            for stale in (ADV_PATH, CCCD_PATH, CHAR_PATH, SERVICE_PATH, APP_PATH):
                try:
                    bus._unregister_object_path(stale)
                except Exception:
                    pass
            self._bus = bus
            self._adapter = adapter_path
            self._glib = GLib
            self._ctx = GLib.MainContext.default()

            service = GattService(bus, SERVICE_PATH)
            self._objs.append(service)
            char = GattChar(bus, CHAR_PATH)
            self._objs.append(char)
            app = GattApp(bus, APP_PATH, [service, char])
            self._objs.append(app)
            adv = Advertisement(bus, ADV_PATH, self.adv_name)
            self._objs.append(adv)
            self._owner = char

            adapter = bus.get_object('org.bluez', adapter_path)
            try:
                aprops = dbus.Interface(adapter, DBUS_PROP_IFACE)
                if not aprops.Get('org.bluez.Adapter1', 'Powered'):
                    aprops.Set('org.bluez.Adapter1', 'Powered', dbus.Boolean(True))
            except Exception as exc:
                self._log('[BLE] 适配器上电检查: %s' % exc)

            gatt_mgr = dbus.Interface(adapter, 'org.bluez.GattManager1')
            adv_mgr = dbus.Interface(adapter, 'org.bluez.LEAdvertisingManager1')
            self._call_async(gatt_mgr.RegisterApplication, dbus.ObjectPath(APP_PATH), {})
            self._gatt_registered = True
            try:
                self._call_async(adv_mgr.RegisterAdvertisement, dbus.ObjectPath(ADV_PATH), {})
                self._adv_registered = True
            except Exception as exc:
                self._log('[BLE] 广告注册失败: %s' % exc)

            self._started = True
            self._start_link_watch()
            core.set_ble_alias(self.adv_name)
            self._log('[BLE] GATT 已启动 name=%s adapter=%s' % (self.adv_name, adapter_path))
            return True
        except Exception as exc:
            self._error = str(exc)
            self._log('[BLE] 启动失败: %s' % exc)
            self._cleanup_dbus()
            return False

    def _start_link_watch(self):
        """监听 BlueZ Device1.Connected 变化，并定时兜底检查是否还有设备连接。"""
        bus = self._bus
        if bus is None:
            return
        try:
            self._matches = [
                bus.add_signal_receiver(
                    self._on_bluez_props,
                    signal_name='PropertiesChanged',
                    dbus_interface=DBUS_PROP_IFACE,
                    path_keyword='path'),
            ]
        except Exception as exc:
            self._log('[BLE] 连接状态监听失败: %s' % exc)
        try:
            self._poll_src = self._glib.timeout_add(2000, self._poll_link_idle)
        except Exception:
            self._poll_src = None

    def _on_bluez_props(self, interface, changed, invalidated, path=None):
        if not path or not self._adapter:
            return
        if not str(path).startswith(self._adapter + '/dev_'):
            return
        if interface != 'org.bluez.Device1':
            return
        if 'Connected' in changed and not bool(changed['Connected']):
            self._mark_unlinked()

    def _poll_link_idle(self):
        if not self._started or self._bus is None:
            self._poll_src = None
            return False
        try:
            import dbus
            obj_mgr = dbus.Interface(
                self._bus.get_object('org.bluez', '/'),
                'org.freedesktop.DBus.ObjectManager')
            obj_mgr.GetManagedObjects(
                reply_handler=self._on_managed_objects,
                error_handler=lambda *a: None,
                timeout=2.0)
        except Exception:
            pass
        return True

    def _on_managed_objects(self, objects):
        if not self._started or not self._adapter:
            return
        prefix = self._adapter + '/dev_'
        any_connected = False
        try:
            for path, ifaces in objects.items():
                if not str(path).startswith(prefix):
                    continue
                dev = ifaces.get('org.bluez.Device1')
                if dev is not None and bool(dev.get('Connected')):
                    any_connected = True
                    break
        except Exception:
            return
        if not any_connected:
            self._mark_unlinked()

    def _mark_unlinked(self):
        self._notifying = False
        try:
            self.core.enqueue_ble_link(False)
        except Exception:
            pass

    def _stop_link_watch(self):
        for match in self._matches:
            try:
                match.remove()
            except Exception:
                pass
        self._matches = []
        if self._poll_src is not None:
            try:
                self._glib.source_remove(self._poll_src)
            except Exception:
                pass
            self._poll_src = None

    def _cleanup_dbus(self):
        self._stop_link_watch()
        bus = self._bus
        if bus is not None:
            import dbus
            if self._adv_registered:
                try:
                    adapter = bus.get_object('org.bluez', self._adapter)
                    adv_mgr = dbus.Interface(adapter, 'org.bluez.LEAdvertisingManager1')
                    adv_mgr.UnregisterAdvertisement(
                        dbus.ObjectPath(ADV_PATH),
                        reply_handler=lambda *a: None,
                        error_handler=lambda *a: None,
                        timeout=1.0)
                except Exception:
                    pass
            if self._gatt_registered:
                try:
                    adapter = bus.get_object('org.bluez', self._adapter)
                    gatt_mgr = dbus.Interface(adapter, 'org.bluez.GattManager1')
                    gatt_mgr.UnregisterApplication(
                        dbus.ObjectPath(APP_PATH),
                        reply_handler=lambda *a: None,
                        error_handler=lambda *a: None,
                        timeout=1.0)
                except Exception:
                    pass
            try:
                bus.flush()
            except Exception:
                pass
            for obj in reversed(self._objs):
                try:
                    obj.remove_from_connection()
                except Exception:
                    pass
            for path in (ADV_PATH, CCCD_PATH, CHAR_PATH, SERVICE_PATH, APP_PATH):
                try:
                    bus._unregister_object_path(path)
                except Exception:
                    pass
        self._objs = []
        self._gatt_registered = False
        self._adv_registered = False
        self._bus = None
        self._adapter = None

    def stop(self):
        self._cleanup_dbus()
        self._started = False
        self._notifying = False
        self._owner = None
        self._ctx = None
        self._glib = None
        try:
            self.core.set_ble_linked(False)
        except Exception:
            pass
