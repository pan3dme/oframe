# -*- coding: utf-8 -*-
"""
全局统一 UI 主题模块
====================
整个项目的颜色 / 字体 / 控件样式都从这里取，禁止在业务代码里硬编码色值。
改配色只需要改这一个文件。

设计风格：对齐微信小程序 cowsheepwechat（rpx 按 2rpx=1px 折算）
- 操作按钮主色：Google 蓝 #1A73E8（小程序 index.wxss）
- Tab 栏 / 功能网格 / 登录按钮：微信绿 #07C160（custom-tab-bar / features.wxss / login.wxss）
- 中性色：浅灰背景 + 白色卡片 + 深灰文字
"""

import os
import re

from PyQt6.QtCore import QEvent, QObject, Qt
from PyQt6.QtGui import QFont, QIcon, QColor, QPalette
from PyQt6.QtWidgets import QAbstractItemView, QWidget

from .touch_scroll import TouchScrollManager

# ==================== 色板 ====================

# 主色（Google 蓝，操作按钮；小程序 index.wxss #1a73e8）
PRIMARY          = "#1A73E8"   # 主色：按钮、选中、强调
PRIMARY_HOVER    = "#1765CC"   # 主色悬停
PRIMARY_PRESSED  = "#1558B0"   # 主色按下
PRIMARY_LIGHT    = "#E8F0FE"   # 主色浅底（悬停高亮底色）

# 微信绿（Tab 栏选中 / 功能网格 / 登录与确认按钮；小程序 #07c160）
GREEN            = "#07C160"
GREEN_HOVER      = "#06AD56"
GREEN_DISABLED   = "#A8E6C0"   # 登录按钮禁用态（login.wxss）
GREEN_BORDER     = "#D4EDDA"   # 功能网格按钮描边（features.wxss）
GREEN_BG_A       = "#F0FAF5"   # 功能网格渐变起点
GREEN_BG_B       = "#E8F8EF"   # 功能网格渐变终点

# Tab 栏（custom-tab-bar 规格）
TAB_TEXT         = "#999999"   # 未选中文字
TAB_SELECTED     = GREEN       # 选中文字（selectedColor #07c160）
TAB_BORDER       = "#EEEEEE"   # 顶部分隔线

# 背景与卡片
BG               = "#F0F2F5"   # 面板/窗口背景（小程序 index.wxss #f0f2f5）
CARD_BG          = "#FFFFFF"   # 卡片背景
CARD_BORDER      = "#E2E8F0"   # 卡片描边
CARD_HOVER_BG    = "#F8FAFF"   # 卡片悬停底色
CARD_HOVER_BORDER = PRIMARY    # 卡片悬停描边

# 危险操作（注销登入）
DANGER           = "#EF5350"
DANGER_HOVER     = "#E53935"

# 图标目录（小程序 images/ 下复制的 tabBar 图标）
ICON_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'icons')


def tab_icon(name):
    """取 tabBar 图标（如 'tab_home'）"""
    path = os.path.join(ICON_DIR, name + '.png')
    return QIcon(path) if os.path.exists(path) else QIcon()

# 文字
TEXT_MAIN        = "#1E293B"   # 标题 / 主要文字
TEXT_NAV         = "#334155"   # 导航按钮文字
TEXT_SECONDARY   = "#64748B"   # 次要信息
TEXT_MUTED       = "#94A3B8"   # 弱化信息（占位、未链接等）

# 分隔线与滚动条
DIVIDER          = "#E2E8F0"
SCROLL_TRACK     = "#F1F5F9"
SCROLL_HANDLE    = "#CBD5E1"
SCROLL_HANDLE_HOVER = "#94A3B8"

# 字体：Windows 用微软雅黑；Linux（树莓派）自动选中文字体，避免中文显示方框
import sys as _sys
if _sys.platform.startswith('win'):
    FONT_FAMILY = "Microsoft YaHei"
else:
    FONT_FAMILY = "Droid Sans Fallback"   # 树莓派 apt 已装的中文字体


import os as _os
try:
    FONT_SCALE = float(_os.getenv('DEMO_FONT_SCALE', '1.0'))
except ValueError:
    FONT_SCALE = 1.0


def font(size, bold=False):
    """统一字体入口：theme.font(11) / theme.font(14, bold=True)
    DEMO_FONT_SCALE 环境变量可整体放大字号（树莓派小屏用）。"""
    weight = QFont.Weight.Bold if bold else QFont.Weight.Normal
    return QFont(FONT_FAMILY, max(8, int(round(size * FONT_SCALE))), weight)


