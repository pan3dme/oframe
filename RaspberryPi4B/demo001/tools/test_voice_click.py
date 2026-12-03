"""验证面板按钮的鼠标点击能触发（Pan3DView 父控件场景）。"""
import os
import sys
os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication
from PyQt6.QtTest import QTest
from PyQt6.QtCore import Qt
from crowui.voice_panel import VoicePanel

app = QApplication([])
host = QApplication  # placeholder
from PyQt6.QtWidgets import QWidget
host = QWidget()
host.resize(1000, 700)
host.show()

panel = VoicePanel(host)
panel.reposition()
panel.show()
panel.raise_()
app.processEvents()

i = panel.backend_combo.findData('mock')
panel.backend_combo.setCurrentIndex(i)
before = panel.start_btn.text()
QTest.mouseClick(panel.start_btn, Qt.MouseButton.LeftButton)
app.processEvents()
after = panel.start_btn.text()
print(f'before={before!r} after={after!r} running={panel.detector.running}')
assert after == '停止对话' and panel.detector.running
panel.stop()
print('OK: click works with plain QWidget parent')
