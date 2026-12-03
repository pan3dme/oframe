"""DEMO 主逻辑：打印欢迎语与当前运行环境信息。"""

import platform


def device_summary() -> dict:
    """返回当前运行环境的基础信息（非树莓派上也能运行）。"""
    return {
        "system": platform.system(),
        "release": platform.release(),
        "machine": platform.machine(),
        "python": platform.python_version(),
    }


def run() -> int:
    print("=" * 44)
    print(" Raspberry Pi 4B DEMO (demo001)")
    print("=" * 44)
    for key, value in device_summary().items():
        print(f"{key:>8}: {value}")
    print("\nHello from Raspberry Pi 4B! 骨架已就绪，后续在此添加功能。")
    return 0
