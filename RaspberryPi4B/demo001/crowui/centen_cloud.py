# -*- coding: utf-8 -*-
"""Pi 中继云端通道：阿里云 IoT MQTT 上下行（不再走 DTU / HTTP 上报）。

- 上行：publish 到 /sys/<pk>/<dn>/thing/event/property/post，
        负载格式与 ESP32 AliyunIoTSDK 完全一致：
        {"id":"123","version":"1.0","method":"thing.event.property.post","params":{...}}
        params = {"lorainfo":"<帧>|","upDateDevice":"<中继名>","tm":epoch,"rssi":..,"snr":..}
        失败/离线时落入本地持久化队列 res/local_cache/centen_aliyun_queue.json，连上后自动补发。
- 下行：订阅 /sys/<pk>/<dn>/thing/service/property/set，支持标准 params 包装与原始 JSON 命令。
- 默认三元组来自常量 DEFAULT_ALIYUN_TRIPLE；小程序通过 BLE 下发 {"cmd":"aliyun",...}
  可覆盖并热重启 MQTT。
- 不依赖 paho-mqtt：内置最小 MQTT 3.1.1 客户端（CONNECT/SUBSCRIBE/PUBLISH/PING），
  签名算法与 ESP32 AliyunIoTSDK 一致（hmacsha256 + timestamp）。
"""

import collections
import hashlib
import hmac
import http.server
import json
import os
import select
import socket
import threading
import time

QUEUE_PATH = os.path.join(os.path.dirname(__file__), '..', 'res', 'local_cache',
                          'centen_upload_queue.json')
ALIYUN_QUEUE_PATH = os.path.join(os.path.dirname(__file__), '..', 'res', 'local_cache',
                                 'centen_aliyun_queue.json')
ALIYUN_QUEUE_MAX = 200

DEFAULT_ALIYUN_TRIPLE = {
    'pk': 'iq66cDleQPs',
    'dn': 'esp32_113',
    'ds': 'ac7e87e48d58f6f3c0f3a3351121c086',
    'region': 'cn-shanghai',
}


# ---------------------------------------------------------------------------
# 最小 MQTT 3.1.1 客户端（QoS0 publish / QoS0 subscribe / QoS1 入站兼容）
# ---------------------------------------------------------------------------
def _mqtt_remaining_length(n):
    out = bytearray()
    while True:
        b = n % 128
        n //= 128
        if n > 0:
            b |= 0x80
        out.append(b)
        if n == 0:
            return bytes(out)


def _mqtt_str(text):
    data = text.encode('utf-8') if isinstance(text, str) else bytes(text)
    return len(data).to_bytes(2, 'big') + data


class MqttConnection:
    """阻塞式最小 MQTT 连接：所有收发都在调用线程串行进行。"""

    def __init__(self, host, port=1883, timeout=5.0):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        self._rx = bytearray()
        self._next_pid = 1

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass

    def _send_packet(self, header, body):
        self.sock.sendall(bytes([header]) + _mqtt_remaining_length(len(body)) + body)

    def _recv_exact(self, n, deadline):
        while len(self._rx) < n:
            remain = deadline - time.monotonic()
            if remain <= 0:
                return None
            r, _, _ = select.select([self.sock], [], [], min(remain, 0.2))
            if not r:
                continue
            try:
                chunk = self.sock.recv(4096)
            except socket.timeout:
                continue
            if not chunk:
                raise ConnectionError('MQTT socket closed')
            self._rx.extend(chunk)
        data = bytes(self._rx[:n])
        del self._rx[:n]
        return data

    def read_packet(self, timeout=0.2):
        """读取一个完整 MQTT 包；超时返回 None。返回 (header, body)。"""
        deadline = time.monotonic() + timeout
        first = self._recv_exact(1, deadline)
        if not first:
            return None
        header = first[0]
        # 变长剩余长度
        multiplier = 1
        length = 0
        while True:
            b = self._recv_exact(1, deadline)
            if b is None:
                return None
            val = b[0]
            length += (val & 0x7F) * multiplier
            if not (val & 0x80):
                break
            multiplier *= 128
            if multiplier > 128 * 128 * 128:
                raise ProtocolError('bad remaining length')
        body = b''
        if length:
            body = self._recv_exact(length, deadline)
            if body is None:
                raise ConnectionError('MQTT packet truncated')
        return header, body

    def connect(self, client_id, username, password, keepalive=60):
        flags = 0x02 | 0x80 | 0x40  # clean session + username + password
        vh = _mqtt_str('MQTT') + bytes([4, flags]) + keepalive.to_bytes(2, 'big')
        payload = _mqtt_str(client_id) + _mqtt_str(username) + _mqtt_str(password)
        self._send_packet(0x10, vh + payload)
        deadline = time.monotonic() + 8.0
        while True:
            pkt = self.read_packet(timeout=max(0.1, deadline - time.monotonic()))
            if pkt is None:
                raise TimeoutError('CONNACK timeout')
            header, body = pkt
            if header >> 4 == 2 and len(body) >= 2:
                rc = body[1]
                if rc != 0:
                    raise ConnectionError('CONNACK rc=%d' % rc)
                return

    def subscribe(self, topic, qos=0):
        pid = self._next_pid
        self._next_pid = (self._next_pid % 0xFFFF) + 1
        body = pid.to_bytes(2, 'big') + _mqtt_str(topic) + bytes([qos])
        self._send_packet(0x82, body)
        deadline = time.monotonic() + 5.0
        while True:
            pkt = self.read_packet(timeout=max(0.1, deadline - time.monotonic()))
            if pkt is None:
                raise TimeoutError('SUBACK timeout')
            header, data = pkt
            if header >> 4 == 9 and len(data) >= 3:
                return data[2] != 0x80
            # 忽略其它包

    def publish(self, topic, payload):
        data = payload.encode('utf-8') if isinstance(payload, str) else bytes(payload)
        body = _mqtt_str(topic) + data
        self._send_packet(0x30, body)

    def puback(self, packet_id):
        self._send_packet(0x40, int(packet_id).to_bytes(2, 'big'))

    def pingreq(self):
        self._send_packet(0xC0, b'')


