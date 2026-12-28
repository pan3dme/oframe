"""PI 手动配网。子进程只从 stdin 接收一次请求，独立完成试连或恢复。

不读取已存网络的密钥，不把新密码放入命令行、日志或 demo001 配置。
"""
import ipaddress
import json
import os
import subprocess
import sys
import time
import uuid

NM = 'org.freedesktop.NetworkManager'
ROOT = '/org/freedesktop/NetworkManager'
PROPS = 'org.freedesktop.DBus.Properties'
DEVICE = NM + '.Device'
WIRELESS = DEVICE + '.Wireless'
ACTIVE = NM + '.Connection.Active'
SETTINGS = NM + '.Settings'
PROFILE = SETTINGS + '.Connection'
WIFI = '802-11-wireless'
SECURITY = WIFI + '-security'
IFACE = 'wlan0'


def wifi_rssi():
    """只采样本机对时当下的 wlan0 信号。无连接或无有效 dBm 时与 ESP32 一样返回 0。"""
    try:
        with open('/sys/class/net/%s/carrier' % IFACE, encoding='ascii') as carrier:
            if carrier.read().strip() != '1':
                return 0
        with open('/proc/net/wireless', encoding='ascii') as stats:
            for line in stats:
                iface, _, values = line.partition(':')
                if iface.strip() == IFACE:
                    # status, link, level, noise... 数字后面的点是内核更新标志。
                    level = int(values.split()[2].rstrip('.'))
                    return level if -127 <= level < 0 else 0
    except (OSError, ValueError, IndexError):
        pass
    return 0


class WifiError(Exception):
    pass


def validation_error(ssid, password):
    if not isinstance(ssid, str) or not ssid.strip() or '|' in ssid or not ssid.isprintable():
        return 'bad-ssid'
    if len(ssid.encode('utf-8', 'replace')) > 32:
        return 'bad-ssid'
    if not isinstance(password, str) or any(c in password for c in '\0\r\n'):
        return 'bad-pass'
    if password and (len(password) < 8 or len(password.encode('utf-8', 'replace')) > 63):
        return 'bad-pass'
    return ''


class Network:
    def __init__(self):
        import dbus
        self.dbus = dbus
        self.bus = dbus.SystemBus(private=True)
        self.manager = self.interface(ROOT, NM)
        self.dev = self.manager.GetDeviceByIpIface(IFACE, timeout=4)
        self.settings = self.interface(ROOT + '/Settings', SETTINGS)

    def interface(self, path, iface):
        return self.dbus.Interface(self.bus.get_object(NM, path, introspect=False), iface)

    def get(self, path, iface, key):
        return self.interface(path, PROPS).Get(iface, key, timeout=4)

    def paired(self, peer):
        if not peer or not peer.startswith('/org/bluez/'):
            return False
        obj = self.bus.get_object('org.bluez', peer, introspect=False)
        props = self.dbus.Interface(obj, PROPS)
        return all(props.Get('org.bluez.Device1', key, timeout=3) for key in ('Paired', 'Connected'))

    def current(self):
        path = self.get(self.dev, DEVICE, 'ActiveConnection')
        if path == '/':
            return '/', '', '', ''
        profile = self.get(path, ACTIVE, 'Connection')
        ap = self.get(self.dev, WIRELESS, 'ActiveAccessPoint')
        if ap == '/' or self.get(self.dev, DEVICE, 'State') != 100:
            return profile, '', '', ''
        name = bytes(self.get(ap, NM + '.AccessPoint', 'Ssid')).decode('utf-8', 'replace')
        cfg = self.get(self.dev, DEVICE, 'Ip4Config')
        if cfg == '/':
            return profile, name, '', ''
        addresses = self.get(cfg, NM + '.IP4Config', 'AddressData')
        gateway = str(self.get(cfg, NM + '.IP4Config', 'Gateway'))
        for info in addresses:
            ip = ipaddress.IPv4Address(info['address'])
            if not ip.is_link_local and not ip.is_unspecified:
                return profile, name, str(ip), gateway
        return profile, name, '', gateway

    def restore(self, previous, old_name):
        # 试连失败的一瞬间 ActiveConnection 可能已被移除，直接按原配置对象重连。
        try:
            active, name, ip, gateway = self.current()
            if active == previous and name == old_name and ip and gateway:
                return
        except Exception:
            pass
        self.activate(previous)
        self.wait(previous, old_name, 30)

    def preflight(self, ssid, password):
        perms = self.manager.GetPermissions(timeout=4)
        for key in ('network-control', 'settings.modify.system'):
            if perms.get(NM + '.' + key) != 'yes':
                raise WifiError('PI 无配网权限')
        radio = self.interface(self.dev, WIRELESS)
        try:
            radio.RequestScan(self.dbus.Dictionary({}, signature='sv'), timeout=4)
        except self.dbus.DBusException:
            pass  # 正在扫描或被限频时仍检查已有结果。
        for _ in range(10):
            for ap in radio.GetAllAccessPoints(timeout=4):
                try:
                    props = self.interface(ap, PROPS).GetAll(NM + '.AccessPoint', timeout=3)
                except self.dbus.DBusException:
                    continue
                if bytes(props['Ssid']) != ssid.encode('utf-8'):
                    continue
                flags = int(props['WpaFlags']) | int(props['RsnFlags'])
                if password and flags & 0x100:
                    return 'wpa-psk'
                if password and flags & 0x400:
                    return 'sae'
                if not password and not (int(props['Flags']) & 1 or flags):
                    return ''
                raise WifiError('请核对密码及 WiFi 加密方式')
            time.sleep(0.6)
        raise WifiError('no-ap')

    def create(self, ssid, password, security):
        d = self.dbus
        self.config = d.Dictionary({
            'connection': {'id': 'CENTEN ' + ssid, 'uuid': str(uuid.uuid4()),
                           'type': WIFI, 'interface-name': IFACE, 'autoconnect': d.Boolean(False)},
            WIFI: {'ssid': d.ByteArray(ssid.encode('utf-8')), 'mode':'infrastructure'},
            'ipv4': {'method':'auto', 'may-fail':d.Boolean(False)},
            'ipv6': {'method':'auto', 'may-fail':d.Boolean(True)},
        }, signature='sa{sv}')
        if security:
            self.config[SECURITY] = {'key-mgmt':security, 'psk':password}
        return self.settings.AddConnectionUnsaved(self.config, timeout=8)

    def activate(self, profile):
        return self.manager.ActivateConnection(self.dbus.ObjectPath(profile), self.dev,
                                               self.dbus.ObjectPath('/'), timeout=8)

    def wait(self, profile, ssid, seconds):
        deadline = time.monotonic() + seconds
        stable = 0
        while time.monotonic() < deadline:
            time.sleep(0.6)
            state, reason = self.get(self.dev, DEVICE, 'StateReason')
            if state == 120:
                raise WifiError('auth' if reason in (7,8,9,10,11) else 'timeout')
            if state == 100:
                active, actual, ip, gateway = self.current()
                if active == profile and ssid == actual and ip and gateway:
                    stable += 1
                    if stable >= 3:
                        return ip
                    continue
            stable = 0
        raise WifiError('timeout')

    def save(self, profile):
        self.config['connection'].update({
            'autoconnect':self.dbus.Boolean(True), 'autoconnect-priority':self.dbus.Int32(10)})
        self.interface(profile, PROFILE).Update(self.config, timeout=8)
        if self.get(profile, PROFILE, 'Unsaved'):
            raise WifiError('保存失败')

    def discard(self, profile):
        self.interface(profile, PROFILE).Delete(timeout=5)