# ==================== 控件样式（QSS） ====================

# 顶部导航按钮（可勾选：选中即当前页面，主色填充）
NAV_BUTTON_QSS = f"""
    QPushButton {{
        background-color: {CARD_BG};
        color: {TEXT_NAV};
        border: 1px solid {CARD_BORDER};
        border-radius: 8px;
        font-size: 13px;
        font-weight: bold;
        padding: 8px 12px;
        min-height: 40px;
    }}
    QPushButton:hover {{
        background-color: {PRIMARY_LIGHT};
        color: {PRIMARY};
        border: 1px solid {PRIMARY};
    }}
    QPushButton:pressed {{
        background-color: {PRIMARY_LIGHT};
        color: {PRIMARY_PRESSED};
        border: 1px solid {PRIMARY_PRESSED};
    }}
    QPushButton:checked {{
        background-color: {PRIMARY};
        color: white;
        border: 1px solid {PRIMARY};
    }}
"""

# 主操作按钮（编辑 / 获取数据 / 返回 等，Google 蓝）
PRIMARY_BUTTON_QSS = f"""
    QPushButton {{
        background-color: {PRIMARY};
        color: white;
        border: none;
        border-radius: 6px;
        padding: 5px 14px;
    }}
    QPushButton:hover {{
        background-color: {PRIMARY_HOVER};
    }}
    QPushButton:pressed {{
        background-color: {PRIMARY_PRESSED};
    }}
"""

# 绿色确认按钮（登录 / 弹窗确认，微信绿胶囊，对标 login.wxss: 高80rpx 圆角46rpx）
GREEN_BUTTON_QSS = f"""
    QPushButton {{
        background-color: {GREEN};
        color: white;
        border: none;
        border-radius: 23px;
        padding: 8px 24px;
        min-height: 30px;
    }}
    QPushButton:hover {{
        background-color: {GREEN_HOVER};
    }}
    QPushButton:disabled {{
        background-color: {GREEN_DISABLED};
    }}
"""

# 紧凑工具栏按钮（顶部筛选栏等）：padding 与字号/尺寸匹配，文字不会被裁切。
# 大胶囊 GREEN_BUTTON_QSS/GRAY_BUTTON_QSS 的 padding:8px 24px + min-height:30px
# 只适合弹窗底部大按钮，套到 64x26 的小按钮上会把文字挤出显示区。
COMPACT_GREEN_BUTTON_QSS = f"""
    QPushButton {{
        background-color: {GREEN};
        color: white;
        border: 1px solid {GREEN};
        border-radius: 7px;
        padding: 0 14px;
        font-size: 12px;
        font-weight: 600;
    }}
    QPushButton:hover {{ background-color: {GREEN_HOVER}; border-color: {GREEN_HOVER}; }}
    QPushButton:pressed {{ background-color: #059B4D; border-color: #059B4D; }}
    QPushButton:disabled {{ background-color: {GREEN_DISABLED}; border-color: {GREEN_DISABLED}; }}
"""

COMPACT_GRAY_BUTTON_QSS = f"""
    QPushButton {{
        background-color: {CARD_BG};
        color: {TEXT_SECONDARY};
        border: 1px solid {CARD_BORDER};
        border-radius: 7px;
        padding: 0 12px;
        font-size: 12px;
        font-weight: 600;
    }}
    QPushButton:hover {{
        background-color: {GREEN_BG_A};
        border-color: {GREEN};
        color: {GREEN};
    }}
    QPushButton:pressed {{ background-color: {PRIMARY_LIGHT}; }}
    QPushButton:disabled {{ color: {TEXT_MUTED}; background-color: {SCROLL_TRACK}; }}
"""

# 灰色次要按钮（弹窗"取消"等，对标 features.wxss .track-btn-gray #999）
GRAY_BUTTON_QSS = f"""
    QPushButton {{
        background-color: #999999;
        color: white;
        border: none;
        border-radius: 23px;
        padding: 8px 24px;
        min-height: 30px;
    }}
    QPushButton:hover {{
        background-color: #8A8A8A;
    }}
"""

# 危险操作按钮（注销登入，红色）
DANGER_BUTTON_QSS = f"""
    QPushButton {{
        background-color: {DANGER};
        color: white;
        border: none;
        border-radius: 6px;
        padding: 5px 14px;
    }}
    QPushButton:hover {{
        background-color: {DANGER_HOVER};
    }}
"""

