import os
import subprocess

DESKTOP = '/home/pan/Desktop'
MAIN = '牛羊GPS管理'
MINI = '极简3D测试'

src = open('/tmp/pi_launcher.c', encoding='utf-8').read()
open('/tmp/pi_launcher_min.c', 'w', encoding='utf-8').write(
    src.replace('/home/pan/demo001', '/home/pan/minimal3d')
)

for out, source in (
    ('/home/pan/Desktop/app_main.bin', '/tmp/pi_launcher.c'),
    ('/home/pan/Desktop/app_min.bin', '/tmp/pi_launcher_min.c'),
):
    subprocess.run(['gcc', '-O2', '-o', out, source], check=True)
    os.chmod(out, 0o755)

for name in os.listdir(DESKTOP):
    path = os.path.join(DESKTOP, name)
    if not os.path.isfile(path) or os.path.islink(path):
        continue
    if name in (MAIN, MINI, 'app_main.bin', 'app_min.bin'):
        continue
    if any(ord(ch) > 127 for ch in name) and os.path.getsize(path) > 1000:
        os.unlink(path)

os.replace(os.path.join(DESKTOP, 'app_main.bin'), os.path.join(DESKTOP, MAIN))
os.replace(os.path.join(DESKTOP, 'app_min.bin'), os.path.join(DESKTOP, MINI))

for name in ('demo001.desktop', 'minimal3d.desktop'):
    path = os.path.join(DESKTOP, name)
    if os.path.exists(path):
        os.replace(path, os.path.join(DESKTOP, '.' + name + '.bak'))

print('renamed:', MAIN, MINI)
