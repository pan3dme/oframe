"""列出野猪角色 yezhu.txt 里的所有动作名（stub 掉 GL，只解析数据）。"""
import os
import sys
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import pan3d.base.MeshData as md
md.MeshData.upToGPU = lambda self: None   # 跳过 GL

from pan3d.res.RoleRes import RoleRes
from pan3d.filemode.MeshDataManager import MeshDataManager
from pan3d.filemode.AnimManager import AnimManager

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
path = os.path.join(ROOT, 'role', 'yezhu.txt')
print('file:', path, os.path.getsize(path))

class _FakeTex:
    def addRes(self, *a, **k):
        pass

fake = SimpleNamespace(
    meshDataManager=MeshDataManager(None),
    animManager=AnimManager(None),
    textureManager=_FakeTex(),
)
res = RoleRes(fake)
try:
    res.load(path, lambda: None)
except Exception:
    pass   # 贴图/材质阶段缺 manager，但 actionAry 已在 readAction 填充
print('actions:', res.actionAry)
