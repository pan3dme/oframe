"""验证投影矩阵把顶点投到 NDC 内（纯数学，不需要 GL）。"""
import sys
sys.path.insert(0, '/home/pan/minimal3d')
import numpy as np
from main import perspective, translate, rotate_y, VERTICES

aspect = 800 / 568
for angle in (0, 45, 90):
    mvp = perspective(45, aspect, 0.1, 100) @ translate(0, 0, -3) @ rotate_y(angle)
    print('angle', angle)
    for i in range(3):
        v = VERTICES[i*6:i*6+3]
        p = mvp @ np.append(v, 1.0)
        ndc = (p[0]/p[3], p[1]/p[3], p[2]/p[3])
        print('  v', v, '-> NDC', tuple(round(float(x), 3) for x in ndc))
