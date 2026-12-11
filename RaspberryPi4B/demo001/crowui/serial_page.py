# -*- coding: utf-8 -*-
"""USB 串口监视页签：显示单片机串口输出，可手动发送文本。

- 串口枚举用 pyserial 的 serial.tools.list_ports.comports()
- 读取线程用 QThread，只发 bytes 信号，所有 UI 更新都在主线程完成
- 中文输出按 UTF-8 → GBK 依次尝试解码，避免部分 MCU 用 GBK 输出时乱码
"""

import datetime
import json as _json
import re as _re

import sys

from PyQt6.QtCore import Qt, QThread, QTimer, pyqtSignal
from PyQt6.QtGui import QColor, QTextCursor
from PyQt6.QtWidgets import (
    QWidget, QVBoxLayout, QHBoxLayout, QGridLayout, QLabel, QPushButton, QComboBox,
    QPlainTextEdit, QLineEdit, QCheckBox, QFrame, QGraphicsDropShadowEffect, QDialog
)

from crowui import theme

try:
    import serial
    from serial.tools import list_ports
except Exception:          # 未装 pyserial 时页面仍可打开，只给出提示
    serial = None
    list_ports = None


BAUDRATES = [115200, 9600, 19200, 38400, 57600, 230400, 460800, 921600]

# 断线/打开失败后：每秒重试一次，共 10 次（约 10 秒）
RECONNECT_TIMES = 10
RECONNECT_INTERVAL_MS = 1000

# 中继名格式：1~15 位字母/数字/-/_（CENTEN centen_device_name_valid）
_RELAY_NAME = r'[A-Za-z0-9_-]{1,15}'
_RELAY_NAME_PATTERNS = (
    # 最稳：CENTEN 每次 DTU 上报都会打印 [DTU Q TX]，upDateDevice 就是本机名
    _re.compile(r'\[DTU Q TX\].*?"upDateDevice":"(' + _RELAY_NAME + r')"'),
    # 次选：类型 8 自产帧第 2 段是中继名；类型 1/2/5/6 第二段是子节点，不能当本机名
    _re.compile(r'\[DTU Q TX\].*?"lorainfo":"8\|(' + _RELAY_NAME + r')\|'),
    # 启动日志 / 改名日志
    _re.compile(r'\[FLASH\] (?:v2|legacy) (' + _RELAY_NAME + r')\b'),
    _re.compile(r'\[DTU\] bindid (' + _RELAY_NAME + r')\b'),
)


class _SerialReader(QThread):
    """后台读串口；不碰 UI，只把原始字节发给主线程。"""

    data = pyqtSignal(bytes)
    error = pyqtSignal(str)

    def __init__(self, port, parent=None):
        super().__init__(parent)
        self._port = port
        self._running = True

    def stop(self):
        self._running = False

    def run(self):
        while self._running:
            try:
                chunk = self._port.read(1)
                if chunk and self._port.in_waiting:
                    chunk += self._port.read(min(self._port.in_waiting, 4096))
                if chunk:
                    self.data.emit(bytes(chunk))
            except Exception as exc:
                if self._running:
                    self.error.emit(str(exc))
                break


class _Card(QFrame):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setAttribute(Qt.WidgetAttribute.WA_StyledBackground, True)
        self.setStyleSheet(
            'QFrame{background:#FFFFFF;border:1px solid #E2E8F0;border-radius:8px;}')
        shadow = QGraphicsDropShadowEffect(self)
        shadow.setBlurRadius(6)
        shadow.setOffset(0, 1)
        shadow.setColor(QColor(0, 0, 0, 15))
        self.setGraphicsEffect(shadow)


