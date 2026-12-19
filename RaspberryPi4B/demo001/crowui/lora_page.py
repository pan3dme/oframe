# -*- coding: utf-8 -*-
"""LoRa 中继页签：复刻 CENTEN 的 LoRa 接收、中继回放、指令下发与对时。"""

import datetime
import json
import os
import queue
import threading
import time
import traceback

from PyQt6.QtCore import Qt, QThread, pyqtSignal
from PyQt6.QtGui import QColor, QTextCursor
from PyQt6.QtWidgets import (
    QWidget, QVBoxLayout, QHBoxLayout, QLabel, QPushButton,
    QPlainTextEdit, QFrame, QGraphicsDropShadowEffect, QLineEdit
)

from crowui import theme
from crowui.ots_sync import load_ui_setting, save_ui_setting
from crowui.pan3029 import Pan3029, Pan3029Error
from crowui.lora_relay import (
    RelayEngine, encode_wire, decode_wire, now_epoch, replace_time_segment,
    config_valid, center_parse, coord_1e5_to_str, relay_stdout
)

LORA_FREQ_SETTING_KEY = 'lora_freq_hz'
LORA_FREQS = (433000000, 915000000)
LORA_UPLOAD_DEVICE = 'v3-106'
LORA_RELAY_NAME_KEY = 'lora_relay_name'
LORA_RELAY_CONFIG_KEY = 'lora_relay_config'
LORA_RELAY_CENTER_KEY = 'lora_relay_center'
LORA_RELAY_POWER_KEY = 'lora_relay_txpower'
_UPLOAD_QUEUE_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    'res', 'local_cache', 'lora_upload_queue.json')
_BEIJING_TZ = datetime.timezone(datetime.timedelta(hours=8))


def normalize_type2_lorastr(lorastr, now=None):
    """兼容旧调用：type=2 当天秒补全为完整北京时间戳。"""
    text = str(lorastr or '')
    if now is None:
        epoch = now_epoch()
    else:
        epoch = int(now.timestamp()) + 8 * 3600
    replaced = replace_time_segment(text, epoch)
    return replaced, replaced != text


class _UploadWorker(threading.Thread):
    """后台串行上报 LoRa 日志；失败自动退避重试，待传队列落盘。"""

    def __init__(self, api, queue_path, result_cb):
        super().__init__(name='lora-upload', daemon=True)
        self.api = api
        self.queue_path = queue_path
        self.result_cb = result_cb
        self._queue = queue.Queue()
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._pending = self._load_pending()
        for item in self._pending:
            self._queue.put(item)

    def _load_pending(self):
        try:
            with open(self.queue_path, encoding='utf-8') as f:
                data = json.load(f)
            if isinstance(data, list):
                return [x for x in data
                        if isinstance(x, dict) and x.get('deviceId') and x.get('lorastr')]
        except (OSError, ValueError):
            pass
        return []

    def _save_locked(self):
        try:
            os.makedirs(os.path.dirname(self.queue_path), exist_ok=True)
            tmp = self.queue_path + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(self._pending, f, ensure_ascii=False, indent=1)
            os.replace(tmp, self.queue_path)
        except OSError:
            pass

    def pending_count(self):
        with self._lock:
            return len(self._pending)

    def enqueue(self, item):
        with self._lock:
            self._pending.append(item)
            self._save_locked()
            pending = len(self._pending)
        self._queue.put(item)
        return pending

    def stop(self):
        self._stop_event.set()

    def _emit(self, payload):
        try:
            self.result_cb(payload)
        except Exception:
            pass

    def _send(self, item):
        if self.api is None:
            raise RuntimeError('服务器接口未初始化')
        return self.api.insertlog_cloud(
            item['deviceId'], item['lorastr'],
            up_date_device=item.get('upDateDevice', LORA_UPLOAD_DEVICE),
            rssi=item.get('rssi', 0), snr=item.get('snr', 0),
            time_str=item.get('time'))

    def run(self):
        while not self._stop_event.is_set():
            try:
                item = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            retry_delay = 1
            fail_notified = False
            while not self._stop_event.is_set():
                try:
                    self._send(item)
                except Exception as exc:
                    if not fail_notified:
                        fail_notified = True
                        pending = self.pending_count()
                        relay_stdout('[DTU TX FAIL] err=%s q=%d' % (
                            str(exc)[:120], pending))
                        self._emit({'ok': False, 'item': item,
                                    'error': str(exc), 'pending': pending})
                    if self._stop_event.wait(retry_delay):
                        return
                    retry_delay = min(retry_delay * 2, 30)
                    continue
                with self._lock:
                    try:
                        self._pending.remove(item)
                    except ValueError:
                        pass
                    self._save_locked()
                    pending = len(self._pending)
                relay_stdout('[DTU Q TX] %s' % item.get('lorastr', ''))
                self._emit({'ok': True, 'item': item, 'pending': pending})
                break


