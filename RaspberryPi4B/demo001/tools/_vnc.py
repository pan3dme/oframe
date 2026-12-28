import socket
import struct
import sys
import time

from PIL import Image


def recv_exact(s, n):
    buf = b''
    while len(buf) < n:
        chunk = s.recv(n - len(buf))
        if not chunk:
            raise EOFError('closed')
        buf += chunk
    return buf


def connect(width=1024, height=600):
    s = socket.create_connection(('192.168.8.155', 5900), timeout=6)
    s.settimeout(6)
    banner = recv_exact(s, 12)
    s.sendall(b'RFB 003.008\n')
    nsec = recv_exact(s, 1)[0]
    sec = recv_exact(s, nsec)
    if 1 not in sec:
        raise RuntimeError('no none auth: %r' % sec)
    s.sendall(b'\x01')
    res = recv_exact(s, 4)
    if res != b'\x00\x00\x00\x00':
        raise RuntimeError('auth failed %r' % res)
    s.sendall(b'\x01')
    hdr = recv_exact(s, 24)
    w, h = struct.unpack('>HH', hdr[:4])
    pf = hdr[4:20]
    bpp, depth, big_endian, true_color = pf[0], pf[1], pf[2], pf[3]
    rmax, gmax, bmax = struct.unpack('>HHH', pf[4:10])
    rshift, gshift, bshift = pf[10], pf[11], pf[12]
    namelen = struct.unpack('>I', hdr[20:24])[0]
    name = recv_exact(s, namelen)
    print('SERVER', w, h, 'bpp', bpp, 'depth', depth, 'be', big_endian,
          'tc', true_color, 'shifts', rshift, gshift, bshift, name[:64], flush=True)
    return s, w, h, bpp, big_endian


def capture(path):
    s, w, h, bpp, be = connect()
    s.sendall(struct.pack('>BxH', 2, 1) + struct.pack('>i', 0))
    s.sendall(struct.pack('>BBHHHH', 3, 0, 0, 0, w, h))
    img = Image.new('RGB', (w, h))
    bytes_pp = bpp // 8
    fmt = '>I' if be else '<I'
    deadline = time.time() + 10
    done = 0
    while done < w * h and time.time() < deadline:
        mtype = recv_exact(s, 1)[0]
        if mtype == 0:
            recv_exact(s, 1)
            nrect = struct.unpack('>H', recv_exact(s, 2))[0]
            for _ in range(nrect):
                x, y, rw, rh, enc = struct.unpack('>HHHHi', recv_exact(s, 12))
                if enc != 0:
                    raise RuntimeError('encoding %d' % enc)
                data = recv_exact(s, rw * rh * bytes_pp)
                if bytes_pp == 4:
                    vals = struct.unpack(('>' if be else '<') + '%dI' % (rw * rh), data)
                    for j, v in enumerate(vals):
                        r = (v >> 16) & 255
                        g = (v >> 8) & 255
                        b = v & 255
                        img.putpixel((x + j % rw, y + j // rw), (r, g, b))
                elif bytes_pp == 2:
                    vals = struct.unpack(('>' if be else '<') + '%dH' % (rw * rh), data)
                    for j, v in enumerate(vals):
                        r = (v >> 11) & 31
                        g = (v >> 5) & 63
                        b = v & 31
                        img.putpixel((x + j % rw, y + j // rw),
                                     (r * 255 // 31, g * 255 // 63, b * 255 // 31))
                else:
                    for j in range(rw * rh):
                        r, g, b = data[j * 3:j * 3 + 3]
                        img.putpixel((x + j % rw, y + j // rw), (r, g, b))
                done += rw * rh
            break
        elif mtype == 3:
            recv_exact(s, 3)
            n = struct.unpack('>I', recv_exact(s, 4))[0]
            txt = recv_exact(s, n)
            print('SERVER_CUT', txt[:200], flush=True)
        else:
            print('MSG', mtype, flush=True)
            break
    img.save(path)
    s.close()
    print('SAVED', path, flush=True)


if __name__ == '__main__':
    capture(sys.argv[1] if len(sys.argv) > 1 else 'tools/_vnc.png')