class ProtocolError(Exception):
    pass


def parse_publish(header, body):
    """解析 PUBLISH 包，返回 (topic, payload_bytes, qos, packet_id)。"""
    qos = (header >> 1) & 0x03
    tlen = int.from_bytes(body[0:2], 'big')
    topic = body[2:2 + tlen].decode('utf-8', errors='replace')
    pos = 2 + tlen
    pid = None
    if qos > 0:
        pid = int.from_bytes(body[pos:pos + 2], 'big')
        pos += 2
    return topic, bytes(body[pos:]), qos, pid


def aliyun_sign(dn, pk, ds, timestamp):
    content = 'clientId%sdeviceName%sproductKey%stimestamp%s' % (dn, dn, pk, timestamp)
    digest = hmac.new(ds.encode('utf-8'), content.encode('utf-8'), hashlib.sha256).digest()
    return digest.hex().upper()


def aliyun_topics(pk, dn):
    base = '/sys/%s/%s' % (pk, dn)
    return {
        'post': base + '/thing/event/property/post',
        'set': base + '/thing/service/property/set',
        'post_reply': base + '/thing/event/property/post_reply',
    }


def downlink_payload_to_command(payload):
    """把阿里云 property/set 负载转成 CentenCore 可解析的指令 JSON 字符串。"""
    text = (payload or '').strip()
    if not text:
        return ''
    try:
        obj = json.loads(text)
    except (ValueError, TypeError):
        return text
    if not isinstance(obj, dict):
        return text
    params = obj.get('params')
    if isinstance(params, dict):
        cominfo = params.get('cominfo')
        if isinstance(cominfo, str) and cominfo.strip():
            return cominfo.strip()
        if 'cmd' in params:
            return json.dumps(params, ensure_ascii=False)
        # 兼容 property/set 里值是 JSON 字符串的包装
        for val in params.values():
            if isinstance(val, str) and val.strip().startswith('{'):
                return val.strip()
    elif isinstance(params, str) and params.strip().startswith('{'):
        return params.strip()
    return text


