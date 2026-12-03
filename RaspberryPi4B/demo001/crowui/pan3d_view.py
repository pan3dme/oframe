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

        self.timer = QTimer(self)
        self.timer.setInterval(16)
        self.timer.timeout.connect(self.gl.update)
        self.timer.start()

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
        role.curentAction = 'stand'
        self.scene3D.displayRoleList.append(role)
        self.scene3D.mainChar = role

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

    def paintGL(self):
        if self.scene3D is not None:
            self.scene3D.update()
