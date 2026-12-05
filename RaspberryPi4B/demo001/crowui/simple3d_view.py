# -*- coding: utf-8 -*-
"""轻量 3D 场景页：ctypes 直接调 libGL + GLSL 1.20（不依赖 PAN3D / PyOpenGL 包装）。

画面：网格地面 + 用长方体拼的野猪；右上角语音面板可语音控制 4 方向移动。
已在树莓派 4B（Mesa 3.1）实测通过。
"""
import os
import sys
import traceback

import ctypes
import numpy as np
from PyQt6.QtCore import QTimer
from PyQt6.QtOpenGLWidgets import QOpenGLWidget
from PyQt6.QtWidgets import QLabel, QVBoxLayout, QWidget

from crowui import gl_core as gl
from crowui.voice_panel import VoicePanel
from crowui.joystick_panel import JoystickPanel

_LOG = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                    'res', 'local_cache', 'simple3d.log')


def _log(msg):
    try:
        os.makedirs(os.path.dirname(_LOG), exist_ok=True)
        with open(_LOG, 'a', encoding='utf-8') as f:
            f.write(str(msg) + '\n')
    except Exception:
        pass


VERTEX_SRC = b'''#version 120
attribute vec3 aPos;
attribute vec3 aColor;
uniform mat4 uMVP;
varying vec3 vColor;
void main() {
    gl_Position = uMVP * vec4(aPos, 1.0);
    vColor = aColor;
}
'''

FRAGMENT_SRC = b'''#version 120
varying vec3 vColor;
void main() {
    gl_FragColor = vec4(vColor, 1.0);
}
'''

VERTEX_SRC_ES = b'''#version 100
attribute vec3 aPos;
attribute vec3 aColor;
uniform mat4 uMVP;
varying vec3 vColor;
void main() {
    gl_Position = uMVP * vec4(aPos, 1.0);
    vColor = aColor;
}
'''

FRAGMENT_SRC_ES = b'''#version 100
precision mediump float;
varying vec3 vColor;
void main() {
    gl_FragColor = vec4(vColor, 1.0);
}
'''