# 场景浮层按钮（覆盖在 3D/2D 地图上，半透明深色玻璃风）
OVERLAY_BUTTON_QSS = """
    QPushButton {
        background-color: rgba(15, 23, 42, 180);
        color: white;
        border: 1px solid rgba(255, 255, 255, 60);
        border-radius: 6px;
        font-size: 12px;
        padding: 4px 10px;
    }
    QPushButton:hover {
        background-color: rgba(15, 23, 42, 230);
        border: 1px solid rgba(255, 255, 255, 120);
    }
    QPushButton:pressed {
        background-color: rgba(2, 6, 23, 240);
    }
"""

# 可悬停的列表卡片（设备卡片 / 牛羊卡片）
CARD_QSS = f"""
    QFrame {{
        background-color: {CARD_BG};
        border: 1px solid {CARD_BORDER};
        border-radius: 10px;
    }}
    QFrame:hover {{
        background-color: {CARD_HOVER_BG};
        border: 1px solid {PRIMARY};
    }}
"""

# 静态卡片（详情页信息卡，无悬停）
CARD_STATIC_QSS = f"""
    QFrame {{
        background-color: {CARD_BG};
        border: 1px solid {CARD_BORDER};
        border-radius: 10px;
    }}
"""

# 滚动区域 + 滚动条（全局统一）
SCROLLBAR_QSS = f"""
    QScrollArea {{
        border: none;
        background-color: transparent;
    }}
    QScrollBar:vertical {{
        border: none;
        background: {SCROLL_TRACK};
        width: 14px;
        border-radius: 7px;
    }}
    QScrollBar::handle:vertical {{
        background: {SCROLL_HANDLE};
        border-radius: 7px;
        min-height: 40px;
    }}
    QScrollBar::handle:vertical:hover {{
        background: {SCROLL_HANDLE_HOVER};
    }}
    QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical {{
        height: 0px;
    }}
    QScrollBar:horizontal {{
        border: none;
        background: {SCROLL_TRACK};
        height: 14px;
        border-radius: 7px;
    }}
    QScrollBar::handle:horizontal {{
        background: {SCROLL_HANDLE};
        border-radius: 7px;
        min-width: 40px;
    }}
    QScrollBar::handle:horizontal:hover {{
        background: {SCROLL_HANDLE_HOVER};
    }}
    QScrollBar::add-line:horizontal, QScrollBar::sub-line:horizontal {{
        width: 0px;
    }}
"""

# 数据表格
TABLE_QSS = f"""
    QTableWidget {{
        background-color: {CARD_BG};
        border: 1px solid {CARD_BORDER};
        border-radius: 8px;
        gridline-color: {DIVIDER};
        color: {TEXT_MAIN};
    }}
    QTableWidget::item {{
        padding: 5px;
    }}
    QTableWidget::item:selected {{
        background-color: {PRIMARY};
        color: white;
    }}
    QHeaderView::section {{
        background-color: {BG};
        color: {TEXT_SECONDARY};
        padding: 8px;
        border: none;
        border-bottom: 1px solid {CARD_BORDER};
        font-weight: bold;
    }}
"""

# 页面堆叠容器
STACK_QSS = f"""
    QStackedWidget {{
        background-color: {CARD_BG};
        border: 1px solid {CARD_BORDER};
        border-radius: 10px;
    }}
"""


# ==================== 下拉框（QComboBox）防黑屏 ====================
# QComboBox 弹出的列表是 Qt 内部顶层窗口 QComboBoxPrivateContainer(Qt::Popup)。
# Windows 深色主题 / 远程桌面 / 与 3D OpenGL 场景合成时，这个窗口偶发整块发黑、
# 条目文字看不见（"下拉常会黑"，时好时坏，不是数据问题）。
# 只修弹出层，不给 QComboBox 本体套样式，避免原生下拉箭头被 QSS 吃掉。

# 直接设给 popup 内的 view（顶层窗口不保证继承 app 样式的后代选择器）
COMBO_POPUP_QSS = f"""
    QAbstractItemView {{
        background-color: {CARD_BG};
        color: {TEXT_MAIN};
        border: 1px solid {CARD_BORDER};
        border-radius: 4px;
        selection-background-color: {PRIMARY_LIGHT};
        selection-color: {PRIMARY};
        outline: none;
        padding: 2px;
        font-size: 12px;
    }}
    QAbstractItemView::item {{
        min-height: 36px;
        padding: 6px 10px;
    }}
    QAbstractItemView::item:selected {{
        background-color: {PRIMARY_LIGHT};
        color: {PRIMARY};
    }}
"""

