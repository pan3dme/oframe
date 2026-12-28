import time

import paramiko

log = open('tools/_ssh_2222.log', 'w')


def w(*a):
    log.write(' '.join(str(x) for x in a) + '\n')
    log.flush()


try:
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect('192.168.8.155', port=2222, username='pan', password='1',
              timeout=8, banner_timeout=8, auth_timeout=8)
    w('AUTH_OK')
    try:
        stdin, stdout, stderr = c.exec_command('date', timeout=5)
        w('EXEC_SENT')
        out = stdout.read(256)
        w('OUT', out)
    except Exception as exc:
        w('EXEC_ERR', type(exc).__name__, exc)
    c.close()
except Exception as exc:
    w('CONN_ERR', type(exc).__name__, exc)
log.close()
