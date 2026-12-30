#!/usr/bin/env python3
"""树莓派 4B DEMO：复刻桌面端功能，两个模块独立、可切换。

模块一：数据分析（AnalysisPage + 卫星地图）
模块二：设备中心（LeftPanel：登录/设备详情/列表/功能/地图/牛羊/记录/电量/指令/道路地名）

原项目左右并排的 QSplitter 在这里改为顶层 QTabWidget，一次只显示一个模块，
点顶部标签即可切换；3D 场景用 NullScene 桩替代（本项目不启用 3D 引擎）。
"""

import os
import sys

from PyQt6.QtWidgets import (
    QApplication, QMainWindow, QTabWidget, QStatusBar, QWidget, QPushButton
)

from config import settings
from crowui import theme
from crowui.ai_chat_page import AiChatPage
from crowui.leftpages.analysis_page import AnalysisPage
from crowui.leftpanel import LeftPanel
from crowui.lora_page import LoRaPage
from crowui.null_scene import NullScene
from crowui.serial_page import SerialPage
from crowui.wx_api import WxApi


class MainWindow(QMainWindow):
    def __init__(self):
        super().__init__()
        settings.current_mode = "small_2d"
        self.setWindowTitle("牛羊GPS管理 - 双模块版")
        # PC 上保持固定窗口（不占满）；仅 7 寸 HDMI 屏（约 1024x600 横屏）时占满
        screen = QApplication.primaryScreen()
        geo = screen.availableGeometry() if screen is not None else None
        if geo is not None and geo.width() <= 1100 and geo.height() <= 700 and geo.width() > geo.height():
            self.setGeometry(geo)
        else:
            self.setGeometry(100, 30,1024,860 )

        self.api = WxApi()
        self.scene = NullScene()
        self.status = QStatusBar()
        self.setStatusBar(self.status)

        def notify(msg):
            self.status.showMessage(str(msg), 8000)
            print("[提示]", msg)

        self.tabs = QTabWidget()
        # 触摸友好的切换标签：加大点击区域与字号
        self.tabs.setStyleSheet(
            "QTabBar::tab { min-width: 160px; min-height: 44px; font-size: 15px; }")
        self.setCentralWidget(self.tabs)

        self.analysis_page = AnalysisPage(self.api, notify=notify)
        self.left_panel = LeftPanel(self.api, self.scene)

        self.tabs.addTab(self.analysis_page, "数据分析")
        self.tabs.addTab(self.left_panel, "设备中心")
        # 3D 页懒加载：程序启动时不要创建 OpenGL 上下文和 16ms 刷新定时器。
        # 树莓派 Mesa 软渲染扛不住常驻 3D，首次点击该页时才构建。
        self._pan3d_view = None
        self.tabs.addTab(QWidget(), "3D视屏")
        # USB 串口页：显示单片机输出，可发送文本
        self.serial_page = SerialPage()
        self.tabs.addTab(self.serial_page, "串口")
        # LoRa 页：ESP32 CENTEN 完整中继引擎（PAN3029 + BLE GATT + 云端上下行）
        self.lora_page = LoRaPage(api=self.api, notify=notify)
        self.tabs.addTab(self.lora_page, "LoRa")
        # AI 语音对话页：USB 麦克风 + Vosk 离线识别 + 国内大模型 + 耳机播报
        self.ai_chat_page = AiChatPage()
        self.tabs.addTab(self.ai_chat_page, "AI对话")
        self.tabs.currentChanged.connect(self._on_tab_changed)
        self.tabs.setCurrentIndex(5)  # 默认进 AI 对话页

        # 全屏后系统窗口按钮消失，保留一个应用内退出按钮（仅全屏可见）
        self.exit_btn = QPushButton('退出', self)
        self.exit_btn.setFont(theme.font(11, True))
        self.exit_btn.setMinimumSize(64, 40)
        self.exit_btn.setStyleSheet(
            'QPushButton{background:#EF5350;color:#ffffff;'
            'border:1px solid #C62828;border-radius:20px;font-weight:bold;}'
            'QPushButton:pressed{background:#C62828;}')
        self.exit_btn.clicked.connect(self.close)
        self.exit_btn.hide()

    def closeEvent(self, event):
        try:
            self.serial_page.cleanup()
        except Exception:
            pass
        try:
            self.lora_page.cleanup()
        except Exception:
            pass
        try:
            self.ai_chat_page.cleanup()
        except Exception:
            pass
        super().closeEvent(event)

    def resizeEvent(self, event):
        super().resizeEvent(event)
        self._sync_exit_button()

    def showEvent(self, event):
        super().showEvent(event)
        self._sync_exit_button()

    def _sync_exit_button(self):
        visible = self.isFullScreen()
        self.exit_btn.setVisible(visible)
        if visible:
            self.exit_btn.move(self.width() - self.exit_btn.width() - 8, 6)
            self.exit_btn.raise_()

    def _on_tab_changed(self, index):
        if self.tabs.tabText(index) == "3D视屏" and self._pan3d_view is None:
            # Qt 槽函数里抛异常会 qFatal abort 进程（无 traceback），必须自己 catch。
            import traceback
            try:
                # 3D 页统一使用独立区域地图查看器；保留数据分析/设备中心页签。
                from geo_viewer import GeoViewer
                self._pan3d_view = GeoViewer()
                placeholder = self.tabs.widget(index)
                self.tabs.removeTab(index)
                self.tabs.insertTab(index, self._pan3d_view, "3D视屏")
                self.tabs.setCurrentIndex(index)
                placeholder.deleteLater()
            except Exception:
                p = 'res/local_cache/simple3d.log'
                try:
                    import os
                    os.makedirs(os.path.dirname(p), exist_ok=True)
                    with open(p, 'a', encoding='utf-8') as f:
                        f.write('TAB_CREATE_ERROR:\n' + traceback.format_exc())
                except Exception:
                    pass


_LOCK_FD = None


def acquire_single_instance():
    """树莓派单实例锁：避免开机自启与桌面图标同时拉起两个进程争抢 PAN3029/SPI/GPIO。"""
    global _LOCK_FD
    if not sys.platform.startswith('linux'):
        return True
    try:
        import fcntl
    except ImportError:
        return True
    try:
        fd = os.open('/tmp/demo001_main.lock', os.O_CREAT | os.O_RDWR, 0o666)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            return False
        try:
            os.ftruncate(fd, 0)
            os.write(fd, str(os.getpid()).encode('ascii'))
        except OSError:
            pass
        # 不设为可继承：restart_app 走 os.execve 替换自身时锁随旧镜像关闭，
        # 新镜像再重新加锁；避免新进程拿到旧锁 fd 后自己锁死自己。
        _LOCK_FD = fd
        return True
    except OSError:
        return True


def main() -> int:
    if not acquire_single_instance():
        print('[BOOT] 已有实例在运行，本次启动退出（避免 LoRa/GPIO 冲突）', flush=True)
        return 0
    app = QApplication(sys.argv)
    theme.apply_app_style(app)
    win = MainWindow()
    if sys.platform.startswith('linux'):
        win.showFullScreen()
        win._sync_exit_button()
    else:
        win.show()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
