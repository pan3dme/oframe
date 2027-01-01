# -*- coding: utf-8 -*-
"""ESP32 CENTEN 中继协议引擎的 Pi 移植（对标 arduino/esp32_centen_433/centen_core.cpp）。

Pi 无 4G DTU，DTU 上报改为 uplink_cb（云端 insertlog_cloud）；
LoRa 空口帧、明文广播、缓存回放/重组、R| 管理、对时、坐标还原、指令集、
上行白名单前缀 filt（8|name|filt|...）、蓝牙别名（含旧版低 8 位编码兼容）
与 BLE 通知队列语义与 ESP32 CENTEN V1.16 一致；
待发指令 16 槽、单条命令 32 字节、补报信息项 1..13 与 ESP32 对齐。

本模块不依赖 Qt / GPIO / 蓝牙库，便于离线单元测试。
"""

import collections
from concurrent.futures import Future
import datetime
import json
import random
import re
import threading

from . import centen_wifi
from . import lora_bin_codec as bin_codec
import time

RELAY_VERSION = 'V1.16'

MSG_TYPE_GPS = 1
MSG_TYPE_TIME = 2
MSG_TYPE_CONFIG = 6
MSG_TYPE_RELAY_CMD = 7
MSG_TYPE_READINFO = 8
MSG_TYPE_COM = 9
MSG_TYPE_UP_GPS = 5
MSG_TYPE_SYN_TIME = 4

CENTEN_LORA_TX_MAX = 36
CENTEN_LORA_RX_MAX = 96
CENTEN_FRAME_SIZE = 512
FWD_TEXT_MAX = 33
FIND_COLLECT_MS = 10000
RAW_MAX = CENTEN_LORA_TX_MAX - 4
FWD_REPEAT_LIMIT = 15000
FWD_SEEN_MS = 20000
CENTEN_PENDING_MAX = 16
CENTEN_REPLY_JOBS = 8
CENTEN_FWD_QUEUE = 8
CENTEN_CMD_DELAY_MS = 800
CENTEN_SYNCTIME_DELAY_MS = 2300
BOOT_GRACE_MS = 60000
DTU_BOOT_GRACE_MS = 3600000  # 开机/重启后 1 小时按工作状态运行（方便收指令/上报/对时）
LORA_SILENT_REPORT_MS = 600000
CENTEN_LOCAL_TIME_OFFSET_SEC = 8 * 3600

CACHE_REPLAY_TAG = '3'
RELAY_CHUNK_MAX = 28
RELAY_SLOTS = 8
RELAY_TIMEOUT_MS = 6000  # 仅按相邻新片的间隔超时，重复片不续期
RELAY_SEND_GAP_MS = 250
RELAY_TEXT_MAX = 120
RELAY_CODES = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'
FOUND_NAME_MAX = 16
TIME_DICT = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
FWD_DIGITS = TIME_DICT
FWD_MINUTE_EXTRA = 'EFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+'
INFO_LAST = 13
INFO_GAP_MS = 2000
INFO_DEADLINE_MS = 120000

DEFAULT_FREQ_HZ = 915000000
DEFAULT_POWER = 22
CACHE_LIMIT_MIN = 10
CACHE_LIMIT_MAX = 100
CACHE_LIMIT_DEF = 100
RX_CACHE_MAX = 100
MIN_VALID_EPOCH = 1577836800  # 2020-01-01

RST_REASON_DTU_CMD = 2
RST_REASON_PING = 3
RST_REASON_RELAY = 6


def u32(v):
    return int(v) & 0xFFFFFFFF


def s32(v):
    v = u32(v)
    return v - 0x100000000 if v >= 0x80000000 else v


def due(now, deadline):
    """CENTEN 32 位环绕时间比较：now >= deadline。"""
    return u32(now - deadline) < 0x80000000


def crc16_ccitt(data):
    crc = 0xFFFF
    for b in bytes(data):
        crc ^= (b << 8)
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if (crc & 0x8000) else ((crc << 1) & 0xFFFF)
    return crc & 0xFFFF


def encode_wire(text, cap=CENTEN_LORA_TX_MAX):
    """空口二进制帧（0xA0|TYPE + FLAGS + 载荷 + CRC16），与 ESP32 send_lora_now 一致。

    无法完整编码时拒发，不能给截断内容重新计算 CRC。
    """
    return bin_codec.encode_capped(text, cap) or b''


def _checked_body(payload):
    """按 ESP32 centen_on_lora_rx / lora_bin_decode 校验；返回 (内部文本 bytes, error)。"""
    payload = bytes(payload or b'')
    if len(payload) < 4 or len(payload) >= CENTEN_LORA_RX_MAX:
        return None, 'len'
    text, is_bin = bin_codec.decode(payload)
    if text is None:
        return None, is_bin
    return text.encode('utf-8', errors='surrogateescape'), None


def decode_wire(payload):
    body, err = _checked_body(payload)
    return (None, err) if err else (_decode_text(body), None)


def _decode_text(body):
    try:
        return body.decode('utf-8')
    except UnicodeDecodeError:
        return body.decode('gbk', errors='replace')


def parse_uint(s, min_v, max_v):
    if not isinstance(s, str) or not s:
        return None
    if not all('0' <= c <= '9' for c in s):
        return None
    v = int(s, 10)
    if v < min_v or v > max_v:
        return None
    return v


def ident_valid(s):
    if not isinstance(s, str) or not s:
        return False
    return all(('a' <= c <= 'z') or ('A' <= c <= 'Z') or ('0' <= c <= '9')
               or c in '-_' for c in s)


def device_name_valid(s):
    return ident_valid(s) and len(s) <= 15


def frame_field_valid(s, required):
    if not isinstance(s, str) or (required and not s):
        return False
    return all(0x20 <= ord(c) <= 0x7E and c != '|' for c in s)


UPLINK_FILTER_MAX = 7


def uplink_filter_valid(s):
    """上行设备名前缀白名单：空=全部，最多 7 个 ASCII 标识符字符。"""
    if not isinstance(s, str):
        return False
    if not s:
        return True
    return len(s) <= UPLINK_FILTER_MAX and ident_valid(s)


def uplink_filter_accept(frame, filt):
    """对标 ESP32 uplink_filter_accept：大小写不敏感匹配 seg[1] 前缀。"""
    if not filt:
        return True
    if not frame or not ('1' <= frame[0] <= '9') or len(frame) < 2 or frame[1] != '|':
        return True
    dev = frame[2:].split('|', 1)[0]
    if len(dev) < len(filt):
        return False
    return dev[:len(filt)].upper() == filt.upper()


def split_pipe(s, max_seg=12):
    """do/while 语义：保留末尾空字段（'2|dev|0|99|1|' -> 6 段）。"""
    seg = []
    parts = s.split('|')
    for i, p in enumerate(parts):
        if i >= max_seg:
            break
        seg.append(p[:95])
    return seg


def two_char_index(s):
    if not isinstance(s, str) or len(s) != 2:
        return -1
    a = TIME_DICT.find(s[0])
    b = TIME_DICT.find(s[1])
    if a < 0 or b < 0:
        return -1
    return a * 62 + b


def index_window(idx):
    if idx < 0 or idx > 275:
        return None
    total = 0
    for st in range(23):
        valid = 23 - st
        if idx < total + valid:
            return (st, st + 1 + (idx - total))
        total += valid
    return None


def config_code(cfg, n):
    if not cfg or n not in (1, 2):
        return -1
    parts = cfg.split(',')
    if len(parts) < 3:
        return -1
    field = parts[n]
    if len(field) != 2:
        return -1
    return two_char_index(field)


def config_period(cfg):
    if not cfg:
        return -1
    head = cfg.split(',', 1)[0]
    if not head or len(head) >= 8:
        return -1
    return parse_uint(head, 2, 60)


def config_valid(cfg):
    if not isinstance(cfg, str) or not cfg:
        return False
    parts = cfg.split(',')
    if len(parts) not in (3, 4):
        return False
    if len(parts) == 4 and (len(parts[3]) > 3 or parse_uint(parts[3], 0, 60) is None):
        return False
    p, w1, w2 = parts[:3]
    if not p or len(p) >= 8 or len(w1) != 2 or len(w2) != 2:
        return False
    c1 = two_char_index(w1)
    c2 = two_char_index(w2)
    return (parse_uint(p, 2, 60) is not None
            and c1 >= 0 and c1 < 276 and c2 >= 0 and c2 < 276)


def config_windows_valid(cfg):
    w1 = index_window(config_code(cfg, 1))
    w2 = index_window(config_code(cfg, 2))
    if not w1 or not w2:
        return False
    ds, de = w1
    ls, le = w2
    if de <= ds or le <= ls:
        return False
    de = 24 if de == 23 else de
    le = 24 if le == 23 else le
    return ls >= ds and le <= de


def center_parse(s):
    """解析 'lat,lng' 浮点，返回 (lat, lng) 或 None。"""
    if not isinstance(s, str) or not s:
        return None
    parts = s.split(',')
    if len(parts) != 2:
        return None
    try:
        lat = float(parts[0])
        lng = float(parts[1])
    except ValueError:
        return None
    if -90.0 <= lat <= 90.0 and -180.0 <= lng <= 180.0:
        return (lat, lng)
    return None


