# -*- coding: utf-8 -*-
"""用 matplotlib 把 farm_height.npy 渲染成 3D 预览图（无需 Blender）。"""
import json
import os

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np
from mpl_toolkits.mplot3d import Axes3D  # noqa

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TDIR = os.path.join(ROOT, 'res', 'terrain')

h = np.load(os.path.join(TDIR, 'farm_height.npy'))
meta = json.load(open(os.path.join(TDIR, 'farm_meta.json'), encoding='utf-8'))
H, W = h.shape
span = meta['span_m']
x = np.linspace(-span / 2, span / 2, W)
z = np.linspace(-span / 2, span / 2, H)
X, Z = np.meshgrid(x, z)

fig = plt.figure(figsize=(12, 9))
ax = fig.add_subplot(111, projection='3d')
surf = ax.plot_surface(X, Z, h, cmap='terrain', rstride=1, cstride=1,
                       linewidth=0, antialiased=True)
ax.set_xlabel('X (m)')
ax.set_ylabel('Z (m)')
ax.set_zlabel('Elevation (m)')
ax.set_title('Farm DEM  lat=%.4f lon=%.4f  span=%.0fm  h=%.0f..%.0fm' % (
    meta['lat'], meta['lon'], span, meta['hmin'], meta['hmax']))
fig.colorbar(surf, shrink=0.5, aspect=10)
p = os.path.join(TDIR, 'farm_preview.png')
plt.savefig(p, dpi=110, bbox_inches='tight')
print('PREVIEW', p)
