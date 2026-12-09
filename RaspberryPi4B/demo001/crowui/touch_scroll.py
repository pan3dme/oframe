# -*- coding: utf-8 -*-
"""7 寸触摸屏滑动滚动支持。

对 PyQt6 所有 QAbstractScrollArea 子类（QScrollArea / QTableWidget /
QListWidget / QPlainTextEdit / QComboBox 弹出列表等）统一提供：
- 手指按下-拖动滚动（含简单惯性）
- 鼠标拖动滚动（兼容把触摸合成鼠标事件的屏）
- 点击/点按仍然正常：只有位移超过阈值才进入滚动

在 theme.apply_app_style() 里安装为应用级事件过滤器。
"""

import os
import time

from PyQt6.QtCore import QEvent, QObject, Qt, QTimer
from PyQt6.QtWidgets import QAbstractScrollArea, QScrollBar, QWidget


_GESTURE_LOG = None


def _dbg(msg):
    if os.getenv('PAN3D_GESTURE_DEBUG') != '1':
        return
    try:
        global _GESTURE_LOG
        if _GESTURE_LOG is None:
            root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            _GESTURE_LOG = os.path.join(root, 'res', 'local_cache', 'touch_global.log')
        os.makedirs(os.path.dirname(_GESTURE_LOG), exist_ok=True)
        with open(_GESTURE_LOG, 'a', encoding='utf-8') as f:
            f.write(str(msg) + '\n')
    except Exception:
        pass


def touch_pos(ev):
    """取第一个触点的位置；无触点返回 None。"""
    try:
        pts = ev.points()
        if not pts:
            return None
        p = pts[0].position()
        if p is None or p.isNull():
            p = pts[0].scenePosition()
        return p
    except Exception:
        return None


