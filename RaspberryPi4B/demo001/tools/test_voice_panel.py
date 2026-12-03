"""无头烟测：语音面板 UI + 模拟后端检测 + 主线程回调。"""
import os
import sys
import time

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication
from PyQt6.QtCore import QEventLoop, QTimer
from crowui.voice_panel import VoicePanel

app = QApplication([])
panel = VoicePanel()
panel.show()

# 选模拟模式
idx = panel.backend_combo.findData('mock')
panel.backend_combo.setCurrentIndex(idx)
panel._on_start_clicked()
assert panel.detector.running, 'detector should run'
assert panel.start_btn.text() == '停止对话'

loop = QEventLoop()
QTimer.singleShot(3600, loop.quit)
loop.exec()

text = panel.text_view.toPlainText()
print('--- panel text ---')
print(text)
assert '模拟' in text and '你好小牛' in text, 'mock detection text not shown'
assert (threading_ok := panel.detector.running), 'still running'

# 停止
panel._on_start_clicked()
assert not panel.detector.running
assert panel.start_btn.text() == '开始对话'
print('OK: voice panel mock flow works')
