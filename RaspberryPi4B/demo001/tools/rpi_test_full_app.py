"""在树莓派上复现主程序完整路径：创建 MainWindow 并切到 3D 标签。"""
import os
import sys

os.environ.setdefault('DISPLAY', ':0')
ROOT = '/home/pan/demo001'
os.chdir(ROOT)
sys.path.insert(0, ROOT)

from PyQt6.QtWidgets import QApplication
from PyQt6.QtCore import QTimer, QEventLoop

app = QApplication([])
import main
win = main.MainWindow()
win.show()
print('MAIN_SHOW_OK', flush=True)

# 模拟切到 3D 标签
for i in range(win.tabs.count()):
    if win.tabs.tabText(i) == '3D视屏':
        win.tabs.setCurrentIndex(i)
        print('TAB_3D_SET index=', i, flush=True)
        break

loop = QEventLoop()
QTimer.singleShot(6000, loop.quit)
loop.exec()
print('DONE pan3d_view=', win._pan3d_view, flush=True)
