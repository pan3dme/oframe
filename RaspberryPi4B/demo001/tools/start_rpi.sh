#!/bin/bash
# 树莓派启动脚本：桌面图标双击运行
cd "$(dirname "$0")"
export DISPLAY=${DISPLAY:-:0}
export PYTHONIOENCODING=utf-8
export QT_QPA_PLATFORM=xcb
# 加载阿里云凭证（独立文件，不经 .bashrc 的非交互 return 保护）
if [ -f "$HOME/.aliyun_env" ]; then
    . "$HOME/.aliyun_env"
fi
# 小屏字体放大（7寸屏文字太小；改这里数字即可，1.0=原始大小）
export DEMO_FONT_SCALE=1.35
# 记录崩溃日志，便于排查 3D 页问题
exec .venv/bin/python main.py > /home/pan/demo001/app_desktop.log 2>&1
