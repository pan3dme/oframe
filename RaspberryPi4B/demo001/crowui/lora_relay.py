# -*- coding: utf-8 -*-
"""LoRa 中继协议引擎：复刻 STM32_LORA_CENTEN 的接收、中继、下发与对时逻辑。

Pi 没有 4G DTU，DTU 上报通过 upload_cb 交给现有云端 insertlog 队列。
本模块不依赖 Qt/硬件，便于单元测试。
"""

from collections import deque
import datetime
import json
import math
import time


MSG_TYPE_GPS = 1
MSG_TYPE_TIME = 2
MSG_TYPE_BATTERY = 3
MSG_TYPE_SYN_TIME = 4
MSG_TYPE_UP_GPS = 5
MSG_TYPE_CONFIG = 6
MSG_TYPE_SYN_UP_TIME = 7
MSG_TYPE_READINFO = 8
MSG_TYPE_COM = 9

UPLOAD_TYPES = (MSG_TYPE_GPS, MSG_TYPE_TIME, MSG_TYPE_UP_GPS,
                MSG_TYPE_CONFIG, MSG_TYPE_READINFO)

RX_LEN = 96
CENTEN_LORA_TX_MAX = 36
CENTEN_RELAY_FRAME_SIZE = 33
CENTEN_COMMAND_FRAME_SIZE = 100
RELAY_CACHE_BYTES = 3200
RELAY_CACHE_LIMIT = 100
RELAY_CHUNK = 22
RELAY_GAP_MS = 250
RELAY_RECORD_SIZE = 120
LORA_CMD_DELAY_MS = 800
LORA_SYNCTIME_DELAY_MS = 2300
LORA_JOB_COUNT = 8
PENDING_CMD_MAX_SLOTS = 30
LORA_BOOT_GRACE_MS = 300000
LORA_SILENT_REPORT_MS = 600000
DEMO_VER = 'V1.6'
BATTERY_DEFAULT = 85

TIME_DICT = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
RELAY_CODES = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'


def relay_stdout(text):
    """统一中继终端输出：与 CENTEN 串口 printf 使用同一批 [TAG] 文本。"""
    try:
        print(text, flush=True)
    except Exception:
        pass


def now_epoch():
    """Pi 当前时间对应的北京时间戳（与 CENTEN getCurrentTimestamp 约定一致）。"""
    return int(time.time()) + 8 * 3600


# 北京时间戳低于该值视为尚未对时（1970/开机初始时间等），不能用于缓存时间戳。
# 2020-01-01 00:00:00 按 now_epoch() 约定换算后的数值。
MIN_VALID_EPOCH = 1577836800


def is_valid_epoch(epoch):
    """本地北京时间戳是否已有效（排除 0/1970 等未对时时间）。"""
    try:
        return int(epoch) >= MIN_VALID_EPOCH
    except (TypeError, ValueError):
        return False


def epoch_to_time_str(epoch):
    try:
        dt = datetime.datetime.fromtimestamp(int(epoch), datetime.timezone.utc)
        return dt.strftime('%Y/%m/%d %H:%M:%S')
    except (OverflowError, OSError, ValueError):
        return datetime.datetime.now().strftime('%Y/%m/%d %H:%M:%S')


def _u32(v):
    return int(v) & 0xFFFFFFFF


def _s32(v):
    v &= 0xFFFFFFFF
    return v - 0x100000000 if v >= 0x80000000 else v


def centen_due(now, deadline):
    return _u32(now - deadline) < 0x80000000


def crc16_ccitt(data):
    crc = 0xFFFF
    for b in bytes(data):
        crc ^= (b << 8)
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc & 0xFFFF


def encode_wire(text):
    """<text bytes><NUL><crc_lo><crc_hi>"""
    body = text.encode('utf-8') + b'\x00'
    crc = crc16_ccitt(body)
    return body + bytes((crc & 0xFF, (crc >> 8) & 0xFF))


def decode_wire(payload):
    """严格按 CENTEN OnSlave 校验；返回 (text, error)。error: None/len/crc/payload"""
    payload = bytes(payload or b'')
    if len(payload) < 4:
        return None, 'len'
    crc_want = crc16_ccitt(payload[:-2])
    crc_got = payload[-2] | (payload[-1] << 8)
    if crc_want != crc_got:
        return None, 'crc'
    body = payload[:-2]
    if body.endswith(b'\x00'):
        body = body[:-1]
    if not body or len(body) > RX_LEN or b'\x00' in body:
        return None, 'payload'
    try:
        text = body.decode('utf-8')
    except UnicodeDecodeError:
        text = body.decode('gbk', errors='replace')
    return text, None


def truncate_tx_text(text, max_len=CENTEN_RELAY_FRAME_SIZE):
    raw = text.encode('utf-8')
    if len(raw) <= max_len:
        return text
    return raw[:max_len].decode('utf-8', errors='ignore')


def parse_uint(s, min_v, max_v):
    if not isinstance(s, str) or s == '':
        return None
    if not all('0' <= ch <= '9' for ch in s):
        return None
    try:
        v = int(s, 10)
    except ValueError:
        return None
    if v < min_v or v > max_v:
        return None
    return v


def frame_field_valid(s, identifier):
    if not isinstance(s, str):
        return False
    if identifier and not s:
        return False
    try:
        raw = s.encode('ascii')
    except UnicodeEncodeError:
        return False
    if len(raw) > 31:
        return False
    for ch in raw:
        if ch < 0x20 or ch > 0x7E or ch == 0x7C:
            return False
        if identifier and not (
                48 <= ch <= 57 or 65 <= ch <= 90 or 97 <= ch <= 122 or
                ch in (45, 95)):
            return False
    return True


