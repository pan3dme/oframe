#!/bin/bash
cd "$(dirname "$0")"
export DISPLAY=${DISPLAY:-:0}
export PYTHONIOENCODING=utf-8
export QT_QPA_PLATFORM=xcb
exec /home/pan/demo001/.venv/bin/python main.py
