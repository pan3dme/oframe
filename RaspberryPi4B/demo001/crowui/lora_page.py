# -*- coding: utf-8 -*-
"""LoRa 中继页签：Pi 上运行 ESP32 CENTEN 完整中继逻辑。

启动后同时拉起：
  CentenRadio (PAN3029) + CentenCore (ESP32 协议引擎)
  + CentenBleServer (BLE GATT，小程序直连)
  + CentenAliyunClient (阿里云 IoT MQTT 上下行，默认三元组见 centen_cloud.py)
  + CentenLocalHttpServer (本机 HTTP 指令口)
界面只负责启动/配置/指令输入与日志输出；页面创建后自动启动中继，
使蓝牙广播/阿里云通道像 ESP32 一样上电即就绪。
"""

import json
import os
import threading
import time
import traceback

from PyQt6.QtCore import Qt, QThread, QTimer, pyqtSignal
from PyQt6.QtGui import QColor, QTextCursor
from PyQt6.QtWidgets import (
    QWidget, QVBoxLayout, QHBoxLayout, QLabel, QPushButton,
    QPlainTextEdit, QFrame, QGraphicsDropShadowEffect, QLineEdit,
    QSizePolicy
)

from crowui import theme
from crowui.ots_sync import load_ui_setting, save_ui_setting
from crowui.centen_core import CentenCore, config_valid, center_parse, CACHE_LIMIT_DEF
from crowui.centen_radio import CentenRadio
from crowui.centen_health import AppWatchdog, RadioGuard, RelayHealth, REASONS, restart_app
from crowui.centen_ble import CentenBleServer
from crowui.centen_cloud import (CentenLocalHttpServer, CentenAliyunClient,
                                 DEFAULT_ALIYUN_TRIPLE)

LORA_FREQ_SETTING_KEY = 'lora_freq_hz'
LORA_FREQS = (433000000, 915000000)
LORA_RELAY_NAME_KEY = 'lora_relay_name'
LORA_RELAY_CONFIG_KEY = 'lora_relay_config'
LORA_RELAY_CENTER_KEY = 'lora_relay_center'
LORA_RELAY_POWER_KEY = 'lora_relay_txpower'
LORA_IRQ_PIN_KEY = 'lora_irq_pin'
LORA_RST_PIN_KEY = 'lora_rst_pin'

ALIYUN_SETTING_KEYS = (('centen_aliyun_pk', 'pk'), ('centen_aliyun_dn', 'dn'),
                       ('centen_aliyun_ds', 'ds'), ('centen_aliyun_region', 'region'))
RELAY_LOG_PATH = os.path.join(os.path.dirname(__file__), '..', 'res', 'local_cache',
                              'centen_relay.log')


