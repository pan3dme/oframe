# -*- coding: utf-8 -*-
"""AI 语音对话页签：类 Siri / 豆包的中文语音聊天。

流程（全在后台 daemon 线程，信号 QueuedConnection 回主线程刷 UI）：
    USB 麦克风(sounddevice) -> Vosk 离线中文 ASR -> 国内大模型(OpenAI 兼容)
    -> Edge TTS 合成 -> 耳机(aplay)播报

依赖均为项目已有：sounddevice / vosk / numpy / requests；Edge TTS 可选，
未安装或未配 API Key 时优雅降级（演示回复 + 仅文本），保证测试流程可跑通。
"""

import json
import os
import re
import subprocess
import tempfile
import threading
import time
import wave
from collections import deque
from datetime import datetime

import numpy as np
import sounddevice as sd
from PyQt6.QtCore import Qt, QObject, pyqtSignal
from PyQt6.QtGui import QColor, QPainter, QPen
from PyQt6.QtWidgets import (
    QComboBox, QFrame, QHBoxLayout, QLabel, QLineEdit, QPlainTextEdit,
    QPushButton, QScrollArea, QVBoxLayout, QWidget, QSizePolicy
)

from crowui import theme

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_CACHE_DIR = os.path.join(_ROOT, 'res', 'local_cache')
CONFIG_PATH = os.path.join(_CACHE_DIR, 'ai_chat_config.json')
LOG_PATH = os.path.join(_CACHE_DIR, 'ai_chat.log')
VOSK_MODEL = os.path.join(_ROOT, 'res', 'voice_models', 'vosk-model-small-cn-0.22')
SAMPLE_RATE = 16000

