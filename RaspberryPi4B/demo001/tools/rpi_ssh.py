# -*- coding: utf-8 -*-
"""树莓派 SSH 工具：执行远程命令 / 传文件 / 收文件。

用法：
    python tools/rpi_ssh.py cmd "uname -m; whoami"
    python tools/rpi_ssh.py put local.zip /home/pan/rpi4b_deploy.zip
    python tools/rpi_ssh.py get /home/pan/xxx.log local.log
"""
import os
import sys
import paramiko

HOST = '192.168.8.155'
PORT = 22
USER = 'pan'
PASSWORD = '1'


def connect():
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, port=PORT, username=USER, password=PASSWORD, timeout=10)
    return c


def run_cmd(client, cmd, timeout=300, get_pty=False):
    stdin, stdout, stderr = client.exec_command(cmd, timeout=timeout, get_pty=get_pty)
    if get_pty:
        stdin.write(PASSWORD + '\n')
        stdin.flush()
    out = stdout.read().decode('utf-8', errors='replace')
    err = stderr.read().decode('utf-8', errors='replace')
    rc = stdout.channel.recv_exit_status()
    return rc, out, err


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    action = sys.argv[1]
    c = connect()
    try:
        if action == 'cmd':
            cmd = sys.argv[2]
            use_pty = 'sudo' in cmd and 'echo 1 | sudo' not in cmd
            rc, out, err = run_cmd(c, cmd, get_pty=use_pty)
            if out:
                print(out, end='')
            if err:
                print('[stderr]', err, end='', file=sys.stderr)
            print(f'\n[exit={rc}]')
            sys.exit(rc)
        elif action == 'put':
            local, remote = sys.argv[2], sys.argv[3]
            sftp = c.open_sftp()
            sftp.put(local, remote)
            print(f'put OK: {local} -> {remote} ({os.path.getsize(local)} bytes)')
            sftp.close()
        elif action == 'get':
            remote, local = sys.argv[2], sys.argv[3]
            sftp = c.open_sftp()
            sftp.get(remote, local)
            print(f'get OK: {remote} -> {local}')
            sftp.close()
    finally:
        c.close()


if __name__ == '__main__':
    main()
