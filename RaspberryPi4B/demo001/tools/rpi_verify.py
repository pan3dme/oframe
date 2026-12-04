# -*- coding: utf-8 -*-
"""在树莓派上验证依赖、模型、麦克风、项目导入。"""
import os
import sys

os.chdir(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))) if False else None
ROOT = '/home/pan/demo001'
os.chdir(ROOT)

mods = ['PyQt6', 'vosk', 'sounddevice', 'numpy', 'pygame', 'OpenGL',
        'glm', 'moderngl', 'collada', 'matplotlib', 'pynput', 'tablestore', 'requests']
for m in mods:
    __import__(m)
print('IMPORTS_OK:', ', '.join(mods))

model_path = os.path.join(ROOT, 'res', 'voice_models', 'vosk-model-small-cn-0.22')
print('VOSK_MODEL_EXISTS:', os.path.isdir(model_path))
from vosk import Model, KaldiRecognizer, SetLogLevel
SetLogLevel(-1)
model = Model(model_path)
print('VOSK_MODEL_LOAD_OK')

import sounddevice as sd
devs = sd.query_devices()
print('AUDIO_DEVICES:', len(devs))
for i, d in enumerate(devs):
    if d.get('max_input_channels', 0) > 0:
        print('  input[%d]: %s' % (i, d.get('name')))

# 项目模块导入（不含 GL 初始化）
sys.path.insert(0, ROOT)
from crowui.wake_detector import WakeWordDetector
print('WAKE_DETECTOR_BACKENDS:', list(WakeWordDetector.BACKEND_LABELS))
print('ALL_OK')
