import socket
import struct
import sys
import time

from PIL import Image

HOST = '192.168.8.155'
PORT = 5900

KEYS = {
    ' ': 0x20, '\n': 0xff0d, '\t': 0xff09, '\b': 0xff08, '\x1b': 0xff1b,
    'return': 0xff0d, 'enter': 0xff0d, 'tab': 0xff09, 'esc': 0xff1b,
    'backspace': 0xff08, 'delete': 0xff9f, 'home': 0xff50, 'end': 0xff57,
    'left': 0xff51, 'up': 0xff52, 'right': 0xff53, 'down': 0xff54,
    'shift': 0xffe1, 'ctrl': 0xffe3, 'alt': 0xffe9, 'super': 0xffeb,
    '-': 0x2d, '=': 0x3d, '[': 0x5b, ']': 0x5d, '\\': 0x5c, ';': 0x3b,
    "'": 0x27, ',': 0x2c, '.': 0x2e, '/': 0x2f, '`': 0x60,
}
SHIFTED = {
    '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7',
    '*': '8', '(': '9', ')': '0', '_': '-', '+': '=', '{': '[', '}': ']',
    '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
}


def recv_exact(s, n):
    buf = b''
    while len(buf) < n:
        chunk = s.recv(n - len(buf))
        if not chunk:
            raise EOFError('closed')
        buf += chunk
    return buf


def connect():
    s = socket.create_connection((HOST, PORT), timeout=8)
    s.settimeout(10)
    banner = recv_exact(s, 12)
    s.sendall(b'RFB 003.008\n')
    nsec = recv_exact(s, 1)[0]
    sec = recv_exact(s, nsec)
    if 1 not in sec:
        raise RuntimeError('no none auth')
    s.sendall(b'\x01')
    if recv_exact(s, 4) != b'\x00\x00\x00\x00':
        raise RuntimeError('auth failed')
    s.sendall(b'\x01')
    hdr = recv_exact(s, 24)
    w, h = struct.unpack('>HH', hdr[:4])
    pf = hdr[4:20]
    bpp = pf[0]
    big_endian = pf[2]
    namelen = struct.unpack('>I', hdr[20:24])[0]
    recv_exact(s, namelen)
    return s, w, h, bpp, big_endian


def key_event(s, keysym, down):
    s.sendall(struct.pack('>BBHI', 4, 1 if down else 0, 0, keysym))


def tap(s, keysym, hold=0.06):
    key_event(s, keysym, True)
    time.sleep(hold)
    key_event(s, keysym, False)
    time.sleep(0.08)


def combo(s, tokens):
    mods = []
    for t in tokens[:-1]:
        low = t.lower()
        if low in ('shift', 'ctrl', 'alt', 'super'):
            mods.append(KEYS[low])
        else:
            raise ValueError('bad modifier %r' % t)
    for m in mods:
        key_event(s, m, True)
        time.sleep(0.05)
    tap(s, char_keysym(tokens[-1]))
    for m in reversed(mods):
        key_event(s, m, False)
        time.sleep(0.05)
    time.sleep(0.15)


def char_keysym(ch):
    if len(ch) > 1:
        low = ch.lower()
        if low in KEYS:
            return KEYS[low]
        raise ValueError('bad key %r' % ch)
    if 0x20 <= ord(ch) <= 0x7e:
        return ord(ch)
    if ch in KEYS:
        return KEYS[ch]
    raise ValueError('unknown char %r' % ch)


def type_text(s, text):
    for ch in text:
        tap(s, char_keysym(ch), 0.045)
        time.sleep(0.05)


def client_cut(s, text):
    data = text.encode('latin-1', 'replace')
    s.sendall(struct.pack('>BxxxI', 6, len(data)) + data)
    time.sleep(0.25)


def mouse_click(s, x, y, button=1):
    s.sendall(struct.pack('>BBHH', 5, button, x, y))
    time.sleep(0.08)
    s.sendall(struct.pack('>BBHH', 5, 0, x, y))
    time.sleep(0.15)


def capture_after(s, w, h, bpp, big_endian, path):
    bytes_pp = bpp // 8
    s.sendall(struct.pack('>BxH', 2, 1) + struct.pack('>i', 0))
    s.sendall(struct.pack('>BBHHHH', 3, 0, 0, 0, w, h))
    img = Image.new('RGB', (w, h))
    deadline = time.time() + 15
    done = 0
    while done < w * h and time.time() < deadline:
        mtype = recv_exact(s, 1)[0]
        if mtype == 0:
            recv_exact(s, 1)
            nrect = struct.unpack('>H', recv_exact(s, 2))[0]
            for _ in range(nrect):
                x, y, rw, rh, enc = struct.unpack('>HHHHi', recv_exact(s, 12))
                if enc != 0:
                    raise RuntimeError('enc %d' % enc)
                data = recv_exact(s, rw * rh * bytes_pp)
                if bytes_pp == 4:
                    vals = struct.unpack(('>' if big_endian else '<') + '%dI' % (rw * rh), data)
                    for j, v in enumerate(vals):
                        img.putpixel((x + j % rw, y + j // rw),
                                     ((v >> 16) & 255, (v >> 8) & 255, v & 255))
                else:
                    for j in range(rw * rh):
                        r, g, b = data[j * 3:j * 3 + 3]
                        img.putpixel((x + j % rw, y + j // rw), (r, g, b))
                done += rw * rh
            break
        elif mtype == 3:
            recv_exact(s, 3)
            n = struct.unpack('>I', recv_exact(s, 4))[0]
            recv_exact(s, n)
        else:
            break
    img.save(path)


def main():
    action = sys.argv[1]
    s, w, h, bpp, be = connect()
    if action == 'key':
        for combo_str in sys.argv[2:]:
            combo(s, combo_str.split('+'))
    elif action == 'type':
        type_text(s, sys.argv[2])
    elif action == 'click':
        mouse_click(s, int(sys.argv[2]), int(sys.argv[3]))
    elif action == 'shot':
        capture_after(s, w, h, bpp, be, sys.argv[2])
    elif action == 'do':  # do <script ops separated by ;;> then capture
        script = sys.argv[2]
        for part in script.split(';;'):
            part = part.strip()
            if not part:
                continue
            bits = part.split(' ', 1)
            op = bits[0]
            arg = bits[1] if len(bits) > 1 else ''
            if op == 'key':
                combo(s, arg.split('+'))
            elif op == 'type':
                type_text(s, arg)
            elif op == 'click':
                x, y = arg.split()
                mouse_click(s, int(x), int(y))
            elif op == 'paste':
                client_cut(s, arg)
            elif op == 'sleep':
                time.sleep(float(arg))
        capture_after(s, w, h, bpp, be, sys.argv[3])
    s.close()


if __name__ == '__main__':
    main()
