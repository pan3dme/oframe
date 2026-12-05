"""验证矩阵修正后顶点投影到 NDC 内。"""
import sys
import numpy as np
sys.path.insert(0, 'd:/oframesrc/RaspberryPi4B/minimal3d')
from main import perspective, translate, rotate_y, VERTICES

for angle in (0, 45, 90, 180):
    mvp = perspective(45, 800 / 568, 0.1, 100) @ translate(0, 0, -3) @ rotate_y(angle)
    print('angle', angle)
    for i in range(3):
        v = VERTICES[i * 6:i * 6 + 3]
        p = mvp @ np.append(v, 1.0)
        if p[3] != 0:
            ndc = tuple(round(float(x), 3) for x in (p[0] / p[3], p[1] / p[3], p[2] / p[3]))
        else:
            ndc = 'BAD w=0'
        print('  ', ndc)
        assert isinstance(ndc, tuple) and -1.5 < ndc[0] < 1.5 and -1.5 < ndc[1] < 1.5, 'NDC 出界'
print('OK: 顶点投影到 NDC 内')
