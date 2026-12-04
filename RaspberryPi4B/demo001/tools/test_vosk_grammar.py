"""验证语法约束后 Vosk 对无人机命令的识别准确率。"""
import os
import sys
import json
import wave

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from vosk import Model, KaldiRecognizer, SetLogLevel
import numpy as np
from scipy.signal import resample_poly

SetLogLevel(-1)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
model = Model(os.path.join(ROOT, 'res', 'voice_models', 'vosk-model-small-cn-0.22'))
test_dir = os.path.join(ROOT, 'res', 'voice_test')

from crowui.wake_detector import WakeWordDetector
WORDS = WakeWordDetector.DRONE_COMMANDS
grammar = json.dumps([' '.join(w) for w in WORDS], ensure_ascii=False)

cmds = ['起飞', '降落', '左转', '右转', '前进', '后退', '上升', '下降', '悬停', '返航']


def load16(path):
    with wave.open(path, 'rb') as wf:
        raw = wf.readframes(wf.getnframes())
        rate = wf.getframerate()
    s = np.frombuffer(raw, dtype=np.int16)
    if rate != 16000:
        s = resample_poly(s, 16000, rate).astype(np.int16)
    return s.tobytes()


ok = 0
for cmd in cmds:
    rec = KaldiRecognizer(model, 16000, grammar)
    audio = load16(os.path.join(test_dir, cmd + '.wav'))
    final = ''
    for i in range(0, len(audio), 4000):
        if rec.AcceptWaveform(audio[i:i + 4000]):
            final = json.loads(rec.Result()).get('text', '')
    last = json.loads(rec.FinalResult()).get('text', '')
    text = (final + ' ' + last).replace(' ', '').strip()
    hit = '✓' if text == cmd else '✗'
    if text == cmd:
        ok += 1
    print(f'{hit} 说「{cmd}」→ 识别「{text}」')

print(f'\n准确率: {ok}/{len(cmds)}')
assert ok >= 8, '语法约束后准确率不足 80%'
print('OK: Vosk 语法约束识别准确')
