# -*- coding: utf-8 -*-
"""LoRa binary wire codec v1 (Python port of lora_bin_codec.h).

帧格式（与 STM32/ESP32 定位器、中继共用，2 字节头 + 3 字节设备号）：
  [0] 0xA0 | TYPE      高半字节 0xA = 协议 v1，低半字节 = 类型
  [1] SEQ(低3位) | FLAGS(高5位)
  [2..] 载荷
  [n-2..n-1] CRC16-CCITT (初值 0xFFFF, poly 0x1021, 小端)，覆盖 [0..n-3]

FLAGS:
  0x08 STA_OK      GPS 状态为 [src:3][sats:5]，否则为单个失败原因字母
  0x10 ID_ASCII    设备号为 [len][ASCII]，而非 3 字节压缩编号
  0x20 HAS_COUNT   尾部带 uint16 tx_count
  0x40 NO_FIX      GPS 无定位帧（携带 rxBytes ASCII）
  0x80 REL_COORD   GPS 坐标为 int32 1e-5 相对偏移

设备名 "<f0><f1>-<num>"：f0/f1 为 base62 (0-9 A-Z a-z)，num 0..999，
farmIndex = idx(f0)*62 + idx(f1) (0..3843)，打包 (farmIndex*1000 + num)
共 22 bit，小端 3 字节；大小写原样保留，非此格式走 ID_ASCII 逃生。

接收为双栈：0xA0..0xAF 为新二进制帧，其余按旧明文 "<text><NUL><crc2>" 解析。
TYPE 0x0F 是任意文本帧的二进制逃生通道，发送端永不回退旧明文。
"""

B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
CODES = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'
SRC_LETTERS = 'APTRU'
CMD_NAMES = (
    'ASCII', 'ren', 'gps', 'mode', 'dbg', 'dcnt', 'info', 'stat', 'pwr',
    'cent', 'cfg', 'freq', 'reset', 'pre5', 'brief', 'extm', 'srch', 'txlen',
)

MAGIC = 0xA0
HDR = 2
DEV_BYTES = 3
CRC_BYTES = 2
TEXT_MAX = 120
GPS_VERTAG = 'V2.30'

F_STA_OK = 0x08
F_ID_ASCII = 0x10
F_HAS_CNT = 0x20
F_NO_FIX = 0x40
F_REL = 0x80

T_GPS = 0x01
T_TIME = 0x02
T_FRAG = 0x03
T_SYNC_TIME = 0x04
T_UP_GPS = 0x05
T_CONFIG = 0x06
T_RELAY_CMD = 0x07
T_INFO = 0x08
T_CMD = 0x09
T_ASCII_RAW = 0x0F


def crc16_ccitt(data):
    crc = 0xFFFF
    for b in bytes(data):
        crc ^= (b << 8)
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if (crc & 0x8000) else ((crc << 1) & 0xFFFF)
    return crc


def legacy_encode(text):
    """旧明文帧：<text><NUL><crc_lo><crc_hi>（仅供测试/兼容验证）。"""
    body = text.encode('utf-8') + b'\x00'
    crc = crc16_ccitt(body)
    return body + bytes((crc & 0xFF, (crc >> 8) & 0xFF))


def _split(text, maxf=12):
    """等价 C lb_split：最多切 maxf 段，超出部分保留在最后一段。"""
    parts = text.split('|', maxf - 1)
    return parts


def _put16(v):
    return bytes((v & 0xFF, (v >> 8) & 0xFF))


def _get16(b):
    return b[0] | (b[1] << 8)


def _put32(v):
    return bytes((v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >> 24) & 0xFF))


def _get32(b):
    return b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)


def _u32(s):
    if not s or not all('0' <= c <= '9' for c in s):
        return None
    v = int(s, 10)
    return v if v <= 0x7FFFFFFF else None


def _i32(s):
    if not s:
        return None
    neg = s[0] == '-'
    if neg or s[0] == '+':
        s = s[1:]
    v = _u32(s)
    if v is None or v > 2147483647:
        return None
    return -v if neg else v


def _deg1e5(s):
    """'26.52958' -> 2652958；'1234' -> 1234。"""
    if not s:
        return None
    neg = s[0] == '-'
    if neg or s[0] == '+':
        s = s[1:]
    whole, dot, frac = s.partition('.')
    if not whole or not all('0' <= c <= '9' for c in whole):
        return None
    if dot and (not frac or not all('0' <= c <= '9' for c in frac)):
        return None
    a = int(whole)
    if a > 1000:
        return None
    b = int((frac + '00000')[:5]) if dot else 0
    v = a * 100000 + b
    if v > 2147483647:
        return None
    return -v if neg else v


