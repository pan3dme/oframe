"""冒烟：真实 Simple3DView 创建 + GL 初始化 + 渲染若干帧。"""
import os
import sys

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication
from PyQt6.QtCore import QEventLoop, QTimer
from crowui.simple3d_view import Simple3DView

app = QApplication([])
view = Simple3DView()
view.resize(900, 700)
view.show()

loop = QEventLoop()
QTimer.singleShot(1500, loop.quit)
loop.exec()

gl = view.gl
print('program:', gl.program is not None)
print('buffers:', list(gl.buffers.keys()))
assert gl.program is not None, '着色器没编译'
assert 'grid' in gl.buffers and 'boar' in gl.buffers

# 模拟语音命令
print(gl.move_role('前进'))
for _ in range(40):
    gl.step()
print('pig pos:', round(gl.pig_x, 1), round(gl.pig_z, 1))
assert gl.pig_z < 0
print('OK: Simple3DView GL init + render + voice control')
