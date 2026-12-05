# -*- coding: utf-8 -*-
"""GLSL 3.30 -> 1.20 运行时降级，兼容树莓派 Mesa（只支持到 GLSL 1.40/ES 3.00）。

在着色器编译入口统一调用 downgrade(src, is_vertex)，避免逐个改着色器文件和动态模板。
"""
import re


def _lines(src):
    if isinstance(src, (list, tuple)):
        return list(src)
    return src.splitlines(True)


def downgrade(src, is_vertex=False):
    """把 GLSL 330 core 源码降级为 GLSL 120；非 330 源码原样返回。

    is_vertex=True 时保留 out 为 varying（顶点→片元传递）；
    片元里的 out vec4 则丢弃，改用 gl_FragColor。
    """
    lines = _lines(src)
    text = ''.join(lines)
    if '#version 330' not in text:
        return src

    out = []
    for line in lines:
        s = line.strip()
        indent = line[:len(line) - len(line.lstrip())]

        # 版本行
        if s.startswith('#version 330'):
            out.append('#version 120\n')
            continue

        # GLSL ES 精度限定符在桌面 GLSL 120 是保留字：
        # NVIDIA 驱动容忍，树莓派 Mesa 会直接报 "illegal use of reserved word `precision'"，
        # 导致材质 shader 编译失败、角色加载中断。桌面版默认高精度，直接丢弃。
        if s.startswith('precision '):
            continue

        # layout(location=N) in TYPE NAME; -> attribute TYPE NAME;
        m = re.match(r'^layout\s*\(\s*location\s*=\s*\d+\s*\)\s*in\s+(.+);', s)
        if m:
            out.append(f'{indent}attribute {m.group(1)};\n')
            continue

        # layout(location=N) out TYPE NAME; -> varying TYPE NAME;
        m = re.match(r'^layout\s*\(\s*location\s*=\s*\d+\s*\)\s*out\s+(.+);', s)
        if m:
            out.append(f'{indent}varying {m.group(1)};\n')
            continue

        # 片元 out vec4 <name>; -> 丢弃（用 gl_FragColor）
        # 顶点 out 必须保留为 varying（传给片元）
        if not is_vertex and re.match(r'^out\s+vec4\s+\w+\s*;', s):
            continue

        # in / out vecX/float/... -> varying
        m = re.match(r'^(out|in)\s+(vec[234]|float|int|mat[234])\s+(\w+)\s*;', s)
        if m:
            out.append(f'{indent}varying {m.group(2)} {m.group(3)};\n')
            continue

        # texture(...) -> texture2D(...)
        if 'texture(' in line:
            line = re.sub(r'\btexture\s*\(', 'texture2D(', line)

        # 片元赋值 color = -> gl_FragColor =
        if not is_vertex and re.match(r'^\s*color\s*=', line):
            line = re.sub(r'\bcolor\s*=', 'gl_FragColor =', line, count=1)

        out.append(line)

    result = ''.join(out)
    return result.splitlines(True) if isinstance(src, (list, tuple)) else result
