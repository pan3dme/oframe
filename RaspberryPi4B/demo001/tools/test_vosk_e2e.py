"""端到端：真实 Pan3DView + Vosk 中文后端启动，验证无错误。"""
import os
import sys

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication
from PyQt6.QtTest import QTest
from PyQt6.QtCore import Qt, QEventLoop, QTimer

import crowui.pan3d_view as pv
pv._GLScene.initializeGL = lambda self: None
pv._GLScene.paintGL = lambda self: None
pv._GLScene.resizeGL = lambda self, w, h: None

app = QApplication([])
view = pv.Pan3DView()
view.resize(1024, 860)
view.show()
app.processEvents()

p = view.voice_panel
print('default backend:', p.backend_combo.currentData())
assert p.backend_combo.currentData() == 'vosk', '默认后端不是 Vosk'

levels = []
commands = []
errors = []
p.detector.audio_level.connect(lambda v: levels.append(v))
p.detector.command.connect(lambda c: commands.append(c))
p.detector.error.connect(lambda e: errors.append(e))

before = p.start_btn.text()
QTest.mouseClick(p.start_btn, Qt.MouseButton.LeftButton)
app.processEvents()
print('before:', before, '| after:', p.start_btn.text())
print('status:', p.status_label.text())
print('conf label:', p.conf_label.text())
assert p.start_btn.text() == '停止对话'
assert p.detector.running

loop = QEventLoop()
QTimer.singleShot(3000, loop.quit)
loop.exec()

print('levels:', len(levels), '| errors:', errors)
assert not errors, errors
assert len(levels) > 0, '没有麦克风电平'

p.stop()
view.close()
print('OK: Pan3DView + Vosk backend running')
