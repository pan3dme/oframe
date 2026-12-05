# -*- coding: utf-8 -*-
"""3D 场景左下角浮动的虚拟摇杆（十字方向键）。

触摸友好：按住方向键持续移动，松开停止；支持两键组合出斜向。
父控件是普通 QWidget（Pan3DView），不是 QOpenGLWidget。
"""

from PyQt6.QtCore import Qt, pyqtSignal
from PyQt6.QtGui import QFont
from PyQt6.QtWidgets import QFrame, QGridLayout, QPushButton

from crowui import theme


class JoystickPanel(QFrame):
    """方向键 → (dx, dz) 世界坐标方向；前进为 -z。"""

    direction_changed = pyqtSignal(float, float)

    _BTN_QSS = """
        QPushButton {
            background-color: #1A73E8; color: #FFFFFF;
            border: none; border-radius: 10px;
            font-weight: bold;
        }
        QPushButton:pressed { background-color: #0F4FA8; }
    """
    _STOP_QSS = """
        QPushButton {
            background-color: #EF5350; color: #FFFFFF;
            border: none; border-radius: 10px;
            font-weight: bold;
        }
        QPushButton:pressed { background-color: #B71C1C; }
    """

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setObjectName('joystickPanel')
        self.setAttribute(Qt.WidgetAttribute.WA_StyledBackground, True)
        self.setStyleSheet("""
            QFrame#joystickPanel {
                background-color: rgba(255, 255, 255, 225);
                border: 1px solid #1A73E8;
                border-radius: 12px;
            }
        """)
        self._dirs = set()
        self.resize(210, 210)

        g = QGridLayout(self)
        g.setContentsMargins(10, 10, 10, 10)
        g.setSpacing(4)
        g.setColumnStretch(0, 1)
        g.setColumnStretch(1, 1)
        g.setColumnStretch(2, 1)
        g.setRowStretch(0, 1)
        g.setRowStretch(1, 1)
        g.setRowStretch(2, 1)

        self.buttons = {}
        spec = [
            ('up',    '↑', 0, 1),
            ('left',  '←', 1, 0),
            ('stop',  'X', 1, 1),
            ('right', '→', 1, 2),
            ('down',  '↓', 2, 1),
        ]
        for key, label, row, col in spec:
            btn = QPushButton(label, self)
            btn.setFont(theme.font(20, bold=True))
            btn.setMinimumHeight(56)
            btn.setStyleSheet(self._STOP_QSS if key == 'stop' else self._BTN_QSS)
            if key == 'stop':
                btn.clicked.connect(self._on_stop)
            else:
                btn.pressed.connect(lambda k=key: self._on_press(k))
                btn.released.connect(lambda k=key: self._on_release(k))
            self.buttons[key] = btn
            g.addWidget(btn, row, col)
        self.reposition()

    def reposition(self):
        """贴在父控件左下角（标题栏下方留 40px）。"""
        parent = self.parentWidget()
        if parent is not None:
            self.move(12, max(40, parent.height() - self.height() - 12))
        else:
            self.move(12, 40)

    def _on_press(self, key):
        self._dirs.add(key)
        self._emit()

    def _on_release(self, key):
        self._dirs.discard(key)
        self._emit()

    def _on_stop(self):
        self._dirs.clear()
        self._emit()

    def _emit(self):
        dx = (1 if 'right' in self._dirs else 0) - (1 if 'left' in self._dirs else 0)
        dz = (1 if 'down' in self._dirs else 0) - (1 if 'up' in self._dirs else 0)
        if dx and dz:
            inv = 0.70710678
            dx, dz = dx * inv, dz * inv
        self.direction_changed.emit(float(dx), float(dz))

    def stop_all(self):
        self._dirs.clear()
        self._emit()
