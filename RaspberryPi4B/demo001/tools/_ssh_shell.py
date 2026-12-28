import time

import paramiko

c = paramiko.SSHClient()
c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
c.connect('192.168.8.155', port=22, username='pan', password='1',
          timeout=8, banner_timeout=8, auth_timeout=8)
print('AUTH_OK', flush=True)
t = c.get_transport()
t.set_keepalive(2)
ch = t.open_session(timeout=5)
print('SESSION_OK', flush=True)
ch.settimeout(8)
ch.invoke_shell()
print('SHELL_OK', flush=True)
ch.send('date; echo SHELLWORKS\n')
out = b''
end = time.time() + 6
while time.time() < end:
    try:
        part = ch.recv(4096)
        if not part:
            break
        out += part
        if b'SHELLWORKS' in out:
            break
    except Exception as exc:
        print('RECV_ERR', type(exc).__name__, exc, flush=True)
        break
print('OUT', repr(out[:800]), flush=True)
ch.close()
c.close()