class CentenAliyunClient(threading.Thread):
    """阿里云 IoT 上下行：持久化上行队列 + 自动重连 + BLE 三元组热切换。"""

    def __init__(self, core, triple, log=None, queue_path=None):
        super().__init__(name='centen-aliyun', daemon=True)
        self.core = core
        self.triple = dict(triple or {})
        self.log_cb = log
        self.queue_path = queue_path or ALIYUN_QUEUE_PATH
        self._lock = threading.Lock()
        self._pending = self._load_queue()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._conn = None
        self._connected = False
        self._last_log = 0.0
        self._last_publish = 0.0
        self._last_ping = 0.0
        self._last_rx = 0.0

    def _log(self, text):
        try:
            if self.log_cb:
                self.log_cb(text)
            else:
                print(text, flush=True)
        except Exception:
            pass

    # ---- 队列持久化 ----
    def _load_queue(self):
        try:
            with open(self.queue_path, encoding='utf-8') as f:
                data = json.load(f)
            if isinstance(data, list):
                return [x for x in data if isinstance(x, dict) and 'lorainfo' in x]
        except (OSError, ValueError):
            pass
        return []

    def _save_queue_locked(self):
        try:
            os.makedirs(os.path.dirname(self.queue_path), exist_ok=True)
            tmp = self.queue_path + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(self._pending, f, ensure_ascii=False)
            os.replace(tmp, self.queue_path)
        except OSError:
            pass

    def pending_count(self):
        with self._lock:
            return len(self._pending)

    @property
    def connected(self):
        return self._connected

    def enqueue_uplink(self, text, rssi=0, snr=0, epoch=None, up_date_device=None):
        params = {
            'lorainfo': text,
            'upDateDevice': up_date_device or self.core.name,
            'tm': int(epoch if epoch is not None else self.core.now_sec()),
            'rssi': int(rssi or 0),
            'snr': int(snr or 0),
        }
        with self._lock:
            if len(self._pending) >= ALIYUN_QUEUE_MAX:
                del self._pending[:len(self._pending) - ALIYUN_QUEUE_MAX + 1]
            self._pending.append(params)
            self._save_queue_locked()
        self._wake.set()
        return True

    # ---- 连接 ----
    def _connect(self):
        pk = self.triple.get('pk', '')
        dn = self.triple.get('dn', '')
        ds = self.triple.get('ds', '')
        region = self.triple.get('region') or 'cn-shanghai'
        if not (pk and dn and ds):
            raise ValueError('missing triple')
        ts = str(int(time.time() * 1000))
        client_id = '%s|securemode=3,signmethod=hmacsha256,timestamp=%s|' % (dn, ts)
        username = '%s&%s' % (dn, pk)
        password = aliyun_sign(dn, pk, ds, ts)
        host = '%s.iot-as-mqtt.%s.aliyuncs.com' % (pk, region)
        conn = MqttConnection(host, 1883, timeout=6.0)
        try:
            conn.connect(client_id, username, password, keepalive=60)
            topics = aliyun_topics(pk, dn)
            conn.subscribe(topics['set'], qos=0)
            try:
                conn.subscribe(topics['post_reply'], qos=0)
            except Exception:
                pass
        except Exception:
            conn.close()
            raise
        self._conn = conn
        self._connected = True
        self.core.cloud_ready = True
        self._last_rx = time.monotonic()
        self._last_ping = time.monotonic()
        self._log('[ALIYUN] MQTT connected pk=%s dn=%s region=%s' % (pk, dn, region))

    def _drop(self, reason):
        if self._conn:
            self._conn.close()
            self._conn = None
        was = self._connected
        self._connected = False
        self.core.cloud_ready = False
        if was and reason:
            now = time.monotonic()
            if now - self._last_log > 5:
                self._last_log = now
                self._log('[ALIYUN] MQTT 断开: %s' % reason)

    def _publish_next(self):
        with self._lock:
            if not self._pending:
                return
            item = self._pending[0]
        body = json.dumps({
            'id': '123',
            'version': '1.0',
            'method': 'thing.event.property.post',
            'params': item,
        }, ensure_ascii=False, separators=(',', ':'))
        topics = aliyun_topics(self.triple['pk'], self.triple['dn'])
        self._conn.publish(topics['post'], body)
        with self._lock:
            if self._pending:
                self._pending.pop(0)
            self._save_queue_locked()
            remaining = len(self._pending)
        self._last_publish = time.monotonic()
        self._log('[ALIYUN TX] ok (pending=%d) lorainfo=%s' % (remaining, item.get('lorainfo', '')))

    def _handle_packet(self, header, body):
        ptype = header >> 4
        if ptype == 3:  # PUBLISH
            topic, payload, qos, pid = parse_publish(header, body)
            if qos == 1 and pid is not None:
                try:
                    self._conn.puback(pid)
                except Exception:
                    pass
            self._on_message(topic, payload.decode('utf-8', errors='replace'))
            return
        if ptype == 13:  # PINGRESP
            self._last_rx = time.monotonic()
        elif ptype == 9:  # SUBACK
            pass

    def _on_message(self, topic, payload):
        topics = aliyun_topics(self.triple.get('pk', ''), self.triple.get('dn', ''))
        if topic.endswith('post_reply'):
            try:
                obj = json.loads(payload)
            except (ValueError, TypeError):
                obj = {}
            code = obj.get('code') if isinstance(obj, dict) else None
            if code not in (None, 200, '200'):
                self._log('[ALIYUN ACK] %s' % payload[:200])
            return
        cmd = downlink_payload_to_command(payload)
        if not cmd:
            return
        self._log('[ALIYUN CMD] %s' % cmd[:240])
        try:
            self.core.enqueue_cloud_rx(cmd)
        except Exception as exc:
            self._log('[ALIYUN CMD] err: %s' % exc)

    def run(self):
        backoff = 2.0
        while not self._stop.is_set():
            # Only gate the relay MQTT session. Linux Wi-Fi, SSH and local BLE remain available.
            if not self.core.cloud_allowed:
                if self._connected:
                    self._drop('')
                self._stop.wait(0.5)
                continue
            if not self._connected:
                try:
                    self._connect()
                    backoff = 2.0
                except Exception as exc:
                    now = time.monotonic()
                    if now - self._last_log > 10:
                        self._last_log = now
                        self._log('[ALIYUN] MQTT 失败: %s' % str(exc)[:160])
                    if self._stop.wait(backoff):
                        break
                    backoff = min(backoff * 2, 30.0)
                    continue

            # 收包（短超时，兼顾发布/心跳）
            try:
                pkt = self._conn.read_packet(timeout=0.05)
                while pkt is not None:
                    self._handle_packet(*pkt)
                    self._last_rx = time.monotonic()
                    pkt = self._conn.read_packet(timeout=0.0)
            except Exception as exc:
                self._drop(str(exc)[:120])
                continue

            now = time.monotonic()
            try:
                if time.monotonic() - self._last_ping > 30:
                    self._conn.pingreq()
                    self._last_ping = now
                if self.pending_count() and now - self._last_publish >= 0.15:
                    self._publish_next()
            except Exception as exc:
                self._drop(str(exc)[:120])
                continue
            if not self._wake.is_set():
                self._wake.wait(0.05)
            self._wake.clear()

    def stop(self):
        self._stop.set()
        self._wake.set()
        try:
            if self._connected and self._conn:
                self._conn.close()
        except Exception:
            pass
        self.core.cloud_ready = False


