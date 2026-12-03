"""端到端：真实 Pan3DView + OpenWakeWord 后端，点击开始按钮。"""
import os
import sys

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication
from PyQt6.QtTest import QTest
from PyQt6.QtCore import Qt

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
idx = p.backend_combo.findData('openwakeword')
assert idx >= 0, 'OpenWakeWord option missing'
p.backend_combo.setCurrentIndex(idx)

before = p.start_btn.text()
QTest.mouseClick(p.start_btn, Qt.MouseButton.LeftButton)
app.processEvents()

print('before:', before, '| after:', p.start_btn.text())
print('status:', p.status_label.text())
print('text:', repr(p.text_view.toPlainText()))
print('detector running:', p.detector.running)

assert p.start_btn.text() == '停止对话'
assert p.detector.running
assert '错误' not in p.text_view.toPlainText()

p.stop()
view.close()
print('OK: Pan3DView + real OpenWakeWord backend works')
