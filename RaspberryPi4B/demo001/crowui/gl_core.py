# -*- coding: utf-8 -*-
"""轻量 OpenGL 封装：ctypes 直接调系统 GL 函数 + 正确的矩阵。

这套代码已在树莓派 4B（Mesa 3.1）实测通过；PC Windows 上额外处理：
- 优先用 Qt 当前上下文的 getProcAddress（自动适配 ANGLE / 桌面 GL）
- 回退 opengl32.dll（OpenGL 1.1）+ wglGetProcAddress（2.0+）
- Windows 扩展函数用 WINFUNCTYPE（APIENTRY = __stdcall）
"""
import ctypes
import math
import sys

import numpy as np

GL_VERTEX_SHADER = 0x8B31
GL_FRAGMENT_SHADER = 0x8B30
GL_COMPILE_STATUS = 0x8B81
GL_LINK_STATUS = 0x8B82
GL_ARRAY_BUFFER = 0x8892
GL_STATIC_DRAW = 0x88E4
GL_FLOAT = 0x1406
GL_TRIANGLES = 0x0004
GL_LINES = 0x0001
GL_COLOR_BUFFER_BIT = 0x4000
GL_DEPTH_BUFFER_BIT = 0x0100
GL_DEPTH_TEST = 0x0B71
GL_VERSION = 0x1F02
GL_RENDERER = 0x1F01

_WIN = sys.platform.startswith('win')
_BAD_PROC = (0, 1, 2, 3, 0xFFFFFFFF, 0xFFFFFFFFFFFFFFFF)

_libgl = None
_wgl_get_proc = None
_proc_resolver = None
_funcs = {}
_load_log = []


def set_proc_resolver(resolver):
    """注入当前 QOpenGLContext.getProcAddress（优先，跨 ANGLE/桌面 GL）。"""
    global _proc_resolver, _funcs
    if resolver is not _proc_resolver:
        _proc_resolver = resolver
        _funcs.clear()


def reset():
    """上下文切换时清空函数缓存。"""
    global _funcs
    _funcs.clear()


def loader_log():
    return list(_load_log)


def _proto(restype, argtypes, addr):
    if _WIN:
        return ctypes.WINFUNCTYPE(restype, *argtypes)(addr)
    return ctypes.CFUNCTYPE(restype, *argtypes)(addr)


def fn(name, restype, argtypes):
    """从当前 GL 上下文/系统库取函数（绕过 PyOpenGL 的 context 检查）。"""
    global _libgl, _wgl_get_proc
    if name in _funcs:
        return _funcs[name]
    bname = name.encode('ascii')
    f = None
    src = ''

    # 1) Qt 当前上下文：最可靠，ANGLE 与桌面 GL 都适用
    if _proc_resolver is not None:
        try:
            p = _proc_resolver(bname)
            addr = int(p) if p is not None and not isinstance(p, int) else p
        except Exception:
            addr = None
        if addr not in _BAD_PROC:
            f = _proto(restype, argtypes, addr)
            src = 'qt'

    # 2) 系统库回退
    if f is None:
        if _WIN:
            if _libgl is None:
                _libgl = ctypes.WinDLL('opengl32.dll')
                _wgl_get_proc = _libgl.wglGetProcAddress
                _wgl_get_proc.restype = ctypes.c_void_p
                _wgl_get_proc.argtypes = [ctypes.c_char_p]
            try:
                f = getattr(_libgl, name)
                f.restype = restype
                f.argtypes = argtypes
                src = 'opengl32'
            except AttributeError:
                f = None
            if f is None:
                addr = _wgl_get_proc(bname)
                if addr not in _BAD_PROC:
                    f = _proto(restype, argtypes, addr)
                    src = 'wgl'
        else:
            if _libgl is None:
                _libgl = ctypes.CDLL('libGL.so.1')
            f = getattr(_libgl, name)
            f.restype = restype
            f.argtypes = argtypes
            src = 'libGL'

    if f is None:
        msg = '找不到 GL 函数: %s' % name
        _load_log.append('ERR ' + msg)
        raise RuntimeError(msg)
    _load_log.append('%s %s' % (src, name))
    _funcs[name] = f
    return f


def perspective(fovy, aspect, near, far):
    """标准 OpenGL 透视矩阵（clip = M * vec4(pos,1)）。"""
    f = 1.0 / math.tan(math.radians(fovy) / 2.0)
    nf = 1.0 / (near - far)
    m = np.zeros((4, 4), dtype=np.float32)
    m[0, 0] = f / aspect
    m[1, 1] = f
    m[2, 2] = (far + near) * nf
    m[2, 3] = 2 * far * near * nf
    m[3, 2] = -1.0
    return m


def look_at(eye, center, up):
    """标准 lookAt 视图矩阵。"""
    eye = np.asarray(eye, dtype=np.float32)
    center = np.asarray(center, dtype=np.float32)
    up = np.asarray(up, dtype=np.float32)
    f = center - eye
    f /= np.linalg.norm(f)
    s = np.cross(f, up)
    s /= np.linalg.norm(s)
    u = np.cross(s, f)
    m = np.eye(4, dtype=np.float32)
    m[0, :3] = s
    m[1, :3] = u
    m[2, :3] = -f
    m[0, 3] = -np.dot(s, eye)
    m[1, 3] = -np.dot(u, eye)
    m[2, 3] = np.dot(f, eye)
    return m


def translate(x, y, z):
    m = np.eye(4, dtype=np.float32)
    m[0, 3] = x
    m[1, 3] = y
    m[2, 3] = z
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


def mat_c(m):
    """numpy 行主序矩阵 → OpenGL 列主序 c_float[16]。"""
    return (ctypes.c_float * 16)(*m.T.astype(np.float32).flatten())
