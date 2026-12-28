import os
import subprocess
import sys

script_file = sys.argv[1]
out_png = sys.argv[2]
with open(script_file, 'r', encoding='utf-8') as f:
    script = f.read().strip()
here = os.path.dirname(os.path.abspath(__file__))
ctl = os.path.join(here, '_vnc_ctl.py')
py = sys.executable
flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0) | getattr(subprocess, 'DETACHED_PROCESS', 0)
subprocess.Popen([py, ctl, 'do', script, out_png], cwd=os.path.dirname(here),
                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                 creationflags=flags)
print('SENT', out_png)
