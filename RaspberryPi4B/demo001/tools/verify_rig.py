"""验证层级骨骼 GLB（*_rig.glb）与平级烘焙 GLB（*_native.glb）渲染等价。

模拟 glTF skinning：顶点最终位置 = Σ w_j * (jointGlobal_j * IBM_j * vertex)
其中 jointGlobal 由节点父子链累积 local TRS 得到，IBM 从 GLB 读取。
与 role_to_glb.skin_matrices 的烘焙矩阵逐元素对比。
"""
import json
import math
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import role_to_glb as ex
from pan3d.core.Matrix3D import Matrix3D


def read_glb(path):
    data = open(path, 'rb').read()
    js_len, js_type = struct.unpack_from('<I4s', data, 12)
    js = json.loads(data[20:20 + js_len])
    bn_off = 20 + js_len
    bn_len, bn_type = struct.unpack_from('<I4s', data, bn_off)
    return js, data[bn_off + 8:bn_off + 8 + bn_len]


def acc_floats(g, blob, idx):
    a = g['accessors'][idx]
    bv = g['bufferViews'][a['bufferView']]
    off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
    n = a['count']
    comp = a['componentType']
    typ = a['type']
    width = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}[typ]
    fmt = '<%df' % (n * width) if comp == 5126 else '<%dI' % (n * width)
    vals = struct.unpack_from(fmt, blob, off)
    return [vals[i:i + width] for i in range(0, len(vals), width)]


def quat_mat(q):
    x, y, z, w = q
    m = Matrix3D()
    mm = m.m
    mm[0][0] = 1 - 2 * (y * y + z * z); mm[0][1] = 2 * (x * y + z * w); mm[0][2] = 2 * (x * z - y * w)
    mm[1][0] = 2 * (x * y - z * w); mm[1][1] = 1 - 2 * (x * x + z * z); mm[1][2] = 2 * (y * z + x * w)
    mm[2][0] = 2 * (x * z + y * w); mm[2][1] = 2 * (y * z - x * w); mm[2][2] = 1 - 2 * (x * x + y * y)
    return m


def node_local(node):
    m = Matrix3D()
    if 'rotation' in node:
        m = quat_mat(node['rotation'])
    if 'translation' in node:
        m.appendTranslation(*node['translation'])
    return m


def main(rig_path, role_path, action_name):
    g, blob = read_glb(rig_path)
    role = ex.parse_role(role_path)
    act = next(a for a in role['actions'] if a['name'] == action_name)
    n = len(act['hierarchy'])
    meshes = role['meshes']
    palette, _ = ex.build_palette(meshes)
    flat = ex.skin_matrices(act, meshes, n, palette)

    ai = next(i for i, a in enumerate(g['animations']) if a['name'] == action_name)
    anim = g['animations'][ai]
    # 采样输出按 (node, path) 归组
    anim_data = {}
    for ch in anim['channels']:
        node_i = ch['target']['node']
        path = ch['target']['path']
        sam = anim['samplers'][ch['sampler']]
        anim_data[(node_i, path)] = acc_floats(g, blob, sam['output'])

    # 逐帧：从节点 local TRS 累积 jointGlobal（root 的 -90X 已作为静态 rotation）
    maxdiff = 0.0
    for fi in range(len(act['frames'])):
        globals_ = {}
        def walk(node_i, parent_gl):
            node = g['nodes'][node_i]
            rot = anim_data.get((node_i, 'rotation'))
            pos = anim_data.get((node_i, 'translation'))
            local = node_local(node)
            if rot or pos:
                local = Matrix3D()
                r = rot[fi] if rot else node.get('rotation', [0, 0, 0, 1])
                local = quat_mat(r)
                t = pos[fi] if pos else node.get('translation', [0, 0, 0])
                local.appendTranslation(*t)
            world = local.clone()
            if parent_gl is not None:
                world.append(parent_gl)
            globals_[node_i] = world
            for c in node.get('children', []):
                walk(c, world)
        for root_i in g['scenes'][0]['nodes']:
            if g['nodes'][root_i].get('mesh') is not None:
                continue
            walk(root_i, None)

        for si, skin in enumerate(g['skins']):
            ibm = acc_floats(g, blob, skin['inverseBindMatrices'])
            for bi, node_i in enumerate(skin['joints']):
                ji = next((k for k, (mi, gg) in enumerate(palette) if mi == si and gg == bi), None)
                if ji is None:
                    continue   # 该骨骼未被任何顶点使用
                m = globals_[node_i].clone()
                bm = Matrix3D()
                for c in range(4):
                    for r in range(4):
                        bm.m[c][r] = ibm[bi][c * 4 + r]
                m.prepend(bm)
                got = ex.glm_to_gltf(m)
                want = flat[fi][ji]
                for k in range(16):
                    maxdiff = max(maxdiff, abs(got[k] - want[k]))

    print(f'{os.path.basename(rig_path)} {action_name}: maxdiff={maxdiff:.8f}')
    print('OK: hierarchical rig matches flat bake' if maxdiff < 1e-2 else 'MISMATCH!')


if __name__ == '__main__':
    ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'res', 'export', 'x_tds_rig.glb'),
         sys.argv[2] if len(sys.argv) > 2 else os.path.join(ROOT, 'role', 'x_tds.txt'),
         sys.argv[3] if len(sys.argv) > 3 else 'walk')
