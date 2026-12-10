#!/bin/bash
export XDG_RUNTIME_DIR=/run/user/1000
export WAYLAND_DISPLAY=wayland-0
unset DISPLAY
unset QT_QPA_PLATFORM
export QT_QPA_PLATFORMTHEME=qt5ct
export QT_WAYLAND_DISABLE_WINDOWDECORATION=1
export PYTHONIOENCODING=utf-8

cd /home/pan/demo001
exec .venv/bin/python geo_viewer.py