def _decode_line(raw):
    """UTF-8 优先，失败再试 GBK；都不行才替换。"""
    for enc in ('utf-8', 'gbk'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            pass
    return raw.decode('utf-8', 'replace')


class SerialPage(QWidget):
    """串口页签。"""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setStyleSheet(f'QWidget{{background:{theme.BG};}}')

        self._serial = None
        self._reader = None
        self._rx_buf = bytearray()
        self._name_scan_buf = bytearray()
        self._relay_name = None
        self._lorasw_val = 0       # 快捷指令「开关LORA」下一次发送值
        self._debug_val = 0        # 快捷指令「开关Debug」下一次发送值
        self._last_port = None     # 上次连接的端口/波特率，供断线重连用
        self._last_baud = None
        self._retry_left = 0
        self._retry_done = 0
        self._retry_timer = QTimer(self)
        self._retry_timer.setSingleShot(True)
        self._retry_timer.timeout.connect(self._retry_tick)

        root = QVBoxLayout(self)
        root.setContentsMargins(12, 8, 12, 8)
        root.setSpacing(8)

        # ---------------- 控制卡片 ----------------
        ctrl = _Card()
        top = QVBoxLayout(ctrl)
        top.setContentsMargins(10, 6, 10, 6)
        top.setSpacing(5)

        # 标题、显示选项、清空、连接状态全部放同一行，给黑色输出区让出高度
        header = QHBoxLayout()
        header.setSpacing(5)
        self.title_label = QLabel('USB 串口监视')
        self.title_label.setFont(theme.font(10, True))
        self.title_label.setMaximumHeight(20)
        self.title_label.setStyleSheet(
            f'color:{theme.TEXT_MAIN};border:none;background:transparent;')
        header.addWidget(self.title_label)

        self.hex_check = QCheckBox('HEX显示')
        self.hex_check.setFont(theme.font(9))
        header.addWidget(self.hex_check)

        self.autoscroll_check = QCheckBox('自动滚动')
        self.autoscroll_check.setChecked(True)
        self.autoscroll_check.setFont(theme.font(9))
        header.addWidget(self.autoscroll_check)

        self.clear_btn = QPushButton('清空')
        header.addWidget(self.clear_btn)

        header.addStretch(1)
        self.status_label = QLabel('未连接')
        self.status_label.setFont(theme.font(9, True))
        self.status_label.setStyleSheet(
            f'color:{theme.TEXT_SECONDARY};border:none;background:transparent;')
        header.addWidget(self.status_label)
        top.addLayout(header)

        row = QHBoxLayout()
        row.setSpacing(4)
        row.addWidget(QLabel('端口'))
        self.port_combo = QComboBox()
        self.port_combo.setMinimumWidth(150)
        row.addWidget(self.port_combo, stretch=2)

        self.refresh_btn = QPushButton('刷新')
        self.refresh_btn.setToolTip('重新扫描 /dev/ttyUSB*、/dev/ttyACM*')
        row.addWidget(self.refresh_btn)

        row.addWidget(QLabel('波特率'))
        self.baud_combo = QComboBox()
        for b in BAUDRATES:
            self.baud_combo.addItem(str(b), b)
        self.baud_combo.setCurrentIndex(0)
        row.addWidget(self.baud_combo)

        self.connect_btn = QPushButton('连接')
        self.connect_btn.setMinimumWidth(90)
        row.addWidget(self.connect_btn)
        top.addLayout(row)

        root.addWidget(ctrl)

        # ---------------- 显示区 ----------------
        out_card = _Card()
        ov = QVBoxLayout(out_card)
        ov.setContentsMargins(6, 6, 6, 6)
        self.output = QPlainTextEdit()
        self.output.setReadOnly(True)
        self.output.setMaximumBlockCount(3000)
        self.output.setFont(theme.font(8))
        self.output.setStyleSheet(
            f'QPlainTextEdit{{background:#0F172A;color:#E2E8F0;'
            f'border:1px solid {theme.CARD_BORDER};border-radius:6px;'
            f'font-family:Consolas,Monaco,monospace;}}')
        ov.addWidget(self.output)
        root.addWidget(out_card, stretch=1)

        # ---------------- 发送区 ----------------
        send_card = _Card()
        sv = QHBoxLayout(send_card)
        sv.setContentsMargins(8, 5, 8, 5)
        sv.setSpacing(6)
        sv.addWidget(QLabel('发送'))
        self.send_input = QLineEdit()
        self.send_input.setPlaceholderText('输入文本，回车发送（例如 readinfo）')
        self.send_input.setFont(theme.font(12))
        sv.addWidget(self.send_input, stretch=1)

        self.append_cr_check = QCheckBox('加回车')
        self.append_cr_check.setChecked(True)
        sv.addWidget(self.append_cr_check)

        self.quick_btn = QPushButton('⚡ 快捷指令')
        self.quick_btn.setMinimumWidth(96)
        self.quick_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.quick_btn.setStyleSheet(
            'QPushButton{background:#f0f7ff;color:#1989fa;border:1px solid #b3d9ff;'
            'border-radius:7px;font-size:12px;font-weight:bold;padding:6px 10px;min-height:34px;}'
            'QPushButton:pressed{background:#d6eaff;}')
        sv.addWidget(self.quick_btn)

        self.send_btn = QPushButton('发送')
        self.send_btn.setMinimumWidth(80)
        sv.addWidget(self.send_btn)
        root.addWidget(send_card)

        # ---------------- 信号 ----------------
        self.refresh_btn.clicked.connect(self.refresh_ports)
        self.connect_btn.clicked.connect(self.toggle_connect)
        self.clear_btn.clicked.connect(self.clear_output)
        self.quick_btn.clicked.connect(self._open_quick_panel)
        self.send_btn.clicked.connect(self.send_text)
        self.send_input.returnPressed.connect(self.send_text)

        btn_qss = f'''
            QPushButton{{
                background:{theme.PRIMARY};color:#FFFFFF;border:none;border-radius:7px;
                font-size:12px;font-weight:bold;padding:6px 12px;min-height:34px;
            }}
            QPushButton:pressed{{background:{theme.PRIMARY_PRESSED};}}
            QPushButton:disabled{{background:#B0BEC5;color:#EEEEEE;}}
        '''
        for btn in (self.refresh_btn, self.connect_btn, self.send_btn, self.clear_btn):
            btn.setStyleSheet(btn_qss)

        self.refresh_ports()
        if serial is None:
            if sys.platform.startswith('win'):
                install_cmd = '.venv\\Scripts\\python.exe -m pip install pyserial'
            else:
                install_cmd = '.venv/bin/pip install pyserial'
            self.output.setPlainText(
                '[系统] 未安装 pyserial。请在本机项目目录执行：\n'
                '  ' + install_cmd + '\n'
                '然后重启程序。')
            self.connect_btn.setEnabled(False)

    # ------------------------------------------------------------------
    def refresh_ports(self):
        current = self.port_combo.currentData()
        self.port_combo.clear()
        if list_ports is None:
            self.port_combo.addItem('未安装 pyserial', None)
            return
        ports = []
        try:
            ports = list(list_ports.comports())
        except Exception as exc:
            self._log_line('[错误] 扫描串口失败：%s' % exc)
        for p in ports:
            desc = p.description or p.device
            self.port_combo.addItem('%s  %s' % (p.device, desc), p.device)
        if not ports:
            self.port_combo.addItem('未发现串口', None)
        else:
            idx = self.port_combo.findData(current)
            if idx >= 0:
                self.port_combo.setCurrentIndex(idx)

    @property
    def connected(self):
        return bool(self._serial and self._serial.is_open)

    # ------------------------------------------------------------------
    def toggle_connect(self):
        if self._retry_timer.isActive() or self.connected:
            self.disconnect_port()
        else:
            self.connect_port()

    def connect_port(self):
        if serial is None:
            self._log_line('[错误] 未安装 pyserial')
            return
        port = self.port_combo.currentData()
        if not port:
            self._log_line('[错误] 没有可用串口，先把 USB 转串口插上再点刷新')
            return
        baud = int(self.baud_combo.currentData())
        self._last_port = port
        self._last_baud = baud
        if self._open_serial(port, baud):
            self._stop_retry()
        else:
            self._start_retry('连接失败')

    def _open_serial(self, port, baud):
        try:
            self._serial = serial.Serial(port=port, baudrate=baud, timeout=0.2)
        except Exception as exc:
            self._log_line('[错误] 打开 %s 失败：%s' % (port, exc))
            return False
        self._rx_buf = bytearray()
        self._name_scan_buf = bytearray()
        self._reset_relay_name()
        self._reader = _SerialReader(self._serial, self)
        self._reader.data.connect(self._on_data)
        self._reader.error.connect(self._on_reader_error)
        self._reader.start()
        self.connect_btn.setText('断开')
        self.port_combo.setEnabled(False)
        self.baud_combo.setEnabled(False)
        self.status_label.setStyleSheet(
            f'color:{theme.GREEN};font-weight:bold;border:none;background:transparent;')
        self.status_label.setToolTip('已连接 %s @ %d' % (port, baud))
        self.status_label.setText('已连接 %s' % port.rsplit('/', 1)[-1])
        self._log_line('[系统] 已连接 %s @ %d' % (port, baud))
        return True

    def _close_serial(self):
        if self._reader is not None:
            self._reader.stop()
            self._reader.wait(1200)
            self._reader = None
        if self._serial is not None:
            try:
                self._serial.close()
            except Exception:
                pass
            self._serial = None
        if self._rx_buf:
            self._flush_buf()
        self._name_scan_buf = bytearray()
        self._reset_relay_name()

    def _set_ui_disconnected(self):
        self.connect_btn.setText('连接')
        self.port_combo.setEnabled(True)
        self.baud_combo.setEnabled(True)
        self.status_label.setStyleSheet(
            f'color:{theme.TEXT_SECONDARY};border:none;background:transparent;')
        self.status_label.setToolTip('')
        self.status_label.setText('未连接')

    def disconnect_port(self):
        cancelled = self._retry_timer.isActive()
        self._stop_retry()
        self._close_serial()
        self._set_ui_disconnected()
        self._log_line('[系统] 已取消重连' if cancelled else '[系统] 已断开')

    def cleanup(self):
        self._stop_retry()
        if self._serial is not None or self._reader is not None:
            self._close_serial()
            self._set_ui_disconnected()

    # ---------------- 断线重连：接下来 10 秒重试 10 次 ----------------
    def _start_retry(self, reason):
        if not self._last_port:
            return
        self._retry_left = RECONNECT_TIMES
        self._retry_done = 0
        self.status_label.setStyleSheet(
            'color:#F0A020;font-weight:bold;border:none;background:transparent;')
        self.status_label.setText('重连中')
        self.connect_btn.setText('取消重连')
        self._log_line('[系统] %s，接下来 %d 秒重试 %d 次：%s @ %d'
                       % (reason, RECONNECT_TIMES, RECONNECT_TIMES,
                          self._last_port, self._last_baud))
        self._retry_timer.start(RECONNECT_INTERVAL_MS)

    def _stop_retry(self):
        self._retry_timer.stop()
        self._retry_left = 0

    def _retry_tick(self):
        if self.connected:
            self._stop_retry()
            return
        self._retry_left -= 1
        self._retry_done += 1
        self._log_line('[系统] 重连 %d/%d：%s'
                       % (self._retry_done, RECONNECT_TIMES, self._last_port))
        if self._open_serial(self._last_port, self._last_baud):
            self._stop_retry()
        elif self._retry_left > 0:
            self._retry_timer.start(RECONNECT_INTERVAL_MS)
        else:
            self._stop_retry()
            self._set_ui_disconnected()
            self._log_line('[系统] 重连 %d 次均失败，已停止' % RECONNECT_TIMES)

    # ------------------------------------------------------------------
    def _scan_relay_name(self, chunk):
        """从串口原始字节里找 CENTEN 日志中的中继名（HEX 模式下也生效）。"""
        self._name_scan_buf.extend(chunk)
        while b'\n' in self._name_scan_buf:
            raw, _, rest = bytes(self._name_scan_buf).partition(b'\n')
            self._name_scan_buf = bytearray(rest)
            self._detect_relay_name(_decode_line(raw.rstrip(b'\r')))
        if len(self._name_scan_buf) > 8192:
            self._name_scan_buf = bytearray(self._name_scan_buf[-4096:])

    def _detect_relay_name(self, text):
        for pattern in _RELAY_NAME_PATTERNS:
            m = pattern.search(text)
            if not m:
                continue
            name = m.group(1)
            if name != self._relay_name:
                self._relay_name = name
                self.title_label.setText('USB 串口监视 - 中继 %s' % name)
            return

    def _reset_relay_name(self):
        self._relay_name = None
        self.title_label.setText('USB 串口监视')

    def _on_data(self, chunk):
        self._scan_relay_name(chunk)
        if self.hex_check.isChecked():
            self._log_line(chunk.hex(' ').upper())
            return
        self._rx_buf.extend(chunk)
        while b'\n' in self._rx_buf:
            line, _, rest = bytes(self._rx_buf).partition(b'\n')
            self._rx_buf = bytearray(rest)
            self._append_line(_decode_line(line.rstrip(b'\r')))
        if len(self._rx_buf) > 8192:
            self._flush_buf()

    def _flush_buf(self):
        if self._rx_buf:
            self._append_line(_decode_line(bytes(self._rx_buf)))
            self._rx_buf = bytearray()

    def _on_reader_error(self, msg):
        self._log_line('[错误] 串口读取失败：%s' % msg)
        if self._reader is not None or self._serial is not None:
            self._close_serial()
            self._start_retry('串口中断')

    def _open_quick_panel(self):
        """九宫格快捷指令：点击后只填入发送输入框，不自动发送。"""
        dlg = QDialog(self)
        dlg.setWindowTitle('快捷指令')
        dlg.setFixedSize(600, 250)
        outer = QVBoxLayout(dlg)
        outer.setContentsMargins(16, 14, 16, 16)
        outer.setSpacing(10)

        head = QLabel('快捷指令')
        head.setFont(theme.font(14, True))
        head.setStyleSheet(f'color:{theme.TEXT_MAIN};')
        outer.addWidget(head)

        grid = QGridLayout()
        grid.setSpacing(8)

        def add_item(row, col, text, handler):
            b = QPushButton(text)
            b.setFixedHeight(44)
            b.setCursor(Qt.CursorShape.PointingHandCursor)
            b.setStyleSheet(
                'QPushButton{background:#f5f5f5;color:#333333;border:1px solid #e0e0e0;'
                'border-radius:6px;font-size:12px;}'
                'QPushButton:hover{background:#e3f2fd;color:#1989fa;border-color:#1989fa;}'
                'QPushButton:pressed{background:#d6eaff;}')
            b.clicked.connect(handler)
            grid.addWidget(b, row, col)

        add_item(0, 0, '🕒 工作时间', lambda: (self._quick_send('A', '30,0M,0M'), dlg.accept()))
        add_item(0, 1, '📋 获取信息', lambda: (self._quick_send('readinfo', ''), dlg.accept()))
        add_item(0, 2, '📡 发射功率', lambda: (self._quick_send('txpower', 20), dlg.accept()))
        add_item(1, 0, '🔘 开关LORA(%d)' % self._lorasw_val,
                 lambda: (self._quick_send_lora(), dlg.accept()))
        add_item(1, 1, '🔄 重启中继', lambda: (self._quick_send('relayreboot', 1), dlg.accept()))
        add_item(1, 2, '⚙ 配置下发', lambda: (self._quick_send('A', '30,0M,0M'), dlg.accept()))
        add_item(2, 0, '📇 绑定IMU卡', lambda: (self._quick_send('bindDeviceId', 'TODO'), dlg.accept()))
        add_item(2, 1, '✏ 修改设备名', lambda: (self._quick_send('realyname', 'old=new'), dlg.accept()))
        add_item(2, 2, '🐞 开关Debug(%d)' % self._debug_val,
                 lambda: (self._quick_send_debug(), dlg.accept()))

        outer.addLayout(grid)
        dlg.exec()

    def _quick_send_lora(self):
        val = self._lorasw_val
        self._lorasw_val = 1 if val == 0 else 0
        self._quick_send('lorasw', val)

    def _quick_send_debug(self):
        val = self._debug_val
        self._debug_val = 1 if val == 0 else 0
        self._quick_send('debug', val)

    def _quick_send(self, cmd, value):
        text = _json.dumps({'cmd': cmd, 'value': value, 'time': 0}, ensure_ascii=False)
        self.send_input.setText(text)
        self.send_input.setFocus()

    def send_text(self):
        text = self.send_input.text()
        if not text:
            return
        if not self.connected:
            self._log_line('[提示] 尚未连接串口')
            return
        data = text.encode('utf-8', 'replace')
        if self.append_cr_check.isChecked():
            data += b'\r\n'
        try:
            self._serial.write(data)
            self._serial.flush()
        except Exception as exc:
            self._log_line('[错误] 发送失败：%s' % exc)
            return
        self._log_line('[发送] %s' % text)
        self.send_input.clear()

    # ------------------------------------------------------------------
    def clear_output(self):
        self.output.clear()

    def _append_line(self, text):
        stamp = datetime.datetime.now().strftime('%H:%M:%S')
        self.output.appendPlainText('[%s] %s' % (stamp, text))
        if self.autoscroll_check.isChecked():
            cursor = self.output.textCursor()
            cursor.movePosition(QTextCursor.MoveOperation.End)
            self.output.setTextCursor(cursor)

    def _log_line(self, text):
        self._append_line(text)