# 国内 OpenAI 兼容大模型；默认智谱 GLM-4-Flash（免费）。
# 设备数据查询先走本地精确引擎（免 Key），开放问答走大模型。
PROVIDERS = {
    'glm': ('智谱 GLM-4-Flash（免费）', 'https://open.bigmodel.cn/api/paas/v4/chat/completions', 'glm-4-flash'),
    'qwen': ('通义千问', 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', 'qwen-plus'),
    'deepseek': ('DeepSeek', 'https://api.deepseek.com/chat/completions', 'deepseek-chat'),
    'doubao': ('豆包·方舟', 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', 'ep-20250101000000-xxxxx'),
    'local': ('仅本地数据查询（免 Key）', '', ''),
}
DEFAULT_CONFIG = {
    'provider': 'glm',
    'api_key': '',
    'model': '',
    'tts': True,
    'voice': 'zh-CN-XiaoxiaoNeural',
    'input_device': '',
    'output_device': '',
}


def _log(msg):
    try:
        os.makedirs(_CACHE_DIR, exist_ok=True)
        with open(LOG_PATH, 'a', encoding='utf-8') as f:
            f.write('[%s] %s\n' % (datetime.now().strftime('%Y-%m-%d %H:%M:%S'), msg))
    except Exception:
        pass


def _load_config():
    cfg = dict(DEFAULT_CONFIG)
    try:
        with open(CONFIG_PATH, encoding='utf-8') as f:
            data = json.load(f)
        if isinstance(data, dict):
            cfg.update({k: data[k] for k in DEFAULT_CONFIG if k in data})
    except Exception:
        pass
    return cfg


def _save_config(cfg):
    try:
        os.makedirs(_CACHE_DIR, exist_ok=True)
        with open(CONFIG_PATH, 'w', encoding='utf-8') as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
    except Exception as exc:
        _log('保存配置失败: %s' % exc)


def _device_list(kind):
    """返回 [(index, name)]，kind='in' 录音 / 'out' 播放。"""
    try:
        devs = sd.query_devices()
    except Exception:
        return []
    out = []
    key = 'max_input_channels' if kind == 'in' else 'max_output_channels'
    for i, d in enumerate(devs):
        if d.get(key, 0) > 0:
            out.append((i, d.get('name', 'dev%d' % i)))
    return out


def _alsa_in_device(cfg):
    """把配置的录音设备映射到 arecord -D 参数；默认 USB 麦克风。"""
    try:
        devs = sd.query_devices()
        idx = cfg.get('input_device')
        chosen = ''
        if idx != '' and idx is not None:
            idx = int(idx)
            if 0 <= idx < len(devs):
                chosen = devs[idx].get('name', '')
        if not chosen:
            for d in devs:
                nm = d.get('name', '')
                if 'USB' in nm or 'Microphone' in nm or 'Mic' in nm:
                    chosen = nm
                    break
        m = re.search(r'hw:(\d+),(\d+)', chosen)
        if m:
            return 'plughw:%s,%s' % (m.group(1), m.group(2))
    except Exception:
        pass
    return 'plughw:3,0'


def _alsa_play_device(cfg):
    """把配置的播放设备映射到 aplay -D 参数；默认走 3.5mm 耳机口。

    注意 sounddevice 的索引与 ALSA card 号不一致（如 sd 索引 1 = hw:2,0），
    必须从设备名里的 hw:<card>,<dev> 解析出真实 card 号。
    """
    try:
        devs = sd.query_devices()
        idx = cfg.get('output_device')
        chosen = ''
        if idx != '' and idx is not None:
            idx = int(idx)
            if 0 <= idx < len(devs):
                chosen = devs[idx].get('name', '')
        if not chosen:
            for d in devs:
                nm = d.get('name', '')
                if 'Headphones' in nm and 'bcm2835' in nm:
                    chosen = nm
                    break
        m = re.search(r'hw:(\d+),(\d+)', chosen)
        if m:
            return 'plughw:%s,%s' % (m.group(1), m.group(2))
    except Exception:
        pass
    return 'plughw:2,0'


class _Waveform(QWidget):
    def __init__(self, parent=None, bars=32):
        super().__init__(parent)
        self._levels = deque([0.0] * bars, maxlen=bars)
        self.setMinimumHeight(34)
        self.setMaximumHeight(34)
        self.setStyleSheet('background:#0F172A; border-radius:6px;')

    def push(self, level):
        self._levels.append(max(0.0, min(1.0, float(level))))
        self.update()

    def clear(self):
        self._levels = deque([0.0] * self._levels.maxlen, maxlen=self._levels.maxlen)
        self.update()

    def paintEvent(self, event):
        p = QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        w, h = self.width(), self.height()
        p.fillRect(self.rect(), QColor('#0F172A'))
        p.setPen(QPen(QColor('#1E293B'), 1))
        p.drawLine(0, h // 2, w, h // 2)
        n = len(self._levels)
        bw = w / n
        for i, lv in enumerate(self._levels):
            bh = max(1, int(min(1.0, lv * 6.0) * (h - 6)))
            x = int(i * bw)
            y = (h - bh) // 2
            p.fillRect(x, y, max(1, int(bw) - 1), bh,
                       QColor('#07C160') if lv < 0.6 else QColor('#F0A020'))
        p.end()


class _Bubble(QFrame):
    """对话气泡：who='user' 靠右绿色，who='ai' 靠左白色。"""

    def __init__(self, who, text, parent=None):
        super().__init__(parent)
        is_user = who == 'user'
        bg = '#95EC69' if is_user else '#FFFFFF'
        border = '#7FD455' if is_user else theme.CARD_BORDER
        self.setStyleSheet(
            'QFrame{background:%s;border:1px solid %s;border-radius:10px;}' % (bg, border))
        lay = QVBoxLayout(self)
        lay.setContentsMargins(10, 6, 10, 6)
        lay.setSpacing(2)
        head = QLabel('我' if is_user else 'AI 助手')
        head.setFont(theme.font(8, True))
        head.setStyleSheet('color:%s;border:none;' % ('#1B5E20' if is_user else theme.PRIMARY))
        lay.addWidget(head)
        body = QLabel(text)
        body.setFont(theme.font(10))
        body.setStyleSheet('color:%s;border:none;' % theme.TEXT_MAIN)
        body.setWordWrap(True)
        body.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        body.setSizePolicy(QSizePolicy.Policy.Preferred, QSizePolicy.Policy.Maximum)
        lay.addWidget(body)
        self.setSizePolicy(QSizePolicy.Policy.Maximum, QSizePolicy.Policy.Maximum)


class _ChatEngine(QObject):
    """后台引擎：录音识别 + 大模型请求 + TTS 播报。"""

    level = pyqtSignal(float)
    status = pyqtSignal(str)
    heard = pyqtSignal(str)       # 识别到的用户语音
    reply = pyqtSignal(str)       # AI 回复
    busy = pyqtSignal(bool)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.cfg = _load_config()
        self._stop = threading.Event()
        self._thread = None
        self._history = []
        for sig in (self.level, self.status, self.heard, self.reply, self.busy):
            sig.connect(self._noop, Qt.ConnectionType.QueuedConnection)

    def _noop(self, *args):
        pass

    @property
    def running(self):
        return self._thread is not None and self._thread.is_alive()

    def set_config(self, cfg):
        self.cfg = dict(cfg)
        _save_config(cfg)

    def stop(self):
        self._stop.set()
        t, self._thread = self._thread, None
        if t is not None and t.is_alive() and t is not threading.current_thread():
            t.join(timeout=2.0)

    def ask(self, text):
        """发一轮文本对话（语音识别后也走这里）。"""
        if self.running:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._chat_loop, args=(text,), daemon=True,
                                        name='ai-chat')
        self._thread.start()

    def listen(self):
        """从 USB 麦克风录一句话并识别，识别成功自动进入对话。"""
        if self.running:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._listen_loop, daemon=True,
                                        name='ai-listen')
        self._thread.start()

    @staticmethod
    def _resample_to_16k(raw, src_sr):
        """把 int16 PCM 从 src_sr 线性重采样到 Vosk 要求的 16kHz。"""
        if src_sr == SAMPLE_RATE:
            return raw
        arr = np.frombuffer(raw, dtype=np.int16)
        if arr.size == 0:
            return b''
        n = max(1, int(round(arr.size * SAMPLE_RATE / float(src_sr))))
        src_x = np.linspace(0.0, arr.size - 1.0, n)
        out = np.interp(src_x, np.arange(arr.size), arr.astype(np.float32))
        return np.clip(np.rint(out), -32768, 32767).astype(np.int16).tobytes()

    # ---------- ASR ----------
    def _listen_loop(self):
        self.busy.emit(True)
        proc = None
        try:
            if not os.path.isdir(VOSK_MODEL):
                self.status.emit('缺少 Vosk 中文模型，请用文本框输入对话')
                _log('Vosk 模型不存在: %s' % VOSK_MODEL)
                return
            from vosk import Model, KaldiRecognizer
            model = Model(VOSK_MODEL)
            rec = KaldiRecognizer(model, SAMPLE_RATE)
            # 用 arecord -D plughw 录音：ALSA plughw 自动重采样到 16kHz，
            # 绕开 PortAudio 在 Qt 进程里出现的 Invalid sample rate 问题。
            in_dev = _alsa_in_device(self.cfg)
            proc = subprocess.Popen(
                ['arecord', '-q', '-D', in_dev, '-f', 'S16_LE',
                 '-r', str(SAMPLE_RATE), '-c', '1'],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            self.status.emit('正在听… 说完自动回复')
            _log('开始录音 device=%s pid=%s' % (in_dev, proc.pid))

            # 说完自动识别，无需手动点停止：
            #   - 已识别出文字时，尾部静音 1.2s 收尾（攒完整句，不被中途停顿切碎）
            #   - 一个词都没识别到时，静音 3s 自动收尾（不干等到超时）
            #   - 最长 15s 兜底
            started = time.monotonic()
            deadline = started + 15
            parts = []
            last_voice = started
            while not self._stop.is_set() and time.monotonic() < deadline:
                raw = proc.stdout.read(1600)
                if not raw:
                    break
                arr = np.frombuffer(raw, dtype=np.int16)
                peak = float(np.max(np.abs(arr))) / 32768.0
                self.level.emit(peak)
                now = time.monotonic()
                if peak > 0.015:
                    last_voice = now
                if rec.AcceptWaveform(raw):
                    txt = (json.loads(rec.Result() or '{}').get('text') or '').strip()
                    if txt:
                        parts.append(txt)
                        last_voice = now
                silent = now - last_voice
                if parts and silent > 1.2:
                    break
                if not parts and silent > 3.0 and (now - started) > 2.5:
                    break
            tail = (json.loads(rec.FinalResult() or '{}').get('text') or '').strip()
            if tail:
                parts.append(tail)
            final_text = ''.join(parts).replace(' ', '')
            _log('识别结果: %s (segments=%d)' % (final_text, len(parts)))
            self.status.emit('识别完成')
            if final_text:
                self.heard.emit(final_text)
                self._chat_loop(final_text)
            else:
                self.status.emit('没听清，请再说一次或改用文本框')
        except Exception as exc:
            _log('录音/识别异常: %s' % exc)
            self.status.emit('麦克风异常: %s' % exc)
        finally:
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except Exception:
                    proc.kill()
            self.level.emit(0.0)
            self.busy.emit(False)

    # ---------- LLM + 本地数据查询 ----------
    def _chat_loop(self, text):
        self.busy.emit(True)
        try:
            from crowui import ai_data
            snap = ai_data.snapshot()
            ctx = ai_data.build_context(snap)
            local = ai_data.answer_local(text, snap)
            self._history.append({'role': 'user', 'content': text})
            self._history = self._history[-12:]
            if local:
                answer = local
                _log('本地数据查询命中')
            else:
                answer = self._ask_llm(text, ctx, snap)
            if not answer:
                answer = '抱歉，我这边暂时没连上，请稍后再试。'
            self._history.append({'role': 'assistant', 'content': answer})
            self.reply.emit(answer)
            _log('Q: %s | A: %s' % (text, answer[:160]))
            if self.cfg.get('tts', True):
                self.status.emit('正在播报…')
                self._speak(answer)
            self.status.emit('就绪')
        except Exception as exc:
            _log('对话异常: %s' % exc)
            self.status.emit('对话异常: %s' % exc)
        finally:
            self.busy.emit(False)

    def _ask_llm(self, text, ctx, snap):
        provider = self.cfg.get('provider', 'glm')
        api_key = (self.cfg.get('api_key') or '').strip()
        if provider == 'local' or not api_key:
            return self._demo_reply(text, snap)
        name, url, default_model = PROVIDERS.get(provider, PROVIDERS['glm'])
        model = (self.cfg.get('model') or '').strip() or default_model
        sys_prompt = (
            '你是牛羊 GPS 管理设备上安装的中文语音助手，性格亲和、回答简洁自然、口语化，'
            '一般不超过三句话。你掌握这台设备上的实时数据，回答设备/牛羊/在线离线/电量/信号'
            '问题时必须严格依据下面的数据快照，不要编造设备名、数量或时间。\n' + ctx)
        messages = [{'role': 'system', 'content': sys_prompt}] + self._history
        try:
            import requests
            r = requests.post(
                url,
                headers={'Authorization': 'Bearer ' + api_key, 'Content-Type': 'application/json'},
                json={'model': model, 'messages': messages, 'stream': False, 'max_tokens': 400},
                timeout=20)
            data = r.json()
            choices = data.get('choices') or []
            if choices:
                return (choices[0].get('message', {}).get('content') or '').strip()
            _log('LLM 返回无 choices: %s' % str(data)[:300])
        except Exception as exc:
            _log('LLM 请求失败(%s): %s' % (name, exc))
        return '网络或密钥有问题，本地数据：%s' % self._demo_reply(text, snap)

    @staticmethod
    def _demo_reply(text, snap=None):
        if any(k in text for k in ('你好', '您好', 'hi', '哈喽')):
            base = '你好，我是牛羊设备助手。'
            if snap:
                base += '当前 %d 个定位器在线 %d、离线 %d。' % (
                    snap['locator_total'], snap['locator_online'], snap['locator_offline'])
            return base + '可以问我设备状态、离线数量、电量等。'
        if any(k in text for k in ('时间', '几点')):
            return '现在是 %s。' % datetime.now().strftime('%H点%M分')
        if snap:
            return ('本地数据：定位器共 %d 个，在线 %d，离线 %d；中继 %d 个。'
                    '在设置里填入智谱 GLM-4-Flash 免费 API Key 后，可回答更灵活的问题。') % (
                snap['locator_total'], snap['locator_online'],
                snap['locator_offline'], snap['relay_total'])
        return '我听到你说：「%s」。' % text

    # ---------- TTS ----------
    def _speak(self, text):
        clean = re.sub(r'\s+', ' ', text).strip()
        if not clean:
            return
        try:
            import asyncio
            import edge_tts
            voice = self.cfg.get('voice') or 'zh-CN-XiaoxiaoNeural'
            with tempfile.NamedTemporaryFile(suffix='.mp3', delete=False) as tmp:
                mp3 = tmp.name
            try:
                asyncio.run(edge_tts.Communicate(clean[:400], voice).save(mp3))
                wav_path = mp3[:-4] + '.wav'
                subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', mp3,
                                '-ar', '16000', '-ac', '1', wav_path],
                               check=True, timeout=30)
                device = _alsa_play_device(self.cfg)
                subprocess.run(['aplay', '-D', device, wav_path],
                               check=True, timeout=60)
                _log('TTS 播报完成 device=%s' % device)
                try:
                    os.unlink(wav_path)
                except OSError:
                    pass
            finally:
                try:
                    os.unlink(mp3)
                except OSError:
                    pass
        except ImportError:
            self.status.emit('未装 edge-tts，仅显示文字（pip install edge-tts）')
            _log('edge-tts 未安装')
        except Exception as exc:
            _log('TTS 失败: %s' % exc)
            self.status.emit('语音播报失败，仅显示文字')


