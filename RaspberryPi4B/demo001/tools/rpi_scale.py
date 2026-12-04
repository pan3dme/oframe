"""即时调整 Wayland 输出缩放（不重启、不改配置文件、可随时恢复）。

用法：
    python3 rpi_scale.py 1.5    # 放大 1.5 倍（等效 1280x720 观感）
    python3 rpi_scale.py 1.25   # 放大 1.25 倍（等效 1536x864）
    python3 rpi_scale.py 1.0    # 恢复原状
"""
import glob
import os
import subprocess
import sys

env = dict(os.environ)
env['XDG_RUNTIME_DIR'] = '/run/user/1000'
env['WAYLAND_DISPLAY'] = 'wayland-0'

scale = sys.argv[1] if len(sys.argv) > 1 else '1.5'
r = subprocess.run(['wlr-randr', '--output', 'NOOP-1', '--scale', scale],
                   env=env, capture_output=True, text=True, timeout=10)
print('set scale', scale, '=> rc=%d' % r.returncode,
      '| err:', r.stderr.strip()[:200])
r2 = subprocess.run(['wlr-randr'], env=env, capture_output=True, text=True, timeout=10)
for line in r2.stdout.splitlines():
    if 'NOOP-1' in line or 'Scale:' in line or 'current' in line:
        print(line.strip())