class _RelayWorker(QThread):
    upload_item = pyqtSignal(dict)
    log_line = pyqtSignal(str, str)
    state_changed = pyqtSignal(dict)
    stats_changed = pyqtSignal(dict)
    failed = pyqtSignal(str)

    def __init__(self, bus, device, irq_pin, rst_pin, speed_hz, freq_hz,
                 relay_name, config_str, center_str, tx_power, parent=None):
        super().__init__(parent)
        self.bus = bus
        self.device = device
        self.irq_pin = irq_pin
        self.rst_pin = rst_pin
        self.speed_hz = speed_hz
        self.freq_hz = freq_hz
        self.relay_name = relay_name
        self.config_str = config_str
        self.center_str = center_str
        self.tx_power = tx_power
        self._running = True
        self._radio = None
        self._radio_on = False
        self._tx_active = False
        self._tx_info = None
        self._tx_start_ms = 0
        self._fail_streak = 0
        self._engine = None
        self._cmd_queue = queue.Queue()
        self._rx_count = 0
        self._tx_count = 0
        self._last_info = ''
        self._t0 = time.monotonic()
        self._last_periodic = 0

    def stop(self):
        self._running = False

    def enqueue_command(self, json_text):
        self._cmd_queue.put(str(json_text))

    def _now_ms(self):
        return int((time.monotonic() - self._t0) * 1000) & 0xFFFFFFFF

    def _emit_log(self, text, color='#D8F3DC'):
        relay_stdout(text)
        self.log_line.emit(str(text), color)

    def _on_upload(self, item):
        self.upload_item.emit(dict(item))

    def _on_engine_log(self, text):
        color = '#D8F3DC'
        if '[LoRa RX]' in text:
            color = '#A7F0BA'
        elif '[TX]' in text:
            color = '#FFD54F'
        elif '[DTU]' in text or '[DBG CMD]' in text:
            color = '#80DEEA'
        elif 'skip' in text or 'bad' in text or 'tmo' in text:
            color = '#FF8A80'
        elif '[ONE]' in text or '[CALL]' in text or '[PND]' in text:
            color = '#B39DDB'
        self._emit_log(text, color)

    def _persist(self, key, value):
        save_ui_setting(key, value)
        if key == LORA_FREQ_SETTING_KEY:
            self.freq_hz = int(value)
            self._emit_state()

    def _emit_state(self):
        eng = self._engine
        if eng is None:
            return
        self.state_changed.emit({
            'name': eng.device_name,
            'config': eng.config_str,
            'center': eng.center_str,
            'freq_hz': eng.freq_hz,
            'tx_power': eng.tx_power,
            'cache_count': len(eng._relay_cache),
            'lora_sw_on': eng.lora_sw_on,
        })

    def _radio_callback(self, action, payload):
        radio = self._radio
        if radio is None:
            return False
        try:
            if action == 'sleep':
                if self._radio_on:
                    radio.deepsleep()
                    self._radio_on = False
                self._tx_active = False
                return True
            if action in ('wake', 'reinit'):
                if payload:
                    radio.freq_hz = int(payload.get('freq_hz', radio.freq_hz))
                    radio.tx_power = int(payload.get('tx_power', radio.tx_power))
                    self.freq_hz = radio.freq_hz
                    self.tx_power = radio.tx_power
                if self._radio_on:
                    radio.reinit()
                else:
                    radio.reinit()
                self._radio_on = True
                self._tx_active = False
                self._fail_streak = 0
                self._emit_log(
                    '[RF] %s %.0fMHz / %ddBm / SF11 / BW125' % (
                        'reinit' if action == 'reinit' else 'wake',
                        radio.freq_hz / 1e6, radio.tx_power), '#80DEEA')
                return True
            if action == 'set_power':
                radio.tx_power = int(payload)
                if self._radio_on:
                    radio.set_tx_power(radio.tx_power)
                self.tx_power = radio.tx_power
                return True
        except Exception as exc:
            self._emit_log('[RF] %s 失败: %s' % (action, exc), '#FF8A80')
            return False
        return True

    def _start_radio(self, radio, first=False):
        if first:
            radio.open()
            radio.init()
        else:
            radio.reinit()
        if radio.freq_hz != self.freq_hz:
            radio.freq_hz = self.freq_hz
            radio.set_freq(self.freq_hz)
        radio.tx_power = self.tx_power
        radio.set_tx_power(self.tx_power)
        radio.enter_continuous_rx()
        self._radio_on = True

    def run(self):
        radio = None
        try:
            radio = Pan3029(
                bus=self.bus, device=self.device,
                irq_pin=self.irq_pin, rst_pin=self.rst_pin,
                speed_hz=self.speed_hz, freq_hz=self.freq_hz,
                tx_power=self.tx_power)
            self._radio = radio
            self._emit_log('PAN3029 init ...', '#D8F3DC')
            self._start_radio(radio, first=True)
            self._emit_log(
                'PAN3029 init ok: %.0fMHz SF11 BW125 CR4-8 CRC_OFF TX'
                % (self.freq_hz / 1e6), '#D8F3DC')
            engine = RelayEngine(
                name=self.relay_name, config_str=self.config_str,
                center_str=self.center_str, tx_power=self.tx_power,
                freq_hz=self.freq_hz,
                upload_cb=self._on_upload, log_cb=self._on_engine_log,
                radio_cb=self._radio_callback, persist_cb=self._persist,
                uid=int(time.time() * 1000) & 0xFFFFFFFF)
            self._engine = engine
            now_ms = self._now_ms()
            epoch_ts = now_epoch()
            engine.start(now_ms, epoch_ts)
            self._emit_log(
                'Relay started: name=%s config=%s center=%s power=%ddBm'
                % (engine.device_name, engine.config_str,
                   engine.center_str or '--', engine.tx_power), '#D8F3DC')
            self._emit_state()
            self._last_periodic = now_ms
            while self._running:
                now_ms = self._now_ms()
                epoch_ts = now_epoch()
                if not self._tx_active:
                    while True:
                        try:
                            cmd_text = self._cmd_queue.get_nowait()
                        except queue.Empty:
                            break
                        engine.process_command_text(cmd_text, now_ms, epoch_ts)
                        self._emit_state()
                if ((now_ms - self._last_periodic) & 0xFFFFFFFF) >= 1000:
                    self._last_periodic = now_ms
                    engine.periodic_1s(now_ms, epoch_ts)
                    engine.flush_dirty_power(now_ms)
                    self._emit_state()

                if not self._radio_on or not engine.lora_sw_on:
                    self.msleep(20)
                    continue

                if self._tx_active:
                    if radio.poll_tx_done():
                        self._tx_active = False
                        self._tx_count += 1
                        self._fail_streak = 0
                        engine.on_tx_done(self._tx_info, True, now_ms)
                        self.stats_changed.emit({
                            'rx': self._rx_count, 'tx': self._tx_count})
                        if not engine.relay_active():
                            radio.enter_continuous_rx()
                    elif ((now_ms - self._tx_start_ms) & 0xFFFFFFFF) >= 3000:
                        self._tx_active = False
                        self._fail_streak += 1
                        engine.on_tx_done(self._tx_info, False, now_ms)
                        if self._fail_streak >= 3:
                            self._fail_streak = 0
                            try:
                                self._radio_callback('reinit', {
                                    'freq_hz': engine.freq_hz,
                                    'tx_power': engine.tx_power})
                            except Exception:
                                pass
                        if self._radio_on and not engine.relay_active():
                            radio.enter_continuous_rx()
                    else:
                        self.msleep(2)
                        continue
                    continue

                pkt = radio.poll_once()
                if pkt:
                    self._rx_count += 1
                    payload = pkt.get('payload', b'')
                    rssi = pkt.get('rssi', 0)
                    snr = pkt.get('snr', 0.0)
                    self._last_info = '%s  RSSI %s  SNR %.1f' % (
                        datetime.datetime.now().strftime('%H:%M:%S'),
                        rssi, float(snr))
                    self.stats_changed.emit({
                        'rx': self._rx_count, 'tx': self._tx_count,
                        'last': self._last_info})
                    text, err = decode_wire(payload)
                    if err:
                        self._emit_log('[RX DROP] %s' % err, '#FF8A80')
                        radio.enter_continuous_rx()
                    else:
                        engine.on_rx(text, rssi, snr, now_ms, epoch_ts)
                        self._emit_state()
                    continue

                res = engine.service(now_ms, epoch_ts)
                if res:
                    if res.get('enter_rx'):
                        radio.enter_continuous_rx()
                    elif res.get('tx'):
                        tx_text = res['tx']
                        try:
                            radio.clear_all_irq()
                            radio.start_single_tx(encode_wire(tx_text))
                            self._tx_active = True
                            self._tx_info = res
                            self._tx_start_ms = self._now_ms()
                            self._emit_log('[TX] %s' % tx_text, '#FFD54F')
                        except Exception as exc:
                            self._emit_log('[TX] 启动失败: %s' % exc, '#FF8A80')
                            engine.on_tx_done(res, False, now_ms)
                            if not engine.relay_active():
                                radio.enter_continuous_rx()
                self.msleep(3)
        except Exception as exc:
            detail = traceback.format_exc(limit=4)
            if isinstance(exc, Pan3029Error):
                self.failed.emit(str(exc))
            else:
                self.failed.emit('%s\n%s' % (exc, detail))
        finally:
            if radio is not None:
                try:
                    radio.close()
                except Exception:
                    pass
            self._radio = None
            self._radio_on = False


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
    upload_result = pyqtSignal(dict)

    def __init__(self, api=None, notify=None, parent=None):
        super().__init__(parent)
        self.api = api
        self.notify = notify
        self._receiver = None
        self._count = 0
        self._tx_count = 0
        self._freq_hz = self._load_freq_hz()
        self._relay_name = self._load_setting(LORA_RELAY_NAME_KEY, 'v3-106')
        self._relay_config = self._load_setting(LORA_RELAY_CONFIG_KEY, '30,0M,0M')
        if not config_valid(self._relay_config):
            self._relay_config = '30,0M,0M'
        self._relay_center = self._load_setting(LORA_RELAY_CENTER_KEY, '')
        try:
            power = int(self._load_setting(LORA_RELAY_POWER_KEY, 10))
        except (TypeError, ValueError):
            power = 10
        self._relay_power = power if 1 <= power <= 23 else 10
        self._upload_ok = 0
        self._upload_pending = 0
        self._upload_worker = None
        self._last_state_text = ''
        self._setup_ui()
        self.upload_result.connect(self._on_upload_result)
        self._upload_worker = _UploadWorker(
            self.api, _UPLOAD_QUEUE_PATH, self.upload_result.emit)
        self._upload_pending = self._upload_worker.pending_count()
        self._update_upload_label()
        self._upload_worker.start()

    @staticmethod
    def _load_setting(key, default):
        try:
            val = load_ui_setting(key, default)
        except Exception:
            val = default
        return val if val is not None else default

    @staticmethod
    def _load_freq_hz():
        try:
            saved = int(load_ui_setting(LORA_FREQ_SETTING_KEY, 433000000))
        except (TypeError, ValueError):
            saved = 433000000
        return saved if 405000000 <= saved <= 960000000 else 433000000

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
        title = QLabel('LoRa 中继 - PAN3029')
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
        self.upload_label = QLabel('上报：成功 0')
        self.upload_label.setFont(theme.font(7))
        self.upload_label.setStyleSheet('color: #667085;')
        info.addWidget(self.upload_label)
        params = QLabel('SF11 · BW125 · 双向中继')
        params.setFont(theme.font(7))
        params.setStyleSheet('color: #98A2B3;')
        info.addWidget(params)
        hl.addLayout(info)
        self.relay_label = QLabel('')
        self.relay_label.setFont(theme.font(7))
        self.relay_label.setStyleSheet('color: #475467;')
        hl.addWidget(self.relay_label)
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
        self.start_btn = QPushButton('开始中继')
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

        cmd_card = _Card()
        cmd_l = QHBoxLayout(cmd_card)
        cmd_l.setContentsMargins(10, 6, 10, 6)
        cmd_l.setSpacing(6)
        cmd_lab = QLabel('下发指令 JSON')
        cmd_lab.setFont(theme.font(9))
        cmd_lab.setStyleSheet('color: #475467;')
        cmd_l.addWidget(cmd_lab)
        self.cmd_edit = QLineEdit()
        self.cmd_edit.setFixedHeight(28)
        self.cmd_edit.setFont(theme.font(9))
        self.cmd_edit.setPlaceholderText(
            '例如 {"cmd":"readinfo","value":""} 或 {"cominfo":"..."}')
        self.cmd_edit.setStyleSheet(
            'QLineEdit{border:1px solid #D0D5DD;border-radius:5px;padding:2px 6px;}')
        cmd_l.addWidget(self.cmd_edit, stretch=1)
        self.cmd_btn = QPushButton('下发')
        self.cmd_btn.setFixedHeight(30)
        self.cmd_btn.setMinimumWidth(84)
        self.cmd_btn.setFont(theme.font(10, True))
        self.cmd_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.cmd_btn.setStyleSheet(
            'QPushButton{background:#EAF2FE;color:#1A73E8;border:1px solid #BBD4FB;'
            'border-radius:6px;padding:4px 12px;font-weight:600;}'
            'QPushButton:pressed{background:#D6E6FD;}')
        cmd_l.addWidget(self.cmd_btn)
        root.addWidget(cmd_card)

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
        self.cmd_btn.clicked.connect(self.send_command_input)
        self.cmd_edit.returnPressed.connect(self.send_command_input)

    def _update_freq_btn(self):
        self.freq_btn.setText(f'频点 {self._freq_hz / 1e6:g}MHz')

    def toggle_freq(self):
        new_freq = 915000000 if self._freq_hz == 433000000 else 433000000
        was_running = self._receiver is not None and self._receiver.isRunning()
        self._freq_hz = new_freq
        save_ui_setting(LORA_FREQ_SETTING_KEY, self._freq_hz)
        self._update_freq_btn()
        suffix = '，正在重新启动 ...' if was_running else ''
        self._append(f'[频点] 已切换为 {new_freq / 1e6:g}MHz{suffix}', '#B0BEC5')
        if not was_running:
            return
        old = self._receiver
        self._receiver = None
        old.stop()
        if old.isRunning():
            old.wait(2500)
        for sig in (old.log_line, old.failed, old.upload_item,
                    old.state_changed, old.stats_changed, old.finished):
            try:
                sig.disconnect()
            except (TypeError, RuntimeError):
                pass
        if old.isRunning():
            self._append('[错误] 旧中继线程停止超时，未切换频点', '#FF8A80')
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

    def _update_upload_label(self):
        if self._upload_pending:
            text = f'上报：成功 {self._upload_ok} · 待传 {self._upload_pending}'
            color = '#F0A020'
        else:
            text = f'上报：成功 {self._upload_ok}'
            color = '#07C160' if self._upload_ok else '#667085'
        self.upload_label.setText(text)
        self.upload_label.setStyleSheet(f'color: {color};')

    def _on_upload_result(self, res):
        if res.get('ok'):
            self._upload_ok += 1
        else:
            item = res.get('item') or {}
            err = res.get('error') or '未知错误'
            self._append(f'[上报失败] {item.get("deviceId", "")}: {err}', '#FF8A80')
        self._upload_pending = int(res.get('pending', self._upload_pending))
        self._update_upload_label()

    def _on_upload_item(self, item):
        if self._upload_worker is None or not isinstance(item, dict):
            return
        self._upload_pending = self._upload_worker.enqueue(item)
        self._update_upload_label()

    def _on_state(self, st):
        if not isinstance(st, dict):
            return
        self._relay_name = st.get('name', self._relay_name)
        self._relay_config = st.get('config', self._relay_config)
        self._relay_center = st.get('center', self._relay_center)
        self._relay_power = st.get('tx_power', self._relay_power)
        freq = int(st.get('freq_hz', self._freq_hz))
        if freq != self._freq_hz:
            self._freq_hz = freq
            self._update_freq_btn()
        center = self._relay_center or '--'
        text = '名称 %s · 功率 %d · 配置 %s · 中心 %s · 缓存 %s' % (
            self._relay_name, int(self._relay_power), self._relay_config,
            center, st.get('cache_count', 0))
        if text != self._last_state_text:
            self._last_state_text = text
            self.relay_label.setText(text)

    def _on_stats(self, st):
        if not isinstance(st, dict):
            return
        self._count = int(st.get('rx', self._count))
        self._tx_count = int(st.get('tx', self._tx_count))
        self.count_label.setText(
            f'收到帧数：{self._count} · 发射：{self._tx_count}')
        if st.get('last'):
            self.last_label.setText(st['last'])

    def _on_worker_log(self, text, color='#D8F3DC'):
        now = datetime.datetime.now().strftime('%H:%M:%S')
        self._append(f'[{now}] {text}', color if color else '#D8F3DC')
        if '[LoRa RX]' in text:
            self._set_status(f'中继中 · 已收到 {self._count} 帧', '#07C160')

    def send_command_input(self):
        text = self.cmd_edit.text().strip()
        if not text:
            return
        worker = self._receiver
        if worker is None or not worker.isRunning():
            self._append('[下发] 中继未启动', '#FF8A80')
            return
        worker.enqueue_command(text)
        self._append(f'[下发] {text}', '#80DEEA')

    def start_receive(self):
        if self._receiver is not None and self._receiver.isRunning():
            return
        try:
            irq = int(self.spin_irq.text().strip() or 17)
            rst = int(self.spin_rst.text().strip() or 27)
        except ValueError:
            self._set_status('参数错误：请输入数字', '#EF5350')
            return
        worker = _RelayWorker(
            0, 0, irq, rst, 4500000, self._freq_hz,
            self._relay_name, self._relay_config, self._relay_center,
            self._relay_power, self)
        self._receiver = worker
        worker.log_line.connect(self._on_worker_log)
        worker.failed.connect(self._on_failed)
        worker.upload_item.connect(self._on_upload_item)
        worker.state_changed.connect(self._on_state)
        worker.stats_changed.connect(self._on_stats)
        worker.finished.connect(self._on_finished)
        self.start_btn.setEnabled(False)
        self.stop_btn.setEnabled(True)
        self._set_status('启动中 ...', '#F0A020')
        worker.start()

    def stop_receive(self):
        if self._receiver is not None:
            self._receiver.stop()
        self._set_status('正在停止 ...', '#F0A020')
        self.stop_btn.setEnabled(False)

    def clear_log(self):
        self.log_view.clear()
        self._count = 0
        self._tx_count = 0
        self.count_label.setText('收到帧数：0')
        self.last_label.setText('--')

    def _on_failed(self, msg):
        if self.sender() is not None and self.sender() is not self._receiver:
            return
        self._append(f'[错误] {msg}', '#FF8A80')
        self._set_status('启动失败', '#EF5350')
        if self.notify:
            self.notify(f'LoRa 中继启动失败：{msg}')

    def _on_finished(self):
        if self.sender() is not None and self.sender() is not self._receiver:
            return
        self.start_btn.setEnabled(True)
        self.stop_btn.setEnabled(False)
        if self.status_label.text() == '启动中 ...':
            self._set_status('已停止', '#667085')

    def cleanup(self):
        worker = self._upload_worker
        if worker is not None:
            worker.stop()
            if worker.is_alive():
                worker.join(timeout=1.0)
            self._upload_worker = None
        receiver = self._receiver
        if receiver is None:
            return
        receiver.stop()
        if receiver.isRunning():
            receiver.wait(2500)
        self._receiver = None
