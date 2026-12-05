import re
from ..res.ResCount import ResCount
from OpenGL.GL import *
from OpenGL.GL.shaders import compileShader
from .glsl_compat import downgrade


def build_program(vertex_src, fragment_src):
    """编译+链接 shader，并显式绑定 attribute location。

    GLSL 330 的 layout(location=N) 降级到 120 后 qualifier 丢失，NVIDIA 驱动恰好
    按声明顺序分配 location，树莓派 Mesa 不保证；显式 glBindAttribLocation 后
    VAO/VBO 的 0/1/2/3 通道在两端一致，避免网格线错位成红黑放射条纹。
    """
    if isinstance(vertex_src, (list, tuple)):
        vertex_src = ''.join(vertex_src)
    if isinstance(fragment_src, (list, tuple)):
        fragment_src = ''.join(fragment_src)

    attrs = re.findall(
        r'layout\s*\(\s*location\s*=\s*(\d+)\s*\)\s*in\s+\w+\s+(\w+)\s*;',
        vertex_src)

    v_str = vertex_src.replace('#version 330 core', '')
    f_str = fragment_src.replace('#version 330 core', '')
    v_str = '#version 330 core\n' + v_str
    f_str = '#version 330 core\n' + f_str
    v_str = downgrade(v_str, is_vertex=True)
    f_str = downgrade(f_str, is_vertex=False)

    vs = compileShader(v_str, GL_VERTEX_SHADER)
    fs = compileShader(f_str, GL_FRAGMENT_SHADER)
    prog = glCreateProgram()
    glAttachShader(prog, vs)
    glAttachShader(prog, fs)
    for loc, name in attrs:
        glBindAttribLocation(prog, int(loc), name)
    glLinkProgram(prog)
    if glGetProgramiv(prog, GL_LINK_STATUS) != GL_TRUE:
        raise RuntimeError('shader link failed: %s' % glGetProgramInfoLog(prog))
    return prog


class Shader3D(ResCount):
    def __init__(self, scene):
        super().__init__(scene)
        self.program = None;
        self.paramAry: list = None;
        self.vertex: str = '';
        self.fragment = self.getFragmentShaderString()

    def getVertexShaderString(self):
        return ''

    def getFragmentShaderString(self):
        return ''

    def encode(self, v: str=None, f: str=None):
        if v:
            self.vertex = v
        else:
            self.vertex = self.getVertexShaderString()
        self.program = self.createProgamByStr(self.vertex, self.fragment)

    def createProgamByStr(self, vertex_src, fragment_src):
        return build_program(vertex_src, fragment_src)
