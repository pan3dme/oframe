# -*- coding: utf-8 -*-
import os, shutil, sys

BASE = r'd:\oframesrc\arduino'
SRC = os.path.join(BASE, 'esp32_centen_433')
TARGETS = ['esp32_centen_433_v3', 'esp32_centen_915']
BAK = os.path.join(BASE, '_bak_915_before_link')

src_files = sorted(f for f in os.listdir(SRC) if os.path.isfile(os.path.join(SRC, f)))
ino_src = 'esp32_centen_433.ino'

# backup 915 differing files before overwrite
os.makedirs(BAK, exist_ok=True)
for f in src_files:
    s = os.path.join(SRC, f)
    d = os.path.join(BASE, 'esp32_centen_915', f if f != ino_src else 'esp32_centen_915.ino')
    if os.path.isfile(d) and not os.path.samefile(s, d):
        shutil.copy2(d, os.path.join(BAK, os.path.basename(d)))
        print('BAK', d)

for t in TARGETS:
    tdir = os.path.join(BASE, t)
    tino = t + '.ino'
    for f in src_files:
        s = os.path.join(SRC, f)
        d = os.path.join(tdir, tino if f == ino_src else f)
        if os.path.isfile(d) and os.path.samefile(s, d):
            print('SKIP', d)
            continue
        if os.path.isfile(d):
            os.remove(d)
        os.link(s, d)
        print('LINK', d, '->', s)

print('=== VERIFY ===')
ok = True
for t in TARGETS:
    tdir = os.path.join(BASE, t)
    tino = t + '.ino'
    for f in src_files:
        s = os.path.join(SRC, f)
        d = os.path.join(tdir, tino if f == ino_src else f)
        same = os.path.isfile(d) and os.path.samefile(s, d)
        if not same:
            ok = False
            print('FAIL', d)
        else:
            print('OK', t, f)
print('ALL_OK' if ok else 'HAS_FAIL')
