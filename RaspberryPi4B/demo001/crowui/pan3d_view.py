"""3D 视屏页：用 QOpenGLWidget 承载 PAN3D Scene3D 默认网格场景 + 原始野猪角色。

交互：左键拖动平移、中键拖动旋转、滚轮缩放、双击事件。
"""

import math
import os
import sys
import traceback

from PyQt6.QtCore import Qt, QTimer, QEvent
from PyQt6.QtGui import QGuiApplication
from PyQt6.QtOpenGLWidgets import QOpenGLWidget
from PyQt6.QtWidgets import QWidget, QVBoxLayout, QLabel, QApplication, QPushButton

from pan3d.core.Vector2D import Vector2D
from pan3d.core.Vector3D import Vector3D
from pan3d.core.TimeUtil import TimeUtilInter
from pan3d.event.GameMouseManager import GameMouseManagerGetInstance
from pan3d.event.InteractiveEvent import InteractiveEvent
from pan3d.scene3D.Scene3D import Scene3D
from pan3d.role.Display3dMovie import Display3dMovie

from crowui import theme
from crowui.voice_panel import VoicePanel
from crowui.joystick_panel import JoystickPanel
from crowui.place_labels import PlaceLabels

_LOG = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                    'res', 'local_cache', 'pan3d_view.log')


def _log(msg):
    try:
        os.makedirs(os.path.dirname(_LOG), exist_ok=True)
        with open(_LOG, 'a', encoding='utf-8') as f:
            f.write(str(msg) + '\n')
    except Exception:
        pass


def _gesture_log(msg):
    if os.getenv('PAN3D_GESTURE_DEBUG') == '1':
        _log(msg)


class Pan3DView(QWidget):
    """PAN3D 场景容器（对标 python3d/mainTri.py 的 App，改为 Qt 页签内嵌）。"""

    def __init__(self, parent=None):
        super().__init__(parent)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)

        self.title = QLabel("帧率: -- FPS")
        self.title.setMinimumWidth(110)
        self.title.setStyleSheet("background:#2C3E50; color:#ffffff; padding:6px 10px; font-size:13px;")
        layout.addWidget(self.title)

        self.gl = _GLScene(self)
        self.gl.setFocusPolicy(Qt.FocusPolicy.StrongFocus)
        layout.addWidget(self.gl, stretch=1)

        # 右上角浮动语音面板（父控件用普通 QWidget，避免 QOpenGLWidget 子控件事件异常）
        self.voice_panel = VoicePanel(self)
        self.voice_panel.raise_()
        # 语音识别到中文命令 → 控制野猪移动，并把反馈显示在面板文本区
        self.voice_panel.command_received.connect(self._on_voice_command)

        # 语音面板默认收起，右上角按钮点开
        self.voice_toggle = QPushButton("语音", self)
        self.voice_toggle.setFont(theme.font(11, True))
        self.voice_toggle.setMinimumSize(72, 40)
        self.voice_toggle.setCursor(Qt.CursorShape.PointingHandCursor)
        self.voice_toggle.setStyleSheet(
            "QPushButton{background:rgba(255,255,255,230);color:#1A73E8;"
            "border:1px solid #1A73E8;border-radius:20px;font-weight:bold;}"
            "QPushButton:pressed{background:#E8F0FE;}")
        self.voice_toggle.clicked.connect(self._toggle_voice_panel)
        self.voice_toggle.raise_()
        self.voice_panel.hide()

        # 左下角虚拟摇杆（方向键）：按住持续移动，松开停止
        self.joystick = JoystickPanel(self)
        self.joystick.raise_()
        self.joystick.direction_changed.connect(self._on_joystick)

        # 地名标签（3D 投影跟随）
        self.place_labels = None
        try:
            base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            pj = os.path.join(base, 'res', 'terrain', 'place_names.json')
            self.place_labels = PlaceLabels(
                self, lambda: self.gl.scene3D,
                center_lat=26.52958, center_lon=109.39087,
                radius_km=2.0, json_path=pj)
        except Exception:
            pass

        import sys as _sys
        self.timer = QTimer(self)
        # 树莓派/Linux 用 Mesa 软件渲染，16ms(60fps) 会吃满 CPU；
        # Linux 现在用 28ms(约36fps 上限)，Windows 保持 16ms。
        self.timer.setInterval(28 if _sys.platform.startswith('linux') else 16)
        self.timer.timeout.connect(self.gl.update)
        self.timer.start()

        # 地名标签投影更新（主线程 QTimer，不碰 GL）
        self._label_timer = QTimer(self)
        self._label_timer.timeout.connect(self._update_labels)
        self._label_timer.start(80)

        # 帧率显示（每秒统计一次 paintGL 次数）
        self._fps_frames = 0
        self._fps_timer = QTimer(self)
        self._fps_timer.timeout.connect(self._update_fps)
        self._fps_timer.start(1000)

    def _update_fps(self):
        try:
            frames = getattr(self.gl, '_frame_count', 0)
            fps = frames - self._fps_frames
            self._fps_frames = frames
            self.title.setText("帧率: %d FPS" % fps)
        except Exception:
            pass

    def _update_labels(self):
        try:
            if self.place_labels is not None:
                self.place_labels.update()
        except Exception:
            pass

    def _on_voice_command(self, text):
        """识别到中文命令：驱动野猪移动，并在面板显示执行结果。"""
        feedback = self.gl.move_role(text)
        self.voice_panel._append('控制', feedback)

    def _on_joystick(self, dx, dz):
        """虚拟摇杆：设置持续移动方向；松手(dx=dz=0)则停下。"""
        try:
            feedback = self.gl.joystick_move(dx, dz)
            if dx or dz:
                self.voice_panel._append('摇杆', feedback)
        except Exception:
            _log('JOYSTICK_ERROR:\n' + traceback.format_exc())

    def _toggle_voice_panel(self):
        visible = not self.voice_panel.isVisible()
        self.voice_panel.setVisible(visible)
        self.voice_toggle.setText("收起" if visible else "语音")
        if visible:
            self.voice_panel.reposition()
            self.voice_panel.raise_()
        self.voice_toggle.raise_()

    def resizeEvent(self, event):
        super().resizeEvent(event)
        self.voice_toggle.move(self.width() - self.voice_toggle.width() - 12, 40)
        self.voice_panel.reposition()
        self.joystick.reposition()

    def closeEvent(self, event):
        self.voice_panel.stop()
        try:
            self.joystick.stop_all()
        except Exception:
            pass
        try:
            if getattr(self.gl, '_raw_touch', None) is not None:
                self.gl._raw_touch.stop()
        except Exception:
            pass
        super().closeEvent(event)


