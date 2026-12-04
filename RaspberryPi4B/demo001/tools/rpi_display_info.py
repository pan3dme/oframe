"""查看树莓派所有显示连接器和 wayvnc 配置。"""
import glob
import os

print('=== ALL DRM connectors ===')
for p in sorted(glob.glob('/sys/class/drm/card*-*')):
    name = os.path.basename(p)
    if '-' not in name:
        continue
    status = os.path.join(p, 'status')
    if not os.path.exists(status):
        continue
    with open(status) as f:
        st = f.read().strip()
    if st != 'connected':
        continue
    print('CONNECTED:', name, st)
    for attr in ('modes', 'current_mode'):
        ap = os.path.join(p, attr)
        if os.path.exists(ap):
            with open(ap) as f:
                print(' ', attr, [x.strip() for x in f.readlines()[:6]])

print('=== wayvnc startup ===')
for p in ('/usr/sbin/wayvnc-run.sh', '/usr/local/bin/wayvnc-run.sh'):
    if os.path.exists(p):
        print('---', p)
        with open(p) as f:
            print(f.read())

print('=== X11 displays ===')
for p in glob.glob('/tmp/.X11-unix/*'):
    print(p)
