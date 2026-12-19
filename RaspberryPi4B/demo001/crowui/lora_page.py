# -*- coding: utf-8 -*-
"""LoRa 接收页签：PAN3029 只接收，显示收到的原始帧、HEX、RSSI/SNR。"""

import datetime
import traceback

from PyQt6.QtCore import Qt, QThread, pyqtSignal
from PyQt6.QtGui import QColor, QTextCursor
from PyQt6.QtWidgets import (
    QWidget, QVBoxLayout, QHBoxLayout, QLabel, QPushButton,
    QPlainTextEdit, QFrame, QGraphicsDropShadowEffect, QLineEdit
)

from crowui import theme
from crowui.ots_sync import load_ui_setting, save_ui_setting
from crowui.pan3029 import Pan3029, Pan3029Error, decode_payload, parse_frame

LORA_FREQ_SETTING_KEY = 'lora_freq_hz'
LORA_FREQS = (433000000, 915000000)


class _Receiver(QThread):
    packet = pyqtSignal(dict)
    log = pyqtSignal(str)
    failed = pyqtSignal(str)

    def __init__(self, bus, device, irq_pin, rst_pin, speed_hz, freq_hz, parent=None):
        super().__init__(parent)
        self.bus = bus
        self.device = device
        self.irq_pin = irq_pin
        self.rst_pin = rst_pin
        self.speed_hz = speed_hz
        self.freq_hz = freq_hz
        self._running = True
        self._radio = None

    def stop(self):
        self._running = False

    def run(self):
        radio = None
        try:
            radio = Pan3029(
                bus=self.bus, device=self.device,
                irq_pin=self.irq_pin, rst_pin=self.rst_pin,
                speed_hz=self.speed_hz, freq_hz=self.freq_hz)
            self._radio = radio
            self.log.emit('正在初始化 PAN3029 ...')
            radio.open()
            radio.init()
            self.log.emit(
                f'PAN3029 初始化完成：{self.freq_hz / 1e6:g}MHz / '
                'SF11 / BW125 / CR4-8 / 硬件CRC OFF / 连续接收')
            self.log.emit('LoRa 只接收模式已启动，等待数据 ...')
            while self._running:
                pkt = radio.poll_once()
                if pkt:
                    self.packet.emit(pkt)
                self.msleep(3)
        except Exception as exc:
            detail = traceback.format_exc(limit=3)
            if isinstance(exc, Pan3029Error):
                self.failed.emit(str(exc))
            else:
                self.failed.emit(f'{exc}\n{detail}')
        finally:
            if radio is not None:
                try:
                    radio.close()
                except Exception:
                    pass
            self._radio = None


class _Card(QFrame):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setAttribute(Qt.WidgetAttribute.WA_StyledBackground, True)
        self.setStyleSheet(
            'QFrame{background:#FFFFFF;border:1px solid #E2E8F0;border-radius:8px;}')
        shadow = QGraphicsDropShadowEffect(self)
        shadow.setBlurRadius(6)
        shadow.setOffset(0, 2)
        shadow.setColor(QColor(0, 0, 0, 28))
        self.setGraphicsEffect(shadow)


