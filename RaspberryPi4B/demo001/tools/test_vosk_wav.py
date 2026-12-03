"""离线验证 Vosk 中文模型能识别 SAPI 生成的"起飞"音频。"""
import os
import sys
import json
import wave

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from vosk import Model, KaldiRecognizer, SetLogLevel

SetLogLevel(-1)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
model_path = os.path.join(ROOT, 'res', 'voice_models', 'vosk-model-small-cn-0.22')
wav_path = os.path.join(ROOT, 'res', 'voice_test', 'qifei.wav')

model = Model(model_path)

import numpy as np
from scipy.signal import resample_poly

with wave.open(wav_path, 'rb') as wf:
    print('wav:', wf.getnchannels(), 'ch,', wf.getframerate(), 'Hz,', wf.getsampwidth(), 'bytes')
    raw = wf.readframes(wf.getnframes())
    src_rate = wf.getframerate()

samples = np.frombuffer(raw, dtype=np.int16)
# 22050 -> 16000 重采样
audio16 = resample_poly(samples, 16000, src_rate).astype(np.int16).tobytes()
rec = KaldiRecognizer(model, 16000)
final = ''
for i in range(0, len(audio16), 4000):
    if rec.AcceptWaveform(audio16[i:i + 4000]):
        final = json.loads(rec.Result()).get('text', '')
last = json.loads(rec.FinalResult()).get('text', '')
text = (final + ' ' + last).strip()
print('最终识别:', repr(text))
assert text, 'Vosk 没有识别出文字'
print('OK: Vosk 中文识别成功')
