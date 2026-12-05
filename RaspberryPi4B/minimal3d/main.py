# -*- coding: utf-8 -*-
"""极简 3D：Qt6 QOpenGLWidget + ctypes 直接调 GL（绕过 PyOpenGL 的 context 缓存冲突）。

画一个旋转的彩色三角形。只依赖 PyQt6 + OpenGL 库（系统自带）。
"""
import ctypes
import math
import os
import sys
import traceback

import numpy as np
from PyQt6.QtCore import QTimer
from PyQt6.QtOpenGLWidgets import QOpenGLWidget
from PyQt6.QtWidgets import QApplication, QLabel, QVBoxLayout, QWidget

LOG = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'minimal3d.log')


def log(msg):
    try:
        with open(LOG, 'a', encoding='utf-8') as f:
            f.write(str(msg) + '\n')
    except Exception:
        pass


# ---------- 直接用 ctypes 调 GL 函数（不从 OpenGL.GL import） ----------
_gl = None


def _load_gl():
    """通过 Qt 的 context 获取 GL 函数指针。"""
    from OpenGL.platform import PLATFORM
    return PLATFORM


_libgl = None


def _fn(name, restype, argtypes):
    """从系统 libGL 直接取函数（完全绕过 PyOpenGL 的 context 检查）。"""
    global _libgl
    if _libgl is None:
        _libgl = ctypes.CDLL('libGL.so.1')
    f = getattr(_libgl, name)
    f.restype = restype
    f.argtypes = argtypes
    return f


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

VERTICES = np.array([
    -0.6, -0.5, 0.0, 1.0, 0.2, 0.2,
     0.6, -0.5, 0.0, 0.2, 1.0, 0.2,
     0.0,  0.6, 0.0, 0.2, 0.4, 1.0,
], dtype=np.float32)

GL_VERTEX_SHADER = 0x8B31
GL_FRAGMENT_SHADER = 0x8B30
GL_COMPILE_STATUS = 0x8B81
GL_LINK_STATUS = 0x8B82
GL_ARRAY_BUFFER = 0x8892
GL_STATIC_DRAW = 0x88E4
GL_FLOAT = 0x1406
GL_TRIANGLES = 0x0004
GL_COLOR_BUFFER_BIT = 0x4000
GL_DEPTH_BUFFER_BIT = 0x100
GL_DEPTH_TEST = 0x0B71
GL_FALSE = 0
GL_TRUE = 1


def perspective(fovy, aspect, near, far):
    f = 1.0 / math.tan(math.radians(fovy) / 2.0)
    nf = 1.0 / (near - far)
    # 标准 OpenGL 透视矩阵（列向量约定：clip = M * vec4(pos,1)）
    m = np.zeros((4, 4), dtype=np.float32)
    m[0, 0] = f / aspect
    m[1, 1] = f
    m[2, 2] = (far + near) * nf
    m[2, 3] = 2 * far * near * nf
    m[3, 2] = -1.0
    return m


def rotate_y(deg):
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    m = np.eye(4, dtype=np.float32)
    m[0, 0] = c
    m[0, 2] = s
    m[2, 0] = -s
    m[2, 2] = c
    return m


def translate(x, y, z):
    m = np.eye(4, dtype=np.float32)
    m[0, 3] = x
    m[1, 3] = y
    m[2, 3] = z
    return m


