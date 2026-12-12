# -*- coding: utf-8 -*-
"""树莓派 7 寸屏原始触摸输入兜底。

Qt/Wayland 有时只把单指触摸合成鼠标事件，双指捏合完全不送TouchEvent。
这个模块直接从 /dev/input/event* 读 ABS_MT 多点触控，发信号给 GUI 线程。
"""

import glob
import os
import threading
import time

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

    @staticmethod
    def _dbg(msg):
        if os.getenv('PI_RAW_TOUCH_DEBUG') != '1':
            return
        try:
            root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            path = os.path.join(root, 'res', 'local_cache', 'raw_touch.log')
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, 'a', encoding='utf-8') as fh:
                fh.write('%s %s\n' % (time.strftime('%H:%M:%S'), msg))
        except Exception:
            pass

    def _run(self):
        slots = {}
        slot = 0
        prev = []
        single = None
        touch_down = False
        self._dbg('READER_START max=%sx%s' % (self.max_x, self.max_y))
        ticks = 0
        try:
            for event in self._dev.read_loop():
                ticks += 1
                if ticks % 500 == 0:
                    self._dbg('ALIVE ticks=%d' % ticks)
                if not self._running:
                    break
                code = event.code
                # ABS_X=0 与 SYN_REPORT=0 同值，必须按 event.type 区分
                if event.type == ecodes.EV_ABS:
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
                    if code == ecodes.ABS_X:
                        if single is None:
                            single = {'x': 0, 'y': 0}
                        single['x'] = event.value
                        continue
                    if code == ecodes.ABS_Y:
                        if single is None:
                            single = {'x': 0, 'y': 0}
                        single['y'] = event.value
                        continue
                if event.type == ecodes.EV_KEY and code == ecodes.BTN_TOUCH:
                    touch_down = bool(event.value)
                    continue
                if not (event.type == ecodes.EV_SYN and code == ecodes.SYN_REPORT):
                    continue

                pts = [(v['x'], v['y']) for v in slots.values()]
                if not pts and single is not None and touch_down:
                    pts = [(single['x'], single['y'])]
                if prev and not pts:
                    phase = 'end'
                elif pts and not prev:
                    phase = 'begin'
                elif pts:
                    phase = 'update'
                else:
                    continue
                prev = pts
                self._dbg('%s %s' % (phase, pts))
                self.raw_touch.emit(phase, pts)
        except Exception as exc:
            import traceback
            self._dbg('READER_ERROR %s %s' % (exc, traceback.format_exc()))


_shared_reader = None


def shared_touch_reader():
    """进程内共用的触摸读取器；返回 None 表示没有可用触摸屏。"""
    global _shared_reader
    if evdev is None:
        return None
    if _shared_reader is None:
        reader = RpiTouchReader()
        if not reader.start():
            return None
        _shared_reader = reader
    return _shared_reader
