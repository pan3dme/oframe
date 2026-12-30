# -*- coding: utf-8 -*-
"""Pi 蓝牙 GATT 服务端：复刻 ESP32 CENTEN 的 BLE 特征值协议。

与小程序 utils/ble-manager.js 对接：
  Service    UUID 0000ffe0-0000-1000-8000-00805f9b34fb
  Character  UUID 0000ffe1-0000-1000-8000-00805f9b34fb (READ/WRITE/NOTIFY + CCCD 2902)
  广播名     <中继名>（433）或 <中继名>（915），与 ESP32 完全一致

依赖 BlueZ D-Bus（Raspberry Pi OS 自带 python3-dbus + python3-gi + bluez）。
Qt 主线程分派 GLib/BlueZ 回调，LoRa 工作线程执行指令。订阅和物理连接分别跟踪。
无蓝牙/无 BlueZ 时优雅降级为仅日志，不影响 LoRa 中继运行。
"""

import os
import sys
import time
import threading
from collections import deque
from concurrent.futures import Future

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
        self._adv_manager = None
        self._adv_pending = None
        self._adv_retry_at = 0
        self._adv_path = None
        self._started = False
        self._matches = []
        self._poll_src = None
        self._link_state = None
        self._notifying = False
        self._error = ''
        self._glib = None
        self._ctx = None
        self._pumping = False
        self._stopping = threading.Event()
        self._thread = None
        self._pulse = 0
        self.completed_sessions = deque(maxlen=32)
        self.events = deque(maxlen=32)
        self._peer = None
        self._generation = 0
        self._refresh_seq = 0
        self._connected_at = None
        self._last_session = ''
        self._rx_count = 0
        self._tx_count = 0
        self._subscribed = False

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
        return self.core.name + ('（433）' if self.core.freq_hz < 600000000 else '（915）')

    @property
    def available(self):
        return not self._error

    @property
    def connected(self):
        return bool(self.core.ble_linked)

    @property
    def error(self):
        return self._error

    @property
    def session_status(self):
        if self._link_state:
            if not self._notifying:
                return '已连接，等待通知订阅'
            return '已订阅 · 收 %d 发 %d' % (self._rx_count, self._tx_count)
        return self._last_session or '等待小程序连接'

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
        """仅由 Qt 主线程分派 D-Bus，注册线程等待结果，LoRa 可继续收发。"""
        state = {'done': False, 'err': None}

        def on_ok(*_a):
            state['done'] = True

        def on_err(exc):
            state['err'] = exc
            state['done'] = True

        fn(*args, reply_handler=on_ok, error_handler=on_err, timeout=timeout)
        deadline = time.monotonic() + timeout + 0.5
        while not state['done'] and time.monotonic() < deadline:
            if self._stopping.wait(0.01):
                raise RuntimeError('中继正在停止')
        if state['err'] is not None:
            raise state['err']
        if not state['done']:
            raise RuntimeError('D-Bus 调用超时')

    def notify_text(self, text):
        """仅允许一个待分派通知。False 表示未交给 BlueZ，工作线程保留原队列头。"""
        generation = self._generation
        if not self._started or not self._notifying or not self._owner or not self._glib:
            return False
        submitted = Future()
        try:
            self._glib.idle_add(self._send_notify_idle, generation, text, submitted)
        except Exception as exc:
            self._log('[BLE] 通知排队失败: %s' % exc)
            return False
        return submitted

    def _send_notify_idle(self, generation, text, submitted):
        if not submitted.set_running_or_notify_cancel():
            return False
        ok = False
        if self._started and self._notifying and self._owner and generation == self._generation:
            try:
                self._owner.send_notify(text.rstrip('\r\n'))
                self._tx_count += 1
                ok = True  # 只表示本地 D-Bus 提交成功，BLE Notify 不带手机回执。
                if text.startswith('{"cmd":"rlist"'):
                    self._log('[BLE] rlist 已提交 BlueZ，%d 字节' % len(text.encode('utf-8')))
                elif text.startswith('[RELAY] '):
                    self._log('[BLE] RELAY 已提交 BlueZ，%d 字节' % len(text.encode('utf-8')))
            except Exception as exc:
                self._log('[BLE] notify 失败: %s' % exc)
        submitted.set_result(ok)
        return False

    def _set_notify(self, enabled):
        if enabled == self._notifying:
            return
        self._generation += 1
        self._notifying = enabled
        if enabled:
            self._subscribed = True
        self._log('[BLE] notify %s' % ('on' if enabled else 'off'))

    def _written(self, data, peer):
        if self._peer and self._peer != peer:
            # 已缓存地址的另一部手机仍可能发起写入，不允许它接管活动会话。
            self._log('[BLE] 当前中继已占用，拒绝另一台手机写入')
            return False
        self._peer = peer or self._peer
        self._refresh_seq += 1
        self._sync_link(True)
        self._rx_count += 1
        self.core.enqueue_ble_rx(data)
        return True

    def _start_notify(self):
        self._refresh_seq += 1
        self._set_notify(True)
        self._sync_link(True)

    def _stop_notify(self):
        # BlueZ 的 StopNotify 表示最后一个订阅已结束。iOS 可保留系统层
        # 连接，先结束小程序会话，避免下一次订阅时发出上一轮积压的回复。
        self._set_notify(False)
        self._sync_link(False)

    def _update_advertising(self):
        """只切换本应用的广播，保留 FFE0/FFE1 和已建立的连接。"""
        mgr = self._adv_manager
        if (not self._started or self._stopping.is_set() or mgr is None
                or self._adv_pending is not None or time.monotonic() < self._adv_retry_at):
            return
        enable = not self._link_state
        if enable == self._adv_registered:
            return
        self._adv_pending = enable

        def done(error=None):
            if mgr is not self._adv_manager or self._adv_pending != enable:
                return
            self._adv_pending = None
            if error is not None:
                code = getattr(error, 'get_dbus_name', lambda: '')()
                expected = 'AlreadyExists' if enable else 'DoesNotExist'
                if code != 'org.bluez.Error.' + expected:
                    self._adv_retry_at = time.monotonic() + 2
                    self._log('[BLE] 广播切换失败，将重试 %s' % error)
                    return
            self._adv_registered = enable
            self._log('[BLE] 已恢复广播 ' + self.adv_name if enable else '[BLE] 会话中，已暂停广播')
            # 异步操作期间手机可能已断开或已重连。
            self._update_advertising()

        try:
            options = dict(reply_handler=done, error_handler=done, timeout=3.0)
            if enable:
                mgr.RegisterAdvertisement(self._adv_path, {}, **options)
            else:
                mgr.UnregisterAdvertisement(self._adv_path, **options)
        except Exception as exc:
            done(exc)

    def supervise(self):
        self._thread = threading.Thread(target=self._serve, daemon=True, name='relay-ble')
        self._thread.start()

    def _serve(self):
        delay = 5
        recovering = False
        while not self._stopping.is_set():
            try:
                if self.start():
                    if recovering:
                        self.events.append('ble_recovered')
                    since = time.monotonic()
                    while not self._stopping.wait(1):
                        if self.needs_repair(time.monotonic()):
                            break
                        if time.monotonic() - since >= 60:
                            delay = 5
            except Exception as exc:
                self._error = str(exc)
                self._log('[BLE] 服务异常 %s' % exc)
            finally:
                self._disconnect()
            if self._stopping.is_set():
                return
            self.events.append('ble_fault')
            recovering = True
            self._log('[BLE] %d 秒后重新注册' % delay)
            self._stopping.wait(delay)
            delay = min(300, 2 * delay)

    def needs_repair(self, now):
        if now - self._pulse > 15:
            self._error = '蓝牙事件循环无响应'
        return bool(self._error)

    def _owner_changed(self, name, previous, current):
        if name == 'org.bluez' and previous and previous != current and self._started:
            self._error = 'BlueZ 服务发生变化'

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

        class RelayBusy(dbus.DBusException):
            _dbus_error_name = 'org.bluez.Error.NotPermitted'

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
                if owner._peer and str(options.get('device', '')) != owner._peer:
                    raise RelayBusy('Relay in use')
                return self.value

            @dbus.service.method(GATT_CHR_IFACE, in_signature='aya{sv}')
            def WriteValue(self, value, options):
                if not owner._written(bytes(value), str(options.get('device', ''))):
                    raise RelayBusy('Relay in use')

            @dbus.service.method(GATT_CHR_IFACE, in_signature='')
            def StartNotify(self):
                owner._start_notify()

            @dbus.service.method(GATT_CHR_IFACE, in_signature='')
            def StopNotify(self):
                owner._stop_notify()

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
                if owner._started and self in owner._objs and owner._adv_pending is None:
                    owner._adv_registered = False
                    owner._update_advertising()

        try:
            bus = dbus.SystemBus(private=True)
            self._bus = bus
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
            # 每次注册独立连接，关闭后旧对象与 BlueZ 注册一并失效。
            self._objs = []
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
                raise RuntimeError('广告注册失败: %s' % exc) from exc

            self._started = True
            self._adv_manager = adv_mgr
            self._adv_path = dbus.ObjectPath(ADV_PATH)
            self._adv_retry_at = 0
            self._pulse = time.monotonic()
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
                    self._owner_changed, bus_name='org.freedesktop.DBus',
                    signal_name='NameOwnerChanged', dbus_interface='org.freedesktop.DBus',
                    arg0='org.bluez'),
                bus.add_signal_receiver(
                    self._on_bluez_props,
                    bus_name='org.bluez',
                    signal_name='PropertiesChanged',
                    dbus_interface=DBUS_PROP_IFACE,
                    path_keyword='path'),
            ]
        except Exception as exc:
            self._log('[BLE] 连接状态监听失败: %s' % exc)
        try:
            self._poll_src = self._glib.timeout_add(1500, self._poll_link_idle)
        except Exception:
            self._poll_src = None

    def _on_bluez_props(self, interface, changed, invalidated, path=None):
        if not path or not self._adapter:
            return
        if not str(path).startswith(self._adapter + '/dev_'):
            return
        if interface != 'org.bluez.Device1':
            return
        if self._peer and str(path) == self._peer and 'Connected' in changed and not changed['Connected']:
            self._sync_link(False)

    def _poll_link_idle(self):
        if not self._started or self._bus is None:
            self._poll_src = None
            return False
        self._pulse = time.monotonic()
        # 某些手机只完成写入或只打开通知便退出，不能永久占住广播。
        if (self._link_state and self._connected_at is not None
                and (not self._peer or not self._notifying)
                and self._pulse - self._connected_at > 15):
            self._log('[BLE] 小程序未完成握手，恢复可发现状态')
            self._sync_link(False, keep_notify=self._notifying)
        self._update_advertising()
        self._request_link_refresh()
        return True

    def _request_link_refresh(self):
        if not self._started or self._bus is None or not self._peer:
            return
        try:
            import dbus
            self._refresh_seq += 1
            seq = self._refresh_seq
            obj_mgr = dbus.Interface(
                self._bus.get_object('org.bluez', '/'),
                'org.freedesktop.DBus.ObjectManager')
            obj_mgr.GetManagedObjects(
                reply_handler=lambda objects: self._on_managed_objects(objects, seq),
                error_handler=lambda *a: None,
                timeout=2.0)
        except Exception:
            pass

    def _on_managed_objects(self, objects, seq):
        if not self._started or not self._peer or seq != self._refresh_seq:
            return
        dev = objects.get(self._peer, {}).get('org.bluez.Device1', {})
        if not dev.get('Connected'):
            self._sync_link(False)

    def _sync_link(self, connected, keep_notify=False):
        connected = bool(connected)
        if connected == self._link_state:
            return
        self._link_state = connected
        self._refresh_seq += 1
        if connected:
            self._connected_at = time.monotonic()
            self._subscribed = self._notifying
            self._rx_count = self._tx_count = 0
        else:
            self._peer = None
            # 让已排入 GLib 的旧回调失效，即使切换时订阅一直开着。
            self._generation += 1
            if not keep_notify:
                self._set_notify(False)
            if self._connected_at is not None:
                elapsed = time.monotonic() - self._connected_at
                self.completed_sessions.append(round(elapsed, 1))
                self._last_session = '已断开 · 上次 %.1f 秒 · %s' % (
                    elapsed, '已订阅' if self._subscribed else '未订阅')
                self._log('[BLE] 会话持续 %.1f 秒 · 订阅=%d 收=%d 发=%d' % (
                    elapsed, self._subscribed, self._rx_count, self._tx_count))
            self._connected_at = None
        try:
            self.core.enqueue_ble_link(connected)
        except Exception:
            pass
        self._update_advertising()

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
        self._adv_manager = None
        self._adv_pending = None
        self._adv_path = None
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
            try:
                bus.close()
            except Exception:
                pass
        self._objs = []
        self._gatt_registered = False
        self._adv_registered = False
        self._bus = None
        self._adapter = None

    def stop(self):
        self._stopping.set()
        if self._thread:
            self._thread.join(1.5)
        else:
            self._disconnect()

    def _disconnect(self):
        self._started = False
        if self._link_state:
            self._sync_link(False)
        self._set_notify(False)
        self._peer = None
        self._link_state = None
        self._refresh_seq += 1
        self._cleanup_dbus()
        self._owner = None
        self._ctx = None
        self._glib = None