# 应用级样式：后代选择器覆盖所有页面/弹窗的 QComboBox 弹出层
APP_COMBO_QSS = f"""
    QComboBox QAbstractItemView {{
        background-color: {CARD_BG};
        color: {TEXT_MAIN};
        border: 1px solid {CARD_BORDER};
        selection-background-color: {PRIMARY_LIGHT};
        selection-color: {PRIMARY};
        outline: none;
    }}
    QComboBox QAbstractItemView::item {{ min-height: 36px; padding: 6px 10px; }}
    QComboBox QAbstractItemView::item:selected {{
        background-color: {PRIMARY_LIGHT};
        color: {PRIMARY};
    }}
"""


class _ComboPopupFix(QObject):
    """全局事件过滤器：下拉窗口每次显示前强制浅色、不透明。
    setAutoFillBackground + 关闭 WA_TranslucentBackground 可绕过 DWM/OpenGL
    合成失败导致的整窗黑块；palette 兜底深色主题下的黑底黑字。"""

    def eventFilter(self, obj, event):
        if (event.type() == QEvent.Type.Show and isinstance(obj, QWidget)
                and obj.isWindow()
                and 'QComboBox' in obj.metaObject().className()):
            self._fix(obj)
        return super().eventFilter(obj, event)

    @staticmethod
    def _fix(popup):
        popup.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, False)
        popup.setAutoFillBackground(True)
        pal = popup.palette()
        pal.setColor(QPalette.ColorRole.Window, QColor(CARD_BG))
        pal.setColor(QPalette.ColorRole.Base, QColor(CARD_BG))
        pal.setColor(QPalette.ColorRole.Text, QColor(TEXT_MAIN))
        pal.setColor(QPalette.ColorRole.Highlight, QColor(PRIMARY_LIGHT))
        pal.setColor(QPalette.ColorRole.HighlightedText, QColor(PRIMARY))
        popup.setPalette(pal)
        for view in popup.findChildren(QAbstractItemView):
            view.setAutoFillBackground(True)
            view.setPalette(pal)
            # 顶层 popup 窗口不一定继承 app 的后代选择器，显式再设一次
            if not view.styleSheet():
                view.setStyleSheet(COMBO_POPUP_QSS)


class _FontScaleFix(QObject):
    """全局字体放大过滤器：控件首次显示时，把它自己的 QSS 里
    font-size: Npx 按 FONT_SCALE 放大后重设一次（打标记避免重复）。
    只对 DEMO_FONT_SCALE != 1.0 生效。"""

    def eventFilter(self, obj, event):
        if (FONT_SCALE != 1.0 and event.type() == QEvent.Type.Show
                and isinstance(obj, QWidget)
                and not getattr(obj, '_font_scaled', False)):
            try:
                obj._font_scaled = True
                qss = obj.styleSheet()
                if qss and 'font-size' in qss:
                    def _boost(m):
                        return 'font-size: %dpx' % max(8, int(round(int(m.group(1)) * FONT_SCALE)))
                    obj.setStyleSheet(re.sub(r'font-size\s*:\s*(\d+)px', _boost, qss))
                # QSS 没显式设字号的控件，用 QFont 放大
                f = obj.font()
                f.setPointSize(max(8, int(round(f.pointSize() * FONT_SCALE))))
                obj.setFont(f)
            except Exception:
                pass
        return super().eventFilter(obj, event)


def apply_app_style(app):
    """应用入口（QApplication 创建后、窗口创建前）调用一次：
    全局下拉样式 + 防黑屏事件过滤器 + 字体放大（DEMO_FONT_SCALE）
    + 7 寸触摸滑动滚动。"""
    app.setStyleSheet(APP_COMBO_QSS)
    fix = _ComboPopupFix(app)
    app.installEventFilter(fix)
    app._combo_popup_fix = fix      # 持有引用，防止被 GC
    if FONT_SCALE != 1.0:
        font_fix = _FontScaleFix(app)
        app.installEventFilter(font_fix)
        app._font_scale_fix = font_fix
    touch_fix = TouchScrollManager(app)
    app.installEventFilter(touch_fix)
    app._touch_scroll_fix = touch_fix
    return fix
