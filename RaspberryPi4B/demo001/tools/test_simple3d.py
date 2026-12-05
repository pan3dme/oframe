"""轻量 3D 验证：几何生成 + 矩阵 + 模块导入（不需要 GL 上下文）。"""
import os
import sys

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import numpy as np
from crowui.simple3d_view import (build_boar, build_grid, perspective,
                                  look_at, translate, rotate_y, Simple3DView)

v, c = build_boar()
print('boar verts:', len(v), 'colors:', len(c))
assert len(v) == len(c) and len(v) > 100
gv, gc = build_grid()
print('grid verts:', len(gv))
assert len(gv) == len(gc) and len(gv) > 20

p = perspective(45, 1.6, 1, 3000)
view = look_at((0, 120, 130), (0, 0, 0), (0, 1, 0))
mvp = p @ view @ translate(10, 0, -20) @ rotate_y(180)
print('mvp shape:', mvp.shape, 'finite:', bool(np.isfinite(mvp).all()))
assert mvp.shape == (4, 4) and np.isfinite(mvp).all()

print('Simple3DView import OK')
print('OK: geometry + matrices + module import')
