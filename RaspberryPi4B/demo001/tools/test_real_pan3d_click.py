"""用真实 Pan3DView 构造 + QTest 点击，看按钮是否生效（stub 掉 GL 初始化）。"""
import os
import sys
os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from PyQt6.QtWidgets import QApplication, QPushButton
from PyQt6.QtTest import QTest
from PyQt6.QtCore import Qt

# stub GL 相关，避免无头环境 initializeGL 出错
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
print('panel geometry:', p.geometry(), 'view size:', view.size())
# 面板应在右上角：右边距约 12px，顶部 40px
assert abs(p.x() - (view.width() - p.width() - 12)) <= 1, '面板不在右上角'
assert p.y() == 40, '面板顶部位置不对'

# 回归：resize 多次后控件不能被重建（旧 bug：reposition 里建 UI，导致按钮重叠）
btn_id = id(p.start_btn)
start_btns = [b for b in p.findChildren(QPushButton) if b.text() == '开始对话']
print('start buttons before resize:', len(start_btns))
for w, h in ((900, 700), (1200, 900), (800, 600)):
    view.resize(w, h)
    app.processEvents()
assert id(p.start_btn) == btn_id, 'start_btn 被 resize 重建了'
start_btns = [b for b in p.findChildren(QPushButton) if b.text() == '开始对话']
print('start buttons after resize:', len(start_btns))
assert len(start_btns) == 1, '出现多个重叠的开始按钮'
assert abs(p.x() - (view.width() - p.width() - 12)) <= 1, 'resize 后面板没跟随到右上角'

# 波形控件存在
assert hasattr(p, 'waveform'), '缺少麦克风波形控件'

i = p.backend_combo.findData('mock')
p.backend_combo.setCurrentIndex(i)
before = p.start_btn.text()
QTest.mouseClick(p.start_btn, Qt.MouseButton.LeftButton)
app.processEvents()
after = p.start_btn.text()
print(f'before={before!r} after={after!r} running={p.detector.running}')
print('text:', repr(p.text_view.toPlainText()))
assert after == '停止对话' and p.detector.running
p.stop()
view.close()
print('OK: real Pan3DView click works')