class _GLScene(QOpenGLWidget):
    TOUCH_ROTATE_SPEED = 0.3   # 派上左右滑动的视角旋转速度（度/像素）
    CAM_LOOK_LIFT = 20.0       # 镜头目标点高于野猪脚下的高度（世界单位）

    def __init__(self, parent=None):
        super().__init__(parent)
        self._pan3d_gl = True
        self.scene3D = None
        self.lastDownTm = TimeUtilInter.getTimer()
        # 语音控制野猪移动：目标坐标 + 每帧速度（None 表示不在移动）
        self._move_target = None
        self._move_speed = 1.5
        self._joy_dir = (0.0, 0.0)  # 摇杆持续方向；非 0 时每帧推进
        self._joy_prev = False      # 上一帧是否按着摇杆（用于一次性的 walk/stand）
        self._turn_target = None   # 转向目标角度（None 表示不在转）
        self._follow_pig = True    # 镜头锁定野猪（默认开启）
        self._follow_speed = 0.15  # 跟随平滑系数（越大跟得越紧）
        self._frame_count = 0      # 帧率统计
        self._touch_last = None    # 触摸/鼠标拖拽上一帧位置
        self._touch_start = None   # 触摸/鼠标拖拽起点
        self._touch_loca = None    # 拖拽开始时相机位置
        self._touch_rot_y = 0.0    # 拖拽开始时相机水平角
        self._touch_rot_x = 0.0    # 拖拽开始时相机俯仰角
        self._pinch_dist = None    # 双指缩放上一帧距离
        self._pinch_delta = 0.0    # 最近一次双指距离变化
        self._gesture_points = 0   # 最近一次触点数
        self._gesture_kind = '-'   # 最近一次手势来源
        self.setAttribute(Qt.WidgetAttribute.WA_AcceptTouchEvents, True)
        if sys.platform.startswith('linux'):
            # Wayland 下触摸偶尔只到应用过滤器、不到控件虚函数，这里兜底转发
            app = QApplication.instance()
            if app is not None:
                app.installEventFilter(self)
            try:
                from crowui.rpi_touch import RpiTouchReader
                self._raw_touch = RpiTouchReader(self)
                self._raw_touch.raw_touch.connect(self._on_raw_touch)
                if self._raw_touch.start():
                    _log('RpiTouchReader started max=%sx%s' %
                         (self._raw_touch.max_x, self._raw_touch.max_y))
                else:
                    _log('RpiTouchReader: no touch device')
            except Exception:
                _log('RpiTouchReader ERROR:\n' + traceback.format_exc())

    def initializeGL(self):
        # Qt 虚函数里抛异常会 qFatal 直接 abort 进程（无 traceback），全部自己 catch 落盘。
        try:
            _log('initializeGL start platform=%s cwd=%s' % (sys.platform, os.getcwd()))
            # Wayland/Xwayland 下 Qt 的 GL context 是 EGL，PyOpenGL 走 GLX
            # GetCurrentContext() 返回 None → contextdata.setValue 抛
            # "Attempt to retrieve context when no valid context"，场景空白。
            #
            # 绝不能禁用 contextdata.setValue：它保存 numpy 顶点/骨骼矩阵数组的
            # 持久引用，禁用后数组被 GC 回收 → 几秒后顶点数据变垃圾 → 破模。
            # 正确做法：给 GetCurrentContext 一个稳定的假 id，缓存照常工作。
            self.makeCurrent()
            try:
                from OpenGL import platform as _ogl_platform
                ctx = self.context()
                ptr = _ogl_platform.GetCurrentContext()
                _log('GL context ptr=%s' % ptr)
                if not ptr:
                    # 用 Qt QOpenGLContext 的稳定地址作 key，避免所有 GL 参数
                    # 共用一个缓存槽互相覆盖（曾试固定 0x1 导致骨骼矩阵串数据破模）。
                    fake_id = id(ctx) if ctx is not None else 0x1
                    _ogl_platform.GetCurrentContext = lambda *a, **k: fake_id
                    _log('PyOpenGL GLX context fallback -> %s (pointer cache kept)' % fake_id)
            except Exception:
                _log('GL context probe skipped:\n' + traceback.format_exc())

            # QOpenGLWidget 上下文可能重建（Wayland 切 tab），旧 terrain 的 VAO/VBO
            # 属于旧 context，必须先销毁再重建，否则新 context 里画出黑块/破模。
            old_terrain = getattr(self, 'terrain', None)
            if old_terrain is not None:
                try:
                    old_terrain.destroy()
                except Exception:
                    pass
                try:
                    if self.scene3D is not None and old_terrain in self.scene3D.displayList:
                        self.scene3D.displayList.remove(old_terrain)
                except Exception:
                    pass
                self.terrain = None

            self.initData()
            # 有地形时跳过默认网格，避免重叠（地形自带网格感）
            if os.getenv('DEMO_NO_TERRAIN') != '1':
                os.environ['DEMO_NO_GRID'] = '1'
            self.scene3D = Scene3D()

            # 独立地形：100m×100m（野猪 1m≈29 单位），带法线 + 3 级 LOD
            self.terrain = None
            if os.getenv('DEMO_NO_TERRAIN') != '1':
                try:
                    from pan3d.terrain.Terrain3D import Terrain3D
                    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
                    # 优先用真实卫星影像（与 DEM 同坐标裁剪，UV 对齐）；无则回退草地贴图
                    tex = os.path.join(base, 'res', 'terrain', 'farm_satellite.jpg')
                    if not os.path.exists(tex):
                        tex = os.path.join(base, 'res', 'textures', 'meadow_clean.png')
                    dem = os.path.join(base, 'res', 'terrain', 'farm_height.npy')
                    if not os.path.exists(dem):
                        dem = None
                    self.terrain = Terrain3D(self.scene3D, size_m=100.0, seed=20261205,
                                             height_m=2.5, texture_path=tex,
                                             dem_path=dem)
                    self.scene3D.addDisplay(self.terrain)
                    _log('Terrain3D added size=%dm units=%d' % (
                        self.terrain.size_m, self.terrain.size))
                except Exception:
                    _log('TERRAIN_INIT_ERROR:\n' + traceback.format_exc())

            # 地形 2900 单位宽；默认 -600 能看清野猪，滚轮可拉远看全貌
            self.scene3D.camera3D.camDis = -600 if self.terrain else -80
            _log('Scene3D ok')

            if os.getenv('DEMO_NO_PIG') == '1':
                _log('DEMO_NO_PIG=1，跳过野猪')
                return

            role = Display3dMovie(self.scene3D)
            role.setRoleUrl('role/yezhu.txt')
            role.scaleX = role.scaleY = role.scaleZ = 0.20
            role.x, role.y, role.z = 0, 0, 0
            if self.terrain:
                # height_at 已是世界单位；模型最低点 -57.2748 经 0.2 缩放后偏移 +11.45
                role.y = self.terrain.height_at(0, 0) + 57.2748 * 0.20
                self._pig_terrain = self.terrain
            role.rotationY = 180
            role.curentAction = 'stand'
            self.scene3D.displayRoleList.append(role)
            self.scene3D.mainChar = role
            self._snap_camera_to_pig()
            _log('initializeGL OK roles=%d actions=%s' % (
                len(self.scene3D.displayRoleList),
                list(getattr(getattr(role, 'skinMesh', None), 'animDic', {}).keys())))
        except Exception:
            _log('initializeGL ERROR:\n' + traceback.format_exc())

    def initData(self):
        stage = GameMouseManagerGetInstance.uiBlankStage
        stage.addEventListener(InteractiveEvent.Down, self.uiStageDown, self)
        stage.addEventListener(InteractiveEvent.Up, self.uiStageUp, self)
        stage.addEventListener(InteractiveEvent.Move, self.uiStageMove, self)
        stage.addEventListener(InteractiveEvent.WheelEvent, self.uiStageWheel, self)

    def _in_bounds(self, evt):
        pos = self.mapToGlobal(self.pos())
        x, y = evt.x - pos.x(), evt.y - pos.y()
        return 0 <= x <= self.width() and 0 <= y <= self.height()

    def _on_voice_panel(self, evt):
        """事件是否落在语音面板上（落在上面时不处理 3D 相机操作）。"""
        try:
            panel = getattr(self.parent(), 'voice_panel', None)
            if panel is None or not panel.isVisible():
                return False
            g = panel.frameGeometry()
            return g.left() <= evt.x <= g.right() and g.top() <= evt.y <= g.bottom()
        except RuntimeError:
            # pynput 全局监听在窗口销毁后仍可能回调一次
            return False

    def uiStageWheel(self, evt=InteractiveEvent()):
        try:
            if self.scene3D is None or not self._in_bounds(evt) or self._on_voice_panel(evt):
                return
            self.scene3D.camera3D.camDis += evt.wheelNum * 10
        except RuntimeError:
            pass

    def uiStageDown(self, evt=InteractiveEvent()):
        try:
            if self.scene3D is None or not self._in_bounds(evt) or self._on_voice_panel(evt):
                return
            camera = self.scene3D.camera3D
            if getattr(evt.button, 'name', None) == 'middle':
                camera.isMiddleDown = True
                camera.downCamRoV2.x = camera.rotationX
                camera.downCamRoV2.y = camera.rotationY
                camera.downPos = Vector2D(evt.x, evt.y)
                return
            camera.isLastDonw = True
            camera.middleDownPos = Vector2D(evt.x, evt.y)
            camera.middleDownLocaAtPos = Vector3D(
                camera.locaAtPos.x if camera.locaAtPos else 0,
                camera.locaAtPos.y if camera.locaAtPos else 0,
                camera.locaAtPos.z if camera.locaAtPos else 0)
            now = TimeUtilInter.getTimer()
            if (now - self.lastDownTm) < 300:
                self.scene3D.doubelClikEvent()
            self.lastDownTm = now
        except RuntimeError:
            pass

    def uiStageUp(self, evt=InteractiveEvent()):
        try:
            if self.scene3D is None:
                return
            self.scene3D.camera3D.isLastDonw = False
            self.scene3D.camera3D.isMiddleDown = False
        except RuntimeError:
            pass

    def uiStageMove(self, evt=InteractiveEvent()):
        try:
            if self.scene3D is None:
                return
            if self._on_voice_panel(evt):
                self.scene3D.camera3D.isLastDonw = False
                self.scene3D.camera3D.isMiddleDown = False
                return
            camera = self.scene3D.camera3D
            if camera.isMiddleDown:
                tx = evt.x - camera.downPos.x
                ty = evt.y - camera.downPos.y
                camera.rotationX = max(-50, min(-35, camera.downCamRoV2.x - ty * 0.2))
                camera.rotationY = camera.downCamRoV2.y - tx
                return
            if camera.isLastDonw:
                pos = self.mapToGlobal(self.pos())
                cur = camera.screenToWorldOnPlane(evt.x - pos.x(), evt.y - pos.y(), 0.0)
                down = camera.screenToWorldOnPlane(
                    camera.middleDownPos.x - pos.x(), camera.middleDownPos.y - pos.y(), 0.0)
                if cur is not None and down is not None:
                    if camera.locaAtPos is None:
                        camera.locaAtPos = Vector3D(0, 0, 0)
                    camera.locaAtPos.x = camera.middleDownLocaAtPos.x - (down.x - cur.x) * 50
                    camera.locaAtPos.z = camera.middleDownLocaAtPos.z - (down.z - cur.z) * 50
                    camera.locaAtPos.y = -self._camera_target_y()
        except RuntimeError:
            pass

    def resizeGL(self, width, height):
        try:
            if self.scene3D is not None:
                self.scene3D.camera3D.widWidth = width
                self.scene3D.camera3D.widHeight = height
        except Exception:
            _log('resizeGL ERROR:\n' + traceback.format_exc())

    # ---------- 语音控制野猪移动（游戏式） ----------
    # 野猪 yezhu.txt 实际动作：attack_01 / death / injured / walk / stand
    _SAFE_ACTIONS = ('walk', 'stand', 'attack_01', 'death', 'injured')

    def _safe_play(self, role, action):
        """安全播放动作：动作不存在就保持原状，绝不让 Qt 渲染循环崩溃。"""
        anim = getattr(role, 'skinMesh', None)
        if anim is not None and hasattr(anim, 'animDic') and action not in anim.animDic:
            return False
        if action not in self._SAFE_ACTIONS:
            return False
        try:
            if hasattr(role, 'play'):
                role.play(action)
            else:
                role.curentAction = action
            return True
        except Exception:
            return False

    def move_role(self, command):
        """语音命令驱动野猪朝 4 个方向移动（游戏式：连续走 + walk 动作）。

        命令 → 目标坐标；每帧朝目标走一小步并播放 walk 动画，
        到达后停止并恢复 stand（像游戏里按住方向键走一段松开）。
        """
        role = self.scene3D.mainChar if self.scene3D is not None else None
        if role is None:
            return '角色未加载'
        aliases = {
            '前': '前进', '向前': '前进', 'go': '前进', '走': '前进',
            '后': '后退', '向后': '后退',
            '左': '左移', '向左': '左移',
            '右': '右移', '向右': '右移',
            '停': '停止', 'stop': '停止',
        }
        command = aliases.get(command, command)
        step = 40.0
        x, z = role.x, role.z
        actions = {
            '前进': (x, z - step, '前进'),
            '后退': (x, z + step, '后退'),
            # 地形东西镜像后屏幕右=世界 -X，故左移用 +X、右移用 -X
            '左移': (x + step, z, '左移'),
            '右移': (x - step, z, '右移'),
        }
        if command in actions:
            tx, tz, label = actions[command]
            self._joy_dir = (0.0, 0.0)  # 语音优先，清掉摇杆
            self._move_target = (tx, tz)
            self._safe_play(role, 'walk')   # 播放真实存在的走路动作
            return f'野猪：{label}（walk 动作）→ ({tx:.0f}, {tz:.0f})'
        if command == '停止':
            self._joy_dir = (0.0, 0.0)
            self._move_target = None
            self._safe_play(role, 'stand')
            return '野猪：停止'
        if command in ('锁定', '跟随', '镜头锁定', '镜头跟随'):
            self.set_follow(True, feedback=False)
            return '镜头：已锁定野猪（跟随移动）'
        if command in ('解锁', '取消锁定'):
            self.set_follow(False, feedback=False)
            return '镜头：已解锁（可自由拖动）'
        if command in ('左转', '右转'):
            self._turn_target = (role.rotationY or 0) + (-90 if command == '左转' else 90)
            self._safe_play(role, 'walk')
            return f'野猪：{command} → 朝向 {self._turn_target:.0f}°'
        return f'未绑定命令：{command}'

    def joystick_move(self, dx, dz):
        """虚拟摇杆：记录方向，持续移动由 _step_move 每帧推进。

        dx>0 右移 / dx<0 左移；dz<0 前进 / dz>0 后退（与语音命令同一坐标系）。
        dx=dz=0 表示松手，停止并恢复 stand。
        """
        self._joy_dir = (float(dx), float(dz))
        role = self.scene3D.mainChar if self.scene3D is not None else None
        pressed = bool(dx or dz)
        if pressed:
            self._move_target = None  # 摇杆优先于语音单次目标
            if role is not None:
                self._safe_play(role, 'walk')
        elif role is not None:
            self._safe_play(role, 'stand')
        self._joy_prev = pressed
        label = ('停止' if not pressed else
                 ' + '.join([('前进' if dz < 0 else '后退') if dz else '',
                             ('右移' if dx > 0 else '左移') if dx else '']).strip(' +'))
        return f'野猪：{label} → ({dx:+.1f}, {dz:+.1f})'

    # ---------- 镜头锁定野猪 ----------
    def set_follow(self, enabled, feedback=True):
        """开关镜头锁定。开启时立刻把野猪居中。"""
        self._follow_pig = bool(enabled)
        if self._follow_pig:
            self._snap_camera_to_pig()
        if feedback:
            self.voice_panel._append('控制', f'镜头锁定野猪：{"开" if enabled else "关"}')
        return self._follow_pig

    def _camera_target_y(self, role=None):
        """镜头目标点高度：野猪脚下地形高度 + 视线抬升。"""
        terrain = getattr(self, 'terrain', None)
        if terrain is None:
            return 0.0
        if role is None:
            role = self.scene3D.mainChar if self.scene3D is not None else None
        if role is not None:
            wx, wz = role.x, role.z
        else:
            cam = self.scene3D.camera3D if self.scene3D is not None else None
            if cam is None or cam.locaAtPos is None:
                return 0.0
            wx, wz = -cam.locaAtPos.x, -cam.locaAtPos.z
        try:
            return float(terrain.height_at(wx, wz)) + self.CAM_LOOK_LIFT
        except Exception:
            return 0.0

    def _snap_camera_to_pig(self):
        """把镜头 locaAtPos 直接对准野猪（含地形高度）。"""
        role = self.scene3D.mainChar if self.scene3D is not None else None
        cam = self.scene3D.camera3D if self.scene3D is not None else None
        if role is None or cam is None:
            return
        ty = self._camera_target_y(role)
        cam.locaAtPos = Vector3D(-role.x, -ty, -role.z)

    def _follow_camera(self):
        """每帧平滑跟随野猪；X/Z/Y 都跟随目标点。"""
        if not self._follow_pig:
            return
        role = self.scene3D.mainChar if self.scene3D is not None else None
        cam = self.scene3D.camera3D if self.scene3D is not None else None
        if role is None or cam is None:
            return
        tx, tz = -role.x, -role.z
        ty = -self._camera_target_y(role)
        if cam.locaAtPos is None:
            cam.locaAtPos = Vector3D(tx, ty, tz)
            return
        cam.locaAtPos.x += (tx - cam.locaAtPos.x) * self._follow_speed
        cam.locaAtPos.y += (ty - cam.locaAtPos.y) * self._follow_speed
        cam.locaAtPos.z += (tz - cam.locaAtPos.z) * self._follow_speed

    def _step_move(self):
        """每帧推进移动/转向，到位后停止并恢复 stand 动作。"""
        role = self.scene3D.mainChar if self.scene3D is not None else None
        if role is None:
            return
        # 摇杆持续移动优先（按住时每帧推进，松手时 joystick_move 已恢复 stand）
        if self._joy_dir[0] or self._joy_dir[1]:
            dx, dz = self._joy_dir
            # 地形东西镜像后屏幕右=世界 -X，摇杆 dx 取反使视觉方向一致
            role.x -= dx * self._move_speed * 0.7
            role.z += dz * self._move_speed * 0.7
            self._snap_to_terrain(role)
            return
        # 转向
        if self._turn_target is not None:
            diff = self._turn_target - (role.rotationY or 0)
            if abs(diff) <= 3:
                role.rotationY = self._turn_target
                self._turn_target = None
                if self._move_target is None:
                    self._safe_play(role, 'stand')
            else:
                role.rotationY = (role.rotationY or 0) + (3 if diff > 0 else -3)
        # 平移
        if self._move_target is None:
            return
        tx, tz = self._move_target
        dx, dz = tx - role.x, tz - role.z
        dist = (dx * dx + dz * dz) ** 0.5
        if dist <= self._move_speed:
            role.x, role.z = tx, tz
            self._move_target = None
            if self._turn_target is None:
                self._safe_play(role, 'stand')
            self._snap_to_terrain(role)
            return
        role.x += dx / dist * self._move_speed
        role.z += dz / dist * self._move_speed
        self._snap_to_terrain(role)

    def _snap_to_terrain(self, role):
        """让野猪贴着地形高度走（模型最低点 -57.2748 × scale）。"""
        terrain = getattr(self, 'terrain', None)
        if terrain is None:
            return
        try:
            role.y = terrain.height_at(role.x, role.z) + 57.2748 * 0.20
        except Exception:
            pass

    # ---------- 7 寸屏触摸：单指平移 / 双指缩放 ----------
    @staticmethod
    def _tp_pos(p):
        pos = p.position()
        if pos is None or pos.isNull():
            pos = p.scenePosition()
        return pos

    @classmethod
    def _tp_dist(cls, pts):
        a, b = cls._tp_pos(pts[0]), cls._tp_pos(pts[1])
        return math.hypot(a.x() - b.x(), a.y() - b.y())

    def _begin_drag(self, x, y):
        cam = self.scene3D.camera3D if self.scene3D is not None else None
        if cam is None:
            return
        self._follow_pig = False       # 手指拖动时暂停自动跟随
        self._touch_last = (x, y)
        self._touch_start = (x, y)
        self._touch_rot_y = cam.rotationY or 0.0
        self._touch_rot_x = cam.rotationX or 0.0
        p = cam.screenToWorldOnPlane(x, y, 0.0)
        if p is not None:
            self._touch_loca = Vector3D(p.x, 0, p.z)
        elif cam.locaAtPos is not None:
            self._touch_loca = Vector3D(cam.locaAtPos.x, 0, cam.locaAtPos.z)
        else:
            self._touch_loca = Vector3D(0, 0, 0)

    def _move_drag(self, x, y):
        cam = self.scene3D.camera3D if self.scene3D is not None else None
        if cam is None or self._touch_last is None or self._touch_loca is None:
            return
        sx, sy = self._touch_start or self._touch_last
        dx, dy = x - sx, y - sy
        if abs(dx) >= abs(dy):
            # 派上左右滑动 = 转视角（PC 鼠标中键逻辑保持不变）
            cam.rotationY = self._touch_rot_y - dx * self.TOUCH_ROTATE_SPEED
            self.update()
        # 上下滑动在派上不移动场景
        self._touch_last = (x, y)

    def _on_raw_touch(self, phase, pts):
        """来自 /dev/input 的双指兜底：Qt 收不到 TouchEvent 时仍能缩放。"""
        try:
            self._gesture_kind = 'RAW'
            self._gesture_points = len(pts)
            if len(pts) < 2:
                if phase == 'end':
                    self._gesture_points = 0
                    self._pinch_dist = None
                return
            reader = getattr(self, '_raw_touch', None)
            screen = QGuiApplication.primaryScreen().geometry()
            origin = self.mapToGlobal(self.rect().topLeft())
            mx = float(getattr(reader, 'max_x', 1) or 1)
            my = float(getattr(reader, 'max_y', 1) or 1)
            mapped = []
            for x, y in pts[:2]:
                mapped.append((x / mx * screen.width() - origin.x(),
                               y / my * screen.height() - origin.y()))
            d = math.hypot(mapped[0][0] - mapped[1][0],
                           mapped[0][1] - mapped[1][1])
            cam = self.scene3D.camera3D if self.scene3D is not None else None
            _gesture_log('RAW phase=%s pts=%d d=%.1f camDis=%s' %
                         (phase, len(pts), d, cam.camDis if cam else None))
            if phase == 'begin' or self._pinch_dist is None:
                self._pinch_dist = d
                return
            if phase == 'update':
                delta = d - self._pinch_dist
                self._pinch_delta = delta
                if cam is not None and abs(delta) > 1:
                    cam.camDis = max(-5000, min(-50, cam.camDis + delta * 2))
                    self._follow_pig = True
                    self._snap_camera_to_pig()
                    self.update()
                self._pinch_dist = d
            elif phase == 'end':
                self._gesture_points = 0
                self._pinch_dist = None
        except Exception:
            _log('RAW_TOUCH_ERROR:\n' + traceback.format_exc())

    def eventFilter(self, obj, ev):
        if obj is self and sys.platform.startswith('linux'):
            t = ev.type()
            if t in (QEvent.Type.TouchBegin, QEvent.Type.TouchUpdate,
                     QEvent.Type.TouchEnd):
                _gesture_log('FORWARD_TOUCH type=%s pts=%d' %
                             (t, len(ev.points())))
                self.touchEvent(ev)
                return True
            if (t == QEvent.Type.NativeGesture
                    and ev.gestureType() == Qt.NativeGestureType.ZoomNativeGesture):
                _gesture_log('FORWARD_NATIVE_ZOOM value=%.4f' % ev.value())
                self.event(ev)
                return True
        return super().eventFilter(obj, ev)

    def event(self, ev):
        # 有些 Qt/Wayland 组合把双指捏合作为原生 Zoom 手势送来，
        # 而不是 TouchBegin/Update；这里兜底处理。
        if (sys.platform.startswith('linux')
                and ev.type() == QEvent.Type.NativeGesture
                and ev.gestureType() == Qt.NativeGestureType.ZoomNativeGesture):
            cam = self.scene3D.camera3D if self.scene3D is not None else None
            if cam is not None:
                delta = float(ev.value())
                self._gesture_kind = 'NATIVE'
                self._gesture_points = ev.pointCount()
                self._pinch_delta = delta
                _gesture_log('NATIVE_ZOOM value=%.4f camDis=%.1f' %
                             (delta, cam.camDis))
                if abs(delta) > 0.0001:
                    cam.camDis = max(-5000, min(-50, cam.camDis + delta * 300))
                    self._follow_pig = True
                    self._snap_camera_to_pig()
                    self.update()
            return True
        return super().event(ev)

    def touchEvent(self, ev):
        if not sys.platform.startswith('linux'):
            super().touchEvent(ev)
            return
        pts = ev.points()
        t = ev.type()
        self._gesture_points = len(pts)
        self._gesture_kind = 'T%s' % {QEvent.Type.TouchBegin: 'B',
                                      QEvent.Type.TouchUpdate: 'U',
                                      QEvent.Type.TouchEnd: 'E'}.get(t, '?')
        _gesture_log('TOUCH type=%s pts=%d camDis=%s pinch=%s' % (
            t, len(pts),
            getattr(self.scene3D.camera3D, 'camDis', None) if self.scene3D else None,
            self._pinch_dist))
        if t == QEvent.Type.TouchBegin:
            ev.accept()
            if len(pts) == 1:
                p = self._tp_pos(pts[0])
                self._begin_drag(p.x(), p.y())
                self._pinch_dist = None
            elif len(pts) >= 2:
                self._touch_last = None
                self._pinch_dist = self._tp_dist(pts)
            return
        if t == QEvent.Type.TouchUpdate:
            ev.accept()
            cam = self.scene3D.camera3D if self.scene3D is not None else None
            if len(pts) >= 2:
                d = self._tp_dist(pts)
                # 第二根手指常常是随 TouchUpdate 出现的，不是新的 TouchBegin
                if self._pinch_dist is None or d <= 0:
                    self._pinch_dist = d
                    self._touch_last = None
                    return
                if cam is not None:
                    delta = d - self._pinch_dist
                    self._pinch_delta = delta
                    _gesture_log('PINCH d=%.1f delta=%.1f camDis=%.1f' %
                                 (d, delta, cam.camDis))
                    if abs(delta) > 1:
                        cam.camDis = max(-5000, min(-50, cam.camDis + delta * 2))
                        # 双指缩放围绕主角：恢复跟随并把镜头中心拉回野猪
                        self._follow_pig = True
                        self._snap_camera_to_pig()
                        self.update()
                    self._pinch_dist = d
                return
            if len(pts) == 1:
                p = self._tp_pos(pts[0])
                if self._pinch_dist is not None:
                    # 从双指变回单指：重新起拖，避免跳变
                    self._pinch_dist = None
                    self._begin_drag(p.x(), p.y())
                elif self._touch_last is not None:
                    self._move_drag(p.x(), p.y())
            return
        if t == QEvent.Type.TouchEnd or t == getattr(QEvent.Type, 'TouchCancel', None):
            ev.accept()
            self._gesture_points = 0
            self._touch_last = None
            self._touch_start = None
            self._touch_loca = None
            self._pinch_dist = None

    def mousePressEvent(self, ev):
        if (sys.platform.startswith('linux')
                and ev.button() == Qt.MouseButton.LeftButton):
            self._begin_drag(ev.position().x(), ev.position().y())
            return
        super().mousePressEvent(ev)

    def mouseMoveEvent(self, ev):
        if (sys.platform.startswith('linux') and self._touch_last is not None
                and (ev.buttons() & Qt.MouseButton.LeftButton)):
            self._move_drag(ev.position().x(), ev.position().y())
            return
        super().mouseMoveEvent(ev)

    def mouseReleaseEvent(self, ev):
        if sys.platform.startswith('linux'):
            self._touch_last = None
            self._touch_start = None
            self._touch_loca = None
            return
        super().mouseReleaseEvent(ev)

    def wheelEvent(self, ev):
        if sys.platform.startswith('linux') and self.scene3D is not None:
            cam = self.scene3D.camera3D
            cam.camDis = max(-5000, min(-50,
                                        cam.camDis + ev.angleDelta().y() / 120 * 10))
            return
        super().wheelEvent(ev)

    def paintGL(self):
        self._frame_count += 1
        try:
            if self.scene3D is not None:
                self._step_move()
                self._follow_camera()
                self.scene3D.update()
        except Exception:
            # 只报一次，避免每帧刷屏
            if not getattr(self, '_paint_err_logged', False):
                self._paint_err_logged = True
                _log('paintGL ERROR:\n' + traceback.format_exc())
