# -*- coding: utf-8 -*-
"""独立地形类：100m×100m 奇幻农场世界（贴图地面 + 树 + 道路）。

比例：野猪约 29 单位长 ≈ 1 米 → 1 米 = 29 单位，100 米 = 2900 单位。
地面：4 层正弦高度噪声 + 中心差分法线 + 魔兽风格草地贴图；3 级 LOD。
树：锥体树冠 + 圆柱树干，合并成 1 个 VBO 一次 draw call，贴地摆放。
道路：沿地形表面的一条带状网格，覆盖在地面上，浅棕色。
光照：极简方向光（只做轻微明暗），主要靠贴图颜色，不做复杂着色。
"""

import math
import os
import random
import ctypes
import glm
import numpy as np
from OpenGL.GL import *

from PIL import Image

from ..display.Display3D import Display3D
from ..program.Shader3D import Shader3D


UNITS_PER_METER = 29.0
TERRAIN_SIZE_M = 100.0
TERRAIN_SIZE = TERRAIN_SIZE_M * UNITS_PER_METER
HALF = TERRAIN_SIZE / 2.0
LOD_SEGMENTS = (48, 24, 12)
LOD_NEAR = 900.0
LOD_MID = 1800.0
_LOG = None


def _log(msg):
    global _LOG
    try:
        root = os.path.dirname(os.path.dirname(os.path.dirname(
            os.path.abspath(__file__))))
        if _LOG is None:
            _LOG = os.path.join(root, 'res', 'local_cache', 'terrain.log')
        os.makedirs(os.path.dirname(_LOG), exist_ok=True)
        with open(_LOG, 'a', encoding='utf-8') as f:
            f.write(str(msg) + '\n')
    except Exception:
        pass


class TerrainShader(Shader3D):
    """贴图地面 + 简化光照。uTexMode=1 用贴图，0 用纯色。"""

    def getVertexShaderString(self):
        return """
        layout (location = 0) in vec3 v3Position;
        layout (location = 1) in vec3 v3Normal;
        layout (location = 2) in vec2 v2UV;

        varying vec3 vNormal;
        varying vec2 vUV;
        varying vec3 vWorld;
        uniform mat4 posMatrix3D;
        uniform mat4 vpMatrix3D;

        void main() {
            vNormal = v3Normal;
            vUV = v2UV;
            vWorld = (posMatrix3D * vec4(v3Position, 1.0)).xyz;
            gl_Position = vpMatrix3D * posMatrix3D * vec4(v3Position, 1.0);
        }
        """

    def getFragmentShaderString(self):
        return """
        #version 330 core
        varying vec3 vNormal;
        varying vec2 vUV;
        varying vec3 vWorld;
        uniform sampler2D tex0;
        uniform float uTexMode;
        uniform float uRoad;
        uniform vec3 uColor;

        void main() {
            vec3 col = uTexMode > 0.5 ? texture(tex0, vUV).rgb : uColor;
            // 假土路（仅草地模式用；卫星图自带真实道路，uRoad=0 关闭）
            if (uRoad > 0.5 && uTexMode > 0.5) {
                float roadZ = 120.0 * sin(vWorld.x / 2900.0 * 6.28318);
                float d = abs(vWorld.z - roadZ);
                if (d < 145.0) {
                    float edge = smoothstep(145.0, 120.0, d);
                    col = mix(col, vec3(0.55, 0.44, 0.30), edge * 0.85);
                }
            }
            float shade = 0.82 + 0.18 * clamp(normalize(vNormal).y, 0.0, 1.0);
            gl_FragColor = vec4(col * shade, 1.0);
        }
        """


