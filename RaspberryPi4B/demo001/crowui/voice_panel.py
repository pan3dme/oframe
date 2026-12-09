# -*- coding: utf-8 -*-
"""3D 场景右上角浮动的语音面板。

布局：标题行 + 按钮行 + 麦克风波形 + 状态提示 + 文本显示区。
点击「开始对话」后由 WakeWordDetector 在后台线程检测唤醒词，
结果通过信号回到主线程追加到文本区。
"""

import os
import time
from datetime import datetime
from collections import deque

from PyQt6.QtCore import Qt, pyqtSignal
from PyQt6.QtGui import QColor, QPainter, QPen
from PyQt6.QtWidgets import (QComboBox, QFrame, QHBoxLayout, QLabel,
                             QPlainTextEdit, QPushButton, QVBoxLayout, QWidget)

from crowui import theme
from crowui.wake_detector import WakeWordDetector

_LOG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                         '..', 'res', 'local_cache', 'voice_panel.log')


def _log(msg):
    """调试日志落到文件，避免 stdout 被吞或控制台乱码。"""
    try:
        os.makedirs(os.path.dirname(_LOG_PATH), exist_ok=True)
        with open(_LOG_PATH, 'a', encoding='utf-8') as f:
            f.write(f'{datetime.now().strftime("%H:%M:%S")} {msg}\n')
    except Exception:
        pass


