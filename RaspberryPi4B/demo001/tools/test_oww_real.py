"""验证真实 OpenWakeWord 后端：能加载模型并打开麦克风流。"""
import os
import sys
import time

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication
from PyQt6.QtCore import QEventLoop, QTimer
from crowui.wake_detector import WakeWordDetector

app = QApplication([])
d = WakeWordDetector()

statuses = []
errors = []
d.status.connect(lambda s: statuses.append(s))
d.error.connect(lambda e: errors.append(e))

d.start('openwakeword')
assert d.running, 'thread did not start'

loop = QEventLoop()
QTimer.singleShot(6000, loop.quit)
loop.exec()

print('statuses:', statuses)
print('errors:', errors)
print('running:', d.running)

assert not errors, f'后端报错: {errors}'
assert any('OpenWakeWord' in s for s in statuses), '没有进入 OWW 后端'
assert d.running, '检测线程意外退出'

d.stop()
assert not d.running
print('OK: real OpenWakeWord backend running with mic')