class Terrain3D(Display3D):
    """PAN3D displayList 成员：地面 + 树 + 道路。"""

    def __init__(self, scene, size_m=TERRAIN_SIZE_M, seed=20261205,
                 height_m=2.5, units_per_meter=UNITS_PER_METER,
                 texture_path=None, tree_count=36, dem_path=None,
                 dem_height_scale=0.34):
        super().__init__(scene)
        self.size_m = float(size_m)
        self.units_per_meter = float(units_per_meter)
        self.size = self.size_m * self.units_per_meter
        self.half = self.size / 2.0
        self.height = height_m * self.units_per_meter
        self.seed = seed
        self.visible = True
        self.x = self.y = self.z = 0.0
        self.scaleX = self.scaleY = self.scaleZ = 1.0
        self.rotationX = self.rotationY = self.rotationZ = 0.0

        # 真实 DEM 高程（可选）：加载 npy，双线性插值替代正弦噪声
        self.dem = None
        self.dem_height_scale = float(dem_height_scale)
        if dem_path and os.path.exists(dem_path):
            try:
                self.dem = np.load(dem_path).astype(np.float32)
                self.dem_hmin = float(self.dem.min())
                self.dem_hmax = float(self.dem.max())
                _log('DEM loaded %s grid=%s h=%.1f..%.1f scale=%.3f' % (
                    dem_path, self.dem.shape, self.dem_hmin, self.dem_hmax,
                    self.dem_height_scale))
            except Exception:
                import traceback
                _log('DEM_LOAD_ERR\n' + traceback.format_exc())
                self.dem = None

        rng = random.Random(seed)
        self._waves = []
        for _ in range(4):
            self._waves.append((
                rng.uniform(0.003, 0.012),
                rng.uniform(0.0, 2.0 * math.pi),
                rng.uniform(0.25, 1.0),
            ))
        total = sum(w[2] for w in self._waves)
        self._waves = [(f, p, a / total) for f, p, a in self._waves]

        self.shader = TerrainShader(self.scene3D)
        self.shader.encode()

        self.satellite_mode = bool(texture_path and 'satellite' in os.path.basename(texture_path))
        self._levels = [self._build_level(seg) for seg in LOD_SEGMENTS]
        self._cur_level = -1
        self.tex = self._load_texture(texture_path)
        self._tree_vao = self._build_trees(tree_count)
        self._road_vao, self._road_count = self._build_road()
        _log('Terrain3D ready tex=%s trees=%d road_tris=%d' % (
            bool(self.tex), tree_count, self._road_count // 3))

    # ---------- 高度 ----------
    def height_at(self, wx, wz):
        if self.dem is not None:
            # 世界坐标 → DEM 数组下标；双线性插值
            # PAN3D 相机在 -Z 看向 +Z，屏幕右=世界 -X；以卫星图为准做东西镜像：
            # 世界 -X 对应 DEM 右侧(东)，故 fx 用 (half - wx)。
            H, W = self.dem.shape
            fx = (self.half - wx) / self.size * (W - 1)
            fy = (wz + self.half) / self.size * (H - 1)
            fx = min(W - 1.001, max(0.0, fx))
            fy = min(H - 1.001, max(0.0, fy))
            i, j = int(fx), int(fy)
            ax, ay = fx - i, fy - j
            h = (self.dem[j, i] * (1 - ax) * (1 - ay) +
                 self.dem[j, i + 1] * ax * (1 - ay) +
                 self.dem[j + 1, i] * (1 - ax) * ay +
                 self.dem[j + 1, i + 1] * ax * ay)
            # 减最低点，乘缩放，让 597m 落差映射到约 200 场景单位
            return (float(h) - self.dem_hmin) * self.dem_height_scale
        h = 0.0
        for freq, phase, amp in self._waves:
            h += math.sin(wx * freq + phase) * math.cos(wz * freq * 0.8 + phase) * amp
        edge = min(1.0, max(0.0, (self.half - max(abs(wx), abs(wz))) / (self.half * 0.15)))
        return h * self.height * edge

    def _normal_at(self, wx, wz, eps=20.0):
        dx = (self.height_at(wx + eps, wz) - self.height_at(wx - eps, wz)) / (2 * eps)
        dz = (self.height_at(wx, wz + eps) - self.height_at(wx, wz - eps)) / (2 * eps)
        nx, ny, nz = -dx, 1.0, -dz
        inv = 1.0 / math.sqrt(nx * nx + ny * ny + nz * nz)
        return (nx * inv, ny * inv, nz * inv)

    def _vao_from(self, verts, idx=None):
        vao = glGenVertexArrays(1)
        vao = int(vao[0]) if hasattr(vao, '__len__') else int(vao)
        vbo = glGenBuffers(1)
        vbo = int(vbo[0]) if hasattr(vbo, '__len__') else int(vbo)
        glBindVertexArray(vao)
        glBindBuffer(GL_ARRAY_BUFFER, vbo)
        glBufferData(GL_ARRAY_BUFFER, verts.nbytes, verts, GL_STATIC_DRAW)
        stride = 8 * 4
        glEnableVertexAttribArray(0)
        glVertexAttribPointer(0, 3, GL_FLOAT, GL_FALSE, stride, ctypes.c_void_p(0))
        glEnableVertexAttribArray(1)
        glVertexAttribPointer(1, 3, GL_FLOAT, GL_FALSE, stride, ctypes.c_void_p(12))
        glEnableVertexAttribArray(2)
        glVertexAttribPointer(2, 2, GL_FLOAT, GL_FALSE, stride, ctypes.c_void_p(24))
        ebo = None
        if idx is not None:
            ebo = glGenBuffers(1)
            ebo = int(ebo[0]) if hasattr(ebo, '__len__') else int(ebo)
            glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, ebo)
            glBufferData(GL_ELEMENT_ARRAY_BUFFER, idx.nbytes, idx, GL_STATIC_DRAW)
        glBindVertexArray(0)
        return dict(vao=vao, vbo=vbo, ebo=ebo, count=len(idx) if idx is not None else len(verts))

    def _build_level(self, seg):
        n = seg + 1
        step = self.size / seg
        verts = np.zeros((n * n, 8), dtype=np.float32)
        for j in range(n):
            wz = -self.half + j * step
            for i in range(n):
                # 东西镜像：顶点 i=0 放世界 +X（屏幕左，对应 DEM/纹理西侧）
                #          顶点 i=seg 放世界 -X（屏幕右，对应 DEM/纹理东侧）
                # UV 保持 i/seg 不变 → 高度(fx=half-wx)与纹理同列，严格对齐
                wx = self.half - i * step
                y = self.height_at(wx, wz)
                nx, ny, nz = self._normal_at(wx, wz, step * 0.5)
                k = j * n + i
                verts[k, 0:3] = (wx, y, wz)
                verts[k, 3:6] = (nx, ny, nz)
                uv_repeat = 1.0 if getattr(self, 'satellite_mode', False) else 6.0
                verts[k, 6:8] = (i / seg * uv_repeat, j / seg * uv_repeat)
        idx = []
        for j in range(seg):
            for i in range(seg):
                a = j * n + i
                idx.extend([a, a + n, a + 1, a + 1, a + n, a + n + 1])
        idx = np.array(idx, dtype=np.uint32)
        info = self._vao_from(verts, idx)
        info['seg'] = seg
        _log('LOD seg=%d verts=%d tris=%d' % (seg, n * n, len(idx) // 3))
        return info

    # ---------- 贴图 ----------
    def _load_texture(self, path):
        if not path or not os.path.exists(path):
            return None
        try:
            img = Image.open(path).convert('RGBA')
            tid = glGenTextures(1)
            tid = int(tid[0]) if hasattr(tid, '__len__') else int(tid)
            glBindTexture(GL_TEXTURE_2D, tid)
            glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, img.width, img.height, 0,
                         GL_RGBA, GL_UNSIGNED_BYTE, img.tobytes())
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR_MIPMAP_LINEAR)
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR)
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_REPEAT)
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_REPEAT)
            glGenerateMipmap(GL_TEXTURE_2D)
            _log('texture loaded %s %dx%d' % (path, img.width, img.height))
            return tid
        except Exception:
            import traceback
            _log('TEXTURE_ERR\n' + traceback.format_exc())
            return None

    # ---------- 树（锥冠+圆柱干，合并 1 个 VBO） ----------
    def _build_trees(self, count):
        rng = random.Random(self.seed + 7)
        verts = []
        idx = []

        def push_tri(a, b, c, n, uv=(0, 0)):
            base = len(verts)
            for p in (a, b, c):
                verts.extend([p[0], p[1], p[2], n[0], n[1], n[2], uv[0], uv[1]])
            idx.extend([base, base + 1, base + 2])

        for _ in range(count):
            # 避开中心野猪和道路附近
            tx = rng.uniform(-self.half * 0.85, self.half * 0.85)
            tz = rng.uniform(-self.half * 0.85, self.half * 0.85)
            if abs(tx) < 150 and abs(tz) < 150:
                continue
            gy = self.height_at(tx, tz)
            trunk_h = 60.0 * rng.uniform(0.8, 1.3)
            crown_h = 130.0 * rng.uniform(0.8, 1.3)
            r = 35.0 * rng.uniform(0.8, 1.2)
            green = (0.16, 0.42, 0.12)
            brown = (0.38, 0.26, 0.14)
            # 树干（4 面柱）
            sides = 5
            for s in range(sides):
                a0 = 2 * math.pi * s / sides
                a1 = 2 * math.pi * (s + 1) / sides
                p0 = (tx + math.cos(a0) * 12, gy, tz + math.sin(a0) * 12)
                p1 = (tx + math.cos(a1) * 12, gy, tz + math.sin(a1) * 12)
                p2 = (tx + math.cos(a1) * 12, gy + trunk_h, tz + math.sin(a1) * 12)
                p3 = (tx + math.cos(a0) * 12, gy + trunk_h, tz + math.sin(a0) * 12)
                n = (math.cos((a0 + a1) / 2), 0, math.sin((a0 + a1) / 2))
                push_tri(p0, p1, p2, n)
                push_tri(p0, p2, p3, n)
            # 树冠（2 层锥）
            for layer in range(2):
                base_y = gy + trunk_h * 0.6 + layer * crown_h * 0.42
                rad = r * (1.0 - layer * 0.25)
                tip = (tx, base_y + crown_h * 0.8, tz)
                for s in range(sides):
                    a0 = 2 * math.pi * s / sides
                    a1 = 2 * math.pi * (s + 1) / sides
                    p0 = (tx + math.cos(a0) * rad, base_y, tz + math.sin(a0) * rad)
                    p1 = (tx + math.cos(a1) * rad, base_y, tz + math.sin(a1) * rad)
                    n = (math.cos((a0 + a1) / 2) * 0.6, 0.7, math.sin((a0 + a1) / 2) * 0.6)
                    push_tri(p0, p1, tip, n)

        verts = np.array(verts, dtype=np.float32)
        idx = np.array(idx, dtype=np.uint32)
        info = self._vao_from(verts, idx)
        info['color'] = None
        _log('trees verts=%d tris=%d' % (len(verts), len(idx) // 3))
        return info

    # ---------- 道路（贴地带状） ----------
    def _build_road(self):
        # 一条沿 X 方向贯穿的道路，宽度 ~8 米，Z 有轻微弯曲
        verts = []
        idx = []
        segs = 120
        width = 10 * self.units_per_meter
        for i in range(segs + 1):
            t = i / segs
            wx = -self.half + t * self.size
            wz = 120.0 * math.sin(t * math.pi * 2.0)
            n = self._normal_at(wx, wz, 15.0)
            y = self.height_at(wx, wz) + 3.0  # 略高于地面防 z-fighting
            verts.extend([wx, y, wz - width / 2, n[0], n[1], n[2], t * 8, 0])
            verts.extend([wx, y, wz + width / 2, n[0], n[1], n[2], t * 8, 1])
        for i in range(segs):
            a = i * 2
            idx.extend([a, a + 2, a + 1, a + 1, a + 2, a + 3])
        verts = np.array(verts, dtype=np.float32)
        idx = np.array(idx, dtype=np.uint32)
        info = self._vao_from(verts, idx)
        return info['vao'], len(idx)

    def _pick_level(self):
        cam = self.scene3D.camera3D
        dist = abs(cam.camDis)
        if dist < LOD_NEAR:
            return 0
        if dist < LOD_MID:
            return 1
        return 2

    def _draw(self, info, tex_mode, color):
        sh = self.shader
        prog = sh.program
        # 完全绕开 PAN3D Context3D 的 contextdata 缓存：派上 Wayland 环境
        # 缓存 key 冲突会把地形/树的 uniform 串到野猪骨骼数据上导致破模。
        glUseProgram(prog)
        pm = self.getPosMatrix()
        glUniformMatrix4fv(glGetUniformLocation(prog, 'posMatrix3D'), 1,
                           GL_FALSE, glm.value_ptr(pm.m))
        glUniformMatrix4fv(glGetUniformLocation(prog, 'vpMatrix3D'), 1,
                           GL_FALSE, glm.value_ptr(
                               self.scene3D.camera3D.vpMatrix3D.m))
        glUniform1f(glGetUniformLocation(prog, 'uTexMode'), tex_mode)
        glUniform1f(glGetUniformLocation(prog, 'uRoad'),
                    0.0 if self.satellite_mode else 1.0)
        glUniform3f(glGetUniformLocation(prog, 'uColor'), color[0], color[1], color[2])
        if tex_mode > 0.5 and self.tex:
            glActiveTexture(GL_TEXTURE0)
            glBindTexture(GL_TEXTURE_2D, self.tex)
            glUniform1i(glGetUniformLocation(prog, 'tex0'), 0)
        glBindVertexArray(info['vao'])
        if info.get('ebo') is not None:
            glDrawElements(GL_TRIANGLES, info['count'], GL_UNSIGNED_INT, None)
        else:
            glDrawArrays(GL_TRIANGLES, 0, info['count'])
        glBindVertexArray(0)

    def upData(self):
        if not self.visible:
            return
        lvl = self._pick_level()
        if lvl != self._cur_level:
            self._cur_level = lvl
            _log('LOD -> %d (seg=%d)' % (lvl, self._levels[lvl]['seg']))
        # 地面（贴图）
        if getattr(self, '_show_ground', True):
            self._draw(self._levels[lvl], 1.0 if self.tex else 0.0, (0.30, 0.50, 0.24))
        # 道路已集成进地形 shader（无 z-fighting）
        # 树（纯色，法线观感）
        if getattr(self, '_show_trees', True) and self._tree_vao:
            self._draw(self._tree_vao, 0.0, (0.18, 0.42, 0.14))

    def destroy(self):
        for info in self._levels:
            glDeleteVertexArrays(1, (info['vao'],))
            glDeleteBuffers(1, (info['vbo'],))
            if info.get('ebo'):
                glDeleteBuffers(1, (info['ebo'],))
