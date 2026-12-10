# -*- coding: utf-8 -*-
"""全新区域 3D 地图查看器（树莓派 7 寸屏优先）。

只做一件事：把 farm_height.npy + farm_satellite.jpg 显示成可交互的 3D 地形。
常用操作：
    单指拖动 / 鼠标左键拖动：旋转视角
    双指捏合 / 滚轮：缩放
    双指拖动 / 鼠标右键拖动：平移
    双击 / 右上角“复位”：回到默认视角
"""

import ctypes
import math
import os
import sys
import time
import traceback

import numpy as np
from PIL import Image

from PyQt6.QtCore import Qt, QTimer, QEvent
from PyQt6.QtGui import QGuiApplication
from PyQt6.QtOpenGL import QOpenGLShader, QOpenGLShaderProgram
from PyQt6.QtWidgets import QApplication, QLabel, QPushButton
from PyQt6.QtOpenGLWidgets import QOpenGLWidget

from crowui import theme
from OpenGL.GL import (
    glActiveTexture, glBindBuffer, glBindTexture, glBindVertexArray,
    glBufferData, glClear, glClearColor, glDeleteBuffers, glDeleteTextures,
    glDeleteVertexArrays, glDepthFunc, glDisable, glDrawElements,
    glEnable, glEnableVertexAttribArray, glGenBuffers, glGenTextures,
    glGenVertexArrays, glGenerateMipmap, glGetUniformLocation,
    glPixelStorei, glTexImage2D, glTexParameteri, glUniform1i,
    glUniformMatrix4fv, glUseProgram, glVertexAttribPointer, glViewport,
    GL_ARRAY_BUFFER, GL_CLAMP_TO_EDGE, GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT,
    GL_DEPTH_TEST, GL_ELEMENT_ARRAY_BUFFER, GL_FALSE, GL_FLOAT, GL_LEQUAL, GL_LINEAR,
    GL_LINEAR_MIPMAP_LINEAR, GL_RGBA, GL_STATIC_DRAW, GL_TEXTURE0, GL_TEXTURE_2D,
    GL_TEXTURE_MAG_FILTER, GL_TEXTURE_MIN_FILTER, GL_TEXTURE_WRAP_S,
    GL_TEXTURE_WRAP_T, GL_TRIANGLES, GL_UNPACK_ALIGNMENT,
    GL_UNSIGNED_BYTE, GL_UNSIGNED_INT, GL_TRUE,
)

def _dbg(msg):
    if os.getenv('GEO_VIEWER_DEBUG') != '1':
        return
    try:
        with open('/tmp/geo_viewer_debug.log', 'a', encoding='utf-8') as f:
            f.write(str(msg) + '\n')
    except Exception:
        pass


ROOT = os.path.dirname(os.path.abspath(__file__))
DEM_PATH = os.path.join(ROOT, 'res', 'terrain', 'farm_height.npy')
TEX_PATH = os.path.join(ROOT, 'res', 'terrain', 'farm_satellite.jpg')

WORLD_SIZE = 2900.0
HALF = WORLD_SIZE / 2.0
HEIGHT_SCALE = 0.34
GRID_SEG = 160
DEFAULT_DISTANCE = 2600.0
MIN_DISTANCE = 300.0
MAX_DISTANCE = 8000.0
DEFAULT_YAW = math.radians(35.0)
DEFAULT_PITCH = math.radians(38.0)
CAM_LOOK_LIFT = 20.0

VS = '''#version 120
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec2 aUV;
uniform mat4 uMVP;
varying vec2 vUV;
varying float vLight;
void main() {
    gl_Position = uMVP * vec4(aPos, 1.0);
    vUV = aUV;
    vec3 n = normalize(aNormal);
    vec3 l = normalize(vec3(0.35, 1.0, 0.25));
    vLight = 0.62 + 0.38 * max(dot(n, l), 0.0);
}
'''

FS = '''#version 120
varying vec2 vUV;
varying float vLight;
uniform sampler2D uTex;
uniform int uHasTex;
void main() {
    vec3 c = (uHasTex == 1) ? texture2D(uTex, vUV).rgb : vec3(0.32, 0.30, 0.27);
    gl_FragColor = vec4(c * vLight, 1.0);
}
'''