class TouchScrollManager(QObject):
    """应用级触摸/鼠标拖动滚动过滤器。"""

    DRAG_THRESHOLD = 10          # 超过该像素才认定为滑动，避免误吞点击
    INERTIA_DECAY = 0.90         # 惯性衰减
    INERTIA_STOP = 0.01          # 速度低于该值停止

    def __init__(self, app=None):
        super().__init__(app)
        self._states = {}        # id(scroll_area) -> 拖动状态
        self._inertia = {}       # id(scroll_area) -> {'timer': QTimer}

    @staticmethod
    def _pan3d_child(obj):
        if getattr(obj, '_pan3d_gl', False):
            return obj
        if isinstance(obj, QWidget):
            for w in obj.findChildren(QWidget):
                if getattr(w, '_pan3d_gl', False) and w.isVisible():
                    return w
        return None

    # ---------- 过滤入口 ----------
    def eventFilter(self, obj, event):
        try:
            t = event.type()
            if t in (QEvent.Type.TouchBegin, QEvent.Type.TouchUpdate,
                     QEvent.Type.TouchEnd, QEvent.Type.NativeGesture):
                pts = (len(event.points()) if hasattr(event, 'points')
                       else event.pointCount())
                _dbg('GLOBAL type=%s obj=%s pts=%s' %
                     (t, type(obj).__name__, pts))
                gl = self._pan3d_child(obj)
                if gl is not None and gl is not obj:
                    _dbg('FORWARD to pan3d gl')
                    if t == QEvent.Type.NativeGesture:
                        gl.event(event)
                    else:
                        gl.touchEvent(event)
                    return True
            if t == QEvent.Type.Show and isinstance(obj, QWidget):
                obj.setAttribute(Qt.WidgetAttribute.WA_AcceptTouchEvents, True)
            area = self._scroll_area(obj)
            if area is None or isinstance(obj, QScrollBar):
                return False
            self._enable(area)
            if self._skip(area):
                return False
            if t in (QEvent.Type.TouchBegin, QEvent.Type.TouchUpdate,
                     QEvent.Type.TouchEnd):
                return self._on_touch(area, event, t)
            if t in (QEvent.Type.MouseButtonPress, QEvent.Type.MouseMove,
                     QEvent.Type.MouseButtonRelease):
                return self._on_mouse(area, event, t)
        except Exception:
            return False
        return False

    # ---------- 查找滚动区域 ----------
    @staticmethod
    def _scroll_area(obj):
        w = obj
        while w is not None:
            if isinstance(w, QAbstractScrollArea):
                return w
            w = w.parent()
        return None

    @staticmethod
    def _skip(area):
        """这两页自己实现了下拉刷新 + 触摸滚动，避免手势互相抢。"""
        w = area
        while w is not None:
            if type(w).__name__ in ('DeviceListPage', 'RecordsPage'):
                return True
            w = w.parent()
        return False

    @staticmethod
    def _enable(area):
        if getattr(area, '_touch_scroll_enabled', False):
            return
        area._touch_scroll_enabled = True
        area.setAttribute(Qt.WidgetAttribute.WA_AcceptTouchEvents, True)
        vp = area.viewport()
        if vp is not None:
            vp.setAttribute(Qt.WidgetAttribute.WA_AcceptTouchEvents, True)
        for child in area.findChildren(QWidget):
            child.setAttribute(Qt.WidgetAttribute.WA_AcceptTouchEvents, True)

    # ---------- 状态 ----------
    def _begin(self, area, x, y, source):
        self._stop_inertia(area)
        self._states[id(area)] = {
            'source': source,
            'x': x, 'y': y,
            'last_x': x, 'last_y': y,
            'last_t': time.monotonic(),
            'h': area.horizontalScrollBar().value(),
            'v': area.verticalScrollBar().value(),
            'dragging': False,
            'vx': 0.0, 'vy': 0.0,
        }

    def _move(self, area, x, y):
        st = self._states[id(area)]
        now = time.monotonic()
        dt = max(1.0, (now - st['last_t']) * 1000.0)
        dx, dy = x - st['x'], y - st['y']
        if (not st['dragging']) and abs(dx) + abs(dy) < self.DRAG_THRESHOLD:
            return False
        st['dragging'] = True
        ivx = (x - st['last_x']) / dt
        ivy = (y - st['last_y']) / dt
        st['vx'] = st['vx'] * 0.6 + ivx * 0.4
        st['vy'] = st['vy'] * 0.6 + ivy * 0.4
        st['last_x'], st['last_y'], st['last_t'] = x, y, now
        area.horizontalScrollBar().setValue(int(st['h'] - dx))
        area.verticalScrollBar().setValue(int(st['v'] - dy))
        return True

    def _end(self, area, consume):
        st = self._states.pop(id(area), None)
        if st is None:
            return False
        if st['dragging']:
            self._start_inertia(area, st['vx'], st['vy'])
            return True if consume else False
        return False

    # ---------- 触摸 ----------
    def _on_touch(self, area, ev, t):
        key = id(area)
        if t == QEvent.Type.TouchBegin:
            p = touch_pos(ev)
            if p is None:
                return False
            ev.accept()
            self._begin(area, p.x(), p.y(), 'touch')
            return False
        st = self._states.get(key)
        if st is None or st['source'] != 'touch':
            return False
        if t == QEvent.Type.TouchUpdate:
            p = touch_pos(ev)
            if p is None:
                return False
            return self._move(area, p.x(), p.y())
        return self._end(area, consume=True)

    # ---------- 鼠标（触摸被合成为鼠标时） ----------
    def _on_mouse(self, area, ev, t):
        key = id(area)
        if t == QEvent.Type.MouseButtonPress:
            if ev.button() != Qt.MouseButton.LeftButton:
                return False
            p = ev.position()
            self._begin(area, p.x(), p.y(), 'mouse')
            return False
        st = self._states.get(key)
        if st is None or st['source'] != 'mouse':
            return False
        if t == QEvent.Type.MouseMove:
            if not (ev.buttons() & Qt.MouseButton.LeftButton):
                return False
            p = ev.position()
            return self._move(area, p.x(), p.y())
        return self._end(area, consume=True)

    # ---------- 惯性 ----------
    def _stop_inertia(self, area):
        item = self._inertia.pop(id(area), None)
        if item:
            item['timer'].stop()

    def _start_inertia(self, area, vx, vy):
        self._stop_inertia(area)
        if abs(vx) < self.INERTIA_STOP and abs(vy) < self.INERTIA_STOP:
            return
        state = {'vx': vx, 'vy': vy}
        timer = QTimer(self)
        timer.setInterval(16)

        def tick():
            h = area.horizontalScrollBar()
            v = area.verticalScrollBar()
            h.setValue(int(h.value() - state['vx'] * 16))
            v.setValue(int(v.value() - state['vy'] * 16))
            state['vx'] *= self.INERTIA_DECAY
            state['vy'] *= self.INERTIA_DECAY
            if (abs(state['vx']) < self.INERTIA_STOP
                    and abs(state['vy']) < self.INERTIA_STOP):
                timer.stop()
                self._inertia.pop(id(area), None)

        timer.timeout.connect(tick)
        self._inertia[id(area)] = {'timer': timer}
        timer.start()
