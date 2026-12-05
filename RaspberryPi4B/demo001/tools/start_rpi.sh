#!/bin/bash
# Raspberry Pi desktop launcher (double-click from desktop icon)
cd "$(dirname "$0")"
export PYTHONIOENCODING=utf-8
# Native Wayland (labwc) gives Qt a real GL context. Forcing xcb routes through
# Xwayland and PyOpenGL's GLX cache fails -> PAN3D 3D tab renders black.
if [ -z "$WAYLAND_DISPLAY" ] && [ -S /run/user/1000/wayland-0 ]; then
    export XDG_RUNTIME_DIR=/run/user/1000
    export WAYLAND_DISPLAY=wayland-0
fi
if [ -n "$WAYLAND_DISPLAY" ]; then
    unset QT_QPA_PLATFORM
    unset DISPLAY
else
    export QT_QPA_PLATFORM=xcb
    export DISPLAY=${DISPLAY:-:0}
fi
# Load cloud credentials (separate file, avoids .bashrc non-interactive return)
if [ -f "$HOME/.aliyun_env" ]; then
    . "$HOME/.aliyun_env"
fi
# Font scale for 7-inch screen (1.0 = original)
export DEMO_FONT_SCALE=1.35
exec .venv/bin/python main.py > /home/pan/demo001/app_desktop.log 2>&1
