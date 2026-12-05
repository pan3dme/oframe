"""在树莓派上单独测试 Simple3DView（不带主程序其它模块）。"""
import os
import sys

os.environ.setdefault('DISPLAY', ':0')
ROOT = '/home/pan/demo001'
os.chdir(ROOT)
sys.path.insert(0, ROOT)

from PyQt6.QtWidgets import QApplication
from PyQt6.QtCore import QTimer, QEventLoop
from crowui.simple3d_view import Simple3DView

app = QApplication([])
v = Simple3DView()
v.resize(900, 700)
v.show()
print('SHOW_OK', flush=True)

loop = QEventLoop()
QTimer.singleShot(5000, loop.quit)
loop.exec()
print('DONE, inited=', v.gl.inited, flush=True)
