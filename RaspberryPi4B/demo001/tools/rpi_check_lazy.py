"""验证树莓派上 3D 懒加载：import main 时不加载 pan3d 模块。"""
import sys
sys.path.insert(0, '/home/pan/demo001')
import main
loaded = [k for k in sys.modules if k.startswith('pan3d')]
print('pan3d modules loaded at startup:', len(loaded))
assert len(loaded) == 0, '启动时加载了 3D 模块: %s' % loaded[:5]
print('OK: 3D lazily loaded')