def _normalize(v):
    v = np.asarray(v, dtype=np.float64)
    n = np.linalg.norm(v)
    if n < 1e-9:
        return np.zeros(3, dtype=np.float64)
    return v / n


def _look_at(eye, target, up=(0.0, 1.0, 0.0)):
    f = _normalize(np.asarray(target, dtype=np.float64) - np.asarray(eye, dtype=np.float64))
    s = _normalize(np.cross(f, np.asarray(up, dtype=np.float64)))
    u = np.cross(s, f)
    eye = np.asarray(eye, dtype=np.float64)
    mat = np.eye(4, dtype=np.float64)
    mat[0, :3] = s
    mat[1, :3] = u
    mat[2, :3] = -f
    mat[0, 3] = -np.dot(s, eye)
    mat[1, 3] = -np.dot(u, eye)
    mat[2, 3] = np.dot(f, eye)
    return mat


def _perspective(fovy_deg, aspect, near, far):
    f = 1.0 / math.tan(math.radians(fovy_deg) / 2.0)
    mat = np.zeros((4, 4), dtype=np.float64)
    mat[0, 0] = f / aspect
    mat[1, 1] = f
    mat[2, 2] = (far + near) / (near - far)
    mat[2, 3] = (2.0 * far * near) / (near - far)
    mat[3, 2] = -1.0
    return mat