class AiChatPage(QWidget):
    """AI 对话页签：气泡对话 + 麦克风按钮 + 文本输入 + 设置折叠区。"""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.cfg = _load_config()
        self.engine = _ChatEngine(self)
        self._setup_ui()
        self.engine.level.connect(self._wave.push, Qt.ConnectionType.QueuedConnection)
        self.engine.status.connect(self._on_status, Qt.ConnectionType.QueuedConnection)
        self.engine.heard.connect(self._on_heard, Qt.ConnectionType.QueuedConnection)
        self.engine.reply.connect(self._on_reply, Qt.ConnectionType.QueuedConnection)
        self.engine.busy.connect(self._on_busy, Qt.ConnectionType.QueuedConnection)
        _log('AiChatPage 初始化完成')

    def _setup_ui(self):
        root = QVBoxLayout(self)
        root.setContentsMargins(10, 8, 10, 8)
        root.setSpacing(6)

        head = QFrame()
        head.setStyleSheet('#head{background:#fff;border:1px solid %s;border-radius:8px;}' % theme.CARD_BORDER)
        head.setObjectName('head')
        hl = QVBoxLayout(head)
        hl.setContentsMargins(10, 6, 10, 6)
        hl.setSpacing(4)
        top = QHBoxLayout()
        title = QLabel('AI 助手 · 牛羊设备查询')
        title.setFont(theme.font(13, True))
        title.setStyleSheet('color:%s;' % theme.PRIMARY)
        top.addWidget(title)
        top.addStretch(1)
        self.status_label = QLabel('就绪')
        self.status_label.setFont(theme.font(9))
        self.status_label.setStyleSheet('color:%s;' % theme.TEXT_SECONDARY)
        top.addWidget(self.status_label)
        self.settings_btn = QPushButton('设置')
        self.settings_btn.setFont(theme.font(9, True))
        self.settings_btn.setFixedHeight(26)
        self.settings_btn.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        self.settings_btn.clicked.connect(self._toggle_settings)
        top.addWidget(self.settings_btn)
        hl.addLayout(top)
        root.addWidget(head)

        # 折叠设置区
        self.settings_box = QFrame()
        self.settings_box.setStyleSheet('QFrame{background:#F8FAFC;border:1px solid %s;border-radius:8px;}' % theme.CARD_BORDER)
        self.settings_box.hide()
        sl = QVBoxLayout(self.settings_box)
        sl.setContentsMargins(10, 6, 10, 6)
        sl.setSpacing(4)
        r1 = QHBoxLayout()
        self.provider_combo = QComboBox()
        self.provider_combo.setFont(theme.font(9))
        for key, (label, _u, _m) in PROVIDERS.items():
            self.provider_combo.addItem(label, key)
        idx = self.provider_combo.findData(self.cfg.get('provider', 'glm'))
        self.provider_combo.setCurrentIndex(max(0, idx))
        self.provider_combo.currentIndexChanged.connect(self._on_provider_changed)
        r1.addWidget(QLabel('模型：'))
        r1.addWidget(self.provider_combo, 1)
        self.key_edit = QLineEdit(self.cfg.get('api_key', ''))
        self.key_edit.setPlaceholderText('GLM-4-Flash 免费 Key（留空=仅本地查询）')
        self.key_edit.setEchoMode(QLineEdit.EchoMode.Password)
        self.key_edit.setFont(theme.font(9))
        self.key_edit.setFixedWidth(180)
        r1.addWidget(self.key_edit)
        self.model_edit = QLineEdit(self.cfg.get('model', ''))
        self.model_edit.setPlaceholderText('模型名(可选)')
        self.model_edit.setFont(theme.font(9))
        self.model_edit.setFixedWidth(140)
        r1.addWidget(self.model_edit)
        sl.addLayout(r1)
        r2 = QHBoxLayout()
        self.in_combo = QComboBox()
        self.in_combo.setFont(theme.font(8))
        self.in_combo.addItem('默认麦克风', '')
        for i, name in _device_list('in'):
            self.in_combo.addItem('%d:%s' % (i, name[:28]), i)
        self._select_combo(self.in_combo, self.cfg.get('input_device', ''))
        self.out_combo = QComboBox()
        self.out_combo.setFont(theme.font(8))
        self.out_combo.addItem('默认(耳机)', '')
        for i, name in _device_list('out'):
            self.out_combo.addItem('%d:%s' % (i, name[:28]), i)
        self._select_combo(self.out_combo, self.cfg.get('output_device', ''))
        r2.addWidget(QLabel('录音：'))
        r2.addWidget(self.in_combo, 1)
        r2.addWidget(QLabel('播放：'))
        r2.addWidget(self.out_combo, 1)
        self.tts_btn = QPushButton('播报：开' if self.cfg.get('tts', True) else '播报：关')
        self.tts_btn.setFont(theme.font(9))
        self.tts_btn.setFixedWidth(80)
        self.tts_btn.clicked.connect(self._toggle_tts)
        r2.addWidget(self.tts_btn)
        save_btn = QPushButton('保存')
        save_btn.setFont(theme.font(9, True))
        save_btn.setFixedWidth(56)
        save_btn.setStyleSheet(theme.COMPACT_GREEN_BUTTON_QSS)
        save_btn.clicked.connect(self._save_settings)
        r2.addWidget(save_btn)
        sl.addLayout(r2)
        hint = QLabel('免费 Key 到 open.bigmodel.cn 注册领取（GLM-4-Flash 永久免费）；'
                      '不填也能查离线数/设备状态/电量。')
        hint.setFont(theme.font(8))
        hint.setStyleSheet('color:%s;' % theme.TEXT_SECONDARY)
        hint.setWordWrap(True)
        sl.addWidget(hint)
        root.addWidget(self.settings_box)

        # 对话气泡滚动区
        self.scroll = QScrollArea()
        self.scroll.setWidgetResizable(True)
        self.scroll.setStyleSheet('QScrollArea{border:none;background:#F0F2F5;}')
        self.chat_container = QWidget()
        self.chat_container.setStyleSheet('background:#F0F2F5;')
        self.chat_lay = QVBoxLayout(self.chat_container)
        self.chat_lay.setContentsMargins(6, 6, 6, 6)
        self.chat_lay.setSpacing(8)
        self.chat_lay.addStretch(1)
        self.scroll.setWidget(self.chat_container)
        root.addWidget(self.scroll, stretch=1)

        # 底部：波形 + 麦克风大按钮 + 文本输入
        wave_row = QHBoxLayout()
        self._wave = _Waveform()
        wave_row.addWidget(self._wave, stretch=1)
        self.mic_btn = QPushButton('点击说话')
        self.mic_btn.setFont(theme.font(11, True))
        self.mic_btn.setMinimumHeight(42)
        self.mic_btn.setMinimumWidth(168)
        self.mic_btn.setStyleSheet(theme.PRIMARY_BUTTON_QSS)
        self.mic_btn.clicked.connect(self._on_mic)
        wave_row.addWidget(self.mic_btn)
        root.addLayout(wave_row)

        input_row = QHBoxLayout()
        self.input_edit = QLineEdit()
        self.input_edit.setPlaceholderText('也可以直接打字聊天，回车发送…')
        self.input_edit.setFont(theme.font(10))
        self.input_edit.setFixedHeight(34)
        self.input_edit.returnPressed.connect(self._on_send)
        input_row.addWidget(self.input_edit, 1)
        self.send_btn = QPushButton('发送')
        self.send_btn.setFont(theme.font(10, True))
        self.send_btn.setFixedSize(66, 34)
        self.send_btn.setStyleSheet(theme.COMPACT_GREEN_BUTTON_QSS)
        self.send_btn.clicked.connect(self._on_send)
        input_row.addWidget(self.send_btn)
        self.clear_btn = QPushButton('清空')
        self.clear_btn.setFont(theme.font(10))
        self.clear_btn.setFixedSize(56, 34)
        self.clear_btn.setStyleSheet(theme.COMPACT_GRAY_BUTTON_QSS)
        self.clear_btn.clicked.connect(self._on_clear)
        input_row.addWidget(self.clear_btn)
        root.addLayout(input_row)

        self._append('ai', '你好，我是牛羊设备 AI 助手。可以问我「有多少设备离线」「某台定位器状态」「电量」等，点「点击说话」或打字都行。')

    @staticmethod
    def _select_combo(combo, value):
        for i in range(combo.count()):
            if combo.itemData(i) == value:
                combo.setCurrentIndex(i)
                return

    def _toggle_settings(self):
        self.settings_box.setVisible(not self.settings_box.isVisible())

    def _on_provider_changed(self):
        p = self.provider_combo.currentData()
        self.key_edit.setEnabled(p != 'local')
        self.model_edit.setEnabled(p != 'local')
        if p in PROVIDERS:
            self.model_edit.setPlaceholderText('默认: ' + (PROVIDERS[p][2] or '—'))

    def _toggle_tts(self):
        self.cfg['tts'] = not self.cfg.get('tts', True)
        self.tts_btn.setText('播报：开' if self.cfg['tts'] else '播报：关')
        self.engine.set_config(self.cfg)

    def _save_settings(self):
        self.cfg = {
            'provider': self.provider_combo.currentData(),
            'api_key': self.key_edit.text().strip(),
            'model': self.model_edit.text().strip(),
            'tts': self.cfg.get('tts', True),
            'voice': self.cfg.get('voice', 'zh-CN-XiaoxiaoNeural'),
            'input_device': self.in_combo.currentData(),
            'output_device': self.out_combo.currentData(),
        }
        self.engine.set_config(self.cfg)
        self._on_status('设置已保存')

    def _on_mic(self):
        if self.engine.running:
            self.engine.stop()
            self.mic_btn.setText('点击说话')
            self.mic_btn.setStyleSheet(theme.PRIMARY_BUTTON_QSS)
            return
        self.engine.listen()

    def _on_send(self):
        text = self.input_edit.text().strip()
        if not text or self.engine.running:
            return
        self.input_edit.clear()
        self._append('user', text)
        self.engine.ask(text)

    def _on_clear(self):
        while self.chat_lay.count() > 1:
            item = self.chat_lay.takeAt(0)
            if item.widget():
                item.widget().deleteLater()
        self.engine._history = []

    def _on_status(self, text):
        self.status_label.setText(text)

    def _on_busy(self, busy):
        if busy:
            self.mic_btn.setText('正在听… 说完自动回复')
            self.mic_btn.setStyleSheet(theme.GRAY_BUTTON_QSS)
        else:
            self.mic_btn.setText('点击说话')
            self.mic_btn.setStyleSheet(theme.PRIMARY_BUTTON_QSS)

    def _on_heard(self, text):
        self._append('user', text)

    def _on_reply(self, text):
        self._append('ai', text)

    def _append(self, who, text):
        bubble = _Bubble(who, text, self.chat_container)
        self.chat_lay.insertWidget(self.chat_lay.count() - 1, bubble,
                                   alignment=Qt.AlignmentFlag.AlignRight if who == 'user'
                                   else Qt.AlignmentFlag.AlignLeft)
        self.scroll.verticalScrollBar().setValue(self.scroll.verticalScrollBar().maximum())

    def cleanup(self):
        self.engine.stop()
        try:
            sd.stop()
        except Exception:
            pass
