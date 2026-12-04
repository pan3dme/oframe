"""验证 GLSL 330 -> 120 降级转换。"""
import sys
sys.path.insert(0, __file__.rsplit('/', 2)[0] if '/' in __file__ else '.')
from pan3d.program.glsl_compat import downgrade

vert330 = '''#version 330 core

layout (location = 0) in vec3 vertexPosition;
layout (location = 1) in vec2 vertexCoord;

uniform mat4 model;
out vec2 fragmentTexCoord;

void main()
{
    gl_Position = model * vec4(vertexPosition, 1.0);
    fragmentTexCoord = vertexCoord;
}
'''
frag330 = '''#version 330 core
in vec2 fragmentTexCoord;
out vec4 color;
uniform sampler2D imageTexture;

void main() {
    color = texture(imageTexture, fragmentTexCoord);
}
'''
v120 = downgrade(vert330, is_vertex=True)
f120 = downgrade(frag330, is_vertex=False)
print('=== vertex 120 ===\n' + v120)
print('=== fragment 120 ===\n' + f120)
assert '#version 120' in v120 and 'attribute vec3 vertexPosition;' in v120
assert 'varying vec2 fragmentTexCoord;' in v120
assert 'attribute vec2 vertexCoord;' in v120
assert 'out vec4' not in f120
assert 'gl_FragColor' in f120 and 'texture2D(' in f120
assert 'varying vec2 fragmentTexCoord;' in f120

# 复杂案例：Display3dMovieShader（顶点 out vec4 testColor 必须保留为 varying）
from pan3d.role.Display3dMovieShader import Display3dMovieShader
sh = Display3dMovieShader(None)
v2 = downgrade(sh.getVertexShaderString(), is_vertex=True)
f2 = downgrade(sh.getFragmentShaderString(), is_vertex=False)
print('=== movie vertex key lines ===')
print('\n'.join(x for x in v2.splitlines() if 'varying' in x or 'attribute' in x or '#version' in x))
print('=== movie fragment key lines ===')
print('\n'.join(x for x in f2.splitlines() if 'varying' in x or 'gl_FragColor' in x or '#version' in x))
assert 'varying vec4 testColor;' in v2, '顶点 testColor 丢了'
assert 'varying vec4 testColor;' in f2, '片元 testColor 丢了'
assert 'gl_FragColor' in f2 and 'out vec4' not in f2
print('OK: GLSL downgrade works (including Display3dMovieShader)')