def _fmt_deg1e5(v):
    a = abs(v)
    return ('-' if v < 0 else '') + '%d.%05d' % (a // 100000, a % 100000)


def _dev_id(s):
    if len(s) < 4 or s[0] not in B62 or s[1] not in B62 or s[2] != '-':
        return None
    num = _u32(s[3:])
    if num is None or num > 999 or (s[3] == '0' and len(s) > 4):
        return None
    farm = B62.index(s[0]) * 62 + B62.index(s[1])
    return (farm * 1000 + num) & 0x3FFFFF


def _dev_name(v):
    farm, num = divmod(v, 1000)
    return B62[farm // 62] + B62[farm % 62] + '-%d' % num


def _put_dev(s, flags):
    v = _dev_id(s)
    if v is not None:
        return bytes((v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0x3F)), flags
    n = len(s.encode('utf-8'))
    if not n or n > 30:
        return None, flags
    return bytes((n,)) + s.encode('utf-8'), flags | F_ID_ASCII


def _get_dev(buf, flags):
    if flags & F_ID_ASCII:
        if not buf or not 1 <= buf[0] <= 30 or len(buf) < 1 + buf[0]:
            return None, 0
        n = buf[0]
        if b'\0' in buf[1:1+n] or b'|' in buf[1:1+n]:
            return None, 0
        return buf[1:1 + n].decode('utf-8', errors='replace'), 1 + n
    if len(buf) < DEV_BYTES:
        return None, 0
    v = buf[0] | (buf[1] << 8) | ((buf[2] & 0x3F) << 16)
    if v >= 62 * 62 * 1000:
        return None, 0
    return _dev_name(v), DEV_BYTES


def _status_pack(s, flags):
    if len(s) == 1 and 'A' <= s <= 'Z':
        return ord(s), flags
    if len(s) == 3 and s[1].isdigit() and s[2].isdigit() and s[0] in SRC_LETTERS:
        sats = int(s[1:])
        if sats <= 31:
            return (SRC_LETTERS.index(s[0]) << 5) | sats, flags | F_STA_OK
    return None, flags


def _status_unpack(b, flags):
    if flags & F_STA_OK:
        return '%c%02d' % (SRC_LETTERS[(b >> 5) & 0x07], b & 0x1F)
    return chr(b)


def _hdr(typ, flags):
    return bytes((MAGIC | (typ & 0x0F), flags & 0xF8))


def _finish(out, cap):
    if len(out) + CRC_BYTES > cap:
        return None
    crc = crc16_ccitt(out)
    return out + bytes((crc & 0xFF, (crc >> 8) & 0xFF))


def _encode_raw(text, cap):
    n = len(text.encode('utf-8'))
    if n < 2 or n > TEXT_MAX or HDR + n + CRC_BYTES > cap:
        return None
    return _finish(_hdr(T_ASCII_RAW, 0) + text.encode('utf-8'), cap)


def encode(text, cap):
    """把内部文本帧编码为二进制空口帧；无法语义编码时返回 None。"""
    if not text or '\x00' in text or not cap or cap < 12 or len(text.encode('utf-8','surrogateescape')) > TEXT_MAX:
        return None
    f = _split(text, 12)
    typ = ord(f[0][0]) - 48 if len(f) >= 2 and len(f[0]) == 1 and f[0] in '123456789' else T_ASCII_RAW
    flags = 0

    if typ in (T_GPS, T_UP_GPS):
        if len(f) < 7 or len(f) > 10:
            return _encode_raw(text, cap)
        rel = '.' not in f[2]
        if rel:
            comma = f[2].find(',')
            if comma < 0:
                return _encode_raw(text, cap)
            lat, lng = _i32(f[2][:comma]), _i32(f[2][comma + 1:])
            if lat is None or lng is None:
                return _encode_raw(text, cap)
            flags |= F_REL
        else:
            comma = f[2].find(',')
            if comma < 0:
                return _encode_raw(text, cap)
            lat, lng = _deg1e5(f[2][:comma]), _deg1e5(f[2][comma + 1:])
            if lat is None or lng is None:
                return _encode_raw(text, cap)
        nofix = GPS_VERTAG in f[6:]
        last = len(f) - 1
        while last > 0 and not f[last]:
            last -= 1
        if nofix:
            if len(f) < 8:
                return _encode_raw(text, cap)
            batt, rxb, sec, sta = f[3], f[4], f[5], f[6]
            cnt = f[last] if last >= 8 else ''
        else:
            batt, sec, sta = f[3], f[4], f[5]
            cnt = f[last] if last >= 6 else ''
        bv, sv = _u32(batt), _u32(sec)
        if bv is None or bv > 255 or sv is None or sv > 255:
            return _encode_raw(text, cap)
        has_cnt = bool(cnt)
        if nofix:
            flags |= F_NO_FIX
        if has_cnt:
            flags |= F_HAS_CNT
        st, flags = _status_pack(sta, flags)
        if st is None:
            return _encode_raw(text, cap)
        d, flags = _put_dev(f[1], flags)
        if d is None:
            return None
        body = d + (b'' if nofix else _put32(lat & 0xFFFFFFFF) + _put32(lng & 0xFFFFFFFF))
        body += bytes((bv, sv, st))
        if nofix:
            rl = len(rxb.encode('utf-8'))
            if rl == 0 or rl > 24:
                return _encode_raw(text, cap)
            body += bytes((rl,)) + rxb.encode('utf-8')
        if has_cnt:
            cv = _u32(cnt)
            if cv is None or cv > 65535:
                return _encode_raw(text, cap)
            body += _put16(cv)
        return _finish(_hdr(typ, flags) + body, cap)

    if typ == T_TIME:
        if len(f) < 5 or len(f) > 6:
            return _encode_raw(text, cap)
        ts, bv = _u32(f[2]), _u32(f[3])
        if ts is None or bv is None or bv > 255:
            return _encode_raw(text, cap)
        cnt_field = f[5] if len(f) >= 6 and f[5] else (f[4] if len(f) >= 5 else '')
        cnt = 0
        if cnt_field:
            cv = _u32(cnt_field)
            if cv is None or cv > 65535:
                return _encode_raw(text, cap)
            cnt = cv
            flags |= F_HAS_CNT
        d, flags = _put_dev(f[1], flags)
        if d is None:
            return None
        body = d + _put32(ts) + bytes((bv,))
        if flags & F_HAS_CNT:
            body += _put16(cnt)
        return _finish(_hdr(typ, flags) + body, cap)

    if typ == T_SYNC_TIME:
        if len(f) != 4 or f[3]:
            return _encode_raw(text, cap)
        ts = _u32(f[1])
        if ts is None:
            return _encode_raw(text, cap)
        d, flags = _put_dev(f[2], flags)
        if d is None:
            return _encode_raw(text, cap)
        return _finish(_hdr(typ, flags) + _put32(ts) + d, cap)

    if typ == T_CMD:
        if len(f) < 3 or not f[2] or len(f) > 5 or (len(f)==5 and f[4]):
            return None
        val = f[3] if len(f) >= 4 else ''
        cmd = CMD_NAMES.index(f[2]) if f[2] in CMD_NAMES else 0
        d, flags = _put_dev(f[1], flags)
        if d is None:
            return None
        if cmd == 0:
            cl, vl = len(f[2].encode('utf-8')), len(val.encode('utf-8'))
            if cl > 20 or vl > 60:
                return _encode_raw(text, cap)
            body = d + bytes((cmd, cl)) + f[2].encode('utf-8') + bytes((vl,)) + val.encode('utf-8')
        elif cmd == 9:  # cent
            comma = val.find(',')
            if comma < 0:
                return _encode_raw(text, cap)
            lat, lng = _deg1e5(val[:comma]), _deg1e5(val[comma + 1:])
            if lat is None or lng is None:
                return _encode_raw(text, cap)
            body = d + bytes((cmd,)) + _put32(lat & 0xFFFFFFFF) + _put32(lng & 0xFFFFFFFF)
        elif cmd == 10:  # cfg: "period,wf,gf,main"
            c1, c2, c3 = val.find(','), val.rfind(','), val.rfind(',')
            segs = val.split(',')
            if (len(segs) != 4 or len(segs[1]) != 2 or len(segs[2]) != 2
                    or any(ord(c) > 127 for c in segs[1] + segs[2])):
                return _encode_raw(text, cap)
            period, main = _u32(segs[0]), _u32(segs[3])
            if period is None or period > 255 or main is None or main > 255:
                return _encode_raw(text, cap)
            body = d + bytes((cmd, period)) + segs[1].encode('ascii') + segs[2].encode('ascii') + bytes((main,))
        elif cmd == 11:  # freq
            hz = _u32(val)
            if hz is None:
                return _encode_raw(text, cap)
            body = d + bytes((cmd,)) + _put32(hz)
        else:
            v = _u32(val) if val else 0
            if v is None or v > 255:
                return _encode_raw(text, cap)
            body = d + bytes((cmd, v))
        return _finish(_hdr(typ, flags) + body, cap)

    if typ == T_RELAY_CMD:
        if len(f) < 4:
            return _encode_raw(text, cap)
        tail = '|'.join(f[2:]).encode('utf-8')
        d, flags = _put_dev(f[1], flags)
        if d is None:
            return _encode_raw(text, cap)
        return _finish(_hdr(typ, flags) + d + tail, cap)

    if typ == T_FRAG:
        if len(f) < 5 or len(f[1]) != 1 or len(f[2]) != 1 or f[1][0] not in CODES or f[2][0] not in CODES:
            return None
        part = f[3]
        if len(part) != 3 or part[1] != '/' or not ('1' <= part[0] <= part[2] <= '8'):
            return None
        idx, cnt = int(part[0]), int(part[2])
        payload = '|'.join(f[4:]).encode('utf-8','surrogateescape')
        if not 1 <= len(payload) <= 28:
            return None
        body = bytes((CODES.index(f[1][0]), CODES.index(f[2][0]), idx, cnt)) + payload
        return _finish(_hdr(typ, 0) + body, cap)

    return _encode_raw(text, cap)


def encode_capped(text, cap):
    # 不给残缺的命令或分片生成有效 CRC。
    wire = encode(text, cap)
    if wire is not None or not text or not cap or text.startswith('3|') or '\0' in text:
        return wire
    return _encode_raw(text,cap)

def decode(frame):
    """解码一帧空口数据，返回 (text, is_binary) 或 (None, error)。"""
    frame = bytes(frame or b'')
    if len(frame) < 6:
        return None, 'len'
    crc_got = _get16(frame[-2:])
    if crc16_ccitt(frame[:-2]) != crc_got:
        return None, 'crc'
    end = len(frame) - CRC_BYTES
    if (frame[0] & 0xF0) != MAGIC:
        body = frame[:end]
        if body.endswith(b'\x00'):
            body = body[:-1]
        if not body or b'\x00' in body:
            return None, 'payload'
        try:
            return body.decode('utf-8'), False
        except UnicodeDecodeError:
            return body.decode('gbk', errors='replace'), False
    if end < HDR + 1:
        return None, 'len'
    typ = frame[0] & 0x0F
    flags = frame[1]
    p = HDR
    body = frame[p:end]

    if typ == T_ASCII_RAW:
        if b'\0' in body:
            return None, 'payload'
        return body.decode('utf-8', errors='replace'), True

    if typ in (T_GPS, T_UP_GPS):
        dev, k = _get_dev(body, flags)
        if dev is None:
            return None, 'payload'
        body = body[k:]
        nofix = bool(flags & F_NO_FIX)
        if len(body) < (3 if nofix else 11):
            return None, 'len'
        if not nofix:
            lat = _get32(body[:4])
            lng = _get32(body[4:8])
            body = body[8:]
        else:
            lat = lng = 0
        batt, sec, st = body[0], body[1], body[2]
        body = body[3:]
        rxb = ''
        if nofix:
            if not body:
                return None, 'len'
            rl = body[0]
            body = body[1:]
            if not 1 <= rl <= 24 or len(body) < rl:
                return None, 'payload'
            rxb = body[:rl].decode('utf-8', errors='replace')
            body = body[rl:]
        cnt = None
        if flags & F_HAS_CNT:
            if len(body) < 2:
                return None, 'len'
            cnt = _get16(body[:2])
            body = body[2:]
        if body:
            return None, 'payload'
        if flags & F_REL:
            lat_s, lng_s = str(_s32(lat)), str(_s32(lng))
        else:
            lat_s, lng_s = _fmt_deg1e5(_s32(lat)), _fmt_deg1e5(_s32(lng))
        if flags & F_STA_OK and (st >> 5) >= len(SRC_LETTERS):
            return None, 'payload'
        sta = _status_unpack(st, flags)
        if nofix:
            tail = ('|' + GPS_VERTAG + '|%d|' % cnt) if cnt is not None else ('|' + GPS_VERTAG + '|')
            return '%d|%s|0.0,0.0|%d|%s|%d|%s%s' % (typ, dev, batt, rxb, sec, sta, tail), True
        tail = ('|%d|' % cnt) if cnt is not None else '|'
        return '%d|%s|%s,%s|%d|%d|%s%s' % (typ, dev, lat_s, lng_s, batt, sec, sta, tail), True

    if typ == T_TIME:
        dev, k = _get_dev(body, flags)
        if dev is None:
            return None, 'payload'
        body = body[k:]
        if len(body) < 5:
            return None, 'len'
        ts = _get32(body[:4])
        batt = body[4]
        body = body[5:]
        cnt = None
        if flags & F_HAS_CNT:
            if len(body) < 2:
                return None, 'len'
            cnt = _get16(body[:2])
            body = body[2:]
        if body:
            return None, 'payload'
        return ('2|%s|%d|%d|%d|' % (dev, ts, batt, cnt) if cnt is not None
                else '2|%s|%d|%d|' % (dev, ts, batt)), True

    if typ == T_SYNC_TIME:
        if len(body) < 4:
            return None, 'len'
        ts = _get32(body[:4])
        dev, k = _get_dev(body[4:], flags)
        if dev is None or len(body) != 4 + k:
            return None, 'payload'
        return '4|%d|%s|' % (ts, dev), True

    if typ == T_CMD:
        dev, k = _get_dev(body, flags)
        if dev is None:
            return None, 'payload'
        body = body[k:]
        if len(body) < 1:
            return None, 'len'
        cmd, body = body[0], body[1:]
        if cmd >= len(CMD_NAMES):
            return None, 'payload'
        cname = CMD_NAMES[cmd]
        if cmd == 0:
            if len(body) < 1:
                return None, 'len'
            cl = body[0]
            body = body[1:]
            if cl == 0 or len(body) < cl + 1:
                return None, 'payload'
            cbuf = body[:cl].decode('utf-8', errors='replace')
            body = body[cl:]
            vl = body[0]
            body = body[1:]
            if len(body) != vl:
                return None, 'payload'
            return '9|%s|%s|%s' % (dev, cbuf, body.decode('utf-8', errors='replace')), True
        if cmd == 9:
            if len(body) != 8:
                return None, 'payload'
            lat, lng = _fmt_deg1e5(_s32(_get32(body[:4]))), _fmt_deg1e5(_s32(_get32(body[4:8])))
            return '9|%s|cent|%s,%s' % (dev, lat, lng), True
        if cmd == 10:
            if len(body) != 6:
                return None, 'payload'
            return '9|%s|cfg|%d,%s%s,%s%s,%d' % (
                dev, body[0], chr(body[1]), chr(body[2]), chr(body[3]), chr(body[4]), body[5]), True
        if cmd == 11:
            if len(body) != 4:
                return None, 'payload'
            return '9|%s|freq|%d' % (dev, _get32(body)), True
        if len(body) != 1:
            return None, 'payload'
        if cmd in (7, 12):  # stat / reset
            return '9|%s|%s' % (dev, cname), True
        return '9|%s|%s|%d' % (dev, cname, body[0]), True

    if typ == T_RELAY_CMD:
        dev, k = _get_dev(body, flags)
        if dev is None:
            return None, 'payload'
        tail = body[k:]
        if not tail:
            return None, 'payload'
        return '7|%s|%s' % (dev, tail.decode('utf-8', errors='replace')), True

    if typ == T_FRAG:
        if len(body) < 5:
            return None, 'len'
        sid, rec, idx, cnt = body[:4]
        if sid >= 36 or rec >= 36 or idx < 1 or idx > cnt or cnt < 1 or cnt > 8:
            return None, 'payload'
        payload = body[4:]
        if not payload or len(payload) > 28 or b'\0' in payload:
            return None, 'payload'
        return '3|%c|%c|%d/%d|%s' % (CODES[sid], CODES[rec], idx, cnt,
                                     payload.decode('utf-8', errors='surrogateescape')), True

    return None, 'payload'


def _s32(v):
    v &= 0xFFFFFFFF
    return v - 0x100000000 if v >= 0x80000000 else v