class LoRaPage(QWidget):
    def __init__(self, notify=None, parent=None):
        super().__init__(parent)
        self.notify = notify
        self._receiver = None
        self._count = 0
        self._freq_hz = self._load_freq_hz()
        self._setup_ui()

    @staticmethod
    def _load_freq_hz():
        try:
            saved = int(load_ui_setting(LORA_FREQ_SETTING_KEY, 433000000))
        except (TypeError, ValueError):
            saved = 433000000
        return saved if saved in LORA_FREQS else 433000000

    def _setup_ui(self):
        root = QVBoxLayout(self)
        root.setContentsMargins(10, 8, 10, 8)
        root.setSpacing(6)

        head = _Card()
        hl = QVBoxLayout(head)
        hl.setContentsMargins(10, 6, 10, 6)
        hl.setSpacing(2)
        top = QHBoxLayout()
        top.setSpacing(6)
        title = QLabel('LoRa 接收 - PAN3029')
        title.setFont(theme.font(13, True))
        title.setStyleSheet(f'color: {theme.PRIMARY};')
        top.addWidget(title)
        top.addStretch(1)
        self.status_label = QLabel('未启动')
        self.status_label.setFont(theme.font(10, True))
        self.status_label.setStyleSheet('color: #667085;')
        top.addWidget(self.status_label)
        self.count_label = QLabel('收到帧数：0')
        self.count_label.setFont(theme.font(10, True))
        top.addWidget(self.count_label)
        hl.addLayout(top)
        info = QHBoxLayout()
        info.setSpacing(6)
        self.last_label = QLabel('--')
        self.last_label.setFont(theme.font(7))
        self.last_label.setStyleSheet('color: #667085;')
        self.last_label.setMinimumWidth(0)
        info.addWidget(self.last_label, stretch=1)
        params = QLabel('SF11 · BW125 · 软件SPI · 只接收')
        params.setFont(theme.font(7))
        params.setStyleSheet('color: #98A2B3;')
        info.addWidget(params)
        hl.addLayout(info)
        root.addWidget(head)

        cfg = _Card()
        cl = QHBoxLayout(cfg)
        cl.setContentsMargins(10, 6, 10, 6)
        cl.setSpacing(6)
        self.spin_irq = QLineEdit('17')
        self.spin_rst = QLineEdit('27')
        for item in (self.spin_irq, self.spin_rst):
            item.setFixedWidth(58)
            item.setFixedHeight(28)
            item.setFont(theme.font(10))
            item.setStyleSheet(
                'QLineEdit{border:1px solid #D0D5DD;border-radius:5px;padding:2px 5px;}')
        for text, widget in (('IRQ BCM', self.spin_irq), ('RST BCM', self.spin_rst)):
            lab = QLabel(text)
            lab.setFont(theme.font(9))
            lab.setStyleSheet('color: #475467;')
            cl.addWidget(lab)
            cl.addWidget(widget)
        self.freq_btn = QPushButton()
        self.freq_btn.setFixedHeight(30)
        self.freq_btn.setMinimumWidth(112)
        self.freq_btn.setFont(theme.font(10, True))
        self.freq_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.freq_btn.setToolTip('点击切换 433MHz / 915MHz')
        self.freq_btn.setStyleSheet(
            'QPushButton{background:#EAF2FE;color:#1A73E8;border:1px solid #BBD4FB;'
            'border-radius:6px;padding:4px 10px;font-weight:600;}'
            'QPushButton:pressed{background:#D6E6FD;}')
        self._update_freq_btn()
        cl.addWidget(self.freq_btn)
        cl.addStretch(1)
        self.start_btn = QPushButton('开始接收')
        self.stop_btn = QPushButton('停止')
        self.clear_btn = QPushButton('清空')
        for btn in (self.start_btn, self.stop_btn, self.clear_btn):
            btn.setFixedHeight(30)
            btn.setMinimumWidth(104)
            btn.setFont(theme.font(10, True))
            btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.start_btn.setStyleSheet(theme.GREEN_BUTTON_QSS)
        self.stop_btn.setStyleSheet(theme.GRAY_BUTTON_QSS)
        self.clear_btn.setStyleSheet(theme.GRAY_BUTTON_QSS)
        self.stop_btn.setEnabled(False)
        cl.addWidget(self.start_btn)
        cl.addWidget(self.stop_btn)
        cl.addWidget(self.clear_btn)
        root.addWidget(cfg)

        log_card = _Card()
        ll = QVBoxLayout(log_card)
        ll.setContentsMargins(6, 6, 6, 6)
        self.log_view = QPlainTextEdit()
        self.log_view.setReadOnly(True)
        self.log_view.setMaximumBlockCount(2000)
        self.log_view.setFont(theme.font(8))
        self.log_view.setStyleSheet(
            'QPlainTextEdit{background:#0F172A;color:#D8F3DC;'
            'border:none;border-radius:5px;padding:6px;}')
        ll.addWidget(self.log_view)
        root.addWidget(log_card, stretch=1)

        self.start_btn.clicked.connect(self.start_receive)
        self.stop_btn.clicked.connect(self.stop_receive)
        self.clear_btn.clicked.connect(self.clear_log)
        self.freq_btn.clicked.connect(self.toggle_freq)

    def _update_freq_btn(self):
        self.freq_btn.setText(f'频点 {self._freq_hz / 1e6:g}MHz')

    def toggle_freq(self):
        new_freq = 915000000 if self._freq_hz == 433000000 else 433000000
        was_running = self._receiver is not None and self._receiver.isRunning()
        self._freq_hz = new_freq
        save_ui_setting(LORA_FREQ_SETTING_KEY, self._freq_hz)
        self._update_freq_btn()
        suffix = '，正在重新启动接收 ...' if was_running else ''
        self._append(f'[频点] 已切换为 {new_freq / 1e6:g}MHz{suffix}', '#B0BEC5')
        if not was_running:
            return
        old = self._receiver
        self._receiver = None
        old.stop()
        if old.isRunning():
            old.wait(2000)
        for sig in (old.log, old.failed, old.packet, old.finished):
            try:
                sig.disconnect()
            except (TypeError, RuntimeError):
                pass
        if old.isRunning():
            self._append('[错误] 旧接收线程停止超时，未切换频点', '#FF8A80')
            self._set_status('切换失败', '#EF5350')
            return
        self.start_btn.setEnabled(True)
        self.stop_btn.setEnabled(False)
        self._set_status('切换频点中 ...', '#F0A020')
        self.start_receive()

    def _append(self, text, color='#D8F3DC'):
        self.log_view.appendPlainText(text)
        cursor = self.log_view.textCursor()
        cursor.movePosition(QTextCursor.MoveOperation.End)
        self.log_view.setTextCursor(cursor)
        self.log_view.ensureCursorVisible()

    def _set_status(self, text, color='#667085'):
        self.status_label.setText(text)
        self.status_label.setStyleSheet(f'color: {color};')

    def start_receive(self):
        if self._receiver is not None and self._receiver.isRunning():
            return
        try:
            irq = int(self.spin_irq.text().strip() or 17)
            rst = int(self.spin_rst.text().strip() or 27)
        except ValueError:
            self._set_status('参数错误：请输入数字', '#EF5350')
            return
        self._receiver = _Receiver(0, 0, irq, rst, 4500000, self._freq_hz, self)
        self._receiver.log.connect(self._append)
        self._receiver.failed.connect(self._on_failed)
        self._receiver.packet.connect(self._on_packet)
        self._receiver.finished.connect(self._on_finished)
        self.start_btn.setEnabled(False)
        self.stop_btn.setEnabled(True)
        self._set_status('启动中 ...', '#F0A020')
        self._receiver.start()

    def stop_receive(self):
        if self._receiver is not None:
            self._receiver.stop()
        self._set_status('正在停止 ...', '#F0A020')
        self.stop_btn.setEnabled(False)

    def clear_log(self):
        self.log_view.clear()
        self._count = 0
        self.count_label.setText('收到帧数：0')
        self.last_label.setText('--')

    def _on_failed(self, msg):
        if self.sender() is not None and self.sender() is not self._receiver:
            return
        self._append(f'[错误] {msg}', '#FF8A80')
        self._set_status('启动失败', '#EF5350')
        if self.notify:
            self.notify(f'LoRa 启动失败：{msg}')

    def _on_finished(self):
        if self.sender() is not None and self.sender() is not self._receiver:
            return
        self.start_btn.setEnabled(True)
        self.stop_btn.setEnabled(False)
        if self.status_label.text() == '启动中 ...':
            self._set_status('已停止', '#667085')

    def _on_packet(self, pkt):
        if self.sender() is not None and self.sender() is not self._receiver:
            return
        self._count += 1
        payload = pkt.get('payload', b'')
        text, _, crc_ok = decode_payload(payload)
        rssi = pkt.get('rssi', 0)
        snr = pkt.get('snr', 0.0)
        now = datetime.datetime.now().strftime('%H:%M:%S')
        self.count_label.setText(f'收到帧数：{self._count}')
        self.last_label.setText(f'{now}  RSSI {rssi}  SNR {snr:.1f}')
        crc_tag = 'CRC OK' if crc_ok else ('CRC 错误' if crc_ok is False else '无软件CRC')
        crc_color = '#FF8A80' if crc_ok is False else '#A7F0BA'
        self._append(f'[{now}] LoRa RX  RSSI={rssi}dBm  SNR={snr:.1f}dB  {crc_tag}', crc_color)
        self._append(f'  文本: {text}', '#FFFFFF')
        if crc_ok is False:
            self._append('  CRC 校验失败，已丢弃', '#FF8A80')
            self._append('', '#667085')
            self._set_status(f'接收中 · 已收到 {self._count} 帧（CRC错误）', '#EF5350')
            return
        info = parse_frame(text)
        if info:
            self._append(
                f'  类型: {info["type"]} {info["type_name"]}  设备: {info["device"]}',
                '#FFD54F')
            if info['parts']:
                self._append('  字段: ' + ' | '.join(info['parts']), '#B0BEC5')
        self._append('', '#667085')
        self._set_status(f'接收中 · 已收到 {self._count} 帧', '#07C160')

    def cleanup(self):
        receiver = self._receiver
        if receiver is None:
            return
        receiver.stop()
        if receiver.isRunning():
            receiver.wait(1500)
        self._receiver = None
