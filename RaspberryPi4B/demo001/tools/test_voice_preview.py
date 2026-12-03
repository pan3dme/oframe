"""生成语音面板预览截图（右上角 + 注入测试波形）。"""
import os
import sys

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication, QWidget, QVBoxLayout
from crowui.voice_panel import VoicePanel

app = QApplication([])
host = QWidget()
host.resize(1024, 700)
layout = QVBoxLayout(host)

p = VoicePanel(host)
p.reposition()
# 注入模拟波形，让截图能看到柱状条
for i in range(p.waveform._levels.maxlen):
    p.waveform.push(0.15 + 0.5 * abs(((i * 7) % 13) / 13.0))
p.status_label.setText('后端：OpenWakeWord（等待唤醒词…）')
p.text_view.appendPlainText('[22:30:01] 系统: 开始对话（后端：OpenWakeWord）')

host.show()
app.processEvents()
out = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   'res', 'export', 'voice_panel_preview.png')
os.makedirs(os.path.dirname(out), exist_ok=True)
host.grab().save(out)
print('saved:', out, '| panel pos:', p.x(), p.y(), '| host width:', host.width())
