"""验证 simple3d_view 的几何和矩阵投影正确。"""
import sys
import numpy as np
sys.path.insert(0, 'd:/oframesrc/RaspberryPi4B/demo001')
from crowui import gl_core as gl
from crowui.simple3d_view import build_boar, build_grid

boar = build_boar()
grid = build_grid()
print('boar verts:', len(boar) // 6, 'grid verts:', len(grid) // 6)
assert len(boar) % 6 == 0 and len(boar) > 100

# 验证野猪顶点在相机前方投影到 NDC 内
proj = gl.perspective(45, 800 / 568, 1, 3000)
eye = (0, 200 * 0.7, 200 * 0.7)
view = gl.look_at(eye, (0, 0, 0), (0, 1, 0))
vp = proj @ view
model = gl.translate(0, 0, 0) @ gl.rotate_y(180)
mvp = vp @ model
ok = 0
for i in range(0, len(boar), 6):
    v = boar[i:i+3]
    p = mvp @ np.append(v, 1.0)
    if p[3] != 0:
        ndc = (p[0]/p[3], p[1]/p[3], p[2]/p[3])
        if all(-2 < x < 2 for x in ndc):
            ok += 1
print('boar verts in view:', ok, '/', len(boar)//6)
assert ok > len(boar) // 12, '太多顶点在视锥外'
print('OK: geometry + projection valid')