class GeoViewer(QOpenGLWidget):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle('区域 3D 地图')
        self.setAttribute(Qt.WidgetAttribute.WA_AcceptTouchEvents, True)
        self.setMouseTracking(True)
        self.setFocusPolicy(Qt.FocusPolicy.StrongFocus)
        self.setMinimumSize(480, 320)

        self.dem = None
        self.dem_hmin = 0.0
        if os.path.exists(DEM_PATH):
            try:
                self.dem = np.load(DEM_PATH).astype(np.float32)
                self.dem_hmin = float(self.dem.min())
            except Exception:
                self.dem = None

        self.yaw = DEFAULT_YAW
        self.pitch = DEFAULT_PITCH
        self.distance = DEFAULT_DISTANCE
        self.target = np.array([0.0, self.ground_y(0.0, 0.0) + CAM_LOOK_LIFT, 0.0])

        self._vao = None
        self._vbo = None
        self._ebo = None
        self._idx_count = 0
        self._tex = 0
        self._has_tex = 0
        self._prog = None
        self._u_mvp = None
        self._u_tex = None
        self._u_has_tex = None

        self._frame_count = 0
        self._fps = 0
        self._fps_timer = QTimer(self)
        self._fps_timer.timeout.connect(self._update_fps)
        self._fps_timer.start(1000)

        self._mouse_last = None
        self._mouse_button = None
        self._touch_last = None
        self._pinch_dist = None
        self._pinch_center = None
        self._last_tap_ts = 0.0
        self._last_tap_pos = None

        self.hud = QLabel(self)
        self.hud.setFont(theme.font(12))
        self.hud.setStyleSheet(
            'background:rgba(30,40,50,190);color:white;padding:6px 10px;'
            'border-radius:6px;font-size:12px;')
        self.hud.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
        self.hud.move(12, 10)

        self.hint = QLabel('单指旋转 · 双指缩放/平移 · 双击复位', self)
        self.hint.setFont(theme.font(11))
        self.hint.setStyleSheet(
            'background:rgba(30,40,50,170);color:#dfe9f5;padding:5px 10px;'
            'border-radius:6px;font-size:11px;')
        self.hint.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
        self.hint.adjustSize()

        self.reset_btn = QPushButton('复位', self)
        self.reset_btn.setFont(theme.font(11, True))
        self.reset_btn.setMinimumSize(64, 38)
        self.reset_btn.setStyleSheet(
            'QPushButton{background:rgba(255,255,255,235);color:#1A73E8;'
            'border:1px solid #1A73E8;border-radius:19px;font-weight:bold;}'
            'QPushButton:pressed{background:#E8F0FE;}')
        self.reset_btn.clicked.connect(self.reset_view)

        self._raw_touch = None
        if sys.platform.startswith('linux'):
            try:
                from crowui.rpi_touch import RpiTouchReader
                self._raw_touch = RpiTouchReader(self)
                self._raw_touch.raw_touch.connect(self._on_raw_touch)
                self._raw_touch.start()
            except Exception:
                pass

    # ---------- 地形 ----------
    def ground_y(self, wx, wz):
        if self.dem is None:
            return 0.0
        h, w = self.dem.shape
        fx = (HALF - wx) / WORLD_SIZE * (w - 1)
        fy = (wz + HALF) / WORLD_SIZE * (h - 1)
        fx = max(0.0, min(float(w - 1), fx))
        fy = max(0.0, min(float(h - 1), fy))
        i, j = int(fx), int(fy)
        i2, j2 = min(i + 1, w - 1), min(j + 1, h - 1)
        ax, ay = fx - i, fy - j
        val = (float(self.dem[j, i]) * (1 - ax) * (1 - ay)
               + float(self.dem[j, i2]) * ax * (1 - ay)
               + float(self.dem[j2, i]) * (1 - ax) * ay
               + float(self.dem[j2, i2]) * ax * ay)
        return (val - self.dem_hmin) * HEIGHT_SCALE

    def _build_mesh(self):
        n = GRID_SEG
        step = WORLD_SIZE / n
        eps = step * 0.5
        verts = []
        for j in range(n + 1):
            wz = -HALF + j * step
            for i in range(n + 1):
                wx = HALF - i * step
                y = self.ground_y(wx, wz)
                dx = self.ground_y(wx + eps, wz) - self.ground_y(wx - eps, wz)
                dz = self.ground_y(wx, wz + eps) - self.ground_y(wx, wz - eps)
                nrm = _normalize((-dx, 2.0 * eps, -dz))
                verts.extend([wx, y, wz, nrm[0], nrm[1], nrm[2],
                              i / float(n), j / float(n)])
        idx = []
        for j in range(n):
            for i in range(n):
                a = j * (n + 1) + i
                b = a + 1
                c = a + n + 1
                d = c + 1
                idx.extend([a, c, b, b, c, d])
        return (np.asarray(verts, dtype=np.float32),
                np.asarray(idx, dtype=np.uint32))

    # ---------- OpenGL ----------
    def initializeGL(self):
        _dbg('INIT start')
        glClearColor(0.055, 0.065, 0.075, 1.0)
        glEnable(GL_DEPTH_TEST)
        glDepthFunc(GL_LEQUAL)
        glPixelStorei(GL_UNPACK_ALIGNMENT, 1)

        self._prog = QOpenGLShaderProgram()
        self._prog.addShaderFromSourceCode(
            QOpenGLShader.ShaderTypeBit.Vertex, VS)
        self._prog.addShaderFromSourceCode(
            QOpenGLShader.ShaderTypeBit.Fragment, FS)
        self._prog.bindAttributeLocation('aPos', 0)
        self._prog.bindAttributeLocation('aNormal', 1)
        self._prog.bindAttributeLocation('aUV', 2)
        linked = self._prog.link()
        _dbg('shader linked=%s prog=%s log=%s' % (
            linked, self._prog.programId(), self._prog.log()))
        self._u_mvp = glGetUniformLocation(self._prog.programId(), 'uMVP')
        self._u_tex = glGetUniformLocation(self._prog.programId(), 'uTex')
        self._u_has_tex = glGetUniformLocation(self._prog.programId(), 'uHasTex')

        verts, idx = self._build_mesh()
        self._vao = glGenVertexArrays(1)
        glBindVertexArray(self._vao)
        self._vbo = glGenBuffers(1)
        glBindBuffer(GL_ARRAY_BUFFER, self._vbo)
        glBufferData(GL_ARRAY_BUFFER, verts.nbytes, verts, GL_STATIC_DRAW)
        self._ebo = glGenBuffers(1)
        glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, self._ebo)
        glBufferData(GL_ELEMENT_ARRAY_BUFFER, idx.nbytes, idx, GL_STATIC_DRAW)
        stride = 8 * 4
        glBindBuffer(GL_ARRAY_BUFFER, self._vbo)
        glVertexAttribPointer(0, 3, GL_FLOAT, GL_FALSE, stride, ctypes.c_void_p(0))
        glVertexAttribPointer(1, 3, GL_FLOAT, GL_FALSE, stride, ctypes.c_void_p(12))
        glVertexAttribPointer(2, 2, GL_FLOAT, GL_FALSE, stride, ctypes.c_void_p(24))
        glEnableVertexAttribArray(0)
        glEnableVertexAttribArray(1)
        glEnableVertexAttribArray(2)
        glBindBuffer(GL_ARRAY_BUFFER, 0)
        glBindVertexArray(0)
        self._idx_count = len(idx)
        _dbg('mesh ready idx=%d' % self._idx_count)

        if os.path.exists(TEX_PATH):
            try:
                img = Image.open(TEX_PATH).convert('RGBA')
                self._tex = glGenTextures(1)
                glBindTexture(GL_TEXTURE_2D, self._tex)
                glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, img.width, img.height,
                             0, GL_RGBA, GL_UNSIGNED_BYTE, img.tobytes())
                glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER,
                                GL_LINEAR_MIPMAP_LINEAR)
                glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR)
                glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE)
                glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE)
                glGenerateMipmap(GL_TEXTURE_2D)
                self._has_tex = 1
            except Exception:
                self._has_tex = 0
        _dbg('texture ready has=%d' % self._has_tex)
        self._update_hud_geometry()
        _dbg('INIT done')

    def resizeGL(self, w, h):
        glViewport(0, 0, w, h)
        self._update_hud_geometry()

    def paintGL(self):
        self._frame_count += 1
        glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT)
        if self._prog is None or self._vao is None:
            return

        cp = math.cos(self.pitch)
        eye = self.target + np.array([
            self.distance * cp * math.sin(self.yaw),
            self.distance * math.sin(self.pitch),
            self.distance * cp * math.cos(self.yaw),
        ])
        view = _look_at(eye, self.target, (0.0, 1.0, 0.0))
        aspect = max(0.001, self.width() / float(max(1, self.height())))
        proj = _perspective(48.0, aspect, 1.0, max(20000.0, self.distance * 4))
        mvp = proj @ view
        if self._frame_count <= 3:
            _dbg('PAINT %d before uniform loc=%s' % (self._frame_count, self._u_mvp))

        _dbg('PAINT useProgram')
        glUseProgram(self._prog.programId())
        _dbg('PAINT uniform matrix')
        mat = np.ascontiguousarray(mvp.T, dtype=np.float32)
        glUniformMatrix4fv(self._u_mvp, 1, GL_FALSE, mat)
        _dbg('PAINT uniform tex')
        glUniform1i(self._u_tex, 0)
        _dbg('PAINT uniform hasTex')
        glUniform1i(self._u_has_tex, self._has_tex)
        _dbg('PAINT activeTexture')
        glActiveTexture(GL_TEXTURE0)
        if self._has_tex:
            _dbg('PAINT bindTexture')
            glBindTexture(GL_TEXTURE_2D, self._tex)
        _dbg('PAINT bindVAO')
        glBindVertexArray(self._vao)
        _dbg('PAINT draw')
        glDrawElements(GL_TRIANGLES, self._idx_count, GL_UNSIGNED_INT, None)
        glBindVertexArray(0)
        if self._frame_count <= 3:
            _dbg('PAINT %d done' % self._frame_count)

    def _update_fps(self):
        self._fps = self._frame_count - getattr(self, '_fps_last', 0)
        self._fps_last = self._frame_count
        self.hud.setText('帧率: %d FPS' % self._fps)
        self.hud.adjustSize()

    def _update_hud_geometry(self):
        try:
            self.hint.move(12, self.height() - 38)
            self.reset_btn.move(self.width() - self.reset_btn.width() - 12, 10)
        except Exception:
            pass

    # ---------- 操作 ----------
    def reset_view(self):
        self.yaw = DEFAULT_YAW
        self.pitch = DEFAULT_PITCH
        self.distance = DEFAULT_DISTANCE
        self.target = np.array([0.0, self.ground_y(0.0, 0.0) + CAM_LOOK_LIFT, 0.0])
        self.update()

    def _orbit(self, dx, dy):
        self.yaw += dx * 0.006
        self.pitch = max(math.radians(5), min(math.radians(82),
                                              self.pitch + dy * 0.004))
        self.update()

    def _zoom(self, factor):
        self.distance = max(MIN_DISTANCE, min(MAX_DISTANCE,
                                              self.distance * factor))
        self.update()

    def _pan(self, dx, dy):
        scale = self.distance * 0.0014
        right = np.array([math.cos(self.yaw), 0.0, -math.sin(self.yaw)])
        fwd = np.array([math.sin(self.yaw), 0.0, math.cos(self.yaw)])
        self.target -= right * (dx * scale)
        self.target += fwd * (dy * scale)
        self.target[1] = max(-200.0, min(1200.0, self.target[1]))
        self.update()

    def mousePressEvent(self, ev):
        self._mouse_last = (ev.position().x(), ev.position().y())
        self._mouse_button = ev.button()
        ev.accept()

    def mouseMoveEvent(self, ev):
        if self._mouse_last is None:
            return
        x, y = ev.position().x(), ev.position().y()
        dx, dy = x - self._mouse_last[0], y - self._mouse_last[1]
        self._mouse_last = (x, y)
        if self._mouse_button == Qt.MouseButton.LeftButton:
            self._orbit(dx, dy)
        else:
            self._pan(dx, dy)
        ev.accept()

    def mouseReleaseEvent(self, ev):
        self._mouse_last = None
        self._mouse_button = None
        ev.accept()

    def mouseDoubleClickEvent(self, ev):
        self.reset_view()
        ev.accept()

    def wheelEvent(self, ev):
        steps = ev.angleDelta().y() / 120.0
        self._zoom(0.9 ** steps)
        ev.accept()

    # ---------- 树莓派原始触摸 ----------
    def _raw_pos(self, p):
        screen = QGuiApplication.primaryScreen().geometry()
        origin = self.mapToGlobal(self.rect().topLeft())
        mx = float(getattr(self._raw_touch, 'max_x', 1) or 1)
        my = float(getattr(self._raw_touch, 'max_y', 1) or 1)
        return (p[0] / mx * screen.width() - origin.x(),
                p[1] / my * screen.height() - origin.y())

    def _on_raw_touch(self, phase, pts):
        mapped = [self._raw_pos(p) for p in pts]
        if phase == 'begin':
            if len(mapped) == 1:
                now = time.monotonic()
                x, y = mapped[0]
                if (self._last_tap_pos is not None
                        and now - self._last_tap_ts < 0.35
                        and math.hypot(x - self._last_tap_pos[0],
                                       y - self._last_tap_pos[1]) < 35):
                    self.reset_view()
                    self._last_tap_pos = None
                else:
                    self._last_tap_ts = now
                    self._last_tap_pos = (x, y)
                self._touch_last = mapped[0]
            elif len(mapped) >= 2:
                self._touch_last = None
                self._pinch_dist = math.hypot(
                    mapped[0][0] - mapped[1][0], mapped[0][1] - mapped[1][1])
                self._pinch_center = (
                    (mapped[0][0] + mapped[1][0]) / 2.0,
                    (mapped[0][1] + mapped[1][1]) / 2.0)
            return

        if phase == 'update':
            if len(mapped) == 1 and self._touch_last is not None:
                dx = max(-60.0, min(60.0, mapped[0][0] - self._touch_last[0]))
                dy = max(-60.0, min(60.0, mapped[0][1] - self._touch_last[1]))
                if abs(dx) + abs(dy) > 2.0:
                    self._orbit(dx, dy)
                self._touch_last = mapped[0]
            elif len(mapped) >= 2:
                d = math.hypot(mapped[0][0] - mapped[1][0],
                               mapped[0][1] - mapped[1][1])
                if self._pinch_dist and d > 0:
                    self._zoom(self._pinch_dist / d)
                cx = (mapped[0][0] + mapped[1][0]) / 2.0
                cy = (mapped[0][1] + mapped[1][1]) / 2.0
                if self._pinch_center is not None:
                    self._pan(cx - self._pinch_center[0],
                              cy - self._pinch_center[1])
                self._pinch_dist = d
                self._pinch_center = (cx, cy)
            return

        self._touch_last = None
        self._pinch_dist = None
        self._pinch_center = None

    def closeEvent(self, ev):
        if self._raw_touch is not None:
            try:
                self._raw_touch.stop()
            except Exception:
                pass
        super().closeEvent(ev)


def main():
    app = QApplication(sys.argv)
    theme.apply_app_style(app)
    w = GeoViewer()
    if sys.platform.startswith('linux'):
        w.showFullScreen()
    else:
        w.resize(1100, 720)
        w.show()
    sys.exit(app.exec())


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print(traceback.format_exc())
        raise
