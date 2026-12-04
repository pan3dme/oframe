"""验证镜头锁定野猪：locaAtPos 跟随野猪坐标（= -野猪坐标）。"""
import os
import sys

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication
from types import SimpleNamespace

import crowui.pan3d_view as pv
pv._GLScene.initializeGL = lambda self: None
pv._GLScene.paintGL = lambda self: None
pv._GLScene.resizeGL = lambda self, w, h: None

from pan3d.core.Vector3D import Vector3D

app = QApplication([])
view = pv.Pan3DView()
view.resize(1024, 860)
view.show()
app.processEvents()

role = SimpleNamespace(x=0, y=0, z=0, rotationY=180, curentAction='stand',
                       skinMesh=SimpleNamespace(animDic={'walk': 1, 'stand': 1}))
role.play = lambda a: None
cam = SimpleNamespace(locaAtPos=Vector3D(0, 0, 0), camDis=-150)
view.gl.scene3D = SimpleNamespace(mainChar=role, camera3D=cam, displayRoleList=[role])

# 初始锁定
view.gl._snap_camera_to_pig()
print('after snap:', cam.locaAtPos.x, cam.locaAtPos.z)
assert cam.locaAtPos.x == 0 and cam.locaAtPos.z == 0

# 移动野猪到 (30, -40)，跟随若干帧应逼近 (-30, 40)
role.x, role.z = 30, -40
for _ in range(60):
    view.gl._follow_camera()
print('after follow:', round(cam.locaAtPos.x, 2), round(cam.locaAtPos.z, 2))
assert abs(cam.locaAtPos.x - (-30)) < 0.1
assert abs(cam.locaAtPos.z - 40) < 0.1

# 解锁后不再跟随
view.gl.set_follow(False, feedback=False)
role.x, role.z = 100, 100
for _ in range(60):
    view.gl._follow_camera()
print('after unlock:', cam.locaAtPos.x, cam.locaAtPos.z)
assert abs(cam.locaAtPos.x - (-30)) < 0.1, '解锁后镜头还在跟'

# 语音命令锁定
feedback = view.gl.move_role('锁定')
print('cmd feedback:', feedback)
assert view.gl._follow_pig and cam.locaAtPos.x == -100 and cam.locaAtPos.z == -100

print('OK: 镜头锁定/跟随/解锁全部通过')