def coord1e5_str(v):
    a = abs(int(v))
    return ('-' if v < 0 else '') + '%d.%05d' % (a // 100000, a % 100000)


def datetime_utc(y, mo, d, h, mi, sec):
    if not (1970 <= y <= 2106):
        return None
    try:
        dt = datetime.datetime(y, mo, d, h, mi, sec, tzinfo=datetime.timezone.utc)
        val = int(dt.timestamp())
    except (ValueError, OverflowError, OSError):
        return None
    if val < 0 or val > 0xFFFFFFFF:
        return None
    return u32(val)


def parse_datetime_string(s):
    if not isinstance(s, str):
        return None
    parts = s.strip().split()
    if len(parts) != 2:
        return None
    date_part, time_part = parts
    for sep in ('/', '-'):
        try:
            dparts = date_part.split(sep)
            tparts = time_part.split(':')
            if len(dparts) != 3 or len(tparts) != 3:
                continue
            y, mo, d = (int(x) for x in dparts)
            h, mi, sec = (int(x) for x in tparts)
            return datetime_utc(y, mo, d, h, mi, sec)
        except (ValueError, TypeError):
            continue
    return None


def fwd_minute_code(minutes):
    if minutes == 0:
        return 'A'
    if minutes == 15:
        return 'B'
    if minutes == 30:
        return 'C'
    if minutes == 60:
        return 'D'
    if minutes > 60:
        return ''
    idx = minutes - 1 - (minutes > 15) - (minutes > 30)
    return FWD_MINUTE_EXTRA[idx] if idx < len(FWD_MINUTE_EXTRA) else ''


def fwd_minutes(s):
    if not s:
        return None
    if not ('0' <= s[0] <= '9'):
        if len(s) != 1:
            return None
        for i in range(0, 61):
            if fwd_minute_code(i) == s[0]:
                return i
        return None
    if not all('0' <= c <= '9' for c in s):
        return None
    n = int(s, 10)
    return n if n <= 120 else None


def fwd_single(dev, cmd, val, minutes):
    if minutes > 120:
        return ''
    out = '7|%s|%s|%s|%u' % (dev, cmd, val, minutes)
    if len(out) > FWD_TEXT_MAX and minutes <= 60:
        code = fwd_minute_code(minutes)
        if not code:
            return ''
        out = '7|%s|%s|%s|%s' % (dev, cmd, val, code)
    return out if len(out) <= FWD_TEXT_MAX else ''


def fwd_batch(job_id, seconds, spec):
    if job_id >= 62 or seconds > 3600 or (not seconds) != (not spec or spec == 'off'):
        return ''
    out = '7|B|%s%s%s|%s' % (FWD_DIGITS[job_id], FWD_DIGITS[seconds // 62],
                            FWD_DIGITS[seconds % 62], spec)
    return out if len(out) <= FWD_TEXT_MAX else ''


def fwd_digit(c):
    return TIME_DICT.find(c) if c else -1


def fwd_receive_batch(batch, seen, text, now):
    """对标 centen_forward.h fwd_receive_batch；返回 0/1/2/-1。"""
    if not text.startswith('7|B|'):
        return 0
    bar = text.find('|', 4)
    if bar < 0:
        return -1
    if '|' in text[bar + 1:]:
        return 0
    if len(text) > FWD_TEXT_MAX:
        return -1
    job_id = 62
    seconds = 0
    if bar == 7:
        seq = fwd_digit(text[4])
        hi = fwd_digit(text[5])
        lo = fwd_digit(text[6])
        if seq < 0 or hi < 0 or lo < 0:
            return -1
        job_id = seq
        seconds = hi * 62 + lo
    elif text[4:7] == '30|':
        seconds = 1800
    elif text[4:7] == '60|':
        seconds = 3600
        job_id = 63
    elif text[4:] != '0|off':
        return -1
    spec = text[bar + 1:]
    if seconds > 3600 or (not seconds) != (not spec or spec == 'off'):
        return -1
    sig = 0
    for ch in spec:
        sig = u32(sig * 31 + ord(ch)) & 0xFFFF
    for i in range(8):
        entry = seen.get(i)
        if entry and u32(now - entry['tick']) < FWD_SEEN_MS and \
                entry['token'] == (job_id & 0xFF) and entry['signature'] == sig:
            return 2
    minutes = 0 if not seconds else (30 if seconds <= 1800 else 60)
    if not batch_set(batch, spec, minutes, now):
        return -1
    batch['duration'] = seconds * 1000
    seen[seen['next'] % 8] = {'tick': now, 'signature': sig,
                              'token': job_id & 0xFF, 'valid': 1}
    seen['next'] += 1
    return 1


def batch_set(batch, spec, minutes, now):
    """与小程序 locator-batch 和 ESP32 一致：cmd,value，仅替换第一个逗号。"""
    if not isinstance(spec, str) or not spec or len(spec) > 25:
        return False
    if spec == 'off' and minutes == 0:
        batch.update(active=False, spec='', tail='', duration=0)
        return True
    cmd, _, val = spec.partition(',')
    if minutes not in (30, 60) or not ident_valid(cmd) or cmd == 'batch':
        return False
    if not frame_field_valid(val, True) or ' ' in val:
        return False
    batch.update(active=True, start=now, duration=minutes * 60000, spec=spec,
                 tail=cmd + '|' + val, generation=batch.get('generation', 0) + 1)
    return True


def batch_active(batch, now):
    if batch.get('active') and batch.get('duration'):
        if u32(now - batch['start']) >= batch['duration']:
            batch.update(active=False, duration=0, tail='')
    return bool(batch.get('active'))


def batch_for_uplink(batch, now, dev, max_len):
    if not batch_active(batch, now):
        return 0
    if not ident_valid(dev) or len(dev) + len(batch['tail']) + 6 > max_len:
        return 0
    return batch['generation']


def batch_reply(batch, generation, now, dev, max_len, out):
    if not generation or generation != batch_for_uplink(batch, now, dev, max_len):
        return 0
    text = '9|%s|%s' % (dev, batch['tail'])
    out.append(text)
    return len(text)


def rm_parse(line, max_power):
    """对标 centen_manage.h rm_parse；返回 dict(target, op, value, all, item) 或 None。"""
    if not line.startswith('R|') or len(line) > 33:
        return None
    parts = line.split('|')
    if len(parts) != 4:
        return None
    _, target, op, value = parts
    is_all = (target == '*')
    if (not is_all and not device_name_valid(target)) or not value or len(value) >= 32:
        return None
    item = 0
    if op == 'pwr':
        item = 1
        if parse_uint(value, 1, max_power) is None:
            return None
    elif op == 'cache':
        item = 10
        if parse_uint(value, 10, 100) is None:
            return None
    elif op == 'cfg':
        item = 6
        if not config_valid(value) or not config_windows_valid(value):
            return None
    elif op == 'cent':
        item = 7
        if center_parse(value) is None:
            return None
    elif op == 'dbg':
        item = 4
        if value not in ('0', '1'):
            return None
    elif op == 'reset':
        if value != '1':
            return None
    elif is_all:
        return None
    elif op == 'read8':
        if value != '1':
            return None
    elif op == 'info':
        i = parse_uint(value, 1, INFO_LAST)
        if i is None or i in (2, 3):
            return None
        item = i
    elif op == 'ren':
        item = 1
        if not device_name_valid(value):
            return None
    elif op == 'freq':
        if parse_uint(value, 405, 960) is None:
            return None
    elif op == 'rfsw':
        item = 4
        if value not in ('0', '1'):
            return None
    else:
        return None
    return {'target': target, 'op': op, 'value': value,
            'all': 1 if is_all else 0, 'item': item}


def relay_info_frame(item, view, stats):
    """对标 centen_info.h relay_info_frame（1..13）。"""
    ident = view['name']
    if item == 1:
        return '8|%s|INFO|0T|%uHZ|%udbm|%s|%lu|' % (
            ident, view['freqHz'] // 1000000, view['power'], RELAY_VERSION, view['count'])
    if item == 2:
        return '8|%s|ICCID|%s|' % (ident, view['iccid'])
    if item == 3:
        return '8|%s|IMSI|%s|' % (ident, view['imsi'])
    if item == 4:
        return '8|%s|state|%s|%u|%u|%lu|' % (
            ident, view['board'], view['rfOn'], view['synced'], view['uptimeSec'])
    if item == 5:
        if not stats['uplinks']:
            return '8|%s|rssi|noRX|' % ident
        return '8|%s|rssi|%d,%d|%lu|' % (
            ident, stats['rssi'], stats['snr'], (view['now'] - stats['lastRx']) // 1000)
    if item == 6:
        return '8|%s|cfg|%s|' % (ident, view['cfg'])
    if item == 7:
        return '8|%s|cent|%s|' % (ident, view['center'] or '0,0')
    if item == 8:
        return '8|%s|txrx|%lu,%lu|' % (ident, stats['uplinks'], stats['txDone'])
    if item == 9:
        return '8|%s|err|%lu,%lu|' % (ident, stats['rejected'], stats['timeouts'])
    if item == 10:
        return '8|%s|cache|%u,%u,%u|' % (ident, view['cached'], view['limit'], view['pending'])
    if item == 11:
        spec = (view['batch'] or '').replace('|', ',')
        return '8|%s|batch|%s|%lu|' % (ident, spec or 'off', view['remainingSec'])
    if item == 12:
        return '8|%s|dtu|%d,%u,%lu|' % (
            ident, stats['csq'] if stats['csqKnown'] else -1,
            view['queued'], stats['dropped'])
    if item == 13:
        return '8|%s|filt|%s|' % (ident, view.get('filt') or '')
    return ''


def _json_get_string(text, key):
    """轻量 JSON 字符串读取，兼容 cominfo 内嵌 JSON。"""
    try:
        obj = json.loads(text)
    except (ValueError, TypeError):
        return None
    if not isinstance(obj, dict):
        return None
    val = obj.get(key)
    if val is None:
        return ''
    if isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return str(val)
    if isinstance(val, str):
        return val
    return None


def pull_fix(field):
    """已还原的小数经纬度。未还原的整数偏移和零坐标不算定位。"""
    if not re.fullmatch(r'[+-]?[0-9]+\.[0-9]+,[+-]?[0-9]+\.[0-9]+', field):
        return False
    lat, lng = map(float, field.split(','))
    return abs(lat) <= 90 and abs(lng) <= 180 and (lat != 0 or lng != 0)


def select_pull_pair(entries):
    """输入从新到旧，每台最多两条，保留整批的最新优先顺序。"""
    return collections.deque(entries[i] for i in _pair_indices(entries))


def _pair_indices(entries):
    devices = {}
    for i, (body, epoch) in enumerate(entries):
        parts = body.split('|', 3)
        if len(parts) < 3 or parts[0] not in ('1','2','5') or not 0 < len(parts[1]) < 32:
            continue
        if not parts[2] and len(parts) == 3:
            continue
        recent, fixes, syncs = devices.setdefault(parts[1], (i, [], []))
        if parts[0] == '2':
            syncs.append(i)
        elif pull_fix(parts[2]):
            fixes.append(i)
    selected = []
    for recent, fixes, syncs in devices.values():
        if not fixes:
            selected.extend(syncs[:2])
            continue
        selected.append(recent)
        others = [i for i in fixes if i != recent]
        selected.extend((others or syncs)[:1])
    return sorted(selected)


class CentenCore:
    """ESP32 CENTEN 中继引擎（Pi 版）。

    适配器接口（全部可选，便于离线测试）：
      radio: send_frame(bytes) / wake() / sleep() / set_power(int) / reinit()
      uplink(text, rssi, snr): 云端上报（替代 DTU/Aliyun sink）
      ble_notify(text): 由 CentenBleServer 实现，未接蓝牙时忽略
      log(text): 日志输出
      persist(key, value): 配置落盘
    """

    def __init__(self, name='v0-100', config='2,0M,0M', center='',
                 tx_power=DEFAULT_POWER, freq_hz=DEFAULT_FREQ_HZ,
                 cache_limit=CACHE_LIMIT_DEF, radio=None, uplink=None,
                 ble_notify=None, log=None, persist=None, ble_linked=False,
                 filt=''):
        self.name = name if device_name_valid(name) else 'v0-100'
        self.config = config if config_valid(config) and config_windows_valid(config) else '2,0M,0M'
        self.center = center if center_parse(center) else ''
        self.freq_hz = freq_hz if 400000000 <= freq_hz <= 960000000 else DEFAULT_FREQ_HZ
        self.tx_power = tx_power if 1 <= tx_power <= self.max_tx_power() else DEFAULT_POWER
        self.cache_limit = cache_limit if CACHE_LIMIT_MIN <= cache_limit <= CACHE_LIMIT_MAX else CACHE_LIMIT_DEF
        self.filt = filt if isinstance(filt, str) and uplink_filter_valid(filt) else ''
        self.radio = radio
        self.uplink = uplink
        self.ble_notify_ext = ble_notify
        self.reboot_ext = None
        self.log_cb = log
        self.persist = persist

        self.ble_linked = bool(ble_linked)
        self.ble_alias = ''
        self.ble_alias_wire = ''
        self.lora_sw = True
        self.ground_boot_ms = int(time.monotonic() * 1000)
        self.boot_ms = self.ground_boot_ms
        self._grace_done = False
        self.window_asleep = False
        self.cloud_allowed = True
        self._name_tx = self._find_tx = False
        self._fragment_tx = False
        self._expected = ''
        self._expected_tick = 0
        self.callname_queued = 0
        self._pull_remaining = 0
        self._oversized = []
        self.seq = 0
        self.send_count = 0
        self.config_boot_sent = True
        self.power_dirty = False
        self.center_lat_i = 0
        self.center_lng_i = 0
        self.center_valid = False
        self.sync_relay_center()

        self.time_valid = False
        self.net_time = 0
        self.net_tick = 0
        self.cloud_ready = False
        self.sync_report_pending = False
        self.sync_report_due = 0
        self.periodic_report_tick = 0
        self.periodic_report_armed = False
        self.boot_report_pending = False
        self.reboot_reason = 0
        self.csq = 0
        self.iccid = ''
        self.imsi = ''
        self.wifi_alert = 1
        self.wifi_peer = None
        self._wifi_future = None
        self.stats = {'uplinks': 0, 'txDone': 0, 'rejected': 0,
                      'timeouts': 0, 'dropped': 0, 'lastRx': 0,
                      'rssi': 0, 'snr': 0, 'csqKnown': False}
        self.relay_info = {'item': 0, 'all': False, 'sent': False,
                           'start': 0, 'last': 0}
        self.last_sec_check = 0
        self.last_healthy = 0
        self.last_lora_rx_tick = 0
        self.last_sync_warn = 0
        self.pending_clean_tick = 0

        # 待发指令 / 回复作业 / 广播转发
        self.pending = [None] * CENTEN_PENDING_MAX
        self.pending_gen = 1
        self.jobs = [None] * CENTEN_REPLY_JOBS
        self.relay_fwd = [None] * CENTEN_FWD_QUEUE
        self.relay_fwd_seq = 1
        self.fwd_seen = {'next': 0}
        self.batch = {'generation': 0}
        self.batch_fwd = {'attempts': 0, 'start': 0, 'duration': 0,
                          'due': 0, 'first': 0, 'id': 0, 'spec': ''}
        self.batch_id = 0
        self.batch_id_ready = False
        self.protect_rx = False
        self.uplink_ms = 0
        self.gpstm_active = False
        self.gpstm_recv_tick = 0
        self.gpstm_timeout_min = 30

        # 明文广播 / callname / getallinfo / 管理帧
        self.callname_pending = False
        self.callname_left = 0
        self.callname_due = 0
        self.get_all_info_active = False
        self.get_all_info_until = 0
        self._ble_scan = False
        self.callname_send_pending = 0  # 1=find 2=点名帧
        self.callname_send_text = ''
        self.found_names = []
        self.raw_tx = ''
        self.raw_tx_due = 0
        self.raw_tx_sending = False
        self.manage_tx = ''
        self.manage_due = 0
        self.manage_sending = False
        self.manage_local = False

        # onebyone 发送/重组
        self.status_only = False
        self.pull_important = False
        self.pull_pair = None
        self._pull_entry = None
        self._pull_last_tx = False
        self.cache_revision = 0
        self.switch_cache = None
        self.one_by_one_active = False
        self.one_by_one_due = 0
        self.relay_sid = random.randrange(36)
        self.relay_send_buf = ''
        self.relay_send_len = 0
        self.relay_send_idx = 0
        self.relay_send_cnt = 0
        self.relay_send_rec = 0
        self.relay_reasm = [None] * RELAY_SLOTS
        self._relay_diag_count = 0

        # 射频 TX 状态
        self.radio_tx_active = False
        self.radio_tx_tick = 0
        self.radio_tx_pending_slot = -1
        self.radio_tx_generation = 0
        self.prev_lora_win = True
        self.prev_dtu_win = True
        self.command_reply_depth = 0

        # BLE 通知队列（force / reply / gated）与缓存回放
        self.ble_queue = collections.deque(maxlen=8)
        self.ble_reply_queue = collections.deque(maxlen=8)
        self.ble_force_queue = collections.deque(maxlen=FOUND_NAME_MAX + 8)
        self.ble_push_enabled = False
        self.ble_replay_active = False
        self.ble_replay_tick = 0
        self.ble_notify_tick = 0
        self.rx_cache = collections.deque(maxlen=RX_CACHE_MAX)
        self.aliyun_triple = None
        self.aliyun_sink = None
        self.ble_rx_queue = collections.deque(maxlen=32)
        self._ble_events = collections.deque(maxlen=8)
        self._ble_applied = 0
        self._ble_session = 0
        self._ble_partial = bytearray()
        self._ble_partial_tick = 0
        self._ble_sending = None
        self.cloud_rx_queue = collections.deque(maxlen=32)

    def enqueue_ble_rx(self, data):
        """按字节拼包。手机可能在 UTF-8 字符中间分段，也可能一次写入多帧。"""
        now = self.now_ms()
        buf = self._ble_partial
        if u32(now - self._ble_partial_tick) > 3000:
            buf.clear()
        self._ble_partial_tick = now
        buf.extend(data.encode('utf-8') if isinstance(data, str) else data)
        depth = 0
        quoted = escaped = False
        start = 0
        for i, b in enumerate(buf):
            if not depth:
                if b != 123:
                    start = i + 1
                    continue
                start = i
            if quoted:
                if escaped:
                    escaped = False
                elif b == 92:
                    escaped = True
                elif b == 34:
                    quoted = False
            elif b == 34:
                quoted = True
            elif b == 123:
                depth += 1
            elif b == 125:
                depth -= 1
                if not depth:
                    if i + 1 - start < CENTEN_FRAME_SIZE:
                        self.ble_rx_queue.append((self._ble_session, bytes(buf[start:i+1])))
                    start = i + 1
        del buf[:start]
        if len(buf) >= CENTEN_FRAME_SIZE:
            buf.clear()

    def enqueue_ble_link(self, linked):
        """BLE StartNotify/StopNotify 状态变化入队，由主循环线程执行。"""
        self._ble_session += 1
        self._ble_partial.clear()
        self.ble_rx_queue.clear()
        self._ble_events.append((self._ble_session, bool(linked)))

    def service_ble_rx(self):
        while self._ble_events:
            self._ble_applied, linked = self._ble_events.popleft()
            self.set_ble_linked(linked)
        while self.ble_rx_queue and self._ble_applied == self._ble_session:
            try:
                session, data = self.ble_rx_queue.popleft()
            except IndexError:
                break
            if session != self._ble_session or not self.ble_linked:
                continue
            try:
                raw = data.decode('utf-8')
                obj = json.loads(raw)
                if not isinstance(obj, dict):
                    continue
                self._debug('[BLE RX] %d bytes', len(data))
                if self.ble_linked and isinstance(obj.get('syncing'), bool):
                    self._set_sync(obj['syncing'])
                    if 'time' not in obj and 'cmd' not in obj:
                        continue
                self.process_command_frame(raw, from_ble=True)
            except Exception as exc:
                self._debug('[BLE] cmd err: %s', exc)

    def enqueue_cloud_rx(self, text):
        """阿里云下行 / 本地 HTTP 指令入队，由主循环线程执行。"""
        if len(self.cloud_rx_queue) >= 32:
            self.cloud_rx_queue.popleft()
        self.cloud_rx_queue.append(text)

    def service_cloud_rx(self):
        if not self.cloud_window_open():
            self.cloud_rx_queue.clear()
            return
        while self.cloud_rx_queue:
            raw = self.cloud_rx_queue.popleft()
            if not isinstance(raw, str):
                continue
            try:
                self.process_command_frame(raw, from_ble=False)
            except Exception as exc:
                self._debug('[CLOUD] cmd err: %s', exc)

    # ---------- 阿里云 IoT 三元组（BLE 配网，对标 aliyun_handle_command） ----------
    def aliyun_handle_command(self, raw):
        if not isinstance(raw, str) or not raw.startswith('{'):
            return False
        try:
            obj = json.loads(raw)
        except (ValueError, TypeError):
            return False
        if not isinstance(obj, dict):
            return False
        is_aliyun = (obj.get('cmd') == 'aliyun'
                     or any(k in obj for k in ('ProductKey', 'productKey', 'pk')))
        if not is_aliyun:
            return False

        def pick(*keys):
            for k in keys:
                if k in obj and obj[k]:
                    return str(obj[k])
            return ''

        pk = pick('productKey', 'ProductKey', 'pk')
        dn = pick('deviceName', 'DeviceName', 'dn') or self.name
        ds = pick('deviceSecret', 'DeviceSecret', 'ds')
        region = pick('region', 'RegionId', 'regionId') or 'cn-shanghai'
        if not (ident_valid(pk) and ident_valid(dn) and ds and ident_valid(region)):
            self._queue_ble_reply('[ALIYUN] failed|bad-triple')
            return True
        triple = {'pk': pk, 'dn': dn, 'ds': ds, 'region': region}
        if triple == self.aliyun_triple:
            self._queue_ble_reply('[ALIYUN] saved|%s@%s' % (pk, region))
            return True
        self.aliyun_triple = triple
        for key, val in (('centen_aliyun_pk', pk), ('centen_aliyun_dn', dn),
                         ('centen_aliyun_ds', ds), ('centen_aliyun_region', region)):
            self._save(key, val)
        self._debug('[ALIYUN] stored triple pk=%s dev=%s region=%s', pk, dn, region)
        self._queue_ble_reply('[ALIYUN] saved|%s@%s' % (pk, region))
        if self.aliyun_sink:
            try:
                self.aliyun_sink(triple)
            except Exception as exc:
                self._debug('[ALIYUN] sink err: %s', exc)
        return True

    # ---------- WiFi（BLE 配网，对标 wifi_handle_command） ----------
    def _wifi_reply(self, state, ssid, detail):
        # 仅发到当前会话的命令回包队列，不回显原始请求，也不重复发送调试日志。
        ssid = ''.join(c if c.isprintable() and c != '|' else '?' for c in ssid)
        self._queue_ble_reply('[WIFI] %s|%s|%s' % (state, ssid, detail))
        if self.log_cb:
            self.log_cb('[WIFI] ' + state)

    def service_wifi(self):
        job = self._wifi_future
        if not job or not job[1].done():
            return
        session, future = job
        self._wifi_future = None
        if session == self._ble_session and self.ble_linked:
            self._wifi_reply(*future.result())

    def _start_wifi(self, req):
        if self._wifi_future:
            self._wifi_reply('failed', '', '正在配网，请稍后重试')
            return
        future = Future()
        self._wifi_future = (self._ble_applied, future)

        def worker():
            try:
                result = centen_wifi.request(req)
            except Exception:
                result = ('failed', '', '网络管理服务不可用')
            future.set_result(result)

        try:
            threading.Thread(target=worker, name='centen-wifi', daemon=True).start()
        except RuntimeError:
            self._wifi_future = None
            self._wifi_reply('failed', '', '配网服务启动失败')
            return
        if req['cmd'] == 'wifi':
            self._wifi_reply('connecting', req['ssid'], '')

    def wifi_handle_command(self, raw):
        try:
            obj = json.loads(raw)
        except (ValueError, TypeError):
            return False
        if not isinstance(obj, dict):
            return False
        cmd = obj.get('cmd')
        if cmd in ('wifi', 'wifistatus'):
            # 现有小程序只有自动同步才带 auto=1。仅处理明确的手动提交。
            if 'auto' in obj and obj['auto'] not in (0, False, '0'):
                return True
            if not self.ble_linked or self._ble_applied != self._ble_session:
                return True
            target = obj.get('deviceId')
            if target and target != self.name and not self.ble_alias_match(target):
                self._wifi_reply('failed', '', '目标中继不匹配')
                return True
            req = {'cmd':cmd}
            if cmd == 'wifi':
                ssid, password = obj.get('ssid'), obj.get('pass')
                bad = centen_wifi.validation_error(ssid, password)
                if bad:
                    self._wifi_reply('failed', '', bad)
                    return True
                peer = self.wifi_peer() if self.wifi_peer else None
                if not peer:
                    self._wifi_reply('failed', '', '请重新连接蓝牙')
                    return True
                req.update(ssid=ssid, peer=peer)
                req['pass'] = password
            self._start_wifi(req)
            return True
        if cmd == 'walert':
            val = obj.get('value', '')
            if isinstance(val, bool):
                val = 1 if val else 0
            try:
                iv = int(val)
            except (ValueError, TypeError):
                iv = -1
            if iv not in (0, 1):
                self._debug('[CMD] walert bad')
                return True
            self.wifi_alert = iv
            self.save_settings()
            self._debug('[CMD] walert %u', self.wifi_alert)
            return True
        return False

    # ---------- 基础工具 ----------
    def now_ms(self):
        return int(time.monotonic() * 1000)

    def max_tx_power(self):
        return 23 if self.freq_hz < 565000000 else 22

    @staticmethod
    def elapsed(now, then):
        delta = now - then
        return delta if delta >= 0 else u32(delta)

    def now_sec(self):
        if not self.time_valid:
            return 0
        return u32(self.net_time + self.elapsed(self.now_ms(), self.net_tick) // 1000)

    def apply_nettime(self, ts):
        self.net_time = u32(ts)
        self.net_tick = self.now_ms()
        self.time_valid = True
        self.cache_time_sync(self.net_time, self.net_tick)

    def sync_from_system_clock(self):
        """Pi 已连 WiFi，系统时钟由 NTP 维护；协议时钟 = UTC+8（与 ESP32 一致）。"""
        ts = u32(int(time.time()) + CENTEN_LOCAL_TIME_OFFSET_SEC)
        if ts >= MIN_VALID_EPOCH:
            self.apply_nettime(ts)
            return True
        return False

    def _log(self, text):
        """统一日志出口：与 ESP32 centen_debug_printf 一致，也喂给 BLE sink。"""
        line = text.rstrip('\r\n')
        try:
            if self.log_cb:
                self.log_cb(line)
            else:
                print(line, flush=True)
        except Exception:
            pass
        self._ble_sink(line)

    def _debug(self, fmt, *args):
        try:
            self._log(fmt % args if args else fmt)
        except Exception:
            self._log(fmt)

    def _queue_ble(self, text):
        if len(self.ble_queue) >= 8:
            self.ble_queue.popleft()
        self.ble_queue.append(text)

    def _queue_ble_reply(self, text):
        if len(self.ble_reply_queue) >= 8:
            self.ble_reply_queue.popleft()
        self.ble_reply_queue.append(text)

    def _force_queue_text(self, text):
        if len(self.ble_force_queue) >= self.ble_force_queue.maxlen:
            # 优先留出最终列表的位置，不挤掉管理回包或正在提交的队首。
            if text.startswith('{"cmd":"rlist"'):
                for i in range(len(self.ble_force_queue) - 1, 0, -1):
                    if self.ble_force_queue[i].startswith('[ALLINFO]'):
                        del self.ble_force_queue[i]
                        break
                else:
                    return
            else:
                return
        self.ble_force_queue.append(text)

    def _clear_scan_notifications(self):
        # 上一次扫描在无订阅期间积压的 rlist 不能提前结束新一轮雷达。
        q = self.ble_force_queue
        if not q:
            return
        scan = ('[ALLINFO]', '{"cmd":"rlist"')
        if self._ble_sending and self._ble_sending[1] is q and q[0].startswith(scan):
            self._finish_notify(cancel=True)
        remaining = [line for line in q if not line.startswith(scan)]
        q.clear()
        q.extend(remaining)

    def set_ble_linked(self, linked):
        if linked == self.ble_linked:
            return
        self._finish_notify(cancel=True)
        if not linked:
            self._expect('')
            self._find_tx = False
            self.callname_send_pending = 0
            if not self.raw_tx_sending:
                self.raw_tx = ''
        self.ble_linked = bool(linked)
        self.ble_push_enabled = False
        self.ble_replay_active = False
        self.ble_queue.clear()
        self.ble_reply_queue.clear()
        self.ble_force_queue.clear()
        if not linked:
            # 搜索结果只属于发起搜索的小程序，不在新会话里弹出上一轮列表。
            self._ble_scan = False
            self.get_all_info_active = False
            self.found_names = []
            if self.raw_tx == 'find' and not self.raw_tx_sending:
                self.raw_tx = ''
            if self.callname_send_pending == 1:
                self.callname_send_pending = 0
        self._debug('[BLE] %s', 'connected' if linked else 'disconnected')

    def _set_sync(self, active):
        if not active and self._ble_sending and self._ble_sending[1] is self.rx_cache:
            self._finish_notify(cancel=True)
        self.ble_push_enabled = active
        self.ble_replay_active = active
        self.ble_queue.clear()
        if active:
            self.ble_replay_tick = u32(self.now_ms() - 500)

    def _ble_sink(self, text):
        """对标 esp32_centen_433.ino 的 ble_serial_sink。"""
        if self.ble_linked and text.startswith('[ALLINFO]'):
            self._force_queue_text(text)
            return
        if self.ble_linked and text.startswith('{"cmd":"rlist"'):
            self._force_queue_text(text)
            return
        if text.startswith('[RELAY]'):
            if self.ble_linked:
                self._force_queue_text(text)
            return
        # 业务帧和离线回放使用同一有界缓存，不会被旁路调试日志挤出。
        if text.startswith('[LORA RX]'):
            self._cache_lora_rx(text)
            if self.ble_linked and self.ble_push_enabled:
                self.ble_replay_active = True
            return
        if not self.ble_linked or not self.ble_push_enabled:
            return
        self._queue_ble(text)

    def _cache_set_text_time(self, text, epoch):
        idx = text.find(' t=')
        if idx < 0:
            return text
        digits = idx + 3
        end = digits
        while end < len(text) and '0' <= text[end] <= '9':
            end += 1
        return text[:digits] + str(epoch) + text[end:]

    def _cache_lora_rx(self, line):
        now_ms = self.now_ms()
        valid = self.time_valid
        epoch = self.now_sec() if valid else now_ms // 1000
        entry = {'text': self._cache_set_text_time(line, epoch),
                 'epoch': epoch, 'millis': now_ms, 'timePending': not valid}
        if len(self.rx_cache) >= self.cache_limit:
            self.rx_cache.popleft()
            if self.one_by_one_active and self.pull_pair is None:
                self._pull_remaining = max(0,self._pull_remaining-1)
        self.rx_cache.append(entry)
        self.cache_revision += 1

    def cache_snapshot(self):
        # 内存中逐条回传按新到旧排列，保存/恢复则始终按旧到新排列。
        rows = list(reversed(self.pull_pair or ())) + list(reversed(self._oversized))
        if self._pull_entry is not None:
            rows.append(self._pull_entry)
        if self.pull_pair is None:
            rows = list(self.rx_cache) + rows
        else:
            rows.extend(self.rx_cache)
        return [dict(row) for row in rows[-self.cache_limit:]]

    def _abort_pull(self):
        if self.one_by_one_active:
            rows = self.cache_snapshot()
            self.rx_cache.clear()
            self.rx_cache.extend(rows)
            self.pull_pair = self._pull_entry = None
            self._oversized.clear()
            self._pull_last_tx = self.status_only = self.one_by_one_active = False
            self.relay_send_idx = 0
            self.cache_revision += 1

    def change_cache(self):
        self._finish_notify(cancel=True)
        self._abort_pull()
        if self.switch_cache:
            self.switch_cache(self)

    def cache_time_sync(self, epoch_now, now_ms):
        for entry in list(self.rx_cache) + list(self.pull_pair or ()):
            if entry['timePending']:
                elapsed = u32(now_ms - entry['millis']) // 1000
                entry['epoch'] = 0 if elapsed > epoch_now else epoch_now - elapsed
                entry['timePending'] = False
                entry['text'] = self._cache_set_text_time(entry['text'], entry['epoch'])
                self.cache_revision += 1

    def cache_pop_frame(self):
        """onebyone 取最新一条缓存：去掉 '[LORA RX] ' 与 ' dev=.. t=.. rssi=..' 尾。"""
        if not self.rx_cache:
            return None, 0
        self.cache_revision += 1
        return self._cache_frame(self.rx_cache.pop())

    @staticmethod
    def _cache_signal(text, name):
        """取文本里的整数字段（rssi/snr 或回放帧的 rrssi/rsnr），缺失返回 None。"""
        m = re.search(r'(?:^|\s)%s=(-?\d+)(?=\s|$)' % name, text)
        return int(m.group(1)) if m else None

    @staticmethod
    def _cache_frame(entry):
        s = entry['text']
        if s.startswith('[LORA RX] '):
            s = s[10:]
        for marker in (' dev=', ' t=', ' rssi='):
            idx = s.find(marker)
            if idx >= 0:
                s = s[:idx]
        return s, entry['epoch']

    def cache_peek_status(self):
        """read8 查询最近一条 8| 状态帧（不消费）。"""
        prefix = '[LORA RX] 8|%s|' % self.name
        for entry in reversed(self.rx_cache):
            if entry['text'].startswith(prefix):
                return entry['text'][10:]
        return ''

    # ---------- 配置 / 窗口 ----------
    def in_window(self, code):
        now = self.now_ms()
        if not self._grace_done and self.elapsed(now, self.boot_ms) >= DTU_BOOT_GRACE_MS:
            self._grace_done = True
        if not self._grace_done or not self.time_valid:
            return True
        if code < 0:
            return True
        win = index_window(code)
        if not win:
            return True
        st, en = win
        if en == 23:
            en = 24
        hour = (self.now_sec() % 86400) // 3600
        return st <= hour < en

    def in_dtu_window(self):
        return self.in_window(config_code(self.config, 1))

    def in_lora_window(self):
        return self.in_window(config_code(self.config, 2))

    def radio_enabled(self):
        return self.lora_sw and self.in_lora_window()

    def cloud_window_open(self):
        if self.in_dtu_window():
            return True
        fields = self.config.split(',')
        pulse = int(fields[3]) if len(fields) == 4 else 0
        return self.now_sec() % 3600 < pulse * 60

    def _save(self, key, value):
        try:
            if self.persist:
                self.persist(key, value)
            return True
        except Exception as exc:
            self._debug('[CFG] save failed: %s', exc)
            return False

    def save_settings(self):
        self.seq += 1
        for key, val in (('centen_name', self.name), ('centen_cfg', self.config),
                         ('centen_center', self.center), ('centen_power', self.tx_power),
                         ('centen_freq', self.freq_hz), ('centen_climit', self.cache_limit),
                         ('centen_walert', self.wifi_alert), ('centen_filt', self.filt)):
            self._save(key, val)

    def sync_relay_center(self):
        parsed = center_parse(self.center)
        if parsed:
            self.center_lat_i = int(parsed[0] * 100000.0 + (0.5 if parsed[0] >= 0 else -0.5))
            self.center_lng_i = int(parsed[1] * 100000.0 + (0.5 if parsed[1] >= 0 else -0.5))
            self.center_valid = True
        else:
            self.center_lat_i = self.center_lng_i = 0
            self.center_valid = False

    def set_ble_alias(self, alias):
        self.ble_alias = alias or ''
        # 旧版小程序 textToAb 逐 UTF-16 字符取低 8 位，全角括号会变成 0x08/0x09；
        # 生成同形别名，兼容新旧小程序下发命令（对标 ESP32 gBleAliasWire）。
        wire = []
        for ch in self.ble_alias:
            lb = ord(ch) & 0xFF
            if lb:
                wire.append(chr(lb))
        self.ble_alias_wire = ''.join(wire)

    def ble_alias_match(self, s):
        if not self.ble_alias:
            return False
        return s == self.ble_alias or (bool(self.ble_alias_wire) and s == self.ble_alias_wire)

    def start(self):
        self.boot_ms = self.now_ms()
        self._grace_done = False
        self.sync_relay_center()
        self.sync_from_system_clock()
        self._debug('[BOOT] %s %s cfg=%s p=%u f=%luMHz',
                    RELAY_VERSION, self.name, self.config, self.tx_power,
                    self.freq_hz // 1000000)
        if self.radio:
            try:
                self.radio.wake()
                self.radio.set_power(self.tx_power)
            except Exception as exc:
                self._debug('[RF] init: %s', exc)
        self.sync_report_pending = True
        self.sync_report_due = self.now_ms() + 1000
        self.boot_report_pending = True

    # ---------- 射频发送 ----------
    def _radio_hw_wake(self):
        """只唤醒射频硬件（重新武装 RX），不改变 gLoraSw 逻辑开关。"""
        if self.radio and self.radio_enabled():
            try:
                self.radio.wake()
            except Exception as exc:
                self._debug('[RF] wake: %s', exc)

    def radio_wake(self):
        """rfsw=1 指令：打开逻辑开关并唤醒射频。"""
        self.lora_sw = True
        self._radio_hw_wake()

    def radio_sleep(self):
        self._abort_pull()
        self.lora_sw = False
        if self.radio_tx_active:
            self.on_lora_tx_timeout()
        if self.radio:
            try:
                self.radio.sleep()
            except Exception as exc:
                self._debug('[RF] sleep: %s', exc)

    def poll_radio(self):
        """PAN3029 两个轮询函数都会清除中断，每次只能走当前方向的分支。"""
        if not self.radio or not self.lora_sw:
            return
        if self.radio_tx_active:
            if self.radio.poll_tx_done():
                self.on_lora_tx_done()
            return
        if self.one_by_one_active or not self.radio_enabled():
            return
        pkt = self.radio.poll_once()
        if pkt:
            self.on_lora_rx(pkt.get('payload', b''), pkt.get('rssi', 0), pkt.get('snr', 0))

    def send_lora_now(self, text, pending_slot=-1):
        payload = encode_wire(text)
        if not payload or not self.radio_enabled() or not self.radio or self.radio_tx_active:
            if not payload:
                self._debug('[TX] invalid or oversized')
            return False
        self.radio_tx_pending_slot = pending_slot
        self.radio_tx_generation = self.pending[pending_slot]['gen'] if pending_slot >= 0 else 0
        if re.fullmatch(r'[A-Za-z0-9_-]+[|]pull(?:[|](?:125|2))?|R[|][A-Za-z0-9_-]+[|]read8[|]1', text):
            self._relay_diag_count = 0
        self._debug('[TX] %s', text.encode('utf-8','surrogateescape').decode('utf-8','replace'))
        try:
            if self.radio.send_frame(payload) is False:
                return False
            self.radio_tx_active = True
            self.radio_tx_tick = self.now_ms()
            return True
        except Exception as exc:
            self._debug('[RF] tx failed: %s', exc)
            self.on_lora_tx_timeout()
            return False

    def on_lora_tx_done(self):
        if not self.radio_tx_active:
            return
        if self._fragment_tx:
            self._fragment_tx = False
            if self.relay_send_idx == self.relay_send_cnt:
                self.relay_send_idx = 0
                self.relay_send_rec = (self.relay_send_rec + 1) % 36
            else:
                self.relay_send_idx += 1
        if self._name_tx:
            self._name_tx = False
            self.callname_left -= 1
            if self.callname_left > 0:
                self.callname_due = u32(self.now_ms() + 1000 + random.randrange(2001))
                self.callname_pending = True
        if self._find_tx:
            self._find_tx = False
            self.get_all_info_active = True
            self.get_all_info_until = u32(self.now_ms() + FIND_COLLECT_MS)
        if self._pull_last_tx:
            self._pull_last_tx = False
            self._pull_entry = None
            self.cache_revision += 1
        # 发完 find 等普通帧必须立即切回接收。逐片回传由 service_onebyone 收尾。
        if self.radio_enabled() and not self.one_by_one_active:
            self._radio_hw_wake()
        if self.manage_sending:
            self.manage_sending = False
            self.manage_local = self.manage_tx.startswith('R|*|')
            if not self.manage_local:
                self.manage_tx = ''
            self._queue_ble_reply('[RM] sent')
        if self.raw_tx_sending:
            self.raw_tx_sending = False
            self.raw_tx = ''
            self._debug('[RAW] sent')
        if self.radio_tx_active:
            self.stats['txDone'] += 1
        if (0 <= self.radio_tx_pending_slot < CENTEN_PENDING_MAX
                and self.pending[self.radio_tx_pending_slot]
                and self.pending[self.radio_tx_pending_slot]['gen'] == self.radio_tx_generation):
            self._debug('[PND] tx')
            self.pending[self.radio_tx_pending_slot] = None
        self.radio_tx_pending_slot = -1
        self.radio_tx_generation = 0
        self.radio_tx_active = False

    def on_lora_tx_timeout(self):
        if self._find_tx:
            self._queue_ble_reply('[SCAN] timeout')
        self._name_tx = self._find_tx = self._fragment_tx = False
        self._abort_pull()
        if self.manage_sending:
            self.manage_sending = False
            self.manage_tx = ''
            self._queue_ble_reply('[RM] timeout')
        if self.raw_tx_sending:
            self.raw_tx_sending = False
            self.raw_tx = ''
            self._debug('[RAW] timeout')
        if self.radio_tx_active:
            self.stats['timeouts'] += 1
        self.radio_tx_pending_slot = -1
        self.radio_tx_generation = 0
        self.radio_tx_active = False
        self._debug('[RF] tx timeout')
        if self.radio_enabled() and self.radio:
            self.radio.reinit()

    # ---------- 上行（替代 DTU） ----------
    def send_to_dtu(self, lora, rssi=0, snr=0):
        text = lora if lora.endswith('|') else lora + '|'
        epoch = self.now_sec()
        try:
            if self.uplink and self.cloud_window_open():
                self.uplink(text, rssi, snr, epoch)
            else:
                self._debug('[DTU Q TX] %s', text)
        except Exception as exc:
            self._debug('[DTU TX FAIL] %s', exc)
        out = ('{"version":"1.0","method":"thing.event.property.post",'
               '"params":{"lorainfo":"%s","upDateDevice":"%s",'
               '"tm":%lu,"rssi":%d,"snr":%d}}'
               % (text.replace('"', '\\"'), self.name, epoch, int(rssi), int(snr)))
        if self.command_reply_depth:
            self._queue_ble_reply(out)
        else:
            self._queue_ble(out)

    def send_frame_to_dtu(self, s, rssi=None):
        if rssi is None:
            rssi = self.csq
        self.send_to_dtu(s, rssi, 0)
        if not self.command_reply_depth:
            line = '[LORA RX] %s dev=%s t=%lu rssi=%d snr=0' % (
                s, self.name, self.now_sec(), rssi)
            self._queue_ble(line)

    def send_center(self):
        self.send_frame_to_dtu('%d|%s|%s|' % (
            MSG_TYPE_GPS, self.name, self.center or '0,0'))

    def send_config(self):
        count = self.send_count
        self.send_count = u32(count + 1)
        self.send_frame_to_dtu('%d|%s|%s|%lu' % (
            MSG_TYPE_CONFIG, self.name, self.config, count))

    def send_time_sync_to_dtu(self):
        count = self.send_count
        self.send_count = u32(count + 1)
        # 组帧时采一次，MQTT 离线补发与 BLE 业务行均使用此次读数。
        rssi = centen_wifi.wifi_rssi()
        self.send_frame_to_dtu('%d|%s|%lu|99|%lu' % (
            MSG_TYPE_TIME, self.name, self.now_sec(), count), rssi=rssi)
        if self.log_cb:
            self.log_cb('[SYNC] Wi-Fi RSSI %s' % ('%d dBm' % rssi if rssi else '不可用 (0)'))

    # ---------- 待发指令 / 回复作业 ----------
    def pending_valid(self, i):
        p = self.pending[i]
        if not p:
            return False
        if p['hasExpiry'] and due(self.now_ms(), p['expire']):
            self.pending[i] = None
            return False
        return True

    def find_pending_slot(self, dev):
        for i in range(CENTEN_PENDING_MAX):
            if self.pending_valid(i) and self.pending[i]['dev'] == dev:
                return i
        return -1

    def cache_pending(self, dev, cmd, val, time_min):
        if (not frame_field_valid(dev, True) or not frame_field_valid(cmd, True)
                or not frame_field_valid(val, False)):
            return False
        if not encode_wire('9|%s|%s|%s' % (dev,cmd,val)):
            return False
        if len(dev) >= 32 or len(cmd) >= 32 or len(val) >= 32:
            return False
        time_min = min(int(time_min or 0), 120)
        now = self.now_ms()
        for f in self.relay_fwd:
            if f and f['dev'] == dev:
                f['used'] = False
        slot = self.find_pending_slot(dev)
        if slot < 0:
            for i in range(CENTEN_PENDING_MAX):
                if not self.pending[i]:
                    slot = i
                    break
            if slot < 0:
                slot = min(range(CENTEN_PENDING_MAX), key=lambda i: self.pending[i]['gen'])
        self.pending[slot] = {'dev': dev, 'cmd': cmd, 'val': val,
                              'hasExpiry': time_min != 0,
                              'expire': now + time_min * 60000 if time_min else 0,
                              'stamp': now, 'gen': self.pending_gen}
        self.pending_gen += 1
        return True

    def schedule_relay_cmd_forward(self, dev, cmd, val, time_min):
        time_min = min(int(time_min or 0), 120)
        slot = -1
        for i, f in enumerate(self.relay_fwd):
            if f and f['used'] and f['dev'] == dev:
                slot = i
                break
            if (not f or not f['used']) and slot < 0:
                slot = i
        if slot < 0:
            slot = min(range(CENTEN_FWD_QUEUE), key=lambda i: self.relay_fwd[i]['seq'])
            self._debug('[FWD] full, replace %s', self.relay_fwd[slot]['dev'])
        now = self.now_ms()
        self.relay_fwd[slot] = {'used': True, 'dev': dev, 'cmd': cmd, 'val': val,
                                'timed': time_min != 0,
                                'expire': now + time_min * 60000 if time_min else 0,
                                'seq': self.relay_fwd_seq}
        self.relay_fwd_seq += 1

    def fwd_error(self, msg):
        self._debug('[FWD] %s', msg)
        if self.ble_linked:
            self._queue_ble_reply(json.dumps({'cmd': 'tip', 'info': msg}, ensure_ascii=False))

    def accept_single(self, dev, cmd, val, minutes, ble, forward):
        if ble:
            if not ident_valid(dev) or not ident_valid(cmd):
                self.fwd_error('设备名或指令名无效')
                return
            if len(dev) + len(cmd) + len(val) + 4 > FWD_TEXT_MAX:
                self.fwd_error('指令超过 LoRa 单帧上限，未缓存')
                return
            if forward and not fwd_single(dev, cmd, val, minutes):
                self.fwd_error('指令超过 LoRa 单帧上限，未缓存')
                return
        if not self.cache_pending(dev, cmd, val, minutes):
            if ble:
                self.fwd_error('指令参数无效，未缓存')
            return
        if ble and forward:
            self.schedule_relay_cmd_forward(dev, cmd, val, minutes)

    def accept_batch(self, spec, minutes, ble, forward):
        now = self.now_ms()
        if not batch_set(self.batch, spec, minutes, now):
            self._debug('[BATCH] rejected')
            if ble:
                self.fwd_error('批量指令无效，未执行')
            return
        self.batch_fwd = {'attempts': 0, 'start': 0, 'duration': 0,
                          'due': 0, 'first': 0, 'id': 0, 'spec': ''}
        if ble and forward:
            if not self.batch_id_ready:
                self.batch_id = random.randrange(62)
                self.batch_id_ready = True
            self.batch_id = (self.batch_id + 1) % 62
            self.batch_fwd.update({'spec': spec, 'start': now, 'due': now,
                                   'duration': self.batch['duration'],
                                   'id': self.batch_id, 'attempts': 2})
        self._debug('[BATCH] %s %lu min fwd=%u', spec, minutes, int(ble and forward))

    def schedule_reply(self, dev, has_command, batch_generation):
        slot = -1
        for i, job in enumerate(self.jobs):
            if job and job['dev'] == dev:
                slot = i
                break
            if (not job) and slot < 0:
                slot = i
        if slot < 0:
            return
        delay = CENTEN_CMD_DELAY_MS if has_command else CENTEN_SYNCTIME_DELAY_MS
        self.jobs[slot] = {'dev': dev, 'batchGeneration': batch_generation,
                           'due': u32(self.now_ms() + delay), 'used': True}

    def service_replies(self):
        if self.radio_tx_active or self.one_by_one_active or not self.radio_enabled():
            return
        now = self.now_ms()
        selected = -1
        for i, job in enumerate(self.jobs):
            if not job or not job['used'] or not due(now, job['due']):
                continue
            if selected < 0 or s32(job['due'] - self.jobs[selected]['due']) < 0:
                selected = i
        if selected < 0:
            return
        job = self.jobs[selected]
        if s32(now - job['due']) > 1000:
            self.jobs[selected] = None
            return
        slot = self.find_pending_slot(job['dev'])
        if slot >= 0:
            p = self.pending[slot]
            self.send_lora_now('%d|%s|%s|%s' % (
                MSG_TYPE_COM, p['dev'], p['cmd'], p['val']), slot)
        else:
            out = []
            if batch_reply(self.batch, job['batchGeneration'], now, job['dev'],
                           CENTEN_LORA_TX_MAX, out) > 0:
                self.send_lora_now(out[0])
            elif self.time_valid:
                self.send_lora_now('%d|%lu|%s|' % (
                    MSG_TYPE_SYN_TIME, self.now_sec(), self.name))
            else:
                self._sync_warn(now, job['dev'])
        self.jobs[selected] = None

    def _sync_warn(self, now, dev):
        if self.elapsed(now, self.last_sync_warn) > 5000:
            self.last_sync_warn = now
            self._debug('[SYN] relay time invalid, skip 4|ts|%s', dev)

    # ---------- callname / 明文广播 / 管理帧 ----------
    def _expect(self, name):
        self._expected = name
        self._expected_tick = self.now_ms()
        self.relay_reasm = [None] * RELAY_SLOTS

    def _pull_busy(self):
        return bool(self._expected and u32(self.now_ms() - self._expected_tick) < RELAY_TIMEOUT_MS)

    def _control_busy(self):
        return (self.manage_tx or self.raw_tx or self.one_by_one_active or
                self.callname_send_pending or self.get_all_info_active or self._find_tx or self._pull_busy())

    def service_callname(self):
        if self.radio_tx_active or self.one_by_one_active:
            return
        if self.callname_send_pending:
            if not self.radio_enabled() or self.elapsed(self.now_ms(), self.callname_queued) >= 30000:
                self.callname_send_pending = 0
                self._queue_ble_reply('[SCAN] expired')
                return
            if self.protect_rx:
                return
            kind = self.callname_send_pending
            self.callname_send_pending = 0
            text = self.callname_send_text if kind == 2 else 'find'
            if not self.send_lora_now(text):
                self._queue_ble_reply('[SCAN] tx failed')
            elif kind == 1:
                self._find_tx = True
            else:
                self._expect(text.split('|')[0])
            return
        if self.callname_pending and due(self.now_ms(), self.callname_due):
            self.callname_pending = False
            self._name_tx = self.send_lora_now('name|%s' % self.name)

    def service_getallinfo(self):
        if not self.get_all_info_active or not due(self.now_ms(), self.get_all_info_until):
            return
        self.get_all_info_active = False
        self._debug('[ALLINFO] window closed, found=%u', len(self.found_names))
        def packet(rows):
            return json.dumps({'cmd':'rlist','info':rows}, separators=(',', ':'))
        rows = []
        for item in self.found_names:
            row = [item['name'], item['rssi'], item['snr']]
            if len(packet(rows + [row])) > 150:
                self._log(packet(rows))
                rows = []
            rows.append(row)
        self._log(packet(rows))


    def schedule_raw_broadcast(self, text, from_ble=False):
        if not self.radio_enabled():
            self._debug('[RAW] off')
            self._queue_ble_reply('[RAW] off')
            return
        if not text or len(text.encode()) > RAW_MAX:
            self._debug('[RAW] bad len %u', len(text or ''))
            self._queue_ble_reply('[RAW] invalid')
            return
        if self._control_busy():
            self._queue_ble_reply('[RAW] busy')
            return
        self.raw_tx = text
        self.raw_tx_due = self.now_ms()
        if text == 'find':
            self._clear_scan_notifications()
            self._ble_scan = from_ble
            self.found_names = []
            self._debug('[RAW] scan window 10s')
        self._debug('[RAW] queued %s', self.raw_tx)
        self._queue_ble_reply('[RAW] queued')

    def service_raw_broadcast(self):
        if not self.raw_tx or self.raw_tx_sending:
            return
        now = self.now_ms()
        if not self.radio_enabled() or self.elapsed(now, self.raw_tx_due) >= 30000:
            self.raw_tx = ''
            self._debug('[RAW] expired')
            return
        if self.radio_tx_active or self.one_by_one_active or (self.protect_rx and self.elapsed(now, self.uplink_ms) < 4000):
            return
        self.raw_tx_sending = self.send_lora_now(self.raw_tx)
        if not self.raw_tx_sending:
            self.raw_tx = ''
            self._queue_ble_reply('[RAW] tx failed')
        elif self.raw_tx == 'find':
            self._find_tx = True
        elif '|pull' in self.raw_tx:
            self._expect(self.raw_tx.split('|')[0])

    def valid_management(self, line):
        m = rm_parse(line, self.max_tx_power())
        if not m:
            return None
        if m['op'] == 'cent' and center_parse(m['value']) is None:
            return None
        return m

    def manage_received(self, frame):
        m = self.valid_management(frame)
        if not m or (not m['all'] and m['target'] != self.name):
            return
        self._debug('[RM RX] %s %s %s', m['target'], m['op'], m['value'])
        if m['op'] == 'read8':
            if self._control_busy():
                return
            status = self.cache_peek_status()
            if not status or len(status.encode()) >= RELAY_TEXT_MAX:
                return
            self.callname_pending = False
            self.one_by_one_active = True
            self.one_by_one_due = self.now_ms()
            self.relay_sid = (self.relay_sid + 1) % 36
            self.relay_send_rec = 0
            self.relay_send_idx = 1
            self.relay_send_buf = status
            self.relay_send_len = len(status.encode())
            self.relay_send_cnt = max(1, (self.relay_send_len + RELAY_CHUNK_MAX - 1) // RELAY_CHUNK_MAX)
            self.status_only = True
            return
        if m['op'] != 'info':
            req = {'deviceId': self.name, 'cmd': m['op'],
                   'value': ('%s=%s' % (self.name, m['value'])) if m['op'] == 'ren' else m['value'],
                   'timeMin': 0, 'pullImportant': False}
            self.execute_command(req, False, False)
        if m['item']:
            self.report_relay_item(m['item'], True)

    def manage_from_ble(self, raw_json, cmd):
        target = _json_get_string(raw_json, 'relay')
        op = _json_get_string(raw_json, 'op')
        if (target is None or op is None
                or (cmd['deviceId'] != self.name and not self.ble_alias_match(cmd['deviceId']))
                or target == self.name or '|' in target or '|' in op):
            self._queue_ble_reply('[RM] invalid')
            return
        check = 'R|%s|%s|%s' % (target, op, cmd['value'])
        if len(check.encode()) > RAW_MAX or not self.valid_management(check):
            self._queue_ble_reply('[RM] invalid')
            return
        if not self.radio_enabled():
            self._queue_ble_reply('[RM] off')
            return
        if self._control_busy():
            self._queue_ble_reply('[RM] busy')
            return
        self.manage_tx = check
        self.manage_due = self.now_ms()
        self._queue_ble_reply('[RM] queued')

    def service_management(self):
        if not self.manage_tx or self.manage_sending:
            return
        if self.manage_local:
            copy = self.manage_tx
            self.manage_tx = ''
            self.manage_local = False
            self.manage_received(copy)
            return
        now = self.now_ms()
        if not self.radio_enabled() or self.elapsed(now, self.manage_due) >= 30000:
            self.manage_tx = ''
            self._queue_ble_reply('[RM] expired')
            return
        if self.radio_tx_active or self.one_by_one_active or (self.protect_rx and self.elapsed(now, self.uplink_ms) < 4000):
            return
        self.manage_sending = self.send_lora_now(self.manage_tx)
        if not self.manage_sending:
            self.manage_tx = ''
            self._queue_ble_reply('[RM] tx failed')
        elif '|read8|' in self.manage_tx:
            self._expect(self.manage_tx.split('|')[1])

    def handle_raw_rx_frame(self, frame, rssi, snr):
        """空口明文帧统一分派入口（对标 ESP32 handle_raw_rx_frame）。"""
        self._debug('[RAW RX] %s rssi=%d snr=%d', frame, int(rssi), int(snr))
        if frame == 'find':
            if self.callname_pending or self._name_tx or self.one_by_one_active:
                return
            self.callname_pending = True
            self.callname_left = 2
            self.callname_due = u32(self.now_ms() + 3000 + random.randrange(3001))
            self._debug('[RXDBG] find -> reply x2 in %lus', (self.callname_due - self.now_ms()) // 1000)
            return
        if self.get_all_info_active and frame.startswith('name|'):
            nm = frame[5:]
            if not device_name_valid(nm) or due(self.now_ms(),self.get_all_info_until):
                return
            slot = -1
            for i, item in enumerate(self.found_names):
                if item['name'] == nm:
                    slot = i
                    break
            new = False
            if slot < 0 and len(self.found_names) < FOUND_NAME_MAX:
                self.found_names.append({'name': nm, 'rssi': int(rssi), 'snr': int(snr)})
                slot = len(self.found_names) - 1
                new = True
            if slot >= 0 and (new or int(rssi) > self.found_names[slot]['rssi']):
                # 同一中继双发：保留最强那次信号，不被较弱回包覆盖。
                self.found_names[slot]['rssi'] = int(rssi)
                self.found_names[slot]['snr'] = int(snr)
            if slot >= 0:
                best = self.found_names[slot]
                self._debug('[ALLINFO] %s rssi=%d snr=%d', frame, best['rssi'], best['snr'])
            return
        bar = frame.find('|')
        if (bar == len(self.name) and frame[:bar] == self.name
                and frame[bar:] in ('|pull', '|pull|125', '|pull|2')):
            if not self._control_busy():
                self.callname_pending = False
                self._pull_remaining = len(self.rx_cache)
                self.pull_important = (frame[bar:] == '|pull|125')
                self.pull_pair = None
                self._finish_notify(cancel=True)
                if frame[bar:] == '|pull|2':
                    # 从本次缓存单独生成发送队列，回传期间新入库的记录留给下一轮。
                    rows = list(reversed(self.rx_cache))
                    indices = _pair_indices(map(self._cache_frame, rows))
                    self.pull_pair = collections.deque(rows[i] for i in indices)
                    self.rx_cache.clear()
                    self.cache_revision += 1
                self.one_by_one_active = True
                self.one_by_one_due = self.now_ms()
                self.relay_sid = (self.relay_sid + 1) % 36
                self.relay_send_rec = self.relay_send_idx = 0
                self._debug('[ONE] newest first sid=%s filter=%s',
                            RELAY_CODES[self.relay_sid],
                            '2' if self.pull_pair is not None else '125' if self.pull_important else 'all')
            return

    # ---------- onebyone 发送 / 重组 ----------
    def service_onebyone(self):
        if not self.one_by_one_active or self.radio_tx_active:
            return
        if not self.radio_enabled():
            self._abort_pull()
            return
        if not due(self.now_ms(), self.one_by_one_due):
            return
        if self.relay_send_idx == 0:
            if self.status_only:
                self.status_only = False
                self.one_by_one_active = False
                self._radio_hw_wake()
                return
            while True:
                queue = self.pull_pair if self.pull_pair is not None else self.rx_cache
                if not queue or (self.pull_pair is None and self._pull_remaining <= 0):
                    self.pull_pair = None
                    for saved in self._oversized:
                        if len(self.rx_cache) < self.cache_limit:
                            self.rx_cache.appendleft(saved)
                    self._oversized.clear()
                    self.one_by_one_active = False
                    self._radio_hw_wake()
                    self._debug('[ONE] done, rx re-armed')
                    return
                if self.pull_pair is not None:
                    entry = queue.popleft()
                else:
                    self._pull_remaining = min(self._pull_remaining, len(queue)) - 1
                    entry = queue[self._pull_remaining]
                    del queue[self._pull_remaining]
                self.cache_revision += 1
                body, epoch = self._cache_frame(entry)
                if not self.pull_important or (
                        len(body) >= 2 and body[1] == '|' and body[0] in '125'):
                    self._pull_entry = entry
                    break
            self.relay_send_buf = '%s dev=%s t=%lu' % (body, self.name, epoch)
            sig_rssi = self._cache_signal(entry['text'], 'rssi')
            sig_snr = self._cache_signal(entry['text'], 'snr')
            if sig_rssi is not None:
                suffix = ' rrssi=%d rsnr=%d' % (
                    sig_rssi, sig_snr if sig_snr is not None else 0)
                if len((self.relay_send_buf + suffix).encode('utf-8')) < RELAY_TEXT_MAX:
                    self.relay_send_buf += suffix
            self.relay_send_len = len(self.relay_send_buf.encode('utf-8'))
            if self.relay_send_len >= RELAY_TEXT_MAX:
                self._relay_diag('[ONE] oversized record retained')
                self._oversized.append(self._pull_entry)
                self._pull_entry = None
                return
            self.relay_send_cnt = (self.relay_send_len + RELAY_CHUNK_MAX - 1) // RELAY_CHUNK_MAX
            self.relay_send_idx = 1
        idx = self.relay_send_idx
        off = (idx - 1) * RELAY_CHUNK_MAX
        chunk = self.relay_send_buf.encode('utf-8')[off:off + RELAY_CHUNK_MAX]
        header = '3|%s|%s|%d/%d|' % (RELAY_CODES[self.relay_sid],
                                     RELAY_CODES[self.relay_send_rec], idx, self.relay_send_cnt)
        out = header + chunk.decode('utf-8', errors='surrogateescape')
        self._pull_last_tx = idx == self.relay_send_cnt and self._pull_entry is not None
        if not self.send_lora_now(out):
            self._abort_pull()
            self._radio_hw_wake()
            return
        self._fragment_tx = True
        self.one_by_one_due = u32(self.now_ms() + RELAY_SEND_GAP_MS)

    def _relay_diag(self, line):
        # 诊断只在 PI 记录，不向小程序注入分片或调试文本。
        if self.log_cb:
            self.log_cb(line)

    def relay_reasm_feed(self, frame, rssi, snr):
        # ESP32 按字节切分。必须先收齐再解码，片内可含竖线和半个 UTF-8 字符。
        if isinstance(frame, str):
            frame = frame.encode('utf-8')
        m = re.match(rb'^3[|]([0-9A-Z])[|]([0-9A-Z])[|]([1-8])/([1-8])[|]', frame)
        if not m:
            self._relay_diag('[RELAY RX] invalid header len=%d' % len(frame))
            return
        sid, rec = m[1].decode(), m[2].decode()
        idx, cnt = int(m[3]), int(m[4])
        chunk = frame[m.end():]
        n = len(chunk)
        if idx > cnt or not 0 < n <= RELAY_CHUNK_MAX or b'\x00' in chunk:
            self._relay_diag('[RELAY RX] invalid length sid=%s rec=%s part=%d/%d n=%d'
                             % (sid, rec, idx, cnt, n))
            return
        now = self.now_ms()
        self.service_relay_reasm()
        if self._expected:
            self._expected_tick = now
        slots = self.relay_reasm
        pos = next((i for i,r in enumerate(slots) if r and r['sid']==sid and r['rec']==rec), None)
        if pos is None:
            if None in slots:
                pos = slots.index(None)
            else:
                pos = max(range(len(slots)), key=lambda i: u32(now - slots[i]['stamp']))
                self._relay_diag('[RELAY DROP] slot-full rec=%s' % slots[pos]['rec'])
            slots[pos] = dict(sid=sid, rec=rec, stamp=now, chunks=[None] * cnt)
        slot = slots[pos]
        chunks = slot['chunks']
        if len(chunks) != cnt or (chunks[idx-1] is not None and chunks[idx-1] != chunk):
            # 不把长度冲突或内容矛盾的同编号片拼到一起。
            self._relay_diag('[RELAY DROP] conflicting sid=%s rec=%s' % (sid,rec))
            slots[pos] = None
            return
        if chunks[idx-1] is not None:
            return
        chunks[idx-1] = chunk
        slot['stamp'] = now
        if self._relay_diag_count < 18:
            self._relay_diag('[RELAY RX] sid=%s rec=%s part=%d/%d n=%d' % (sid,rec,idx,cnt,n))
            self._relay_diag_count += 1
        if None in chunks:
            return
        total = sum(len(c) for c in chunks)
        if total >= RELAY_TEXT_MAX:
            slots[pos] = None
            return
        slots[pos] = None
        text = _decode_text(b''.join(chunks))
        if self._expected:
            via = re.search(r' dev=([^ ]+)',text)
            if not via or via[1] != self._expected:
                self._relay_diag('[RELAY DROP] unexpected sender')
                return
        orig_rssi = self._cache_signal(text, 'rrssi')
        orig_snr = self._cache_signal(text, 'rsnr')
        if orig_rssi is not None:
            rssi = orig_rssi
        if orig_snr is not None:
            snr = orig_snr
        text = re.sub(r'\s+rrssi=-?\d+', '', text)
        text = re.sub(r'\s+rsnr=-?\d+', '', text)
        self._debug('[RELAY] %s rssi=%d snr=%d', text, int(rssi), int(snr))

    def service_relay_reasm(self):
        now = self.now_ms()
        if self._expected and not self._pull_busy():
            self._expect('')
        for i, r in enumerate(self.relay_reasm):
            if r and u32(now - r['stamp']) >= RELAY_TIMEOUT_MS:
                missing = ','.join(str(j+1) for j,b in enumerate(r['chunks']) if b is None)
                self._relay_diag('[RELAY DROP] sid=%s rec=%s timeout missing=%s total=%d' %
                                 (r['sid'], r['rec'], missing, len(r['chunks'])))
                self.relay_reasm[i] = None

    # ---------- 坐标与时间段处理 ----------
    def restore_rel_coord(self, seg):
        if not self.center_valid or len(seg) < 3 or '.' in seg[2]:
            return
        if ',' not in seg[2]:
            return
        a, b = seg[2].split(',', 1)
        try:
            dlat = int(a, 10)
            dlng = int(b, 10)
        except ValueError:
            return
        if not (-18000000 <= dlat <= 18000000 and -36000000 <= dlng <= 36000000):
            return
        lat = self.center_lat_i + dlat
        lng = self.center_lng_i + dlng
        if not (-9000000 <= lat <= 9000000 and -18000000 <= lng <= 18000000):
            return
        seg[2] = '%s,%s' % (coord1e5_str(lat), coord1e5_str(lng))

    def replace_time_segment(self, seg):
        if len(seg) < 3 or not seg[2]:
            return
        field = seg[2]
        if not all('0' <= c <= '9' for c in field):
            return
        if len(field) >= 10:
            seg[2] = str(int(field))
            return
        now_sec = self.now_sec()
        if not now_sec:
            return
        day_sec = int(field)
        dt = datetime.datetime.fromtimestamp(now_sec, datetime.timezone.utc)
        base = datetime.datetime(dt.year, dt.month, dt.day, tzinfo=datetime.timezone.utc)
        ts = datetime_utc(dt.year, dt.month, dt.day,
                          day_sec // 3600, (day_sec % 3600) // 60, day_sec % 60)
        if ts is not None:
            seg[2] = str(ts)

    # ---------- LoRa 接收（对标 centen_on_lora_rx） ----------
    def on_lora_rx(self, payload, rssi, snr):
        if not self.radio_enabled():
            return {'accepted':False, 'reason':'window'}
        body, err = _checked_body(payload)
        if err:
            self.stats['rejected'] += 1
            if payload and bytes(payload[:2]) == b'3|':
                self._relay_diag('[RELAY RX] reject=%s len=%d' % (err, len(payload)))
            return {'accepted': False, 'reason': err}
        if body.startswith(b'3|'):
            self.relay_reasm_feed(body, rssi, snr)
            return {'accepted': True, 'kind': '3'}
        frame = _decode_text(body)
        if frame.startswith('R|'):
            if len(frame) + 2 <= CENTEN_LORA_TX_MAX:
                self.manage_received(frame)
            return {'accepted': True, 'kind': 'R'}
        if frame.startswith('%d|' % MSG_TYPE_RELAY_CMD):
            if len(frame) <= FWD_TEXT_MAX:
                result = fwd_receive_batch(self.batch, self.fwd_seen, frame, self.now_ms())
                if result:
                    if result == 1:
                        self.batch_fwd['attempts'] = 0
                    self._debug('[FWD RX] batch=%d %s', result, frame)
                    return {'accepted': True, 'kind': 'fwd_batch'}
                seg = split_pipe(frame)
                if (len(seg) == 5 and seg[0] == '7'
                        and frame_field_valid(seg[1], True)
                        and frame_field_valid(seg[2], True)
                        and frame_field_valid(seg[3], False)
                        and len(seg[1]) < 32 and len(seg[2]) < 24 and len(seg[3]) < 32
                        and fwd_minutes(seg[4]) is not None):
                    time_min = fwd_minutes(seg[4])
                    if seg[2] != 'batch' and self.cache_pending(seg[1], seg[2], seg[3], time_min):
                        self._debug('[RELAY CMD] %s rssi=%d snr=%d', frame, int(rssi), int(snr))
                    else:
                        self._debug('[RELAY CMD] reject %s', frame)
                else:
                    self._debug('[RELAY CMD] bad %s', frame)
            return {'accepted': True, 'kind': '7'}

        if not (len(frame) >= 2 and '1' <= frame[0] <= '9' and frame[1] == '|'):
            self.handle_raw_rx_frame(frame, rssi, snr)
            return {'accepted': True, 'kind': 'raw'}

        seg = split_pipe(frame)
        if len(seg) < 2 or not seg[1] or len(seg[1]) >= 32:
            return {'accepted': False, 'reason': 'device'}
        dtype = int(frame[0])
        # 类型 4 对时帧：本机未对时时学习帧内时间
        if dtype == MSG_TYPE_SYN_TIME and not self.time_valid and seg[1]:
            ts = parse_uint(seg[1], 1, 0xFFFFFFFF)
            if ts and ts > MIN_VALID_EPOCH:
                self.apply_nettime(ts)
                self._debug('[TIME] sync from lora %s -> %lu', frame, ts)
        if dtype in (MSG_TYPE_GPS, MSG_TYPE_UP_GPS):
            self.restore_rel_coord(seg)
        if dtype == MSG_TYPE_TIME:
            self.replace_time_segment(seg)
        rebuilt = '|'.join(seg)
        self.last_lora_rx_tick = self.now_ms()
        report_allowed = uplink_filter_accept(rebuilt, self.filt)

        if report_allowed:
            self._debug('[LORA RX] %s dev=%s t=%lu rssi=%d snr=%d',
                        rebuilt, self.name, self.now_sec(), int(rssi), int(snr))
        if report_allowed and dtype in (MSG_TYPE_GPS, MSG_TYPE_TIME, MSG_TYPE_UP_GPS,
                                        MSG_TYPE_CONFIG, MSG_TYPE_READINFO):
            self.stats['uplinks'] += 1
            self.stats['lastRx'] = self.now_ms()
            self.stats['rssi'] = int(rssi)
            self.stats['snr'] = int(snr)
            self.send_to_dtu(rebuilt, int(rssi), int(snr))
        if dtype in (MSG_TYPE_GPS, MSG_TYPE_TIME):
            now = self.now_ms()
            self.protect_rx = True
            self.uplink_ms = now
            gen = batch_for_uplink(self.batch, now, seg[1], CENTEN_LORA_TX_MAX)
            has_command = self.find_pending_slot(seg[1]) >= 0 or bool(gen)
            if has_command or self.time_valid:
                self.schedule_reply(seg[1], has_command, gen)
            else:
                self._sync_warn(now, seg[1])
        return {'accepted': True, 'kind': 'lora', 'type': dtype, 'report': rebuilt}

    # ---------- 指令解析与执行 ----------
    def parse_command(self, raw, with_scope=False):
        if not isinstance(raw, str) or not raw.startswith('{'):
            return None
        inner = _json_get_string(raw, 'cominfo')
        src = inner if inner is not None and inner != '' else raw
        try:
            obj = json.loads(src)
        except (ValueError, TypeError):
            return None
        if not isinstance(obj, dict):
            return None
        cmd = obj.get('cmd')
        if not isinstance(cmd, str):
            return None
        dev = obj.get('deviceId')
        if dev is None:
            dev = self.name
        elif not isinstance(dev, str):
            return None
        val = obj.get('value', '')
        if isinstance(val, bool) or val is None:
            val = ''
        elif not isinstance(val, str):
            val = str(val)
        tm = obj.get('time', 0)
        if isinstance(tm, bool):
            return None
        try:
            time_min = int(tm)
        except (ValueError, TypeError):
            return None
        if not (0 <= time_min <= 120):
            return None
        if not ident_valid(cmd):
            return None
        scope = -1
        pull_important = False
        if with_scope:
            if cmd == 'pull':
                filt = obj.get('filter')
                if filt is not None and filt not in ('125', '2'):
                    return None
                pull_important = (filt == '125')
            fwd = obj.get('fwd')
            if fwd is not None and fwd not in (0, 1, '0', '1'):
                return None
            scope = -1 if fwd is None else int(fwd)
        if not ident_valid(dev) and not (with_scope and self.ble_alias_match(dev)):
            return None
        if cmd == 'raw' and (dev == self.name or (with_scope and self.ble_alias_match(dev))):
            if not val or len(val.encode()) > RAW_MAX or not all(32 <= ord(c) <= 126 for c in val):
                return None
        elif not frame_field_valid(val, False):
            return None
        return {'cmd': cmd, 'deviceId': dev, 'value': val,
                'timeMin': time_min, 'pullImportant': pull_important,
                'pullPair': with_scope and cmd == 'pull' and obj.get('filter') == '2',
                'scope': scope}

    def process_command_frame(self, raw, from_ble=False):
        if not isinstance(raw, str) or not raw.startswith('{'):
            return False
        if from_ble and self.wifi_handle_command(raw):
            return True
        if from_ble and self.aliyun_handle_command(raw):
            return True
        if from_ble:
            dt = _json_get_string(raw, 'time')
            if dt and ':' in dt:
                ts = parse_datetime_string(dt)
                if ts:
                    self.apply_nettime(ts)
                    self._debug('[TIME] sync from app %s -> %lu', dt, ts)
                    return True
        cmd = self.parse_command(raw, with_scope=from_ble)
        if not cmd:
            self._debug('[CMD] bad cmd')
            return False
        self._debug('[DBG CMD] %s', cmd['cmd'])
        if cmd['cmd'] == 'rc':
            if from_ble:
                self.manage_from_ble(raw, cmd)
            return True
        if (cmd['deviceId'] != self.name and not (from_ble and self.ble_alias_match(cmd['deviceId']))
                and cmd['cmd'] not in ('bind', 'bindDeviceId')):
            if cmd['cmd'] == 'batch':
                return True
            scope = cmd['scope']
            self.accept_single(cmd['deviceId'], cmd['cmd'], cmd['value'], cmd['timeMin'],
                               from_ble, scope != 0)
            return True
        if cmd['cmd'] == 'raw':
            self.schedule_raw_broadcast(cmd['value'], from_ble=from_ble)
            return True
        forward = from_ble and (cmd['scope'] == 1 or (cmd['scope'] < 0 and cmd['cmd'] != 'batch'))
        self.execute_command(cmd, from_ble, forward)
        return True

    def execute_command(self, cmd, from_ble=False, forward=False):
        self.command_reply_depth += 1
        try:
            self.execute_command_impl(cmd, from_ble, forward)
        finally:
            self.command_reply_depth = max(0, self.command_reply_depth - 1)

    def execute_command_impl(self, cmd, from_ble=False, forward=False):
        c = cmd['cmd']
        v = cmd['value']
        # 命令别名：兼容旧 Pi / 桌面端与 ESP32 小程序指令名
        aliases = {
            'bindDeviceId': 'bind', 'relayreboot': 'reset', 'mapcenter': 'cent',
            'A': 'cfg', 'lorasw': 'rfsw', 'txpower': 'pwr', 'lorahz': 'freq',
            'realyname': 'ren', 'debug': 'dbg', 'action': 'action',
            'readinfo': 'readinfo', 'gpstm': 'gpstm',
        }
        c = aliases.get(c, c)

        if c == 'bind':
            if device_name_valid(v) and v != self.name:
                prev = self.name
                self.name = v
                if not self._save('centen_name', v):
                    self.name = prev
                    status = 'save failed'
                else:
                    status = 'saved'
                    self.change_cache()
            else:
                status = 'unchanged' if v == self.name else 'invalid'
            self._debug('[CMD] bindid %s %s', v, status)
            self.send_frame_to_dtu('%d|%s|bindid' % (MSG_TYPE_READINFO, self.name))
        elif c == 'reset':
            self._debug('[CMD] boot')
            self.save_settings()
            if self.reboot_ext:
                try:
                    self.reboot_ext('reset')
                except Exception as exc:
                    self._debug('[BOOT] restart err: %s', exc)
        elif c == 'cent':
            parsed = center_parse(v)
            if parsed:
                lat_i = int(parsed[0] * 100000.0 + (0.5 if parsed[0] >= 0 else -0.5))
                lng_i = int(parsed[1] * 100000.0 + (0.5 if parsed[1] >= 0 else -0.5))
                self.center = '%s,%s' % (coord1e5_str(lat_i), coord1e5_str(lng_i))
                self.sync_relay_center()
                self._save('centen_center', self.center)
                self._debug('[CMD] center %s', self.center)
            else:
                self._debug('[CMD] center bad')
            self.send_center()
        elif c == 'cfg':
            if config_valid(v) and config_windows_valid(v):
                self.config = v
                self._save('centen_cfg', v)
                self.send_config()
                self._debug('[CMD] cfg %s', self.config)
            else:
                self._debug('[CMD] badwin %s', v)
        elif c == 'batch':
            self.accept_batch(v, cmd['timeMin'], from_ble, forward)
        elif c == 'rfsw':
            on = parse_uint(v, 0, 1)
            if on is None:
                return True
            if on and not self.in_lora_window():
                self._debug('[CMD] rfsw no')
            else:
                self.radio_wake() if on else self.radio_sleep()
                self._debug('[CMD] rf %s', 'on' if on else 'off')
        elif c == 'pwr':
            p = parse_uint(v, 1, self.max_tx_power())
            if p is None:
                return True
            self.tx_power = p
            self.power_dirty = True
            self._save('centen_power', p)
            self._debug('[CMD] txp %u', p)
        elif c == 'freq':
            mhz = parse_uint(v, 400, 960)
            if mhz:
                self.freq_hz = mhz * 1000000
                self.change_cache()
                max_p = self.max_tx_power()
                if self.tx_power > max_p:
                    self.tx_power = max_p
                    self.power_dirty = True
                    self._save('centen_power', self.tx_power)
                self._save('centen_freq', self.freq_hz)
                if self.radio:
                    try:
                        if self.lora_sw:
                            self.radio.set_freq(self.freq_hz)
                        else:
                            self.radio.freq_hz = self.freq_hz
                    except Exception as exc:
                        self._debug('[RF] set_freq: %s', exc)
                self._debug('[CMD] freq %luMHz, boot', self.freq_hz // 1000000)
                if self.reboot_ext:
                    try:
                        self.reboot_ext('freq')
                    except Exception as exc:
                        self._debug('[BOOT] restart err: %s', exc)
            else:
                self._debug('[CMD] freq bad %s (400-960MHz)', v)
        elif c == 'cache':
            lim = parse_uint(v, CACHE_LIMIT_MIN, CACHE_LIMIT_MAX)
            if lim:
                self.cache_limit = lim
                while len(self.rx_cache) > lim:
                    self.rx_cache.popleft()
                self.cache_revision += 1
                self._save('centen_climit', lim)
                self._debug('[CMD] cache limit %u', lim)
            else:
                self._debug('[CMD] cache bad %s', v)
        elif c == 'filt':
            # 上行设备名前缀白名单（V3/V4/...，大小写不敏感），空=全部；只门控收到的 LoRa 上行
            if uplink_filter_valid(v):
                self.filt = v
                self._save('centen_filt', v)
                self._debug('[CMD] filt %s', v or '(all)')
                self.send_frame_to_dtu('%d|%s|filt|%s|' % (
                    MSG_TYPE_READINFO, self.name, v))
            else:
                self._debug('[CMD] filt bad')
        elif c == 'info':
            if not self.relay_query_start(self.relay_info, v, self.now_ms()):
                self._debug('[INFO] expected 0..%d', INFO_LAST)
            else:
                self.service_relay_info()
        elif c == 'scan':
            if self._control_busy() or not self.radio_enabled():
                self._queue_ble_reply('[SCAN] busy/off')
                return False
            self.callname_queued = self.now_ms()
            self._clear_scan_notifications()
            self._ble_scan = from_ble
            self.callname_send_pending = 1
            self.found_names = []
            self._debug('[CMD] scan -> find, rx window 10s')
        elif c == 'pull':
            if self._control_busy() or not self.radio_enabled():
                self._queue_ble_reply('[ONE] busy/off')
                return False
            self.callname_queued = self.now_ms()
            found = any(x['name'] == v for x in self.found_names)
            if not found:
                self._debug('[CMD] pull bad name: %s', v)
            else:
                suffix = '|pull|2' if cmd.get('pullPair') else '|pull|125' if cmd.get('pullImportant') else '|pull'
                if len(v) + len(suffix) > FWD_TEXT_MAX:
                    self._debug('[CMD] pull name too long')
                    return True
                self.callname_send_text = v + suffix
                self.callname_send_pending = 2
                self._debug('[CMD] pull -> %s', self.callname_send_text)
        elif c == 'dbg':
            d = parse_uint(v, 0, 2)
            if d is not None:
                self._debug('[CMD] dbg %u', d)
        elif c == 'ren':
            if '=' in v:
                target, new_name = v.split('=', 1)
                self._debug('[CMD] rn %s=%s', target, new_name)
                if target == self.name or (from_ble and self.ble_alias_match(target)):
                    if new_name == self.name:
                        self._debug('[CMD] rn unchanged')
                    elif not device_name_valid(new_name):
                        self._debug('[CMD] rn bad name')
                    else:
                        self.name = new_name
                        self.change_cache()
                        self._save('centen_name', new_name)
                        self._debug('[CMD] relay renamed -> %s, boot', new_name)
                        # 对标 ESP32 esp_restart()：BLE 广播名在启动时固定，重启后用新名字广播
                        if self.reboot_ext:
                            try:
                                self.reboot_ext('ren')
                            except Exception as exc:
                                self._debug('[BOOT] restart err: %s', exc)
                else:
                    self.accept_single(target, 'ren', new_name, cmd['timeMin'], from_ble, forward)
            else:
                self._debug('[CMD] ren bad')
        elif c == 'gpstm':
            timeout = parse_uint(v, 0, 120)
            if timeout is not None:
                self.gpstm_active = True
                self.gpstm_recv_tick = self.now_ms()
                self.gpstm_timeout_min = timeout if timeout != 0 else 30
                self._debug('[DTU] gpstm %d', self.gpstm_timeout_min)
        elif c == 'readinfo':
            self._debug('[REC] boot=0 streak=0 rf_fail=0 uart_rebuild=0 dtu_auto=0')
            self.send_frame_to_dtu('8|%s|INFO|0T|%uHZ|%udbm|%s|%lu|' % (
                self.name, self.freq_hz // 1000000, self.tx_power, RELAY_VERSION, self.send_count))
            self.send_frame_to_dtu('8|%s|ICCID||' % self.name)
            self.send_frame_to_dtu('8|%s|IMSI||' % self.name)
        elif c == 'action':
            if v == 'restdtu':
                self._debug('[DTU] action restdtu (Pi无DTU，忽略)')
            else:
                self._debug('[DTU] action ? %s', v)
        else:
            self._debug('[CMD] ? %s', c)

    def relay_query_start(self, q, value, now):
        n = 0
        if value:
            n = parse_uint(value, 0, INFO_LAST)
            if n is None or (value[0] == '0' and len(value) > 1):
                return False
        q['start'] = now
        q['all'] = (n == 0)
        q['sent'] = False
        q['item'] = n if n else 1
        return True

    def _report_view(self):
        now = self.now_ms()
        return {'name': self.name, 'version': RELAY_VERSION, 'board': 'RPI4B',
                'iccid': self.iccid, 'imsi': self.imsi, 'cfg': self.config,
                'center': self.center, 'freqHz': self.freq_hz, 'power': self.tx_power,
                'count': self.send_count, 'now': now,
                'uptimeSec': (self.elapsed(now, self.boot_ms)) // 1000,
                'rfOn': 1 if self.radio_enabled() else 0, 'synced': 1 if self.time_valid else 0,
                'csq': self.csq, 'queued': 0, 'cached': len(self.cache_snapshot()),
                'limit': self.cache_limit,
                'pending': sum(1 for i in range(CENTEN_PENDING_MAX) if self.pending_valid(i)),
                'batch': self.batch.get('tail', ''), 'remainingSec': 0,
                'filt': self.filt}

    def service_relay_info(self):
        q = self.relay_info
        if not q.get('item'):
            return
        now = self.now_ms()
        if self.elapsed(now, q['start']) >= INFO_DEADLINE_MS:
            q['item'] = 0
            return
        if q['sent'] and self.elapsed(now, q['last']) < INFO_GAP_MS:
            return
        self.report_relay_item(q['item'], False)
        item = q['item']
        q['last'] = now
        q['sent'] = True
        q['item'] = item + 1 if (q['all'] and item < INFO_LAST) else 0

    def report_relay_item(self, item, cache):
        now = self.now_ms()
        active = batch_active(self.batch, now)
        view = self._report_view()
        if item == 11 and active:
            view['remainingSec'] = (self.batch['duration'] - u32(now - self.batch['start']) + 999) // 1000
        text = relay_info_frame(item, view, self.stats)
        if not text:
            return
        if cache:
            self._cache_lora_rx('[LORA RX] %s dev=%s t=0' % (text, self.name))
        self.command_reply_depth += 1
        self.send_frame_to_dtu(text)
        self.command_reply_depth -= 1

    def report_boot_reason(self):
        if not self.boot_report_pending:
            return
        if self.reboot_reason:
            self.send_frame_to_dtu('%d|%s|RECBOOT|%u|' % (
                MSG_TYPE_READINFO, self.name, self.reboot_reason))
            self.reboot_reason = 0
        self.boot_report_pending = False

    def service_sync_report(self):
        if not self.sync_report_pending or not self.time_valid or not self.cloud_window_open():
            return
        if not self.cloud_ready and not due(self.now_ms(), self.sync_report_due):
            return
        self.sync_report_pending = False
        self.send_time_sync_to_dtu()
        self.report_boot_reason()
        if self.config_boot_sent:
            self.config_boot_sent = False
            self.send_config()

    def service_periodic_report(self):
        if not self.time_valid or not self.in_dtu_window():
            self.periodic_report_armed = False
            return
        now = self.now_ms()
        if not self.periodic_report_armed:
            self.periodic_report_tick = now
            self.periodic_report_armed = True
            return
        interval = (config_period(self.config) or 0) * 60000
        if interval < 60000 or interval > 3600000:
            return
        if self.elapsed(now, self.periodic_report_tick) < interval:
            return
        self.send_time_sync_to_dtu()
        self.periodic_report_tick = now
        self._debug('[REPORT] periodic time sync')

    def service_pending_cleanup(self):
        now = self.now_ms()
        if self.elapsed(now, self.pending_clean_tick) < 30000:
            return
        batch_active(self.batch, now)
        latest = self.fwd_seen.get((self.fwd_seen['next'] - 1) % 8)
        if latest and u32(now - latest['tick']) >= FWD_SEEN_MS:
            self.fwd_seen = {'next': 0}
        self.pending_clean_tick = now
        for i in range(CENTEN_PENDING_MAX):
            self.pending_valid(i)

    def service_relay_fwd(self):
        now = self.now_ms()
        if self.protect_rx and self.elapsed(now, self.uplink_ms) >= 4000:
            self.protect_rx = False
        b = self.batch_fwd
        elapsed = u32(now - b['start'])
        if b['attempts'] and ((b['duration'] and elapsed >= b['duration'])
                              or (b['attempts'] == 1 and u32(now - b['first']) >= FWD_REPEAT_LIMIT)
                              or (not b['duration'] and elapsed >= 30000)):
            if b['attempts'] == 2:
                self.fwd_error('广播等待超时，未分发')
            b['attempts'] = 0
        if self.radio_tx_active or self.one_by_one_active or not self.radio_enabled() or self.protect_rx:
            return
        if b['attempts'] and due(now, b['due']):
            left = (b['duration'] - elapsed) // 1000 if b['duration'] else 0
            frame = fwd_batch(b['id'], left, b['spec']) if (not b['duration'] or left) else ''
            if frame:
                self._debug('[FWD] %s (%s)', frame, b['spec'])
                self.send_lora_now(frame)
                b['attempts'] -= 1
                if b['attempts']:
                    b['first'] = now
                    b['due'] = u32(now + 5000 + random.randrange(5001))
                return
            b['attempts'] = 0
        selected = -1
        for i, f in enumerate(self.relay_fwd):
            if not f or not f['used']:
                continue
            if f['timed'] and due(now, f['expire']):
                f['used'] = False
                self._debug('[FWD] exp %s', f['dev'])
                continue
            if selected < 0 or s32(f['seq'] - self.relay_fwd[selected]['seq']) < 0:
                selected = i
        if selected < 0:
            return
        f = self.relay_fwd[selected]
        remain_min = 0
        if f['timed']:
            left = s32(f['expire'] - now)
            if left <= 0:
                f['used'] = False
                return
            remain_min = min(120, max(1, (left + 59999) // 60000))
        f['used'] = False
        out = fwd_single(f['dev'], f['cmd'], f['val'], remain_min)
        if not out:
            self.fwd_error('指令超过 LoRa 单帧上限，未转发')
            return
        self._debug('[FWD] %s', out)
        self.send_lora_now(out)

    def service_windows(self):
        now = self.now_ms()
        if self.elapsed(now, self.last_sec_check) < 1000:
            return
        self.last_sec_check = now
        lora = self.in_lora_window()
        dtu = self.in_dtu_window()
        self.prev_lora_win = lora
        self.prev_dtu_win = dtu
        self.cloud_allowed = self.cloud_window_open()
        if not self.cloud_allowed:
            self.cloud_rx_queue.clear()
        if not lora and not self.radio_tx_active:
            self._abort_pull()
            self.callname_pending = False
            self.get_all_info_active = False
            self._expect('')
            if not self.window_asleep:
                if self.radio and self.lora_sw:
                    self.radio.sleep()
                self.window_asleep = True
        elif lora and self.window_asleep:
            self.window_asleep = False
            if self.lora_sw:
                self._radio_hw_wake()
        if lora and self.lora_sw:
            if not self.last_lora_rx_tick:
                self.last_lora_rx_tick = now
            elif (u32(self.elapsed(now, self.last_lora_rx_tick)) >= LORA_SILENT_REPORT_MS
                  and not self.radio_tx_active and not self.one_by_one_active):
                self.send_to_dtu('8|%s|DTUSILENT|%lus|' % (
                    self.name, (self.elapsed(now, self.last_lora_rx_tick)) // 1000), 0, 0)
                self._debug('[DTU SILENT] %lus no lora frame, re-arm rx',
                            (self.elapsed(now, self.last_lora_rx_tick)) // 1000)
                self._radio_hw_wake()
                self.last_lora_rx_tick = now
        else:
            self.last_lora_rx_tick = now
        if not self.radio_tx_active:
            self.last_healthy = now

    def _finish_notify(self, cancel=False):
        if self._ble_sending is None:
            return True
        future, queue, head = self._ble_sending
        if cancel:
            future.cancel()
        if not future.done():
            return False
        self._ble_sending = None
        if not future.cancelled() and not future.exception() and future.result():
            if queue and queue[0] is head:
                queue.popleft()
                if queue is self.rx_cache:
                    self.cache_revision += 1
        self.ble_notify_tick = self.now_ms()
        return True

    def _submit_notify(self, queue, now):
        head = queue[0]
        text = head['text'] if queue is self.rx_cache else head
        self.ble_notify_tick = now
        submitted = self.ble_notify_ext(text)
        if isinstance(submitted, Future):
            self._ble_sending = (submitted, queue, head)
        elif submitted is not False:
            queue.popleft()
            if queue is self.rx_cache:
                self.cache_revision += 1

    def service_ble_notify(self):
        if (not self._finish_notify() or not self.ble_linked or not self.ble_notify_ext
                or self._ble_applied != self._ble_session):
            return
        now = self.now_ms()
        if u32(now - self.ble_notify_tick) < 30:
            return
        if self.ble_force_queue:
            self._submit_notify(self.ble_force_queue, now)
        elif self.ble_reply_queue:
            self._submit_notify(self.ble_reply_queue, now)
        elif not self.ble_push_enabled:
            self.ble_queue.clear()
        elif (self.ble_replay_active and self.rx_cache and not self.one_by_one_active
              and u32(now - self.ble_replay_tick) >= 500):
            self.service_ble_replay()
        elif self.ble_queue:
            self._submit_notify(self.ble_queue, now)

    def service_ble_replay(self):
        """对标 service_ble_replay：syncing:true 后每 500ms 推一条历史缓存。"""
        if (not self.ble_replay_active or not self.ble_linked
                or not self.ble_push_enabled or self.one_by_one_active
                or not self.ble_notify_ext):
            return
        now = self.now_ms()
        if (self._ble_sending or self.ble_force_queue or self.ble_reply_queue or
                u32(now - self.ble_notify_tick) < 30 or u32(now - self.ble_replay_tick) < 500):
            return
        if not self.rx_cache:
            self.ble_replay_active = False
            return
        self._submit_notify(self.rx_cache, now)
        self.ble_replay_tick = now

    def loop(self):
        """主循环一次 tick；由外部线程每 ~3ms 调用。"""
        self.service_ble_rx()
        self.service_wifi()
        now = self.now_ms()
        if self.power_dirty and not self.radio_tx_active:
            self.power_dirty = False
            if self.radio:
                try:
                    self.radio.set_power(self.tx_power)
                except Exception as exc:
                    self._debug('[RF] set_power: %s', exc)
            if self.radio_enabled() and not self.one_by_one_active:
                self.radio_wake()
        self.service_sync_report()
        self.service_periodic_report()
        self.service_pending_cleanup()
        self.service_relay_info()
        self.service_replies()
        self.service_management()
        self.service_raw_broadcast()
        self.service_relay_fwd()
        self.service_callname()
        self.service_getallinfo()
        self.service_onebyone()
        self.service_relay_reasm()
        self.service_windows()
        self.service_ble_notify()
        self.service_cloud_rx()
        if self.radio_tx_active and s32(self.now_ms() - self.radio_tx_tick) > 3000:
            self.on_lora_tx_timeout()