class TriGL(QOpenGLWidget):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.angle = 0.0
        self.f = {}
        self.program = None
        self.vbo = None
        self.vao = None

    def _init_fn(self):
        self.f = {
            'clearColor': _fn('glClearColor', None, [ctypes.c_float] * 4),
            'enable': _fn('glEnable', None, [ctypes.c_uint]),
            'clear': _fn('glClear', None, [ctypes.c_uint]),
            'viewport': _fn('glViewport', None, [ctypes.c_int] * 4),
            'createShader': _fn('glCreateShader', ctypes.c_uint, [ctypes.c_uint]),
            'shaderSource': _fn('glShaderSource', None,
                                [ctypes.c_uint, ctypes.c_int,
                                 ctypes.POINTER(ctypes.c_char_p), ctypes.POINTER(ctypes.c_int)]),
            'compileShader': _fn('glCompileShader', None, [ctypes.c_uint]),
            'getShaderiv': _fn('glGetShaderiv', None,
                               [ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(ctypes.c_int)]),
            'createProgram': _fn('glCreateProgram', ctypes.c_uint, []),
            'attachShader': _fn('glAttachShader', None, [ctypes.c_uint, ctypes.c_uint]),
            'linkProgram': _fn('glLinkProgram', None, [ctypes.c_uint]),
            'getProgramiv': _fn('glGetProgramiv', None,
                                [ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(ctypes.c_int)]),
            'useProgram': _fn('glUseProgram', None, [ctypes.c_uint]),
            'genBuffers': _fn('glGenBuffers', None, [ctypes.c_int, ctypes.POINTER(ctypes.c_uint)]),
            'bindBuffer': _fn('glBindBuffer', None, [ctypes.c_uint, ctypes.c_uint]),
            'bufferData': _fn('glBufferData', None,
                              [ctypes.c_uint, ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_uint]),
            'getAttribLocation': _fn('glGetAttribLocation', ctypes.c_int,
                                     [ctypes.c_uint, ctypes.c_char_p]),
            'getUniformLocation': _fn('glGetUniformLocation', ctypes.c_int,
                                      [ctypes.c_uint, ctypes.c_char_p]),
            'vertexAttribPointer': _fn('glVertexAttribPointer', None,
                                       [ctypes.c_uint, ctypes.c_int, ctypes.c_uint,
                                        ctypes.c_uint, ctypes.c_int, ctypes.c_void_p]),
            'enableVertexAttribArray': _fn('glEnableVertexAttribArray', None, [ctypes.c_uint]),
            'disableVertexAttribArray': _fn('glDisableVertexAttribArray', None, [ctypes.c_uint]),
            'uniformMatrix4fv': _fn('glUniformMatrix4fv', None,
                                    [ctypes.c_int, ctypes.c_int, ctypes.c_uint,
                                     ctypes.POINTER(ctypes.c_float)]),
            'drawArrays': _fn('glDrawArrays', None, [ctypes.c_uint, ctypes.c_int, ctypes.c_int]),
            # Core Profile 必须绑定 VAO 才能绘制
            'genVertexArrays': _fn('glGenVertexArrays', None,
                                   [ctypes.c_int, ctypes.POINTER(ctypes.c_uint)]),
            'bindVertexArray': _fn('glBindVertexArray', None, [ctypes.c_uint]),
            'getError': _fn('glGetError', ctypes.c_uint, []),
            'bindAttribLocation': _fn('glBindAttribLocation', None,
                                      [ctypes.c_uint, ctypes.c_uint, ctypes.c_char_p]),
            'getAttribLocation': _fn('glGetAttribLocation', ctypes.c_int,
                                     [ctypes.c_uint, ctypes.c_char_p]),
        }
        pass

    def _compile_shader(self, typ, src):
        f = self.f
        sh = f['createShader'](typ)
        srcs = (ctypes.c_char_p * 1)(src)
        f['shaderSource'](sh, 1, srcs, None)
        f['compileShader'](sh)
        ok = ctypes.c_int()
        f['getShaderiv'](sh, GL_COMPILE_STATUS, ctypes.byref(ok))
        log('shader compile status=%d' % ok.value)
        return sh

    def initializeGL(self):
        log('initializeGL start')
        try:
            self._init_fn()
            self.f['clearColor'](0.90, 0.93, 0.97, 1.0)
            self.f['enable'](GL_DEPTH_TEST)

            vs = self._compile_shader(GL_VERTEX_SHADER, VERTEX_SRC)
            fs = self._compile_shader(GL_FRAGMENT_SHADER, FRAGMENT_SRC)
            prog = self.f['createProgram']()
            self.f['attachShader'](prog, vs)
            self.f['attachShader'](prog, fs)
            # link 前强制绑定属性位置（GLSL 120 下编译器分配顺序不确定）
            self.f['bindAttribLocation'](prog, 0, b'aPos')
            self.f['bindAttribLocation'](prog, 1, b'aColor')
            self.f['linkProgram'](prog)
            ok = ctypes.c_int()
            self.f['getProgramiv'](prog, GL_LINK_STATUS, ctypes.byref(ok))
            log('program link status=%d' % ok.value)
            self.program = prog
            log('locations: aPos=%d aColor=%d uMVP=%d' % (
                self.f['getAttribLocation'](prog, b'aPos'),
                self.f['getAttribLocation'](prog, b'aColor'),
                self.f['getUniformLocation'](prog, b'uMVP')))

            vao = ctypes.c_uint()
            self.f['genVertexArrays'](1, ctypes.byref(vao))
            self.vao = vao.value
            self.f['bindVertexArray'](self.vao)

            vbo = ctypes.c_uint()
            self.f['genBuffers'](1, ctypes.byref(vbo))
            self.vbo = vbo.value
            self.f['bindBuffer'](GL_ARRAY_BUFFER, self.vbo)
            self.f['bufferData'](GL_ARRAY_BUFFER, VERTICES.nbytes,
                                 VERTICES.ctypes.data_as(ctypes.c_void_p), GL_STATIC_DRAW)
            log('initializeGL OK (ctypes GL + VAO=%d VBO=%d)' % (self.vao, self.vbo))
        except Exception:
            log('initializeGL ERROR:\n' + traceback.format_exc())

    def resizeGL(self, w, h):
        if self.f:
            self.f['viewport'](0, 0, max(1, w), max(1, h))

    _diag_done = False

    def paintGL(self):
        if self.program is None:
            return
        try:
            f = self.f
            diag = not self._diag_done

            f['clear'](GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT)
            e0 = f['getError']()
            f['bindVertexArray'](self.vao)
            f['useProgram'](self.program)
            e1 = f['getError']()

            aspect = max(1, self.width()) / max(1, self.height())
            mvp = perspective(45, aspect, 0.1, 100) @ translate(0, 0, -3) @ rotate_y(self.angle)
            # 列主序展平（不靠 transpose 参数，直接给 OpenGL 要的布局）
            mat = (ctypes.c_float * 16)(*mvp.T.astype(np.float32).flatten())
            u_loc = f['getUniformLocation'](self.program, b'uMVP')
            f['uniformMatrix4fv'](u_loc, 1, GL_FALSE, mat)
            e2 = f['getError']()

            stride = 6 * 4
            a_pos = f['getAttribLocation'](self.program, b'aPos')
            a_col = f['getAttribLocation'](self.program, b'aColor')
            f['bindBuffer'](GL_ARRAY_BUFFER, self.vbo)
            f['vertexAttribPointer'](a_pos, 3, GL_FLOAT, GL_FALSE, stride, ctypes.c_void_p(0))
            f['enableVertexAttribArray'](a_pos)
            f['vertexAttribPointer'](a_col, 3, GL_FLOAT, GL_FALSE, stride, ctypes.c_void_p(12))
            f['enableVertexAttribArray'](a_col)
            e3 = f['getError']()

            f['drawArrays'](GL_TRIANGLES, 0, 3)
            e4 = f['getError']()
            f['disableVertexAttribArray'](a_pos)
            f['disableVertexAttribArray'](a_col)
            f['useProgram'](0)

            if diag:
                self._diag_done = True
                log('DIAG: size=%dx%d aspect=%.2f' % (self.width(), self.height(), aspect))
                log('DIAG: aPos=%d aCol=%d uMVP=%d' % (a_pos, a_col, u_loc))
                log('DIAG: errors clear=%d use=%d uniform=%d attrib=%d draw=%d'
                    % (e0, e1, e2, e3, e4))
                log('DIAG: mvp[0:4]=%s' % [round(float(x), 3) for x in mat[:4]])
        except Exception:
            log('paintGL ERROR:\n' + traceback.format_exc())


class MainWindow(QWidget):
    def __init__(self):
        super().__init__()
        self.setWindowTitle('极简 3D 测试')
        self.resize(800, 600)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)
        label = QLabel('极简 3D · 旋转三角形（ctypes GL + GLSL 1.20）')
        label.setStyleSheet('background:#2C3E50;color:#fff;padding:8px;')
        layout.addWidget(label)
        self.gl = TriGL(self)
        layout.addWidget(self.gl, stretch=1)
        self.timer = QTimer(self)
        self.timer.timeout.connect(self._tick)
        self.timer.start(50 if sys.platform.startswith('linux') else 16)

    def _tick(self):
        self.gl.angle = (self.gl.angle + 1.0) % 360.0
        self.gl.update()


if __name__ == '__main__':
    log('=== minimal3d start (ctypes + VAO, default profile) ===')
    try:
        # 不设 QSurfaceFormat：Qt6 默认 profile 与 QOpenGLWidget 合成最稳
        app = QApplication(sys.argv)
        w = MainWindow()
        w.show()
        log('window shown')
        sys.exit(app.exec())
    except Exception:
        log('FATAL:\n' + traceback.format_exc())
        raise
