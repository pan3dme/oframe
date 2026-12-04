"""验证 locaAtPos 语义：把不同世界点投影到 NDC，看哪个落在屏幕中心。"""
import os
import sys
import glm

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from pan3d.scene3D.Camera3D import Camera3D
from pan3d.core.Vector3D import Vector3D

cam = Camera3D()
cam.widWidth, cam.widHeight = 800, 600
cam.camDis = -200
cam.rotationX, cam.rotationY = -40, -90

loc = Vector3D(100, 0, 50)
cam.locaAtPos = loc
cam.upData()

# vp 矩阵 = perspective * camMatrix；投影若干世界点到 NDC
vp = cam.viewMatrixMatrix3D.m * cam.camMatrix.m
for label, pt in [
    ('locaAtPos 本身', (100, 0, 50)),
    ('-locaAtPos', (-100, 0, -50)),
    ('世界原点', (0, 0, 0)),
]:
    p = vp * glm.vec4(*pt, 1.0)
    ndc = (round(p.x / p.w, 3), round(p.y / p.w, 3))
    print(f'{label:14} {pt} → NDC {ndc}')

# 相机位置（逆 camMatrix 变换原点）
print('cam meshCamPos:', (round(cam.x, 1), round(cam.y, 1), round(cam.z, 1)))
