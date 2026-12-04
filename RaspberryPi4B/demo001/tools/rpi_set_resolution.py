"""给树莓派 7寸屏（HDMI-A-2）设置较低分辨率（1280x720），先备份再改。

用法：
    python3 rpi_set_resolution.py 1280 720
    python3 rpi_set_resolution.py 1024 600
    python3 rpi_set_resolution.py restore   # 恢复备份
"""
import os
import shutil
import subprocess
import sys

CFG = '/boot/firmware/config.txt'
BAK = '/home/pan/config.txt.bak_display'
MARK = '# demo001-display-res'


def read_lines():
    with open(CFG, encoding='utf-8', errors='ignore') as f:
        return f.readlines()


def write_lines(lines):
    with open(CFG, 'w', encoding='utf-8') as f:
        f.writelines(lines)


def backup():
    if not os.path.exists(BAK):
        shutil.copy2(CFG, BAK)
        print('backup saved:', BAK)


def set_res(w, h):
    backup()
    lines = read_lines()
    # 移除旧配置
    lines = [x for x in lines if MARK not in x]
    # 追加到 [all] 段末尾（文件末尾）
    lines.append(f'\n{MARK}\n')
    lines.append(f'framebuffer_width={w}\n')
    lines.append(f'framebuffer_height={h}\n')
    # KMS 下用 video= 强制 HDMI-A-2 模式（HDMI 屏）
    lines.append(f'video=HDMI-A-2:{w}x{h}@60\n')
    write_lines(lines)
    print(f'set resolution {w}x{h} in {CFG}')
    print('NEED_REBOOT: sudo reboot')


def restore():
    if os.path.exists(BAK):
        shutil.copy2(BAK, CFG)
        print('restored from backup')
    else:
        print('no backup found')


if __name__ == '__main__':
    if len(sys.argv) == 2 and sys.argv[1] == 'restore':
        restore()
    elif len(sys.argv) == 3:
        set_res(int(sys.argv[1]), int(sys.argv[2]))
    else:
        print(__doc__)
