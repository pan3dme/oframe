# -*- coding: utf-8 -*-
"""树莓派 7 寸屏原始触摸输入兜底。

Qt/Wayland 有时只把单指触摸合成鼠标事件，双指捏合完全不送TouchEvent。
这个模块直接从 /dev/input/event* 读 ABS_MT 多点触控，发信号给 GUI 线程。
"""

import glob
import os
import threading

from PyQt6.QtCore import QObject, pyqtSignal

try:
    import evdev
    from evdev import ecodes
except Exception:
    evdev = None
    ecodes = None


class RpiTouchReader(QObject):
    raw_touch = pyqtSignal(str, object)   # phase: begin/update/end, points: [(x,y), ...]

    def __init__(self, parent=None):
        super().__init__(parent)
        self._running = False
        self._thread = None
        self._dev = None
        self.max_x = 1
        self.max_y = 1

    @staticmethod
    def _find_device():
        if evdev is None:
            return None
        for path in glob.glob('/dev/input/event*'):
            try:
                d = evdev.InputDevice(path)
                abs_codes = [code for code, _info
                             in d.capabilities().get(ecodes.EV_ABS, [])]
                if (ecodes.ABS_MT_POSITION_X in abs_codes
                        and ecodes.ABS_MT_POSITION_Y in abs_codes):
                    return d
                d.close()
            except Exception:
                pass
        return None

    def start(self):
        if self._running:
            return False
        self._dev = self._find_device()
        if self._dev is None:
            return False
        try:
            self.max_x = self._dev.absinfo(ecodes.ABS_MT_POSITION_X).max or 1
            self.max_y = self._dev.absinfo(ecodes.ABS_MT_POSITION_Y).max or 1
        except Exception:
            pass
        self._running = True
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        return True

    def stop(self):
        self._running = False

    def _run(self):
        slots = {}
        slot = 0
        prev = []
        try:
            for event in self._dev.read_loop():
                if not self._running:
                    break
                code = event.code
                if code == ecodes.ABS_MT_SLOT:
                    slot = event.value
                    continue
                if code == ecodes.ABS_MT_TRACKING_ID:
                    if event.value == -1:
                        slots.pop(slot, None)
                    else:
                        slots.setdefault(slot, {'x': 0, 'y': 0})
                    continue
                if code == ecodes.ABS_MT_POSITION_X:
                    slots.setdefault(slot, {'x': 0, 'y': 0})['x'] = event.value
                    continue
                if code == ecodes.ABS_MT_POSITION_Y:
                    slots.setdefault(slot, {'x': 0, 'y': 0})['y'] = event.value
                    continue
                if code != ecodes.SYN_REPORT:
                    continue

                pts = [(v['x'], v['y']) for v in slots.values()]
                if prev and not pts:
                    phase = 'end'
                elif pts and not prev:
                    phase = 'begin'
                elif pts:
                    phase = 'update'
                else:
                    continue
                prev = pts
                self.raw_touch.emit(phase, pts)
        except Exception:
            pass