def provision(net, req):
    ssid, password = req['ssid'], req['pass']
    bad = validation_error(ssid, password)
    if bad:
        raise WifiError(bad)
    if not net.paired(req.get('peer')):
        raise WifiError('请先配对蓝牙')
    security = net.preflight(ssid, password)
    previous, old_name, old_ip, old_gateway = net.current()
    if previous != '/' and not (old_name and old_ip and old_gateway):
        raise WifiError('原网络状态不稳定，请稍后重试')
    if not net.paired(req.get('peer')):
        raise WifiError('蓝牙已断开')
    trial = net.create(ssid, password, security)
    try:
        net.activate(trial)
        ip = net.wait(trial, ssid, 30)
        net.save(trial)
        return 'connected', ssid, ip
    except Exception as exc:
        reason = str(exc) if isinstance(exc, WifiError) else '配网失败'
        try:
            net.discard(trial)
        except Exception:
            reason = '临时连接清理失败'
        if previous != '/':
            try:
                net.restore(previous, old_name)
                reason = {'auth':'认证失败', 'timeout':'连接超时'}.get(reason,reason) + '，已恢复原网络'
            except Exception:
                reason = '未能确认原网络恢复，请检查 PI'
        return 'failed', ssid, reason


def run(req):
    try:
        net = Network()
        if req.get('cmd') == 'wifistatus':
            _, ssid, ip, _ = net.current()
            return ('connected' if ip else 'idle'), ssid, ip or 'no-ssid'
        if req.get('cmd') == 'wifi' and not req.get('auto'):
            import fcntl
            # 旧进程在恢复期间若应用重启，不能同时开启另一次切换。
            with open(__file__, 'rb') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise WifiError('正在配网，请稍后重试')
                return provision(net, req)
        return 'failed', '', '无效请求'
    except WifiError as exc:
        return 'failed', '', str(exc)
    except Exception:
        return 'failed', '', '网络管理服务不可用'


def request(req):
    # 独立进程可在界面退出或中继重启后继续恢复。私密数据仅经匿名管道传递。
    proc = subprocess.run([sys.executable, '-B', os.path.abspath(__file__)],
                          input=json.dumps(req).encode(), stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, start_new_session=True, check=True)
    return json.loads(proc.stdout)


if __name__ == '__main__':
    sys.path.append('/usr/lib/python3/dist-packages')
    print(json.dumps(run(json.load(sys.stdin))))