class CentenUploadWorker(threading.Thread):
    """[遗留] HTTP 上报队列（Pi 已切换为阿里云 MQTT，不再启动）。"""

    def __init__(self, api, queue_path=QUEUE_PATH, log=None):
        super().__init__(name='centen-upload', daemon=True)
        self.api = api
        self.queue_path = queue_path
        self.log_cb = log
        self._stop = threading.Event()

    def pending_count(self):
        return 0

    def enqueue(self, item):
        return 0

    def stop(self):
        self._stop.set()

    def run(self):
        return


class CentenLocalHttpServer(threading.Thread):
    """本机 HTTP 控制口：POST JSON 指令体给 CentenCore（与 BLE 写入等价）。"""

    def __init__(self, core, host='127.0.0.1', port=8877, log=None):
        super().__init__(name='centen-http', daemon=True)
        self.core = core
        self.host = host
        self.port = port
        self.log_cb = log
        self._httpd = None

    def _log(self, text):
        try:
            if self.log_cb:
                self.log_cb(text)
            else:
                print(text, flush=True)
        except Exception:
            pass

    def run(self):
        core = self.core
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0') or 0)
                body = self.rfile.read(length).decode('utf-8', errors='replace')
                try:
                    core.enqueue_cloud_rx(body)
                    code, resp = 200, {'ok': True}
                except Exception as exc:
                    code, resp = 400, {'ok': False, 'error': str(exc)}
                data = json.dumps(resp, ensure_ascii=False).encode('utf-8')
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, fmt, *args):
                owner._log('[HTTP] ' + (fmt % args))

        try:
            self._httpd = http.server.ThreadingHTTPServer((self.host, self.port), Handler)
            self._log('[HTTP] 本地指令口 http://%s:%d' % (self.host, self.port))
            self._httpd.serve_forever()
        except Exception as exc:
            self._log('[HTTP] 启动失败: %s' % exc)

    def stop(self):
        if self._httpd:
            self._httpd.shutdown()
            self._httpd.server_close()
