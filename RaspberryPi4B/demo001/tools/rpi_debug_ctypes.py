import ctypes, sys
sys.path.insert(0, '/home/pan/minimal3d')
import main

print('main file:', main.__file__)
print('_fn source module:', main._fn.__module__)
lib = ctypes.CDLL('libGL.so.1')
f = getattr(lib, 'glVertexAttribPointer')
print('func type:', type(f), f)
print('module of f:', type(f).__module__)
# 打印 paintGL 的源码行 128
import inspect
lines = inspect.getsource(main.TriGL.paintGL).splitlines()
for i, l in enumerate(lines):
    if 'vertexAttribPointer' in l:
        print('paintGL vertexAttribPointer line:', l.strip())
