"""验证麦克风波形：真实 OWW 后端运行时 audio_level 信号有数据。"""
import os
import sys

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication
from PyQt6.QtCore import QEventLoop, QTimer
from crowui.wake_detector import WakeWordDetector

app = QApplication([])
d = WakeWordDetector()
levels = []
errors = []
d.audio_level.connect(lambda v: levels.append(v))
d.error.connect(lambda e: errors.append(e))

d.start('openwakeword')
loop = QEventLoop()
QTimer.singleShot(4000, loop.quit)
loop.exec()

print('levels count:', len(levels))
if levels:
    print('level range: %.4f ~ %.4f' % (min(levels), max(levels)))
print('errors:', errors)
print('running:', d.running)

assert not errors, errors
assert len(levels) > 0, '没有收到麦克风电平信号（波形不会动）'
d.stop()
print('OK: microphone waveform signal works')
