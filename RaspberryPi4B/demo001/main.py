#!/usr/bin/env python3
"""树莓派 4B DEMO：复刻桌面端功能，两个模块独立、可切换。

模块一：数据分析（AnalysisPage + 卫星地图）
模块二：设备中心（LeftPanel：登录/设备详情/列表/功能/地图/牛羊/记录/电量/指令/道路地名）

原项目左右并排的 QSplitter 在这里改为顶层 QTabWidget，一次只显示一个模块，
点顶部标签即可切换；3D 场景用 NullScene 桩替代（本项目不启用 3D 引擎）。
"""

import sys

from PyQt6.QtWidgets import QApplication, QMainWindow, QTabWidget, QStatusBar, QWidget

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
        self.tabs.currentChanged.connect(self._on_tab_changed)
        self.tabs.setCurrentIndex(1)  # 默认进设备中心（登录页）

    def _on_tab_changed(self, index):
        if self.tabs.tabText(index) == "3D视屏" and self._pan3d_view is None:
            # Qt 槽函数里抛异常会 qFatal abort 进程（无 traceback），必须自己 catch。
            import traceback
            try:
                # 两端默认都用 PAN3D 原类显示 role/yezhu.txt 骨骼动画野猪；
                # DEMO_3D=simple 可切回轻量方块场景（老树莓派软渲染兜底）。
                import os
                engine = os.environ.get('DEMO_3D', 'simple' if os.getenv('DEMO_NO_PAN3D') == '1' else 'pan3d').lower()
                if engine == 'pan3d':
                    from crowui.pan3d_view import Pan3DView
                    self._pan3d_view = Pan3DView()
                else:
                    from crowui.simple3d_view import Simple3DView
                    self._pan3d_view = Simple3DView()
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


def main() -> int:
    app = QApplication(sys.argv)
    theme.apply_app_style(app)
    win = MainWindow()
    win.show()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