class _Waveform(QWidget):
    """实时麦克风电平波形：滚动柱状图，收到 audio_level 信号就刷新。"""

    def __init__(self, parent=None, bars=48):
        super().__init__(parent)
        self._levels = deque([0.0] * bars, maxlen=bars)
        self.setMinimumHeight(44)
        self.setMaximumHeight(44)
        self.setStyleSheet('background:#0F172A; border-radius:6px;')

    def push(self, level):
        # 自动增益：环境很安静时把微小电平放大到可见范围，说话时仍封顶 1.0
        v = max(0.0, min(1.0, float(level)))
        self._levels.append(min(1.0, v * 8.0))
        self.update()

    def clear(self):
        self._levels = deque([0.0] * self._levels.maxlen, maxlen=self._levels.maxlen)
        self.update()

    def paintEvent(self, event):
        p = QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        w, h = self.width(), self.height()
        p.fillRect(self.rect(), QColor('#0F172A'))

        # 中线 + 刻度参考线
        p.setPen(QPen(QColor('#1E293B'), 1))
        p.drawLine(0, h // 2, w, h // 2)

        n = len(self._levels)
        bw = w / n
        for i, lv in enumerate(self._levels):
            bh = max(1, int(lv * (h - 6)))
            x = int(i * bw)
            y = (h - bh) // 2
            color = QColor('#07C160') if lv < 0.75 else QColor('#F0A020')
            p.fillRect(x, y, max(1, int(bw) - 1), bh, color)
        p.end()


class VoicePanel(QFrame):
    """浮动在 3D 场景右上角的语音面板（父控件是 Pan3DView）。"""

    command_received = pyqtSignal(str)   # 识别出的中文命令（供无人机控制接入）

    def __init__(self, parent=None, width=360, height=395):
        super().__init__(parent)
        self.setObjectName('voicePanel')
        self.setAttribute(Qt.WidgetAttribute.WA_StyledBackground, True)
        self.setStyleSheet(f"""
            QFrame#voicePanel {{
                background-color: rgba(255, 255, 255, 240);
                border: 1px solid {theme.PRIMARY};
                border-radius: 10px;
            }}
        """)
        self.resize(width, height)
        self.reposition()

        layout = QVBoxLayout(self)
        layout.setContentsMargins(12, 10, 12, 10)
        layout.setSpacing(8)

        title = QLabel('语音对话 · 唤醒词检测')
        title.setFont(theme.font(13, bold=True))
        title.setStyleSheet(f'color: {theme.PRIMARY}; border: none;')
        layout.addWidget(title)

        # 按钮行：第一个按钮是「开始对话」+「清空」（后端下拉单独一行，避免字体放大后文字截断）
        btn_row = QHBoxLayout()
        btn_row.setSpacing(6)

        self.start_btn = QPushButton('开始对话')
        self.start_btn.setFont(theme.font(12, bold=True))
        self.start_btn.setStyleSheet(theme.PRIMARY_BUTTON_QSS)
        self.start_btn.setMinimumHeight(38)
        self.start_btn.clicked.connect(self._on_start_clicked)
        btn_row.addWidget(self.start_btn, stretch=3)

        self.clear_btn = QPushButton('清空')
        self.clear_btn.setFont(theme.font(11))
        self.clear_btn.setStyleSheet(theme.GRAY_BUTTON_QSS)
        self.clear_btn.setMinimumHeight(38)
        self.clear_btn.clicked.connect(self._on_clear)
        btn_row.addWidget(self.clear_btn, stretch=1)
        layout.addLayout(btn_row)

        self.backend_combo = QComboBox()
        self.backend_combo.setFont(theme.font(11))
        for key, label in WakeWordDetector.BACKEND_LABELS.items():
            self.backend_combo.addItem(label, key)
        # 默认选中 Vosk 中文识别（用户当前用途：中文命令控制）
        vosk_idx = self.backend_combo.findData('vosk')
        if vosk_idx >= 0:
            self.backend_combo.setCurrentIndex(vosk_idx)
        self.backend_combo.setMinimumHeight(38)
        layout.addWidget(self.backend_combo)

        # 麦克风波形
        wave_row = QHBoxLayout()
        wave_row.setSpacing(6)
        wave_label = QLabel('麦克风')
        wave_label.setFont(theme.font(10))
        wave_label.setStyleSheet(f'color: {theme.TEXT_SECONDARY}; border: none;')
        wave_row.addWidget(wave_label)
        self.waveform = _Waveform()
        wave_row.addWidget(self.waveform, stretch=1)
        layout.addLayout(wave_row)

        # 状态提示
        self.status_label = QLabel('未启动。点「开始对话」后等待唤醒词。')
        self.status_label.setFont(theme.font(10))
        self.status_label.setStyleSheet(f'color: {theme.TEXT_SECONDARY}; border: none;')
        self.status_label.setWordWrap(True)
        layout.addWidget(self.status_label)

        # 实时置信度：显示当前最高分，说话时能判断是否接近触发
        self.conf_label = QLabel('置信度：--  (触发阈值 0.30)')
        self.conf_label.setFont(theme.font(10))
        self.conf_label.setStyleSheet(f'color: {theme.TEXT_SECONDARY}; border: none;')
        layout.addWidget(self.conf_label)

        # 文本显示区
        self.text_view = QPlainTextEdit()
        self.text_view.setReadOnly(True)
        self.text_view.setFont(theme.font(11))
        self.text_view.setPlaceholderText('识别到的中文命令会显示在这里（如：起飞 / 降落 / 左转）…')
        self.text_view.setStyleSheet(f"""
            QPlainTextEdit {{
                background-color: #FFFFFF;
                color: {theme.TEXT_MAIN};
                border: 1px solid {theme.CARD_BORDER};
                border-radius: 6px;
                padding: 6px;
            }}
        """)
        layout.addWidget(self.text_view, stretch=1)

        self.detector = WakeWordDetector(self)
        self.detector.detected.connect(self._on_detected, Qt.ConnectionType.QueuedConnection)
        self.detector.status.connect(self._on_status, Qt.ConnectionType.QueuedConnection)
        self.detector.error.connect(self._on_error, Qt.ConnectionType.QueuedConnection)
        self.detector.audio_level.connect(self.waveform.push, Qt.ConnectionType.QueuedConnection)
        self.detector.confidence.connect(self._on_confidence, Qt.ConnectionType.QueuedConnection)
        self.detector.command.connect(self._on_command, Qt.ConnectionType.QueuedConnection)

        self._lines = 0
        self._last_click = 0.0
        _log('VoicePanel 初始化完成')

    def reposition(self):
        """只负责移动位置；UI 只在 __init__ 创建一次。贴在右上角展开按钮下方。"""
        parent = self.parentWidget()
        if parent is not None:
            self.move(parent.width() - self.width() - 12, 88)
        else:
            self.move(12, 88)

    # ---------- 按钮 ----------
    def _on_start_clicked(self):
        now = time.monotonic()
        if now - self._last_click < 0.4:
            _log('重复点击被防抖忽略')
            return
        self._last_click = now

        running = self.detector.running
        backend = self.backend_combo.currentData()
        _log(f'点击: running={running} backend={backend} text={self.start_btn.text()}')

        if running:
            self.detector.stop()
            self.start_btn.setText('开始对话')
            self.start_btn.setStyleSheet(theme.PRIMARY_BUTTON_QSS)
            self.waveform.clear()
            self.conf_label.setText('置信度：--  (触发阈值 0.30)')
            self._append('系统', '已停止对话')
            self.status_label.setText('已停止。')
            _log('状态→已停止')
            return

        self.text_view.clear()
        self._lines = 0
        self.waveform.clear()
        if backend == 'vosk':
            self.conf_label.setText('识别中：说话后自动出文字…')
        else:
            self.conf_label.setText('置信度：--  (触发阈值 0.30)')
        self.start_btn.setText('停止对话')
        self.start_btn.setStyleSheet(theme.GREEN_BUTTON_QSS)
        self.status_label.setText('正在启动…')
        self._append('系统', f'开始对话（后端：{WakeWordDetector.BACKEND_LABELS.get(backend, backend)}）')
        _log('状态→启动中，调用 detector.start')
        self.detector.start(backend)
        _log(f'调用完成: running={self.detector.running}')

    def _on_clear(self):
        self.text_view.clear()
        self._lines = 0

    # ---------- 信号回调（主线程） ----------
    def _on_status(self, text):
        self.status_label.setText(text)
        _log(f'状态信号: {text}')

    def _on_error(self, text):
        self.status_label.setText(f'错误：{text}')
        self._append('错误', text)
        self.start_btn.setText('开始对话')
        self.start_btn.setStyleSheet(theme.PRIMARY_BUTTON_QSS)
        self.waveform.clear()
        _log(f'错误信号: {text}')

    def _on_detected(self, source, text):
        self._append(source, text)

    def _on_command(self, text):
        """Vosk 识别出完整句子：更新置信度行并向外发信号（无人机控制入口）。"""
        self.conf_label.setText(f'识别到：{text}')
        self.command_received.emit(text)
        _log(f'识别命令: {text}')

    def _on_confidence(self, name, score):
        bar = '█' * int(score * 20)
        self.conf_label.setText(f'置信度：{name} {score:.2f} {bar}  (阈值 0.30)')

    def _append(self, tag, text):
        ts = datetime.now().strftime('%H:%M:%S')
        self.text_view.appendPlainText(f'[{ts}] {tag}: {text}')
        self._lines += 1
        if self._lines > 200:
            cursor = self.text_view.textCursor()
            cursor.movePosition(cursor.MoveOperation.Start)
            cursor.select(cursor.SelectionType.LineUnderCursor)
            cursor.removeSelectedText()
            cursor.deleteChar()
            self.text_view.setTextCursor(cursor)
            self._lines -= 1
        self.text_view.verticalScrollBar().setValue(
            self.text_view.verticalScrollBar().maximum())

    def stop(self):
        """父控件销毁时调用，确保后台线程停止。"""
        if self.detector.running:
            self.detector.stop()
            _log('父控件销毁，已停止 detector')
