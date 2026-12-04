"""尝试把 wayvnc headless 输出分辨率降到 1280x720。"""
import os
import subprocess

# wayvnc 用 XDG_RUNTIME_DIR=/run/wayvnc 的 wayland socket
env = dict(os.environ)
env['XDG_RUNTIME_DIR'] = '/run/user/1000'

# 找 wayland display socket
import glob
socks = glob.glob('/run/wayvnc/wayland-*') + glob.glob('/run/user/*/wayland-*')
print('wayland sockets:', socks)
if socks:
    env['WAYLAND_DISPLAY'] = os.path.basename(socks[0])

for mode in ('1280x720', '1024x768'):
    cmd = ['wlr-randr', '--output', 'NOOP-1', '--mode', mode]
    r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=10)
    print(' '.join(cmd), '=> rc=%d' % r.returncode,
          '| out:', r.stdout.strip()[:200], '| err:', r.stderr.strip()[:200])
    if r.returncode == 0:
        r2 = subprocess.run(['wlr-randr'], env=env, capture_output=True, text=True, timeout=10)
        print('current:', [x.strip() for x in r2.stdout.splitlines() if 'current' in x])
        break
