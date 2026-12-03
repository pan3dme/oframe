#!/usr/bin/env python3
"""树莓派 4B DEMO：复刻桌面端功能，两个模块独立、可切换。

模块一：数据分析（AnalysisPage + 卫星地图）
模块二：功能中心（LeftPanel：登录/设备详情/列表/功能/地图/牛羊/记录/电量/指令/道路地名）

原项目左右并排的 QSplitter 在这里改为顶层 QTabWidget，一次只显示一个模块，
点顶部标签即可切换；3D 场景用 NullScene 桩替代（本项目不启用 3D 引擎）。
"""

import sys

from PyQt6.QtWidgets import QApplication, QMainWindow, QTabWidget, QStatusBar

from config import settings
from crowui import theme
from crowui.leftpages.analysis_page import AnalysisPage
from crowui.leftpanel import LeftPanel
from crowui.null_scene import NullScene
from crowui.wx_api import WxApi


class MainWindow(QMainWindow):
    def __init__(self):
        super().__init__()
        settings.current_mode = "small_2d"
        self.setWindowTitle("牛羊GPS管理 - 双模块版")
        # 7 寸 HDMI 触摸屏通常为 1024x600：小屏时占满可用区域，大屏保持原尺寸
        screen = QApplication.primaryScreen()
        if screen is not None:
            geo = screen.availableGeometry()
            if geo.width() <= 1280 or geo.height() <= 720:
                self.setGeometry(geo)
            else:
                self.setGeometry(100, 50, 1440, 860)
        else:
            self.setGeometry(100, 50, 1440, 860)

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
        self.tabs.addTab(self.left_panel, "功能中心")
        self.tabs.setCurrentIndex(1)  # 默认进功能中心（登录页）


def main() -> int:
    app = QApplication(sys.argv)
    theme.apply_app_style(app)
    win = MainWindow()
    win.show()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