def device_name_valid(name):
    if not isinstance(name, str) or not name or len(name) > 15:
        return False
    for ch in name:
        if not ('a' <= ch <= 'z' or 'A' <= ch <= 'Z' or
                '0' <= ch <= '9' or ch in '-_'):
            return False
    return True


def command_frame(device, cmd, value):
    if not frame_field_valid(device, True) or not frame_field_valid(cmd, True):
        return None
    if not frame_field_valid(value, False):
        return None
    out = '9|%s|%s|%s' % (device, cmd, value)
    if len(out.encode('utf-8')) >= CENTEN_COMMAND_FRAME_SIZE:
        return None
    return out


def _time_dict_index(ch):
    idx = TIME_DICT.find(ch)
    return idx


def two_char_to_index(s):
    if not isinstance(s, str) or len(s) != 2:
        return -1
    h = _time_dict_index(s[0])
    l = _time_dict_index(s[1])
    if h < 0 or l < 0:
        return -1
    return h * 62 + l


def index_to_time_window(idx):
    if idx < 0:
        return None
    total = 0
    for start in range(0, 24):
        valid = 23 - start
        if valid <= 0:
            continue
        if idx < total + valid:
            off = idx - total
            return start, start + 1 + off
        total += valid
    return None


def work_window_end_adj(end):
    return 24 if end == 23 else end


def config_valid(config):
    if not isinstance(config, str) or not config:
        return False
    parts = config.split(',')
    if len(parts) != 3:
        return False
    if parse_uint(parts[0], 5, 60) is None or len(parts[0]) >= 4:
        return False
    for seg in parts[1:]:
        if len(seg) != 2:
            return False
        idx = two_char_to_index(seg)
        if idx < 0 or idx >= 276:
            return False
    return True


def _config_time_idx(config, which):
    if not isinstance(config, str):
        return -1
    comma1 = config.find(',')
    if comma1 < 0:
        return -1
    if which == 1:
        if len(config) < comma1 + 3:
            return -1
        return two_char_to_index(config[comma1 + 1:comma1 + 3])
    comma2 = config.find(',', comma1 + 1)
    if comma2 < 0 or len(config) < comma2 + 3:
        return -1
    return two_char_to_index(config[comma2 + 1:comma2 + 3])


def config_windows_valid(config):
    if not isinstance(config, str):
        return False
    c1 = config.find(',')
    if c1 < 0:
        return False
    c2 = config.find(',', c1 + 1)
    if c2 < 0 or len(config) < c2 + 3:
        return False
    dtu_idx = two_char_to_index(config[c1 + 1:c1 + 3])
    lora_idx = two_char_to_index(config[c2 + 1:c2 + 3])
    if dtu_idx < 0 or lora_idx < 0:
        return False
    d_win = index_to_time_window(dtu_idx)
    l_win = index_to_time_window(lora_idx)
    if d_win is None or l_win is None:
        return False
    d_s, d_e = d_win
    l_s, l_e = l_win
    if work_window_end_adj(d_e) - d_s < 1:
        return False
    if l_s < d_s or work_window_end_adj(l_e) > work_window_end_adj(d_e):
        return False
    return True


def _parse_coordinate(s, pos):
    n = len(s)
    p = pos
    neg = False
    if p < n and s[p] in '+-':
        neg = s[p] == '-'
        p += 1
    if p >= n or not ('0' <= s[p] <= '9'):
        return None, pos
    whole = 0
    while p < n and '0' <= s[p] <= '9':
        whole = whole * 10 + int(s[p])
        p += 1
        if whole > 180:
            return None, pos
    frac = 0
    scale = 1
    if p < n and s[p] == '.':
        p += 1
        if p >= n or not ('0' <= s[p] <= '9'):
            return None, pos
        while p < n and '0' <= s[p] <= '9':
            if scale >= 1000000000:
                return None, pos
            frac = frac * 10 + int(s[p])
            scale *= 10
            p += 1
    value = float(whole) + float(frac) / float(scale)
    if neg:
        value = -value
    return value, p


def center_parse(s):
    if not isinstance(s, str):
        return None
    la, p = _parse_coordinate(s, 0)
    if la is None or p >= len(s) or s[p] != ',':
        return None
    p += 1
    lo, p2 = _parse_coordinate(s, p)
    if lo is None or p2 != len(s):
        return None
    if la < -90.0 or la > 90.0 or lo < -180.0 or lo > 180.0:
        return None
    return la, lo


