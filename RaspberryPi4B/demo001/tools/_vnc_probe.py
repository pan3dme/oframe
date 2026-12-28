import socket
import time

s = socket.create_connection(('192.168.8.155', 5900), timeout=5)
s.settimeout(3)
banner = s.recv(64)
print('BANNER', banner, flush=True)
s.sendall(b'RFB 003.008\n')
time.sleep(0.3)
try:
    data = s.recv(64)
    print('SEC', data.hex(), flush=True)
except Exception as exc:
    print('SEC_ERR', exc, flush=True)
s.close()
