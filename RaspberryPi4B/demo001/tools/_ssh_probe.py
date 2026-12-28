import time

import paramiko

log = open('tools/_ssh_probe.log', 'w')


def w(*a):
    log.write('%.2f ' % time.time() + ' '.join(str(x) for x in a) + '\n')
    log.flush()


w('start')
for user, pwd in (('pan', '1'), ('root', '1')):
    w('TRY', user)
    try:
        c = paramiko.SSHClient()
        c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        c.connect('192.168.8.155', port=22, username=user, password=pwd,
                  timeout=8, banner_timeout=8, auth_timeout=8)
        w('auth ok', user)
        t = c.get_transport()
        try:
            ch = t.open_channel('direct-tcpip', ('127.0.0.1', 8877), ('127.0.0.1', 0), timeout=15)
            w('fwd opened', user)
            ch.settimeout(4)
            ch.sendall(b'POST / HTTP/1.0\r\nContent-Length: 2\r\n\r\n{}')
            try:
                data = ch.recv(512)
                w('fwd resp', user, data[:200])
            except Exception as exc:
                w('fwd recv err', user, type(exc).__name__, exc)
            ch.close()
        except Exception as exc:
            w('fwd err', user, type(exc).__name__, exc)
        c.close()
    except Exception as exc:
        w('connect err', user, type(exc).__name__, exc)
w('done')
log.close()