def coord_1e5_to_str(v):
    v = int(v)
    if v < 0:
        a = -v
        return '-%d.%05d' % (a // 100000, a % 100000)
    return '%d.%05d' % (v // 100000, v % 100000)


def coord_e5(v):
    return int(v * 100000.0 + (0.5 if v >= 0.0 else -0.5))


def replace_time_segment(lorastr, epoch):
    p1 = lorastr.find('|')
    if p1 < 0:
        return lorastr
    p2 = lorastr.find('|', p1 + 1)
    if p2 < 0:
        return lorastr
    p3 = lorastr.find('|', p2 + 1)
    if p3 < 0:
        return lorastr
    seg = lorastr[p2 + 1:p3]
    if not seg or len(seg) >= 32 or not seg.isdigit():
        return lorastr
    if len(seg) >= 10:
        full_ts = int(seg)
    elif epoch and epoch > 0:
        total_sec = int(seg)
        dt = datetime.datetime.fromtimestamp(int(epoch), datetime.timezone.utc)
        days = (dt.date() - datetime.date(1970, 1, 1)).days
        full_ts = days * 86400 + total_sec
    else:
        return lorastr
    return lorastr[:p2 + 1] + str(full_ts) + lorastr[p3:]


def restore_rel_coord(lorastr, center_lat_e5, center_lng_e5, center_valid):
    if not center_valid:
        return lorastr
    p1 = lorastr.find('|')
    if p1 < 0:
        return lorastr
    p2 = lorastr.find('|', p1 + 1)
    if p2 < 0:
        return lorastr
    p3 = lorastr.find('|', p2 + 1)
    if p3 < 0:
        return lorastr
    seg = lorastr[p2 + 1:p3]
    if not seg or len(seg) >= 24 or '.' in seg:
        return lorastr
    comma = seg.find(',')
    if comma < 0:
        return lorastr
    left, right = seg[:comma], seg[comma + 1:]
    if not left or not right:
        return lorastr
    try:
        dlat = int(left, 10)
        dlng = int(right, 10)
    except ValueError:
        return lorastr
    if dlat < -18000000 or dlat > 18000000:
        return lorastr
    if dlng < -36000000 or dlng > 36000000:
        return lorastr
    lat = center_lat_e5 + dlat
    lng = center_lng_e5 + dlng
    if lat < -9000000 or lat > 9000000 or lng < -18000000 or lng > 18000000:
        return lorastr
    return (lorastr[:p2 + 1] + coord_1e5_to_str(lat) + ',' +
            coord_1e5_to_str(lng) + lorastr[p3:])


def _no_constant(value):
    raise ValueError(value)


def _load_json(s):
    try:
        return json.loads(s, parse_constant=_no_constant)
    except (ValueError, TypeError):
        return None


def _value_to_string(v):
    if isinstance(v, list) or isinstance(v, dict):
        return None
    if isinstance(v, str):
        return v
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if v is None:
        return 'null'
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if math.isnan(v) or math.isinf(v):
            return None
        return repr(v)
    return None


def parse_command(json_text, default_device_id=None):
    """解析 CENTEN 平台 JSON (cominfo) 或调试直连 JSON。

    返回 dict(cmd, deviceId, value, timeMin) 或 None。
    """
    if not isinstance(json_text, str) or not json_text.startswith('{'):
        return None
    outer = _load_json(json_text)
    if not isinstance(outer, dict):
        return None
    if 'cominfo' in outer:
        cominfo = outer.get('cominfo')
        if not isinstance(cominfo, str):
            return None
        inner = _load_json(cominfo)
        if not isinstance(inner, dict):
            return None
        direct = False
    else:
        inner = outer
        direct = True
    if 'cmd' not in inner or not isinstance(inner.get('cmd'), str):
        return None
    if 'deviceId' in inner:
        dev = inner.get('deviceId')
        if not isinstance(dev, str):
            return None
    elif direct and default_device_id:
        dev = default_device_id
    else:
        return None
    cmd = inner.get('cmd')
    if not frame_field_valid(cmd, True) or not frame_field_valid(dev, True):
        return None
    if 'value' in inner:
        value = _value_to_string(inner.get('value'))
        if value is None:
            return None
    else:
        value = ''
    if not frame_field_valid(value, False):
        return None
    time_min = 0
    if 'time' in inner:
        raw_t = inner.get('time')
        if isinstance(raw_t, bool):
            return None
        if isinstance(raw_t, int):
            if raw_t < 0 or raw_t > 120:
                return None
            time_min = raw_t
        elif isinstance(raw_t, str):
            parsed = parse_uint(raw_t, 0, 120)
            if parsed is None:
                return None
            time_min = parsed
        else:
            return None
    return {'cmd': cmd, 'deviceId': dev, 'value': value,
            'timeMin': time_min}


def _format_window(idx):
    win = index_to_time_window(idx)
    if win is None:
        return '?'
    end = work_window_end_adj(win[1])
    return '%02d:00~%02d:00(%dh)' % (win[0], end, end - win[0])


class RelayEngine:
    def __init__(self, name='v3-106', config_str='30,0M,0M', center_str='',
                 tx_power=10, freq_hz=433000000,
                 upload_cb=None, log_cb=None, radio_cb=None, persist_cb=None,
                 uid=0x12345678):
        self.device_name = name if device_name_valid(name) else 'v3-106'
        self.config_str = config_str if config_valid(config_str) else '30,0M,0M'
        self.center_str = center_str or ''
        self.tx_power = int(tx_power) if int(tx_power) in range(1, 24) else 10
        self.freq_hz = int(freq_hz) if 405000000 <= int(freq_hz) <= 1080000000 else 433000000
        self.upload_cb = upload_cb
        self.log_cb = log_cb
        self.radio_cb = radio_cb
        self.persist_cb = persist_cb
        self.uid_mix = int(uid) & 0xFFFFFFFF
        self.battery = BATTERY_DEFAULT
        self.rtc_send_count = 0
        self.lora_sw_on = True
        self.boot_ms = 0
        self.prev_lora_win = None
        self.last_rx_tick = 0
        self.last_window_check = 0
        self._pending_power_dirty = False

        self.requested_name = self.device_name
        self._relay_cache = deque()
        self._relay_cache_used = 0
        self._cache_time_pending = 0
        self._relay_remaining = 0
        self._relay_sid = 0
        self._relay_rec = 0
        self._relay_offset = 0
        self._relay_length = 0
        self._relay_record = ''
        self._relay_name_pending = False
        self._relay_name_due = 0
        self._relay_next_tx = 0

        self._pending_slots = [None] * PENDING_CMD_MAX_SLOTS
        self._pending_generation = 0
        self._cleanup_tick = None
        self._lora_jobs = [None] * LORA_JOB_COUNT
        self.gpstm_active = False
        self.gpstm_recv_tick = 0
        self.gpstm_timeout_min = 30
        self._center_lat_e5 = 0
        self._center_lng_e5 = 0
        self._center_valid = False
        self._sync_center()

    # ---------- callbacks ----------
    def _log(self, text):
        if self.log_cb:
            try:
                self.log_cb(text)
            except Exception:
                pass

    def _save(self, key, value):
        if self.persist_cb:
            try:
                self.persist_cb(key, value)
                return True
            except Exception:
                return False
        return True

    def _radio(self, action, payload=None):
        if self.radio_cb:
            try:
                return self.radio_cb(action, payload)
            except Exception as exc:
                self._log('[RF] %s 失败: %s' % (action, exc))
                return False
        return True

    def _emit_upload(self, lorastr, rssi, snr, epoch,
                     up_device=None, device_id=None, time_str=None):
        if not self.upload_cb:
            return
        if device_id is None:
            parts = lorastr.split('|')
            device_id = parts[1] if len(parts) > 1 else self.device_name
        item = {
            'deviceId': device_id,
            'lorastr': lorastr,
            'upDateDevice': up_device or self.device_name,
            'rssi': int(round(float(rssi or 0))),
            'snr': int(round(float(snr or 0))),
            'time': time_str or epoch_to_time_str(epoch),
        }
        try:
            self.upload_cb(item)
        except Exception:
            pass

    # ---------- center ----------
    def _sync_center(self):
        parsed = center_parse(self.center_str) if self.center_str else None
        if parsed:
            self._center_lat_e5 = coord_e5(parsed[0])
            self._center_lng_e5 = coord_e5(parsed[1])
            self._center_valid = True
        else:
            self._center_valid = False

    # ---------- boot / reboot ----------
    def start(self, now_ms, epoch_ts):
        self.boot_ms = now_ms
        self.last_rx_tick = now_ms
        self.last_window_check = now_ms - 1000
        self.prev_lora_win = self.in_lora_window(now_ms, epoch_ts)
        dtu_idx = _config_time_idx(self.config_str, 1)
        lora_idx = _config_time_idx(self.config_str, 2)
        self._log('CENTEN %s %luMHz' % (DEMO_VER, self.freq_hz // 1000000))
        self._log('[CFG] DTU=%s LORA=%s' % (
            _format_window(dtu_idx), _format_window(lora_idx)))
        self._send_boot_reports(epoch_ts)

    def _send_boot_reports(self, epoch_ts):
        self._log('[SYNC] ts=%lu' % epoch_ts)
        self._emit_upload('2|%s|%lu|%d|%lu' % (
            self.device_name, epoch_ts, self.battery, self.rtc_send_count),
            0, 0, epoch_ts)
        self.rtc_send_count = (self.rtc_send_count + 1) & 0xFFFFFFFF
        self._emit_upload('6|%s|%s|%lu' % (
            self.device_name, self.config_str, self.rtc_send_count),
            0, 0, epoch_ts)
        self.rtc_send_count = (self.rtc_send_count + 1) & 0xFFFFFFFF

    def _clear_volatile(self):
        self._relay_cache.clear()
        self._relay_cache_used = 0
        self._cache_time_pending = 0
        self._relay_remaining = 0
        self._relay_sid = 0
        self._relay_rec = 0
        self._relay_offset = 0
        self._relay_length = 0
        self._relay_record = ''
        self._relay_name_pending = False
        self._relay_name_due = 0
        self._relay_next_tx = 0
        self._pending_slots = [None] * PENDING_CMD_MAX_SLOTS
        self._pending_generation = 0
        self._lora_jobs = [None] * LORA_JOB_COUNT
        self.gpstm_active = False
        self.gpstm_recv_tick = 0
        self.gpstm_timeout_min = 30

    def _soft_reboot(self, now_ms, epoch_ts, reason='CMD'):
        self._clear_volatile()
        self.lora_sw_on = True
        self.rtc_send_count = 0
        self.prev_lora_win = self.in_lora_window(now_ms, epoch_ts)
        self.last_rx_tick = now_ms
        self._radio('reinit', {'freq_hz': self.freq_hz,
                               'tx_power': self.tx_power})
        self._emit_upload('8|%s|RECBOOT|6|' % self.device_name, 0, 0, epoch_ts)
        self._send_boot_reports(epoch_ts)

    # ---------- time window / radio power ----------
    def in_lora_window(self, now_ms, epoch_ts):
        if _u32(now_ms - self.boot_ms) < LORA_BOOT_GRACE_MS:
            return True
        if not is_valid_epoch(epoch_ts):
            return True
        idx = _config_time_idx(self.config_str, 2)
        if idx < 0:
            return True
        win = index_to_time_window(idx)
        if win is None:
            return True
        hour = int((int(epoch_ts) % 86400) // 3600)
        return win[0] <= hour < work_window_end_adj(win[1])

    def _wake_radio(self, now_ms):
        self.relay_cancel()
        self._lora_jobs = [None] * LORA_JOB_COUNT
        self.lora_sw_on = True
        ok = self._radio('wake', {'freq_hz': self.freq_hz,
                                  'tx_power': self.tx_power})
        if ok is False:
            self.lora_sw_on = False
            self._log('[RF] recovery failed')
        else:
            self._log('[RF] on; verify stable before clearing failures')
        self.last_rx_tick = now_ms

    def _sleep_radio(self):
        self.relay_cancel()
        self._lora_jobs = [None] * LORA_JOB_COUNT
        self._radio('sleep', None)
        self.lora_sw_on = False
        self._log('[RF] off')

    def handle_window(self, now_ms, epoch_ts):
        in_win = self.in_lora_window(now_ms, epoch_ts)
        if self.prev_lora_win is None:
            self.prev_lora_win = in_win
        if in_win != self.prev_lora_win:
            if in_win:
                self._log('[LORA窗] on')
                if not self.lora_sw_on:
                    self._wake_radio(now_ms)
            else:
                self._log('[LORA窗] off')
                if self.lora_sw_on:
                    self._sleep_radio()
            self.prev_lora_win = in_win

    def periodic_1s(self, now_ms, epoch_ts):
        self.refresh_cache_times(now_ms, epoch_ts)
        self.handle_window(now_ms, epoch_ts)
        in_win = self.in_lora_window(now_ms, epoch_ts)
        if in_win and self.lora_sw_on:
            if self.last_rx_tick == 0:
                self.last_rx_tick = now_ms
            else:
                silent = _u32(now_ms - self.last_rx_tick)
                if silent >= LORA_SILENT_REPORT_MS:
                    self._emit_upload('8|%s|DTUSILENT|%lus|' % (
                        self.device_name, silent // 1000), 0, 0, epoch_ts)
                    self._log('[DTU SILENT] %lus no lora frame, RST lora'
                              % (silent // 1000))
                    self._wake_radio(now_ms)
                    self.last_rx_tick = now_ms
        else:
            self.last_rx_tick = now_ms
        self.cleanup_expired(now_ms)

    # ---------- relay cache / ESP32 relay protocol ----------
    def _relay_cache_evict_one(self):
        if not self._relay_cache:
            return
        entry = self._relay_cache.popleft()
        self._relay_cache_used -= 5 + len(entry['text'])
        if not entry['epoch']:
            self._cache_time_pending = max(0, self._cache_time_pending - 1)
        if self._relay_remaining:
            self._relay_remaining -= 1

    def relay_cache(self, text, epoch, now_ms=None, raw_text=None,
                    msg_type=0):
        n = len(text)
        if not n or n >= RELAY_RECORD_SIZE:
            return
        while (len(self._relay_cache) >= RELAY_CACHE_LIMIT or
               self._relay_cache_used + 5 + n > RELAY_CACHE_BYTES):
            if not self._relay_cache:
                break
            self._relay_cache_evict_one()
        valid = is_valid_epoch(epoch)
        entry = {
            'text': text,
            'epoch': int(epoch) & 0xFFFFFFFF if valid else 0,
            'rx_ms': _u32(0 if now_ms is None else now_ms),
            'raw': text if raw_text is None else raw_text,
            'msg_type': int(msg_type or 0),
        }
        self._relay_cache.append(entry)
        self._relay_cache_used += 5 + n
        if not valid:
            self._cache_time_pending += 1

    def refresh_cache_times(self, now_ms, epoch_ts):
        """有效本地时间到来后，回填此前未对时缓存的每条记录时间。

        未对时期间入缓存的条目 epoch=0，并保留收帧时的单调刻度 rx_ms；
        对时成功后用「当前有效时间 - (当前单调刻度 - 收帧单调刻度)」
        回推接收时刻，同时重建 type=2 帧内的完整时间戳。
        """
        if not self._cache_time_pending or not is_valid_epoch(epoch_ts):
            return 0
        base = int(epoch_ts)
        base_u32 = base & 0xFFFFFFFF
        updated = 0
        for entry in self._relay_cache:
            if entry['epoch']:
                continue
            elapsed = _u32(now_ms - entry['rx_ms']) // 1000
            corrected = base - elapsed
            if not is_valid_epoch(corrected):
                corrected = base
            corrected &= 0xFFFFFFFF
            old_text = entry['text']
            new_text = old_text
            if entry.get('msg_type') == MSG_TYPE_TIME:
                new_text = replace_time_segment(
                    entry.get('raw') or old_text, corrected)
            entry['text'] = new_text
            entry['epoch'] = corrected
            self._relay_cache_used += len(new_text) - len(old_text)
            updated += 1
        self._cache_time_pending = 0
        if updated:
            # type=2 由当天秒补成完整时间戳后文本可能变长，必要时按旧策略淘汰
            while (self._relay_cache and
                   (len(self._relay_cache) > RELAY_CACHE_LIMIT or
                    self._relay_cache_used > RELAY_CACHE_BYTES)):
                self._relay_cache_evict_one()
            self._log('[CACHE] time fixed %d ts=%lu' % (updated, base_u32))
        return updated

    def relay_active(self):
        return bool(self._relay_remaining or self._relay_offset)

    def relay_cancel(self):
        self._relay_name_pending = False
        self._relay_remaining = 0
        self._relay_offset = 0

    def relay_control(self, text, now_ms):
        name = self.device_name
        if text == 'callname':
            x = self.uid_mix ^ (now_ms & 0xFFFFFFFF)
            x = (x ^ (x << 13)) & 0xFFFFFFFF
            x = (x ^ (x >> 17)) & 0xFFFFFFFF
            x = (x ^ (x << 5)) & 0xFFFFFFFF
            delay = 2000 + (x % 3001)
            self._relay_name_due = (now_ms + delay) & 0xFFFFFFFF
            self._relay_name_pending = True
            self._log('[CALL] reply in %dms' % delay)
            return True
        if name and text == name + '|onebyone':
            if not self.relay_active():
                self._relay_name_pending = False
                self._relay_sid = (self._relay_sid + 1) % 36
                self._relay_rec = 0
                self._relay_remaining = len(self._relay_cache)
                self._relay_next_tx = now_ms & 0xFFFFFFFF
                self._log('[ONE] sid=%s count=%u' % (
                    RELAY_CODES[self._relay_sid], self._relay_remaining))
            return True
        return False

    def relay_next(self, now_ms):
        if not self.relay_active():
            if not self._relay_name_pending or not centen_due(
                    now_ms, self._relay_name_due):
                return None
            self._relay_name_pending = False
            return 'name|%s' % self.device_name
        if not centen_due(now_ms, self._relay_next_tx):
            return None
        if not self._relay_offset:
            if not self._relay_cache:
                self._relay_remaining = 0
                self._relay_offset = 0
                return None
            entry = self._relay_cache.popleft()
            text = entry['text']
            epoch = entry['epoch']
            self._relay_cache_used -= 5 + len(text)
            if not epoch:
                self._cache_time_pending = max(
                    0, self._cache_time_pending - 1)
            if self._relay_remaining:
                self._relay_remaining -= 1
            suffix = ' dev=%s t=%lu' % (self.device_name, epoch)
            if len(text) + len(suffix) >= RELAY_RECORD_SIZE:
                self._log('[ONE] skip oversized record')
                return None
            self._relay_record = text + suffix
            self._relay_length = len(self._relay_record)
        part = self._relay_offset // RELAY_CHUNK + 1
        parts = (self._relay_length + RELAY_CHUNK - 1) // RELAY_CHUNK
        bytes_n = self._relay_length - self._relay_offset
        if bytes_n > RELAY_CHUNK:
            bytes_n = RELAY_CHUNK
        chunk = self._relay_record[self._relay_offset:
                                   self._relay_offset + bytes_n]
        frame = '3|%s|%s|%d/%d|%s' % (
            RELAY_CODES[self._relay_sid], RELAY_CODES[self._relay_rec],
            part, parts, chunk)
        self._relay_offset += bytes_n
        if self._relay_offset == self._relay_length:
            self._relay_offset = 0
            self._relay_rec = (self._relay_rec + 1) % 36
        self._relay_next_tx = (now_ms + RELAY_GAP_MS) & 0xFFFFFFFF
        return frame

    # ---------- pending commands ----------
    def cache_pending(self, device_id, cmd, val, time_min, now_ms):
        time_min = int(time_min or 0)
        if time_min > 120:
            time_min = 120
        expire = (now_ms + time_min * 60000) & 0xFFFFFFFF if time_min else 0
        free_slot = -1
        for i in range(PENDING_CMD_MAX_SLOTS):
            slot = self._pending_slots[i]
            if slot and slot['used'] and slot['deviceId'] == device_id:
                slot['cmd'] = cmd[:31]
                slot['val'] = val[:31]
                slot['expireTick'] = expire
                slot['hasExpiry'] = time_min != 0
                self._pending_generation += 1
                slot['generation'] = self._pending_generation
                return
            if (not slot or not slot['used']) and free_slot < 0:
                free_slot = i
        if free_slot < 0:
            oldest = 0
            for j in range(1, PENDING_CMD_MAX_SLOTS):
                if self._pending_slots[j]['generation'] < \
                        self._pending_slots[oldest]['generation']:
                    oldest = j
            self._log('[PENDING CMD] full, evict %s for %s' % (
                self._pending_slots[oldest]['deviceId'], device_id))
            free_slot = oldest
        self._pending_generation += 1
        self._pending_slots[free_slot] = {
            'used': True, 'deviceId': device_id, 'cmd': cmd[:31],
            'val': val[:31], 'expireTick': expire,
            'hasExpiry': time_min != 0,
            'generation': self._pending_generation,
        }

    def cleanup_expired(self, now_ms):
        if self._cleanup_tick is None:
            self._cleanup_tick = now_ms
            return
        if _u32(now_ms - self._cleanup_tick) < 30000:
            return
        self._cleanup_tick = now_ms
        for i in range(PENDING_CMD_MAX_SLOTS):
            slot = self._pending_slots[i]
            if slot and slot['used'] and slot['hasExpiry'] and \
                    _s32(now_ms - slot['expireTick']) >= 0:
                self._log('[PND] exp %s' % slot['cmd'])
                self._pending_slots[i] = None

    def check_pending(self, device_id, now_ms):
        for i in range(PENDING_CMD_MAX_SLOTS):
            slot = self._pending_slots[i]
            if not slot or not slot['used'] or slot['deviceId'] != device_id:
                continue
            if slot['hasExpiry'] and _s32(now_ms - slot['expireTick']) >= 0:
                self._log('[PND] exp %s' % slot['cmd'])
                self._pending_slots[i] = None
                continue
            return True
        return False

    def _pending_tx(self, device_id, now_ms):
        if not self.check_pending(device_id, now_ms):
            return None
        for i, slot in enumerate(self._pending_slots):
            if not slot or not slot['used'] or slot['deviceId'] != device_id:
                continue
            frame = command_frame(device_id, slot['cmd'], slot['val'])
            if frame is None:
                self._log('[PND] bad frame')
                return None
            return {
                'tx': truncate_tx_text(frame),
                'pending_slot': i,
                'pending_generation': slot['generation'],
                'kind': 'command',
            }
        return None

    # ---------- LoRa reply jobs ----------
    def schedule_lora_reply(self, device_id, kind, now_ms):
        slot = -1
        free = -1
        for i, job in enumerate(self._lora_jobs):
            if job and job['used'] and job['deviceId'] == device_id:
                slot = i
                break
            if (not job or not job['used']) and free < 0:
                free = i
        if slot < 0:
            slot = free
        if slot < 0:
            return
        delay = LORA_SYNCTIME_DELAY_MS if kind == 0 else LORA_CMD_DELAY_MS
        self._lora_jobs[slot] = {
            'used': True, 'kind': kind, 'deviceId': device_id,
            'due': (now_ms + delay) & 0xFFFFFFFF,
        }

    # ---------- receive ----------
    def on_rx(self, text, rssi, snr, now_ms, epoch_ts):
        self.refresh_cache_times(now_ms, epoch_ts)
        time_valid = is_valid_epoch(epoch_ts)
        if not self.lora_sw_on:
            return {'accepted': False, 'reason': 'sleep'}
        if self.relay_control(text, now_ms):
            self.last_rx_tick = now_ms
            return {'accepted': True, 'relay_control': True}

        if len(text) < 3 or not ('1' <= text[0] <= '9') or text[1] != '|':
            return {'accepted': False, 'reason': 'format'}
        p2 = text.find('|', 2)
        if p2 < 0:
            return {'accepted': False, 'reason': 'device'}
        dev_id = text[2:p2]
        if not dev_id or len(dev_id) >= 32:
            return {'accepted': False, 'reason': 'device'}
        msg_type = int(text[0])
        text_len = len(text.encode('utf-8'))
        self._log('[LoRa RX] rssi=%d snr=%s len=%u %s' % (
            int(rssi), snr if isinstance(snr, (int, float)) else str(snr),
            text_len, text))
        self.last_rx_tick = now_ms

        report = text
        if msg_type in UPLOAD_TYPES:
            if msg_type == MSG_TYPE_TIME:
                if time_valid:
                    replaced = replace_time_segment(text, epoch_ts)
                    if replaced != text:
                        report = replaced
            elif (msg_type == MSG_TYPE_GPS or
                  msg_type == MSG_TYPE_UP_GPS) and self._center_valid:
                report = restore_rel_coord(
                    text, self._center_lat_e5, self._center_lng_e5, True)
            self.relay_cache(report, epoch_ts if time_valid else 0,
                             now_ms=now_ms, raw_text=text,
                             msg_type=msg_type)
            self._emit_upload(report, rssi, snr, epoch_ts,
                              device_id=dev_id)
        if msg_type == MSG_TYPE_GPS or msg_type == MSG_TYPE_TIME:
            kind = 1 if self.check_pending(dev_id, now_ms) else 0
            if not kind and self.gpstm_active and \
                    _u32(now_ms - self.gpstm_recv_tick) < \
                    self.gpstm_timeout_min * 60000:
                kind = 2
            # 无有效时间时不发 4| 对时帧，避免把假时间同步给定位器
            if kind or time_valid:
                self.schedule_lora_reply(dev_id, kind, now_ms)
        return {'accepted': True, 'report': report, 'deviceId': dev_id,
                'type': msg_type, 'uploaded': msg_type in UPLOAD_TYPES}

    # ---------- TX scheduling ----------
    def _make_tx(self, text, pending_slot=None, generation=None, kind=''):
        return {
            'tx': truncate_tx_text(text),
            'pending_slot': pending_slot,
            'pending_generation': generation,
            'kind': kind,
        }

    def service(self, now_ms, epoch_ts):
        """无正在发射时调用。返回 tx dict / {'enter_rx': True} / None。"""
        self.refresh_cache_times(now_ms, epoch_ts)
        if not self.lora_sw_on:
            return None
        self.cleanup_expired(now_ms)
        selected = None
        for i, job in enumerate(self._lora_jobs):
            if not job or not job['used'] or not centen_due(now_ms, job['due']):
                continue
            if selected is None or _s32(job['due'] -
                                        self._lora_jobs[selected]['due']) < 0:
                selected = i

        if self.relay_active() or selected is None:
            replaying = self.relay_active()
            frame = self.relay_next(now_ms)
            if frame:
                return self._make_tx(frame, kind='relay')
            if replaying and not self.relay_active():
                return {'enter_rx': True}
            return None

        job = self._lora_jobs[selected]
        if _u32(now_ms - job['due']) > 1000:
            self._lora_jobs[selected] = None
            return None
        tx = None
        if self.check_pending(job['deviceId'], now_ms):
            tx = self._pending_tx(job['deviceId'], now_ms)
        elif self.gpstm_active and \
                _u32(now_ms - self.gpstm_recv_tick) < \
                self.gpstm_timeout_min * 60000:
            frame = command_frame(job['deviceId'], 'upgps', '0')
            if frame:
                tx = self._make_tx(frame, kind='gpstm')
        else:
            if not is_valid_epoch(epoch_ts):
                self._lora_jobs[selected] = None
                return None
            frame = '4|%lu|%s|' % (
                int(epoch_ts) & 0xFFFFFFFF, self.device_name)
            tx = self._make_tx(frame, kind='synctime')
        self._lora_jobs[selected] = None
        return tx

    def on_tx_done(self, tx, success, now_ms=None):
        if not success:
            self._log('[LoRa] tmo')
            return
        if not tx or tx.get('pending_slot') is None:
            return
        idx = tx['pending_slot']
        gen = tx.get('pending_generation')
        if 0 <= idx < len(self._pending_slots):
            slot = self._pending_slots[idx]
            if slot and slot['used'] and slot['generation'] == gen:
                self._pending_slots[idx] = None
                self._log('[PND] tx')

    # ---------- downlink commands ----------
    def _sync_center_report(self, epoch_ts):
        coord = self.center_str if self.center_str else '0,0'
        self._emit_upload('1|%s|%s|' % (self.device_name, coord),
                          0, 0, epoch_ts)

    def process_command_text(self, json_text, now_ms, epoch_ts):
        """处理平台 cominfo 或调试直连 JSON 指令，返回是否解析成功。"""
        parsed = parse_command(json_text, default_device_id=self.device_name)
        if not parsed:
            self._log('[DTU] bad cmd')
            return False
        self._log('[DBG CMD] %s' % json_text)
        cmd = parsed['cmd']
        dev_id = parsed['deviceId']
        val = parsed['value']
        time_min = parsed['timeMin']

        if cmd == 'bindDeviceId':
            if not device_name_valid(val):
                status = 'invalid'
            elif val == self.device_name:
                status = 'unchanged'
            else:
                previous = self.device_name
                self.device_name = val
                if self._save('lora_relay_name', val):
                    status = 'saved'
                else:
                    self.device_name = previous
                    status = 'save failed'
            self._log('[DTU] bindid %s %s' % (val, status))
            self._emit_upload('8|%s|bindid' % self.device_name, 0, 0, epoch_ts)
            return True

        if dev_id != self.device_name:
            self.cache_pending(dev_id, cmd, val, time_min, now_ms)
            return True

        if cmd == 'relayreboot':
            self._log('[DTU] reboot')
            self._soft_reboot(now_ms, epoch_ts, 'CMD')
        elif cmd == 'mapcenter':
            parsed_center = center_parse(val)
            if parsed_center:
                lat_str = coord_1e5_to_str(coord_e5(parsed_center[0]))
                lng_str = coord_1e5_to_str(coord_e5(parsed_center[1]))
                new_center = '%s,%s' % (lat_str, lng_str)
                previous = self.center_str
                self.center_str = new_center
                self._sync_center()
                if not self._save('lora_relay_center', new_center):
                    self.center_str = previous
                    self._sync_center()
                self._log('[DTU] center %s' % self.center_str)
            else:
                self._log('[DTU] center bad')
            self._sync_center_report(epoch_ts)
        elif cmd == 'debug':
            debug_val = parse_uint(val, 0, 2)
            if debug_val is None:
                return True
            if debug_val == 2:
                self._log('[DTU] RST dtu (Pi无DTU，忽略)')
            else:
                self._log('[DTU] dbg=%d' % debug_val)
        elif cmd == 'action':
            if val == 'restdtu':
                self._log('[DTU] action restdtu (Pi无DTU，忽略)')
            else:
                self._log('[DTU] action ? %s' % val)
        elif cmd == 'A':
            if not config_valid(val):
                self._log('[DTU] badval')
            elif not config_windows_valid(val):
                self._log('[DTU] badwin %s' % val)
            else:
                previous = self.config_str
                self.config_str = val
                if not self._save('lora_relay_config', val):
                    self.config_str = previous
                self._log('[DTU] cfg %s' % self.config_str)
                dtu_idx = _config_time_idx(self.config_str, 1)
                lora_idx = _config_time_idx(self.config_str, 2)
                self._log('[CFG] DTU=%s LORA=%s' % (
                    _format_window(dtu_idx), _format_window(lora_idx)))
                self._emit_upload('6|%s|%s|%lu' % (
                    self.device_name, self.config_str, self.rtc_send_count),
                    0, 0, epoch_ts)
                self.rtc_send_count = (self.rtc_send_count + 1) & 0xFFFFFFFF
        elif cmd == 'gpstm':
            if dev_id != self.device_name:
                self._log('[DTU] gskip')
                return True
            timeout = parse_uint(val, 0, 120)
            if timeout is None:
                return True
            self.gpstm_active = True
            self.gpstm_recv_tick = now_ms
            self.gpstm_timeout_min = timeout if timeout != 0 else 30
            self._log('[DTU] gpstm %d' % self.gpstm_timeout_min)
        elif cmd == 'lorasw':
            if dev_id != self.device_name:
                self._log('[DTU] lskip')
                return True
            enabled = parse_uint(val, 0, 1)
            if enabled is None:
                return True
            if enabled:
                if not self.in_lora_window(now_ms, epoch_ts):
                    self._log('[DTU] lorasw no')
                elif self.lora_sw_on:
                    self._log('[DTU] rf on')
                else:
                    self._wake_radio(now_ms)
            else:
                if not self.lora_sw_on:
                    self._log('[DTU] rf off')
                else:
                    self._sleep_radio()
        elif cmd == 'txpower':
            max_p = 23 if self.freq_hz < 565000000 else 22
            p = parse_uint(val, 1, max_p)
            if p is None:
                return True
            self.tx_power = p
            self._save('lora_relay_txpower', p)
            if self.lora_sw_on:
                if not self._save_power_now(p):
                    self._pending_power_dirty = True
            self._log('[DTU] txp %d' % p)
        elif cmd == 'lorahz':
            mhz = parse_uint(val, 405, 960)
            if mhz is None:
                self._log('[DTU] lorahz bad %s' % val)
                return True
            self.freq_hz = mhz * 1000000
            self._save('lora_freq_hz', self.freq_hz)
            self._log('[DTU] lorahz %dMHz reboot' % mhz)
            self._soft_reboot(now_ms, epoch_ts, 'CMD')
        elif cmd == 'realyname':
            eq = val.find('=')
            if eq > 0 and eq + 1 < len(val):
                target = val[:eq]
                new_name = val[eq + 1:]
                self._log('[DTU] rn %s=%s' % (target, new_name))
                self.cache_pending(target, cmd, new_name, time_min, now_ms)
            else:
                self._log('[DTU] realyname bad')
        elif cmd == 'readinfo':
            self._log('[REC] boot=0 streak=0 rf_fail=0 uart_rebuild=0 dtu_auto=0')
            self._emit_upload('8|%s|INFO|0T|%dHZ|%ddbm|%s|%lu|' % (
                self.device_name, self.freq_hz // 1000000, self.tx_power,
                DEMO_VER, self.rtc_send_count), 0, 0, epoch_ts)
            self._emit_upload('8|%s|ICCID||' % self.device_name, 0, 0, epoch_ts)
            self._emit_upload('8|%s|IMSI||' % self.device_name, 0, 0, epoch_ts)
        else:
            self._log('[DTU] ? %s' % cmd)
        return True

    def _save_power_now(self, p):
        if self.radio_cb is None:
            return True
        ok = self._radio('set_power', p)
        return ok is not False

    def flush_dirty_power(self, now_ms=None):
        if self._pending_power_dirty and self.lora_sw_on:
            if self._save_power_now(self.tx_power):
                self._pending_power_dirty = False
