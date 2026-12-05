"""PC 本地测试：真实 QOpenGLWidget 上下文里加载所有 GL 函数并画一帧。

注意：必须在真实 Windows 桌面会话运行；QT_QPA_PLATFORM=offscreen 不会创建
GL 上下文，会导致 initializeGL 不被调用（假失败）。
"""
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)
sys.path.insert(0, ROOT)

from PyQt6.QtWidgets import QApplication
from PyQt6.QtCore import QEventLoop, QTimer
from crowui.simple3d_view import Simple3DView

app = QApplication([])
v = Simple3DView()
v.resize(800, 600)
v.show()

loop = QEventLoop()
QTimer.singleShot(1500, loop.quit)
loop.exec()

gl = v.gl
print('inited:', gl.inited)
print('function count:', len(gl.f))
assert gl.inited, 'GL 初始化失败（请在真实桌面会话运行，不要用 offscreen）'
assert len(gl.f) > 10
print('OK: PC GL functions loaded and scene rendered')
