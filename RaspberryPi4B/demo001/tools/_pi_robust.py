import sys
import time

import paramiko

HOST = '192.168.8.155'
USER = 'pan'
PWD = '1'


def run(cmd, attempts=4):
    last = None
    for attempt in range(1, attempts + 1):
        c = None
        try:
            c = paramiko.SSHClient()
            c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            c.connect(HOST, port=22, username=USER, password=PWD,
                      timeout=15, banner_timeout=15, auth_timeout=15)
            tr = c.get_transport()
            tr.set_keepalive(2)
            ch = tr.open_session(timeout=15)
            ch.settimeout(60)
            ch.exec_command(cmd)
            out = b''
            err = b''
            while True:
                try:
                    data = ch.recv(65536)
                except Exception as exc:
                    # 继续尝试直到退出或超时
                    last = exc
                    break
                if not data:
                    break
                out += data
            text = out.decode('utf-8', 'replace')
            errtext = ch.recv_stderr(65536).decode('utf-8', 'replace') if ch.recv_stderr_ready() else ''
            rc = ch.recv_exit_status()
            print('OK attempt=%d rc=%s' % (attempt, rc))
            print(text, end='')
            if errtext:
                print('[stderr]', errtext, end='')
            return rc
        except Exception as exc:
            last = exc
            print('FAIL attempt=%d %s: %s' % (attempt, type(exc).__name__, exc))
        finally:
            if c:
                try:
                    c.close()
                except Exception:
                    pass
        time.sleep(1)
    print('ALL_FAILED', last)
    return 1


if __name__ == '__main__':
    sys.exit(run(sys.argv[1]))
