"""3D 视屏页：用 QOpenGLWidget 承载 PAN3D Scene3D 默认网格场景。

交互：左键拖动平移、中键拖动旋转、滚轮缩放、双击事件。
"""

from PyQt6.QtCore import Qt, QTimer
from PyQt6.QtOpenGLWidgets import QOpenGLWidget
from PyQt6.QtWidgets import QWidget, QVBoxLayout, QLabel

from pan3d.core.Vector2D import Vector2D
from pan3d.core.Vector3D import Vector3D
from pan3d.core.TimeUtil import TimeUtilInter
from pan3d.event.GameMouseManager import GameMouseManagerGetInstance
from pan3d.event.InteractiveEvent import InteractiveEvent
from pan3d.scene3D.Scene3D import Scene3D
from pan3d.role.Display3dMovie import Display3dMovie

from crowui.voice_panel import VoicePanel


class Pan3DView(QWidget):
    """PAN3D 场景容器（对标 python3d/mainTri.py 的 App，改为 Qt 页签内嵌）。"""

    def __init__(self, parent=None):
        super().__init__(parent)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)

        self.title = QLabel("3D 视屏 · PAN3D 网格场景 + 角色（左键平移 / 中键旋转 / 滚轮缩放）")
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

        import sys as _sys
        self.timer = QTimer(self)
        # 树莓派/Linux 用 Mesa 软件渲染，16ms(60fps) 会吃满 CPU 导致卡死；
        # Linux 降到 50ms(20fps)，Windows 保持 16ms。
        self.timer.setInterval(50 if _sys.platform.startswith('linux') else 16)
        self.timer.timeout.connect(self.gl.update)
        self.timer.start()

    def _on_voice_command(self, text):
        """识别到中文命令：驱动野猪移动，并在面板显示执行结果。"""
        feedback = self.gl.move_role(text)
        self.voice_panel._append('控制', feedback)

    def resizeEvent(self, event):
        super().resizeEvent(event)
        self.voice_panel.reposition()

    def closeEvent(self, event):
        self.voice_panel.stop()
        super().closeEvent(event)


class _GLScene(QOpenGLWidget):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.scene3D = None
        self.lastDownTm = TimeUtilInter.getTimer()
        # 语音控制野猪移动：目标坐标 + 每帧速度（None 表示不在移动）
        self._move_target = None
        self._move_speed = 1.5
        self._turn_target = None   # 转向目标角度（None 表示不在转）
        self._follow_pig = True    # 镜头锁定野猪（默认开启）
        self._follow_speed = 0.15  # 跟随平滑系数（越大跟得越紧）

    def initializeGL(self):
        self.initData()
        self.scene3D = Scene3D()
        self.scene3D.camera3D.camDis = -200
        # 用 Display3dMovie 显式加载角色：角色数据自带 stand/A_1 动作，
        # 不用 loadRoleSprite（它默认给第一个角色设 walk，动作不存在会渲染失败）
        role = Display3dMovie(self.scene3D)
        role.setRoleUrl('role/yezhu.txt')
        role.scaleX = role.scaleY = role.scaleZ = 0.20
        role.x, role.y, role.z = 0, 0, 0
        # 模型默认面朝 +z，而语音「前进」走 -z；初始转 180° 让朝向与前进方向一致
        role.rotationY = 180
        role.curentAction = 'stand'
        self.scene3D.displayRoleList.append(role)
        self.scene3D.mainChar = role
        # 镜头锁定野猪：把初始视野拉近并居中（camDis=-200 → -150 大小适中）
        self.scene3D.camera3D.camDis = -150
        self._snap_camera_to_pig()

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
        panel = getattr(self.parent(), 'voice_panel', None)
        if panel is None or not panel.isVisible():
            return False
        g = panel.frameGeometry()
        return g.left() <= evt.x <= g.right() and g.top() <= evt.y <= g.bottom()

    def uiStageWheel(self, evt=InteractiveEvent()):
        if self.scene3D is None or not self._in_bounds(evt) or self._on_voice_panel(evt):
            return
        self.scene3D.camera3D.camDis += evt.wheelNum * 10

    def uiStageDown(self, evt=InteractiveEvent()):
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

    def uiStageUp(self, evt=InteractiveEvent()):
        if self.scene3D is None:
            return
        self.scene3D.camera3D.isLastDonw = False
        self.scene3D.camera3D.isMiddleDown = False

    def uiStageMove(self, evt=InteractiveEvent()):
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
                camera.locaAtPos.y = 0
                camera.locaAtPos.z = camera.middleDownLocaAtPos.z - (down.z - cur.z) * 50

    def resizeGL(self, width, height):
        if self.scene3D is not None:
            self.scene3D.camera3D.widWidth = width
            self.scene3D.camera3D.widHeight = height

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
            '左移': (x - step, z, '左移'),
            '右移': (x + step, z, '右移'),
        }
        if command in actions:
            tx, tz, label = actions[command]
            self._move_target = (tx, tz)
            self._safe_play(role, 'walk')   # 播放真实存在的走路动作
            return f'野猪：{label}（walk 动作）→ ({tx:.0f}, {tz:.0f})'
        if command == '停止':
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

    # ---------- 镜头锁定野猪 ----------
    def set_follow(self, enabled, feedback=True):
        """开关镜头锁定。开启时立刻把野猪居中。"""
        self._follow_pig = bool(enabled)
        if self._follow_pig:
            self._snap_camera_to_pig()
        if feedback:
            self.voice_panel._append('控制', f'镜头锁定野猪：{"开" if enabled else "关"}')
        return self._follow_pig

    def _snap_camera_to_pig(self):
        """把镜头 locaAtPos 直接对准野猪（屏幕中心 = -locaAtPos）。"""
        role = self.scene3D.mainChar if self.scene3D is not None else None
        cam = self.scene3D.camera3D if self.scene3D is not None else None
        if role is None or cam is None:
            return
        cam.locaAtPos = Vector3D(-role.x, 0, -role.z)

    def _follow_camera(self):
        """每帧平滑跟随野猪；locaAtPos = -野猪坐标（实测 NDC 中心）。"""
        if not self._follow_pig:
            return
        role = self.scene3D.mainChar if self.scene3D is not None else None
        cam = self.scene3D.camera3D if self.scene3D is not None else None
        if role is None or cam is None:
            return
        tx, tz = -role.x, -role.z
        if cam.locaAtPos is None:
            cam.locaAtPos = Vector3D(tx, 0, tz)
            return
        cam.locaAtPos.x += (tx - cam.locaAtPos.x) * self._follow_speed
        cam.locaAtPos.z += (tz - cam.locaAtPos.z) * self._follow_speed

    def _step_move(self):
        """每帧推进移动/转向，到位后停止并恢复 stand 动作。"""
        role = self.scene3D.mainChar if self.scene3D is not None else None
        if role is None:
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
            return
        role.x += dx / dist * self._move_speed
        role.z += dz / dist * self._move_speed

    def paintGL(self):
        if self.scene3D is not None:
            self._step_move()
            self._follow_camera()
            self.scene3D.update()