def _log_to_file(text):
    try:
        path = os.path.normpath(RELAY_LOG_PATH)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if os.path.exists(path) and os.path.getsize(path) > 512 * 1024:
            os.replace(path, path + '.1')
        with open(path, 'a', encoding='utf-8') as f:
            f.write('[%s] %s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), text))
    except Exception:
        pass


def _load_setting(key, default):
    try:
        val = load_ui_setting(key, default)
    except Exception:
        val = default
    return val if val is not None else default


def _load_aliyun_triple():
    triple = dict(DEFAULT_ALIYUN_TRIPLE)
    for key, field in ALIYUN_SETTING_KEYS:
        val = _load_setting(key, '')
        if val:
            triple[field] = str(val)
    return triple


class _Card(QFrame):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setObjectName('centenCard')
        self.setStyleSheet(
            '#centenCard{background:#fff;border:1px solid #E4E7EC;border-radius:8px;}')
        eff = QGraphicsDropShadowEffect(self)
        eff.setBlurRadius(10)
        eff.setColor(QColor(16, 24, 40, 18))
        eff.setOffset(0, 2)
        self.setGraphicsEffect(eff)


class _CentenWorker(QThread):
    log_line = pyqtSignal(str, str)
    state_changed = pyqtSignal(dict)
    failed = pyqtSignal(str)

    def __init__(self, api, cfg, parent=None):
        super().__init__(parent)
        self.api = api
        self.cfg = cfg
        self._running = False
        self._stop_requested = threading.Event()
        self.watchdog = AppWatchdog(self._stop_requested, _log_to_file)
        self.health = None
        self.restart = ''
        self.retry = False
        self.started_at = time.monotonic()
        self._cmd_queue = []
        self._core = None
        self._radio = None
        self._ble = None
        self._aliyun = None
        self._http = None

    def enqueue_command(self, text):
        self._cmd_queue.append(text)
        self._cmd_queue = self._cmd_queue[-32:]

    def _emit_log(self, text, color='#344054'):
        self.log_line.emit(text, color)

    def stop(self):
        self._stop_requested.set()
        self.retry = False
        self._running = False

    def run(self):
        cfg = self.cfg
        try:
            self.watchdog.start()
            self.health = health = RelayHealth(os.path.dirname(RELAY_LOG_PATH), self._emit_log,
                                                os.environ.pop('CENTEN_RESTART', ''))
            guard = RadioGuard(health)
            radio = CentenRadio(freq_hz=cfg['freq_hz'], tx_power=cfg['tx_power'],
                                irq_pin=cfg['irq_pin'], rst_pin=cfg['rst_pin'],
                                log=lambda t: self._emit_log(t, '#475467'))
            self._radio = radio
            radio.open()

            def uplink(text, rssi, snr, epoch):
                client = self._aliyun
                if client:
                    client.enqueue_uplink(text, rssi, snr, epoch)
                else:
                    self._emit_log('[ALIYUN] 通道未就绪: %s' % text, '#D92D20')

            def persist(key, value):
                try:
                    save_ui_setting(key, value)
                    # centen_* 是核心权威配置，同步回界面侧 lora_* 键，避免重启后旧值覆盖
                    if key == 'centen_freq':
                        save_ui_setting(LORA_FREQ_SETTING_KEY, int(value))
                    elif key == 'centen_name':
                        save_ui_setting(LORA_RELAY_NAME_KEY, value)
                    elif key == 'centen_cfg':
                        save_ui_setting(LORA_RELAY_CONFIG_KEY, value)
                    elif key == 'centen_center':
                        save_ui_setting(LORA_RELAY_CENTER_KEY, value)
                    elif key == 'centen_power':
                        save_ui_setting(LORA_RELAY_POWER_KEY, value)
                except Exception:
                    pass

            def restart_process(reason):
                self.restart = reason

            try:
                limit = int(_load_setting('centen_climit', CACHE_LIMIT_DEF))
            except (ValueError, TypeError):
                limit = CACHE_LIMIT_DEF
            core = CentenCore(name=cfg['name'], config=cfg['config'], cache_limit=limit,
                              center=cfg['center'], tx_power=cfg['tx_power'],
                              freq_hz=cfg['freq_hz'], radio=radio,
                              uplink=uplink, ble_notify=None,
                              log=lambda t: self._emit_log(t, '#1D2939'),
                              persist=persist,
                              filt=str(_load_setting('centen_filt', '') or ''))
            core.reboot_ext = restart_process
            core.wifi_alert = 0 if str(_load_setting('centen_walert', 1)) == '0' else 1
            self._core = core
            health.attach(core)
            core.reboot_reason = REASONS.get(health.reason, 0)
            core.aliyun_sink = self._start_aliyun
            triple = _load_aliyun_triple()
            core.aliyun_triple = dict(triple)
            self._emit_log('[ALIYUN] triple pk=%s dn=%s region=%s'
                           % (triple.get('pk'), triple.get('dn'), triple.get('region')),
                           '#667085')
            self._start_aliyun(triple)
            core.start()

            ble = CentenBleServer(core, log=lambda t: self._emit_log(t, '#0B7285'))
            core.ble_notify_ext = ble.notify_text
            core.wifi_peer = lambda: ble._peer if ble.connected else None
            self._ble = ble
            ble.supervise()

            http = CentenLocalHttpServer(core, log=lambda t: self._emit_log(t, '#667085'))
            http.start()
            self._http = http

            self._running = True
            self._emit_state()
            last_timeout = 0
            while self._running and not self._stop_requested.is_set():
                self.watchdog.relay = time.monotonic()
                core.poll_radio()
                while self._cmd_queue:
                    try:
                        cmd = self._cmd_queue.pop(0)
                        core.process_command_frame(cmd, from_ble=False)
                    except Exception as exc:
                        self._emit_log('[CMD] err: %s' % exc, '#D92D20')
                core.loop()
                health.checkpoint(core)
                if self.restart:
                    break
                if self.watchdog.relay >= self._next_state:
                    self._next_state = self.watchdog.relay + 1
                    guard.check(core, self.watchdog.relay)
                    if core.stats['timeouts'] != last_timeout:
                        last_timeout = core.stats['timeouts']
                        health.record('tx_timeout')
                    while ble.events:
                        health.record(ble.events.popleft())
                    health.observe(ble)
                    self._emit_state()
                self.msleep(3)
        except Exception as exc:
            self.retry = not self._stop_requested.is_set()
            detail = traceback.format_exc(limit=5)
            self._emit_log('[RF] 中继异常: %s' % exc, '#D92D20')
            self.failed.emit('%s\n%s' % (exc, detail))
        finally:
            self._running = False
            for obj in (self._ble, self._http, self._aliyun, self._radio):
                if obj:
                    try:
                        if obj is self._radio:
                            obj.close()
                        else:
                            obj.stop()
                    except Exception as exc:
                        self._emit_log('[HEALTH] 关闭失败 %s' % exc)
            if self.health:
                self.health.observe(self._ble)
                if self._core:
                    self._core._finish_notify(cancel=True)
                status = 'worker_error' if self.retry else self.restart or 'stopped'
                if not self.health.close(self._core, status):
                    self._emit_log('[HEALTH] 有记录尚未写入磁盘', '#D92D20')
            if self.restart and not self._stop_requested.is_set():
                try:
                    restart_app(self.restart)
                except OSError as exc:
                    self.retry = True
                    self._emit_log('[BOOT] restart err: %s' % exc, '#D92D20')
            self._stop_requested.set()
            self._core = None
            self.state_changed.emit({'running': False})

    _next_state = 0

    def _start_aliyun(self, triple):
        old = self._aliyun
        if old:
            old.stop()
            try:
                old.join(timeout=1.0)
            except Exception:
                pass
            self._aliyun = None
        if not self._core:
            return
        client = CentenAliyunClient(self._core, triple,
                                    log=lambda t: self._emit_log(t, '#0B7285'))
        client.start()
        self._aliyun = client

    def _emit_state(self):
        core = self._core
        if not core:
            return
        self.state_changed.emit({
            'running': self._running,
            'name': core.name,
            'config': core.config,
            'center': core.center,
            'freq_hz': core.freq_hz,
            'tx_power': core.tx_power,
            'time_valid': core.time_valid,
            'ble_linked': core.ble_linked,
            'ble_status': self._ble.session_status if self._ble else '等待小程序连接',
            'ble_alias': core.ble_alias,
            'ble_error': self._ble.error if self._ble else '',
            'rx': core.stats['uplinks'],
            'tx': core.stats['txDone'],
            'cache': len(core.cache_snapshot()),
            'health': self.health.summary(),
            'pending': self._aliyun.pending_count() if self._aliyun else 0,
            'cloud': bool(self._aliyun and self._aliyun.connected),
        })


class LoRaPage(QWidget):
    def __init__(self, api=None, notify=None, parent=None):
        super().__init__(parent)
        self.api = api
        self.notify = notify
        self._worker = None
        self._closing = False
        self._retry_delay = 5
        self._retry = QTimer(self)
        self._retry.setSingleShot(True)
        self._retry.timeout.connect(self._retry_worker)
        self._pulse = QTimer(self)
        self._pulse.timeout.connect(self._service_ui)
        self._pulse.start(100)
        self._freq_hz = self._load_freq()
        self._name = str(_load_setting('centen_name', '')
                         or _load_setting(LORA_RELAY_NAME_KEY, 'v3-106') or 'v3-106')
        self._config = str(_load_setting('centen_cfg', '')
                           or _load_setting(LORA_RELAY_CONFIG_KEY, '30,0M,0M') or '30,0M,0M')
        if not config_valid(self._config):
            self._config = '30,0M,0M'
        self._center = str(_load_setting('centen_center', '')
                           or _load_setting(LORA_RELAY_CENTER_KEY, '') or '')
        try:
            self._power = int(_load_setting(LORA_RELAY_POWER_KEY,
                                            _load_setting('centen_power', 10)))
        except (TypeError, ValueError):
            self._power = 10
        if not (1 <= self._power <= 23):
            self._power = 10
        try:
            self._irq_pin = int(_load_setting(LORA_IRQ_PIN_KEY, 17))
            self._rst_pin = int(_load_setting(LORA_RST_PIN_KEY, 27))
        except (TypeError, ValueError):
            self._irq_pin, self._rst_pin = 17, 27
        self._setup_ui()
        # 上电/启动应用后自动拉起中继（BLE 广播 + 阿里云 MQTT 立即就绪）
        QTimer.singleShot(600, self._auto_start)

    def _service_ui(self):
        worker = self._worker
        if worker and worker.isRunning():
            worker.watchdog.ui = time.monotonic()
            ble = worker._ble
            # 标准 Qt/GLib 已分派时不嵌套事件循环，仅在注册或心跳延迟时补泵。
            if ble and ble._ctx and (not ble._started or worker.watchdog.ui - ble._pulse > 3):
                ble.pump(4)

    def _auto_start(self):
        if self._closing or self._worker:
            return
        self.toggle_start()

    @staticmethod
    def _load_freq():
        try:
            v = int(load_ui_setting(LORA_FREQ_SETTING_KEY, 433000000))
        except (TypeError, ValueError):
            v = 433000000
        return v if 405000000 <= v <= 960000000 else 433000000

    def _setup_ui(self):
        root = QVBoxLayout(self)
        root.setContentsMargins(10, 8, 10, 8)
        root.setSpacing(6)

        head = _Card()
        hl = QVBoxLayout(head)
        hl.setContentsMargins(10, 6, 10, 6)
        hl.setSpacing(3)
        top = QHBoxLayout()
        title = QLabel('LoRa 中继 · ESP32 CENTEN 引擎')
        title.setFont(theme.font(13, True))
        title.setStyleSheet('color: %s;' % theme.PRIMARY)
        top.addWidget(title)
        top.addStretch(1)
        self.status_label = QLabel('未启动')
        self.status_label.setFont(theme.font(10, True))
        self.status_label.setStyleSheet('color: #667085;')
        top.addWidget(self.status_label)
        hl.addLayout(top)
        self.info_label = QLabel('PAN3029 · 等待启动')
        self.info_label.setFont(theme.font(8))
        self.info_label.setStyleSheet('color: #475467;')
        self.info_label.setWordWrap(True)
        self.info_label.setSizePolicy(QSizePolicy.Policy.Ignored,
                                      QSizePolicy.Policy.Preferred)
        hl.addWidget(self.info_label)
        self.ble_label = QLabel('')
        self.ble_label.setFont(theme.font(8))
        self.ble_label.setStyleSheet('color: #0B7285;')
        self.ble_label.setWordWrap(True)
        self.ble_label.setSizePolicy(QSizePolicy.Policy.Ignored,
                                     QSizePolicy.Policy.Preferred)
        hl.addWidget(self.ble_label)
        root.addWidget(head)

        cfg = _Card()
        cl = QVBoxLayout(cfg)
        cl.setContentsMargins(10, 6, 10, 6)
        cl.setSpacing(6)
        row1 = QHBoxLayout()
        row1.setSpacing(6)
        row2 = QHBoxLayout()
        row2.setSpacing(6)

        def field(row, label, text, width=None):
            lab = QLabel(label)
            lab.setFont(theme.font(9))
            lab.setStyleSheet('color: #475467;')
            row.addWidget(lab)
            edit = QLineEdit(str(text))
            edit.setFixedHeight(28)
            edit.setFont(theme.font(9))
            edit.setStyleSheet('QLineEdit{border:1px solid #D0D5DD;border-radius:5px;padding:2px 5px;}')
            if width is not None:
                edit.setFixedWidth(width)
                row.addWidget(edit)
            else:
                edit.setMinimumWidth(130)
                row.addWidget(edit, 1)
            return edit

        self.edit_name = field(row1, '中继名', self._name, 90)
        self.edit_config = field(row1, '配置', self._config, 128)
        self.edit_center = field(row1, '中心坐标', self._center)
        self.edit_power = field(row1, '功率', self._power, 48)
        self.edit_irq = field(row1, 'IRQ', self._irq_pin, 48)
        self.edit_rst = field(row1, 'RST', self._rst_pin, 48)
        cl.addLayout(row1)

        self.freq_btn = QPushButton('433 MHz')
        self.freq_btn.setFixedHeight(28)
        self.freq_btn.setMinimumWidth(84)
        self.freq_btn.setFont(theme.font(9, True))
        self.freq_btn.clicked.connect(self.toggle_freq)
        row2.addWidget(self.freq_btn)
        row2.addStretch(1)
        self.start_btn = QPushButton('开始中继')
        self.start_btn.setFixedHeight(30)
        self.start_btn.setMinimumWidth(96)
        self.start_btn.setFont(theme.font(10, True))
        self.start_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.start_btn.setStyleSheet(
            'QPushButton{background:#07c160;color:#fff;border-radius:6px;}'
            'QPushButton:pressed{background:#059b4b;}')
        self.start_btn.clicked.connect(self.toggle_start)
        row2.addWidget(self.start_btn)
        cl.addLayout(row2)
        root.addWidget(cfg)

        cmd_card = _Card()
        cmd_row = QHBoxLayout(cmd_card)
        cmd_row.setContentsMargins(10, 6, 10, 6)
        cmd_row.setSpacing(6)
        self.cmd_edit = QLineEdit()
        self.cmd_edit.setPlaceholderText('输入 JSON 指令，如 {"cmd":"raw","value":"find"}')
        self.cmd_edit.setFont(theme.font(9))
        self.cmd_edit.setStyleSheet('QLineEdit{border:1px solid #D0D5DD;border-radius:5px;padding:3px 6px;}')
        self.cmd_edit.returnPressed.connect(self.send_cmd)
        cmd_row.addWidget(self.cmd_edit, stretch=1)
        for label, text in (('find 扫描', '{"cmd":"raw","value":"find"}'),
                            ('info 查询', '{"cmd":"info","value":"0"}')):
            btn = QPushButton(label)
            btn.setFixedHeight(28)
            btn.setFont(theme.font(9))
            btn.clicked.connect(lambda _=False, t=text: self.cmd_edit.setText(t))
            cmd_row.addWidget(btn)
        send_btn = QPushButton('发送')
        send_btn.setFixedHeight(28)
        send_btn.setFont(theme.font(9, True))
        send_btn.clicked.connect(self.send_cmd)
        cmd_row.addWidget(send_btn)
        root.addWidget(cmd_card)

        self.log_view = QPlainTextEdit()
        self.log_view.setReadOnly(True)
        self.log_view.setMaximumBlockCount(600)
        self.log_view.setFont(theme.font(8))
        self.log_view.setStyleSheet(
            'QPlainTextEdit{background:#101828;color:#D0D5DD;border:1px solid #E4E7EC;'
            'border-radius:8px;padding:6px;}')
        root.addWidget(self.log_view, stretch=1)
        self._update_freq_btn()

    def _update_freq_btn(self):
        self.freq_btn.setText('%.0f MHz' % (self._freq_hz / 1e6))

    def toggle_freq(self):
        if self._worker and self._worker.isRunning():
            self._append_log('[UI] 切换频段前请先停止中继', '#D92D20')
            return
        self._freq_hz = LORA_FREQS[0] if self._freq_hz == LORA_FREQS[1] else LORA_FREQS[1]
        save_ui_setting(LORA_FREQ_SETTING_KEY, self._freq_hz)
        self._update_freq_btn()

    def toggle_start(self):
        if self._retry.isActive():
            self._retry.stop()
            self.start_btn.setText('开始中继')
            self.status_label.setText('已停止')
            return
        if self._worker and self._worker.isRunning():
            self._worker.stop()
            # GTK/GLib 的注册回调仍需 Qt 主线程分派，不能在按钮槽阻塞等待。
            self.start_btn.setEnabled(False)
            self.status_label.setText('正在停止')
            return
        cfg = {
            'name': self.edit_name.text().strip() or 'v3-106',
            'config': self.edit_config.text().strip(),
            'center': self.edit_center.text().strip(),
            'tx_power': int(self.edit_power.text().strip() or 10),
            'irq_pin': int(self.edit_irq.text().strip() or 17),
            'rst_pin': int(self.edit_rst.text().strip() or 27),
            'freq_hz': self._freq_hz,
        }
        if not config_valid(cfg['config']):
            self._append_log('[UI] 配置格式无效，应为 period,XX,XX', '#D92D20')
            return
        if cfg['center'] and not center_parse(cfg['center']):
            self._append_log('[UI] 中心坐标格式无效，应为 lat,lng', '#D92D20')
            return
        if not (1 <= cfg['tx_power'] <= 23):
            self._append_log('[UI] 功率范围 1~23', '#D92D20')
            return
        self._name = cfg['name']
        save_ui_setting(LORA_RELAY_NAME_KEY, cfg['name'])
        save_ui_setting('centen_name', cfg['name'])
        save_ui_setting(LORA_RELAY_CONFIG_KEY, cfg['config'])
        save_ui_setting('centen_cfg', cfg['config'])
        save_ui_setting(LORA_RELAY_CENTER_KEY, cfg['center'])
        save_ui_setting('centen_center', cfg['center'])
        save_ui_setting(LORA_RELAY_POWER_KEY, cfg['tx_power'])
        save_ui_setting('centen_power', cfg['tx_power'])
        save_ui_setting(LORA_IRQ_PIN_KEY, cfg['irq_pin'])
        save_ui_setting(LORA_RST_PIN_KEY, cfg['rst_pin'])
        self._retry_delay = 5
        self._launch(cfg)

    def _retry_worker(self):
        if not self._closing and not self._worker.isRunning():
            self._launch(self._worker.cfg)

    def _launch(self, cfg):
        self._worker = _CentenWorker(self.api, cfg)
        self._worker.log_line.connect(self._append_log)
        self._worker.state_changed.connect(self._on_state)
        self._worker.finished.connect(self._worker_finished)
        self._worker.failed.connect(lambda msg: self._append_log(msg, '#D92D20'))
        self.start_btn.setText('停止中继')
        self.status_label.setText('启动中…')
        self._worker.start()

    def _worker_finished(self):
        if self.sender() is self._worker:
            self.start_btn.setEnabled(True)
            if self._worker.retry and not self._closing:
                if time.monotonic() - self._worker.started_at > 300:
                    self._retry_delay = 5
                self.start_btn.setText('取消重试')
                self.status_label.setText('%d秒后重试' % self._retry_delay)
                self._retry.start(self._retry_delay * 1000)
                self._retry_delay = min(300, self._retry_delay * 2)
                return
            self.start_btn.setText('开始中继')
            self.status_label.setText('已停止')

    def send_cmd(self):
        text = self.cmd_edit.text().strip()
        if not text:
            return
        if not (self._worker and self._worker.isRunning()):
            self._append_log('[UI] 中继未启动', '#D92D20')
            return
        self._worker.enqueue_command(text)
        self.cmd_edit.clear()

    def _append_log(self, text, color='#344054'):
        ts = time.strftime('%H:%M:%S')
        _log_to_file(text)
        cursor = self.log_view.textCursor()
        cursor.movePosition(QTextCursor.MoveOperation.End)
        cursor.insertText('[%s] %s\n' % (ts, text))
        self.log_view.setTextCursor(cursor)

    def _on_state(self, st):
        if not st.get('running'):
            self.start_btn.setText('开始中继')
            self.status_label.setText('已停止')
            return
        self.status_label.setText('运行中 · %s' % st['name'])
        self.status_label.setToolTip(st['health'])
        if st['name'] != self._name:
            self._name = st['name']
            if self.edit_name.text().strip() != self._name:
                self.edit_name.setText(self._name)
        if st['freq_hz'] != self._freq_hz:
            self._freq_hz = st['freq_hz']
            self._update_freq_btn()
        self.info_label.setText(
            'RX %d · TX %d · 缓存 %d · 待上报 %d · %s · 对时 %s · 阿里云 %s'
            % (st['rx'], st['tx'], st['cache'], st['pending'],
               '%.0fMHz / %ddBm' % (st['freq_hz'] / 1e6, st['tx_power']),
               '已同步' if st['time_valid'] else '未同步',
               '已连接' if st.get('cloud') else '连接中'))
        err = str(st.get('ble_error') or '')
        if err:
            short = err if len(err) <= 96 else err[:96] + '…'
            self.ble_label.setText('BLE 不可用：%s' % short)
            self.ble_label.setToolTip(err)
        else:
            self.ble_label.setText('BLE：%s · %s · %s' % (
                st.get('ble_alias') or '',
                st['ble_status'], st['health']))
            self.ble_label.setToolTip('')

    def cleanup(self):
        self._closing = True
        self._retry.stop()
        self._pulse.stop()
        if self._worker and self._worker.isRunning():
            self._worker.stop()
            self._worker.wait(5500)