# ---------- 几何生成（交错格式：每顶点 6 float = pos3 + color3） ----------
def _box(verts, cx, cy, cz, sx, sy, sz, color):
    x0, x1 = cx - sx / 2, cx + sx / 2
    y0, y1 = cy - sy / 2, cy + sy / 2
    z0, z1 = cz - sz / 2, cz + sz / 2
    corners = [
        (x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
        (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1),
    ]
    for tri in ((0, 1, 2), (0, 2, 3), (4, 6, 5), (4, 7, 6),
                (0, 4, 5), (0, 5, 1), (3, 2, 6), (3, 6, 7),
                (0, 3, 7), (0, 7, 4), (1, 5, 6), (1, 6, 2)):
        for idx in tri:
            verts.extend(corners[idx])
            verts.extend(color)


def build_boar():
    v = []
    brown = (0.45, 0.28, 0.14)
    dark = (0.30, 0.18, 0.09)
    snout = (0.60, 0.42, 0.28)
    tusk = (0.95, 0.95, 0.90)
    eye = (0.05, 0.05, 0.05)
    _box(v, 0, 12, 0, 20, 16, 36, brown)       # 身体
    _box(v, 0, 13, 24, 16, 14, 14, brown)      # 头
    _box(v, 0, 10, 33, 10, 8, 8, snout)        # 吻
    for x in (-7, 7):
        for z in (-12, 12):
            _box(v, x, 3, z, 5, 9, 5, dark)    # 腿
    _box(v, -6, 22, 22, 5, 7, 3, dark)         # 耳
    _box(v, 6, 22, 22, 5, 7, 3, dark)
    _box(v, -4, 7, 34, 2, 5, 2, tusk)          # 獠牙
    _box(v, 4, 7, 34, 2, 5, 2, tusk)
    _box(v, -5, 16, 30, 2, 2, 2, eye)          # 眼
    _box(v, 5, 16, 30, 2, 2, 2, eye)
    return np.array(v, dtype=np.float32)


def build_grid(half=300, step=30):
    v = []
    dim = (0.35, 0.42, 0.50)
    bright = (0.50, 0.60, 0.70)
    for i in range(-half, half + 1, step):
        col = bright if i == 0 else dim
        for p in ((i, 0, -half), (i, 0, half), (-half, 0, i), (half, 0, i)):
            v.extend(p)
            v.extend(col)
    return np.array(v, dtype=np.float32)


# ---------- GL 场景 ----------
class _SimpleGLScene(QOpenGLWidget):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.f = {}
        self.program = None
        self.buffers = {}
        self.counts = {}
        self.pig_x, self.pig_z, self.pig_rot = 0.0, 0.0, 180.0
        self.cam_x, self.cam_z = 0.0, 0.0
        self.cam_dist = 200.0
        self.move_target = None
        self.joy_dir = (0.0, 0.0)
        self.follow = True
        self.inited = False

    def _init_fn(self):
        f = gl.fn
        self.f = {
            'clearColor': f('glClearColor', None, [ctypes.c_float] * 4),
            'enable': f('glEnable', None, [ctypes.c_uint]),
            'clear': f('glClear', None, [ctypes.c_uint]),
            'viewport': f('glViewport', None, [ctypes.c_int] * 4),
            'createShader': f('glCreateShader', ctypes.c_uint, [ctypes.c_uint]),
            'shaderSource': f('glShaderSource', None,
                              [ctypes.c_uint, ctypes.c_int,
                               ctypes.POINTER(ctypes.c_char_p), ctypes.POINTER(ctypes.c_int)]),
            'compileShader': f('glCompileShader', None, [ctypes.c_uint]),
            'getShaderiv': f('glGetShaderiv', None,
                             [ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(ctypes.c_int)]),
            'createProgram': f('glCreateProgram', ctypes.c_uint, []),
            'attachShader': f('glAttachShader', None, [ctypes.c_uint, ctypes.c_uint]),
            'bindAttribLocation': f('glBindAttribLocation', None,
                                    [ctypes.c_uint, ctypes.c_uint, ctypes.c_char_p]),
            'linkProgram': f('glLinkProgram', None, [ctypes.c_uint]),
            'getProgramiv': f('glGetProgramiv', None,
                              [ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(ctypes.c_int)]),
            'useProgram': f('glUseProgram', None, [ctypes.c_uint]),
            'genBuffers': f('glGenBuffers', None,
                            [ctypes.c_int, ctypes.POINTER(ctypes.c_uint)]),
            'bindBuffer': f('glBindBuffer', None, [ctypes.c_uint, ctypes.c_uint]),
            'bufferData': f('glBufferData', None,
                            [ctypes.c_uint, ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_uint]),
            'getAttribLocation': f('glGetAttribLocation', ctypes.c_int,
                                   [ctypes.c_uint, ctypes.c_char_p]),
            'getUniformLocation': f('glGetUniformLocation', ctypes.c_int,
                                    [ctypes.c_uint, ctypes.c_char_p]),
            'vertexAttribPointer': f('glVertexAttribPointer', None,
                                     [ctypes.c_uint, ctypes.c_int, ctypes.c_uint,
                                      ctypes.c_uint, ctypes.c_int, ctypes.c_void_p]),
            'enableVertexAttribArray': f('glEnableVertexAttribArray', None, [ctypes.c_uint]),
            'disableVertexAttribArray': f('glDisableVertexAttribArray', None, [ctypes.c_uint]),
            'uniformMatrix4fv': f('glUniformMatrix4fv', None,
                                  [ctypes.c_int, ctypes.c_int, ctypes.c_uint,
                                   ctypes.POINTER(ctypes.c_float)]),
            'drawArrays': f('glDrawArrays', None, [ctypes.c_uint, ctypes.c_int, ctypes.c_int]),
            'getString': f('glGetString', ctypes.c_char_p, [ctypes.c_uint]),
        }

    def _compile(self, typ, src):
        f = self.f
        sh = f['createShader'](typ)
        srcs = (ctypes.c_char_p * 1)(src)
        f['shaderSource'](sh, 1, srcs, None)
        f['compileShader'](sh)
        ok = ctypes.c_int()
        f['getShaderiv'](sh, gl.GL_COMPILE_STATUS, ctypes.byref(ok))
        return sh, ok.value

    def initializeGL(self):
        _log('initializeGL start platform=%s' % sys.platform)
        try:
            ctx = self.context()
            if ctx is not None:
                def _resolver(n):
                    values = [n]
                    try:
                        values.append(n.decode('ascii') if isinstance(n, bytes)
                                      else n.encode('ascii'))
                    except Exception:
                        pass
                    for v in values:
                        try:
                            p = ctx.getProcAddress(v)
                            if p:
                                return p
                        except Exception:
                            pass
                    return None
                gl.set_proc_resolver(_resolver)
                _log('context resolver installed')

            self._init_fn()
            f = self.f
            ver = f['getString'](gl.GL_VERSION)
            rend = f['getString'](gl.GL_RENDERER)
            _log('GL_VERSION=%s RENDERER=%s' % (
                ver.decode('utf-8', 'replace') if ver else '?',
                rend.decode('utf-8', 'replace') if rend else '?'))
            f['clearColor'](0.90, 0.93, 0.97, 1.0)
            f['enable'](gl.GL_DEPTH_TEST)

            vs, s1 = self._compile(gl.GL_VERTEX_SHADER, VERTEX_SRC)
            fs, s2 = self._compile(gl.GL_FRAGMENT_SHADER, FRAGMENT_SRC)
            if not (s1 and s2):
                _log('GLSL 120 编译失败，改用 ES 100（ANGLE/GLES）')
                vs, s1 = self._compile(gl.GL_VERTEX_SHADER, VERTEX_SRC_ES)
                fs, s2 = self._compile(gl.GL_FRAGMENT_SHADER, FRAGMENT_SRC_ES)

            prog = f['createProgram']()
            f['attachShader'](prog, vs)
            f['attachShader'](prog, fs)
            f['bindAttribLocation'](prog, 0, b'aPos')
            f['bindAttribLocation'](prog, 1, b'aColor')
            f['linkProgram'](prog)
            ok = ctypes.c_int()
            f['getProgramiv'](prog, gl.GL_LINK_STATUS, ctypes.byref(ok))
            self.program = prog

            self.vao = None

            self._upload('grid', build_grid(), gl.GL_LINES)
            self._upload('boar', build_boar(), gl.GL_TRIANGLES)
            self.inited = True
            _log('initializeGL OK shader=%d/%d link=%d' % (s1, s2, ok.value))
            _log('GL loaders: ' + ', '.join(gl.loader_log()))
        except Exception:
            _log('initializeGL ERROR:\n' + traceback.format_exc())

    def _upload(self, key, data, mode):
        f = self.f
        vbo = ctypes.c_uint()
        f['genBuffers'](1, ctypes.byref(vbo))
        f['bindBuffer'](gl.GL_ARRAY_BUFFER, vbo.value)
        f['bufferData'](gl.GL_ARRAY_BUFFER, data.nbytes,
                        data.ctypes.data_as(ctypes.c_void_p), gl.GL_STATIC_DRAW)
        self.buffers[key] = vbo.value
        self.counts[key] = len(data) // 6

    def resizeGL(self, w, h):
        if self.f:
            self.f['viewport'](0, 0, max(1, w), max(1, h))

    def paintGL(self):
        if not self.inited:
            return
        try:
            f = self.f
            f['clear'](gl.GL_COLOR_BUFFER_BIT | gl.GL_DEPTH_BUFFER_BIT)
            f['useProgram'](self.program)

            aspect = max(1, self.width()) / max(1, self.height())
            proj = gl.perspective(45, aspect, 1, 3000)
            eye = (self.cam_x, self.cam_dist * 0.7, self.cam_z + self.cam_dist * 0.7)
            view = gl.look_at(eye, (self.cam_x, 0, self.cam_z), (0, 1, 0))
            vp = proj @ view

            self._draw('grid', np.eye(4, dtype=np.float32), vp)
            model = gl.translate(self.pig_x, 0, self.pig_z) @ gl.rotate_y(self.pig_rot)
            self._draw('boar', model, vp)
            f['useProgram'](0)
        except Exception:
            _log('paintGL ERROR:\n' + traceback.format_exc())
            self.inited = False

    def _draw(self, key, model, vp):
        f = self.f
        mvp = vp @ model
        f['uniformMatrix4fv'](f['getUniformLocation'](self.program, b'uMVP'),
                              1, 0, gl.mat_c(mvp))
        f['bindBuffer'](gl.GL_ARRAY_BUFFER, self.buffers[key])
        stride = 6 * 4
        f['vertexAttribPointer'](0, 3, gl.GL_FLOAT, 0, stride, ctypes.c_void_p(0))
        f['enableVertexAttribArray'](0)
        f['vertexAttribPointer'](1, 3, gl.GL_FLOAT, 0, stride, ctypes.c_void_p(12))
        f['enableVertexAttribArray'](1)
        f['drawArrays'](gl.GL_TRIANGLES if key == 'boar' else gl.GL_LINES,
                        0, self.counts[key])
        f['disableVertexAttribArray'](0)
        f['disableVertexAttribArray'](1)

    # ---------- 移动 / 镜头 ----------
    def move_role(self, command):
        aliases = {
            '前': '前进', '向前': '前进', 'go': '前进', '走': '前进',
            '后': '后退', '向后': '后退', '左': '左移', '向左': '左移',
            '右': '右移', '向右': '右移', '停': '停止', 'stop': '停止',
        }
        command = aliases.get(command, command)
        step = 40.0
        targets = {
            '前进': (self.pig_x, self.pig_z - step, '前进'),
            '后退': (self.pig_x, self.pig_z + step, '后退'),
            '左移': (self.pig_x - step, self.pig_z, '左移'),
            '右移': (self.pig_x + step, self.pig_z, '右移'),
        }
        if command in targets:
            tx, tz, label = targets[command]
            self.move_target = (tx, tz)
            return f'野猪：{label} → ({tx:.0f}, {tz:.0f})'
        if command == '停止':
            self.move_target = None
            return '野猪：停止'
        if command in ('左转', '右转'):
            self.pig_rot += -90 if command == '左转' else 90
            return f'野猪：{command} → 朝向 {self.pig_rot:.0f}°'
        if command in ('锁定', '跟随', '镜头锁定', '镜头跟随'):
            self.follow = True
            return '镜头：已锁定野猪'
        if command in ('解锁', '取消锁定'):
            self.follow = False
            return '镜头：已解锁'
        return f'未绑定命令：{command}'

    def joystick_move(self, dx, dz):
        self.joy_dir = (float(dx), float(dz))
        if dx or dz:
            self.move_target = None
        return ('停止' if not (dx or dz) else
                ('前进' if dz < 0 else '后退') if dz else ('右移' if dx > 0 else '左移'))

    def step(self):
        if self.joy_dir[0] or self.joy_dir[1]:
            self.pig_x += self.joy_dir[0] * 2.2
            self.pig_z += self.joy_dir[1] * 2.2
        elif self.move_target is not None:
            tx, tz = self.move_target
            dx, dz = tx - self.pig_x, tz - self.pig_z
            dist = (dx * dx + dz * dz) ** 0.5
            if dist <= 1.5:
                self.pig_x, self.pig_z = tx, tz
                self.move_target = None
            else:
                self.pig_x += dx / dist * 1.5
                self.pig_z += dz / dist * 1.5
        if self.follow:
            self.cam_x += (self.pig_x - self.cam_x) * 0.15
            self.cam_z += (self.pig_z - self.cam_z) * 0.15


class Simple3DView(QWidget):
    """轻量 3D 页：ctypes GL + 右上角语音面板。"""

    def __init__(self, parent=None):
        super().__init__(parent)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)
        title = QLabel('3D 视屏 · 轻量场景（语音控制野猪：前进/后退/左移/右移）')
        title.setStyleSheet('background:#2C3E50;color:#fff;padding:6px 10px;font-size:13px;')
        layout.addWidget(title)

        self.gl = _SimpleGLScene(self)
        layout.addWidget(self.gl, stretch=1)

        self.voice_panel = VoicePanel(self)
        self.voice_panel.raise_()
        self.voice_panel.command_received.connect(self._on_voice_command)

        self.joystick = JoystickPanel(self)
        self.joystick.raise_()
        self.joystick.direction_changed.connect(self._on_joystick)

        self.timer = QTimer(self)
        self.timer.setInterval(50 if sys.platform.startswith('linux') else 16)
        self.timer.timeout.connect(self._tick)
        self.timer.start()

    def _tick(self):
        # PyQt 定时器槽里抛异常会 qFatal 直接 abort 进程（无 traceback）；
        # 必须自己 catch 并落盘日志，既不崩也能定位。
        try:
            self.gl.step()
            self.gl.update()
        except Exception:
            _log('TICK_ERROR:\n' + traceback.format_exc())

    def _on_voice_command(self, text):
        try:
            self.voice_panel._append('控制', self.gl.move_role(text))
        except Exception:
            _log('VOICE_CMD_ERROR:\n' + traceback.format_exc())

    def _on_joystick(self, dx, dz):
        try:
            feedback = self.gl.joystick_move(dx, dz)
            if dx or dz:
                self.voice_panel._append('摇杆', feedback)
        except Exception:
            _log('JOYSTICK_ERROR:\n' + traceback.format_exc())

    def resizeEvent(self, event):
        try:
            super().resizeEvent(event)
            self.voice_panel.reposition()
            self.joystick.reposition()
        except Exception:
            _log('RESIZE_ERROR:\n' + traceback.format_exc())

    def closeEvent(self, event):
        try:
            self.voice_panel.stop()
            self.joystick.stop_all()
        except Exception:
            _log('CLOSE_ERROR:\n' + traceback.format_exc())
        super().closeEvent(event)
