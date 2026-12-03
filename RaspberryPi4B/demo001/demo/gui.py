"""Tkinter GUI for the Raspberry Pi 4B demo skeleton."""

import platform
import tkinter as tk

from .app import device_summary

_FONT = "Segoe UI" if platform.system() == "Windows" else "DejaVu Sans"
_LABELS = (
    ("system", "System"),
    ("release", "Kernel"),
    ("machine", "Architecture"),
    ("python", "Python"),
)


def _refresh(text_vars: dict) -> None:
    values = device_summary()
    for key, var in text_vars.items():
        var.set(values[key])


def create_window() -> tk.Tk:
    """构建窗口并返回 Tk 根对象（不进入事件循环，便于测试）。"""
    root = tk.Tk()
    root.title("Raspberry Pi 4B DEMO")
    root.geometry("520x380")
    root.minsize(520, 380)
    root.configure(bg="#f0f2f5")

    header = tk.Frame(root, bg="#1a73e8", height=88)
    header.pack(fill=tk.X)
    header.pack_propagate(False)
    tk.Label(header, text="Raspberry Pi 4B DEMO", bg="#1a73e8", fg="#ffffff",
             font=(_FONT, 18, "bold")).pack(pady=(18, 2))
    tk.Label(header, text="demo001  |  Python skeleton", bg="#1a73e8", fg="#d8e8ff",
             font=(_FONT, 10)).pack()

    card = tk.Frame(root, bg="#ffffff", padx=18, pady=16)
    tk.Label(card, text="Environment", bg="#ffffff", fg="#333333",
             font=(_FONT, 12, "bold"), anchor="w").pack(fill=tk.X, pady=(0, 10))

    values = device_summary()
    text_vars = {}
    for key, label in _LABELS:
        row = tk.Frame(card, bg="#ffffff")
        row.pack(fill=tk.X, pady=4)
        tk.Label(row, text=label, width=14, anchor="w", bg="#ffffff", fg="#666666",
                 font=(_FONT, 10)).pack(side=tk.LEFT)
        var = tk.StringVar(value=values[key])
        tk.Label(row, textvariable=var, anchor="w", bg="#ffffff", fg="#222222",
                 font=(_FONT, 10)).pack(side=tk.LEFT)
        text_vars[key] = var

    bar = tk.Frame(root, bg="#f0f2f5")
    bar.pack(fill=tk.X, side=tk.BOTTOM, padx=16, pady=(0, 16))
    tk.Button(bar, text="Exit", width=10, relief=tk.FLAT, bg="#dfe4ea", fg="#333333",
              font=(_FONT, 10), command=root.destroy).pack(side=tk.RIGHT)
    tk.Button(bar, text="Refresh", width=10, relief=tk.FLAT, bg="#1a73e8", fg="#ffffff",
              font=(_FONT, 10), command=lambda: _refresh(text_vars)).pack(
                  side=tk.RIGHT, padx=(0, 8))
    card.pack(fill=tk.BOTH, expand=True, padx=16, pady=16)
    return root


def run() -> int:
    create_window().mainloop()
    return 0
