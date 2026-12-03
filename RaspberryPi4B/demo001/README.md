# Raspberry Pi 4B DEMO (demo001)

从 `d:/oframesrc/python` 复刻的桌面端功能，按树莓派 4B 使用场景调整为**两个独立模块、可切换**：

| 模块 | 内容 |
|---|---|
| 数据分析 | 原项目左模块 `AnalysisPage`：统计概览、技能弹窗、卫星地图、设备组偏好、日志同步 |
| 功能中心 | 原项目右模块 `LeftPanel`：登录、设备详情/列表、功能列表、地图中心、牛羊、云端记录、电量、DTU 指令、道路地名、设置 |

**唯一区别**：原项目是左右并排的 `QSplitter`，这里改成顶层 `QTabWidget`，两个模块各自占满窗口，点顶部标签切换；3D 场景未启用，用 `crowui/null_scene.py` 空桩保持接口兼容。

## 目录结构

```
demo001/
├── main.py              # 入口：QTabWidget 两个可切换模块
├── config.py            # 轻量配置（去掉 pan3d 依赖）
├── coord_transform.py   # 坐标转换
├── crowui/              # 从原项目复刻的 UI/网络层
│   ├── leftpanel.py     # 功能中心总控
│   ├── wx_api.py        # WxApi（HTTP + OTS，异步回调中心）
│   ├── wx_codec.py / theme.py / ots_sync.py / battery_swap.py / sat_map_widget.py
│   ├── null_scene.py    # 3D 场景空桩
│   ├── leftpages/       # 全部页面与分析弹窗
│   └── icons/           # 底部导航图标
├── res/local_cache/     # 本地 SQLite/缓存（首次运行会自动建库）
└── pyproject.toml
```

## 环境与依赖

- Python 3.9+，依赖 `PyQt6`、`requests`、`tablestore`，见 `pyproject.toml`
- 登录走 OTS 直查 `sys_user`，需要在环境变量中配置 `ALIYUN_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_SECRET`（与原项目一致）；不配置则登录功能不可用，但程序可启动
- 树莓派 4B 4GB 内存足够；有桌面环境或 VNC 才能显示 Qt 窗口

## 运行

Windows（当前环境）：

```bash
python main.py
```

树莓派 4B：

```bash
sudo apt install python3-pyqt6 python3-requests
pip3 install tablestore
python3 main.py
```

首次启动默认进入「功能中心」登录页；登录后可用底部 4 个 Tab 切换设备详情/列表/功能/地图。点顶部「数据分析」切换模块。

## 说明

- 未复刻：`display3d/`、`pan3d/`（3D 引擎）、`crowui/submenu/`（已下线的老右面板）、图片拼图实验
- `battery_swap_cache.json` 等缓存会按原项目路径在本目录自动生成/读取
- 原 tkinter 骨架仍保留在 `demo/` 目录，已不作为入口
