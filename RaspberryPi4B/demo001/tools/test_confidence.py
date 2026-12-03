"""验证置信度信号：真实 OWW 后端每帧送出最高分。"""
import os
import sys

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication
from PyQt6.QtCore import QEventLoop, QTimer
from crowui.wake_detector import WakeWordDetector

app = QApplication([])
d = WakeWordDetector()
conf = []
errors = []
d.confidence.connect(lambda n, s: conf.append((n, s)))
d.error.connect(lambda e: errors.append(e))

d.start('openwakeword')
loop = QEventLoop()
QTimer.singleShot(3500, loop.quit)
loop.exec()

print('confidence frames:', len(conf))
if conf:
    print('last:', conf[-1], '| max score:', max(s for _, s in conf))
print('errors:', errors)
assert not errors, errors
assert len(conf) > 0, '没有收到置信度信号'
d.stop()
print('OK: confidence signal works')
