# -*- coding: utf-8 -*-
"""语音识别后端：Vosk（中文命令）/ OpenWakeWord / Porcupine / 模拟。

线程模型：检测循环跑在 daemon 线程，结果通过 QObject 信号（显式 QueuedConnection）
派发回主线程，UI 操作永远在主线程执行 —— 与 wx_api._CallbackHub 同款教训，
避免在 worker 线程里碰 QWidget。

依赖是**惰性导入**的：没装 openwakeword / pvporcupine 时不会导致启动失败，
面板会给出明确提示，并可切到「模拟」模式验证界面。
"""

import os
import struct
import threading
import time

from PyQt6.QtCore import QObject, Qt, pyqtSignal


class WakeWordDetector(QObject):
    """唤醒词检测器（可插拔后端）。

    Signals:
        detected(str, str): (后端名, 检测到的文本)
        status(str):        状态提示（主线程显示）
        error(str):         错误信息
    """

    detected = pyqtSignal(str, str)
    status = pyqtSignal(str)
    error = pyqtSignal(str)
    audio_level = pyqtSignal(float)   # 每帧麦克风峰值 0~1，供波形显示
    confidence = pyqtSignal(str, float)  # (模型名, 最高置信度)，供实时显示
    command = pyqtSignal(str)         # Vosk 识别出的完整中文句子（供无人机控制）

    BACKENDS = ('vosk', 'auto', 'mock', 'openwakeword', 'porcupine')
    BACKEND_LABELS = {
        'vosk': '中文命令识别（Vosk）',
        'auto': '自动（优先 OWW）',
        'mock': '模拟测试',
        'openwakeword': 'OpenWakeWord',
        'porcupine': 'Porcupine',
    }
    # Vosk 中文模型（相对项目根）
    VOSK_MODEL_REL = os.path.join('res', 'voice_models', 'vosk-model-small-cn-0.22')

    # 无人机基础命令词表（语法约束：Vosk 只会从这些词里出结果，大幅提升准确率）
    # 需要增删命令直接改这个列表即可，重启程序生效。
    DRONE_COMMANDS = [
        '起飞', '降落', '悬停', '返航', '停止', '紧急停止',
        '前进', '后退', '左移', '右移', '上升', '下降',
        '左转', '右转', '加速', '减速',
        '前', '后', '左', '右', '向前', '向后', '向左', '向右',
        '走', '停', 'go', 'stop',
        '锁定', '解锁', '跟随', '取消锁定', '镜头锁定', '镜头跟随',
        '一', '二', '三', '四', '五', '六', '七', '八', '九', '十',
        '是', '不是', '确认', '取消',
    ]

    def __init__(self, parent=None, threshold=0.3, keywords=None,
                 access_key=None, sample_rate=16000, frame_size=1280,
                 cooldown=2.0):
        super().__init__(parent)
        self._thread = None
        self._stop = threading.Event()
        self.threshold = threshold
        self.keywords = keywords or ['alexa', 'hey_mycroft']
        self.access_key = access_key or os.getenv('PICOVOICE_ACCESS_KEY') or ''
        self.sample_rate = sample_rate
        self.frame_size = frame_size
        self.cooldown = cooldown
        # 项目根目录（crowui/wake_detector.py 的上一级）
        self._project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        self.vosk_model_path = os.path.join(self._project_root, self.VOSK_MODEL_REL)
        # 跨线程信号连到本对象槽，显式队列连接保证在主线程执行
        self.detected.connect(self._noop, Qt.ConnectionType.QueuedConnection)
        self.status.connect(self._noop, Qt.ConnectionType.QueuedConnection)
        self.error.connect(self._noop, Qt.ConnectionType.QueuedConnection)
        self.audio_level.connect(self._noop, Qt.ConnectionType.QueuedConnection)
        self.confidence.connect(self._noop, Qt.ConnectionType.QueuedConnection)
        self.command.connect(self._noop, Qt.ConnectionType.QueuedConnection)

    def _noop(self, *args):
        pass

    @property
    def running(self):
        return self._thread is not None and self._thread.is_alive()

    def start(self, backend='auto'):
        if self.running:
            return
        if backend not in self.BACKENDS:
            backend = 'auto'
        self._stop.clear()
        self._thread = threading.Thread(target=self._run_wrapper, args=(backend,), daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()
        t, self._thread = self._thread, None
        if t is not None and t.is_alive() and t is not threading.current_thread():
            t.join(timeout=1.5)

    def _emit(self, signal, *args):
        signal.emit(*args)

    def _run_wrapper(self, backend):
        try:
            resolved = self._resolve_backend(backend)
            if resolved == 'mock':
                self._run_mock()
            elif resolved == 'vosk':
                self._run_vosk()
            elif resolved == 'openwakeword':
                self._run_openwakeword()
            else:
                self._run_porcupine()
        except Exception as e:
            self._emit(self.error, f'{type(e).__name__}: {e}')

    def _resolve_backend(self, backend):
        if backend == 'mock':
            self._emit(self.status, '模拟模式：每 3 秒产生一条测试文本')
            return 'mock'

        if backend == 'vosk':
            try:
                import vosk  # noqa: F401
                import sounddevice  # noqa: F401
            except ImportError as e:
                raise RuntimeError(
                    f'Vosk 不可用（{e}）。请安装：pip install vosk sounddevice') from e
            if not os.path.isdir(self.vosk_model_path):
                raise RuntimeError(
                    f'Vosk 中文模型不存在：{self.vosk_model_path}\n'
                    '请下载 vosk-model-small-cn-0.22.zip 解压到 res/voice_models/')
            self._emit(self.status, '后端：Vosk 中文识别（说话后自动出文字…）')
            return 'vosk'

        if backend in ('auto', 'openwakeword'):
            try:
                import openwakeword  # noqa: F401
                import sounddevice    # noqa: F401
                import numpy          # noqa: F401
                self._emit(self.status, '后端：OpenWakeWord（等待唤醒词…）')
                return 'openwakeword'
            except ImportError as e:
                if backend == 'openwakeword':
                    import sys as _sys
                    raise RuntimeError(
                        f'OpenWakeWord 不可用（{e}）。\n'
                        f'当前 Python：{_sys.executable}\n'
                        '项目已备好 .venv，请用 start.bat 启动，'
                        '或把解释器切到 demo001/.venv/Scripts/python.exe') from e

        if backend in ('auto', 'porcupine'):
            try:
                import pvporcupine  # noqa: F401
                import pyaudio      # noqa: F401
                if not self.access_key:
                    raise RuntimeError('Porcupine 需要 Picovoice AccessKey（设置 PICOVOICE_ACCESS_KEY 环境变量）')
                self._emit(self.status, '后端：Porcupine（等待唤醒词…）')
                return 'porcupine'
            except ImportError as e:
                if backend == 'porcupine':
                    raise RuntimeError(
                        f'Porcupine 不可用（{e}）。请安装：pip install pvporcupine pyaudio') from e

        if backend == 'auto':
            self._emit(self.status, '未检测到唤醒词库，自动切换到模拟模式（按钮和文本显示可正常测试）')
            return 'mock'
        return 'mock'

    # ---------- 模拟 ----------
    def _run_mock(self):
        samples = [
            '你好小牛，在吗？',
            '打开设备列表',
            '查看 v3-9 电量',
            '开始定位跟踪',
        ]
        idx = 0
        while not self._stop.is_set():
            if self._stop.wait(3.0):
                break
            self._emit(self.detected, '模拟', samples[idx % len(samples)])
            idx += 1

    # ---------- Vosk 中文语音识别 ----------
    def _run_vosk(self):
        import json
        import numpy as np
        import sounddevice as sd
        from vosk import Model, KaldiRecognizer, SetLogLevel

        SetLogLevel(-1)   # 关掉 Vosk 加载时的 LOG 噪声
        model = Model(self.vosk_model_path)
        # 语法约束：只识别词表里的词。Vosk 中文模型要求字间空格："起 飞" 而非 "起飞"。
        grammar_words = [' '.join(cmd) for cmd in self.DRONE_COMMANDS]
        grammar = json.dumps(grammar_words, ensure_ascii=False)
        recognizer = KaldiRecognizer(model, self.sample_rate, grammar)
        self._emit(self.status, f'Vosk 中文识别（仅识别 {len(grammar_words)} 条命令词）')

        stream = sd.InputStream(samplerate=self.sample_rate, channels=1,
                                dtype='int16', blocksize=self.frame_size)
        stream.start()
        silence_frames = 0
        try:
            while not self._stop.is_set():
                audio, _ = stream.read(self.frame_size)
                samples = np.frombuffer(audio, dtype=np.int16)
                if samples.size:
                    self._emit(self.audio_level, min(1.0, float(np.max(np.abs(samples))) / 32768.0))

                raw = samples.tobytes()
                if recognizer.AcceptWaveform(raw):
                    result = json.loads(recognizer.Result())
                    text = result.get('text', '').replace(' ', '').strip()
                    if text:
                        self._emit(self.detected, 'Vosk中文', text)
                        self._emit(self.command, text)
                    silence_frames = 0
                else:
                    # 静音超时兜底：说完话但没触发终态时，用部分结果出文本
                    partial = json.loads(recognizer.PartialResult()).get('partial', '').replace(' ', '').strip()
                    if partial:
                        silence_frames += 1
                        if silence_frames >= 15:   # 约 1.2 秒无变化，认为一句结束
                            self._emit(self.detected, 'Vosk中文', partial)
                            self._emit(self.command, partial)
                            recognizer.Reset()
                            silence_frames = 0
                    else:
                        silence_frames = 0
        finally:
            stream.stop()
            stream.close()

    # ---------- OpenWakeWord ----------
    def _run_openwakeword(self):
        import numpy as np
        import sounddevice as sd
        from openwakeword.model import Model

        # openwakeword 0.6+ 默认用 tflite 模型且需 tflite_runtime；
        # 统一用 ONNX（PC 与树莓派 64 位都支持 onnxruntime），缺模型时提示下载。
        try:
            model = Model(wakeword_models=self.keywords, inference_framework='onnx')
        except Exception as e1:
            try:
                model = Model(inference_framework='onnx')   # 退回默认内置模型
            except Exception as e2:
                raise RuntimeError(
                    f'OpenWakeWord 模型加载失败（{e1} / {e2}）。'
                    '请先执行：python -c "from openwakeword.utils import download_models; download_models()"') from e2

        last_hit = {}
        stream = sd.InputStream(samplerate=self.sample_rate, channels=1,
                                dtype='int16', blocksize=self.frame_size)
        stream.start()
        try:
            while not self._stop.is_set():
                audio, _ = stream.read(self.frame_size)
                samples = np.frombuffer(audio, dtype=np.int16)
                # 峰值电平 0~1（幅度，供波形显示；说话时会明显跳动）
                if samples.size:
                    self._emit(self.audio_level, min(1.0, float(np.max(np.abs(samples))) / 32768.0))
                prediction = model.predict(samples)
                now = time.monotonic()
                if prediction:
                    top_name = max(prediction, key=prediction.get)
                    self._emit(self.confidence, top_name, float(prediction[top_name]))
                for name, score in prediction.items():
                    if score >= self.threshold and now - last_hit.get(name, 0) >= self.cooldown:
                        last_hit[name] = now
                        self._emit(self.detected, 'OpenWakeWord', f'{name}（置信度 {score:.2f}）')
        finally:
            stream.stop()
            stream.close()

    # ---------- Porcupine ----------
    def _run_porcupine(self):
        import pvporcupine
        import pyaudio

        keywords = self.keywords if self.keywords else ['picovoice']
        try:
            porcupine = pvporcupine.create(access_key=self.access_key, keywords=keywords)
        except Exception:
            porcupine = pvporcupine.create(access_key=self.access_key, keywords=['picovoice'])

        pa = pyaudio.PyAudio()
        stream = pa.open(rate=porcupine.sample_rate, channels=1,
                         format=pyaudio.paInt16, input=True,
                         frames_per_buffer=porcupine.frame_length)
        try:
            while not self._stop.is_set():
                pcm = stream.read(porcupine.frame_length, exception_on_overflow=False)
                samples = struct.unpack_from('h' * porcupine.frame_length, pcm)
                if samples:
                    self._emit(self.audio_level, min(1.0, max(abs(v) for v in samples) / 32768.0))
                idx = porcupine.process(samples)
                if idx >= 0:
                    word = keywords[idx] if idx < len(keywords) else str(idx)
                    self._emit(self.detected, 'Porcupine', word)
        finally:
            stream.stop_stream()
            stream.close()
            pa.terminate()
            porcupine.delete()
