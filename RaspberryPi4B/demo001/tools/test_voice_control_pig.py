"""验证语音命令驱动 3D 野猪移动（游戏式 + walk 动作 + 不崩溃）。"""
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

app = QApplication([])
view = pv.Pan3DView()
view.resize(1024, 860)
view.show()
app.processEvents()

# 假角色：skinMesh.animDic 只含真实动作（模拟野猪已加载）
class _FakeSkin:
    animDic = {'attack_01': 1, 'death': 1, 'injured': 1, 'walk': 1, 'stand': 1}

role = SimpleNamespace(x=0, y=0, z=0, rotationY=0, curentAction='stand',
                       skinMesh=_FakeSkin())
played = []
def fake_play(action):
    played.append(action)
    role.curentAction = action
role.play = fake_play
view.gl.scene3D = SimpleNamespace(mainChar=role, displayRoleList=[role])

def run(cmd):
    view.gl.move_role(cmd)
    for _ in range(200):
        view.gl._step_move()
    return role.x, role.z

print('start:', role.x, role.z)
for cmd in ('前进', '后退', '左移', '右移'):
    x, z = run(cmd)
    print(f'{cmd} → ({x:.0f}, {z:.0f})')

assert run('前进') == (0, -40)
assert run('后退') == (0, 0)
assert run('左移') == (-40, 0)
assert run('右移') == (0, 0)
assert 'walk' in played, '移动时没播放 walk 动作'
assert 'stand' in played, '停止后没恢复 stand 动作'

# 不存在的动作不能导致崩溃
assert view.gl._safe_play(role, 'A_1') is False
assert view.gl._safe_play(role, 'walk') is True

# 转向
view.gl.move_role('左转')
for _ in range(50):
    view.gl._step_move()
assert role.rotationY == -90

print('OK: 4 方向 + walk/stand 动作 + 转向 + 安全播放均通过')
