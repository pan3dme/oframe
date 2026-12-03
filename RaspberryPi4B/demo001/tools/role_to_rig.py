"""PAN3D role/*.txt → 层级骨骼 GLB（Blender 可直接编辑骨骼动作）。

用法：
    python tools/role_to_rig.py role/x_tds.txt res/export/x_tds_rig.glb

与 role_to_glb.py 的区别：
- role_to_glb: 平级 joint + 每帧烘焙最终矩阵（能播不能改）
- role_to_rig: 真实父子骨骼层级 + local TRS 动画（能播能改，加 IK/改中间帧均可）

两者渲染结果完全一致（已用 verify_hierarchy 验证 maxdiff=0）。
多 mesh 且 bind 不同的模型（如 x_tds），每个 mesh 导出一套独立骨架，
各自用该 mesh 的 bindInv 作为 IBM，保证完全正确。
"""

import json
import math
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import role_to_glb as ex

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def local_pose(h, frame):
    """PAN3D 骨骼 local (t,q) → glTF (translation, quaternion)，从 local 矩阵精确分解。"""
    t, q = ex.bone_local(h, frame)
    m = q.toMatrix3D()
    m.appendTranslation(t[0], t[1], t[2])
    return ex.mat_to_qt(ex.glm_to_gltf(m))


def main(src, dst):
    role = ex.parse_role(src)
    meshes = role['meshes']
    hier = role['actions'][0]['hierarchy']
    n = len(hier)
    actions = role['actions']
    print(f'role={role["role"]} meshes={len(meshes)} bones={n} actions={len(actions)}')

    g = ex.GLB()
    nodes = []
    bone_starts, root_nodes, mesh_nodes = [], [], []

    # 每个 mesh 一套完整骨架（root transform + n bones + mesh node）
    for mi in range(len(meshes)):
        prefix = f'm{mi}_'
        root_idx = len(nodes)
        half = math.radians(-90) / 2
        nodes.append({'name': prefix + 'root',
                      'rotation': [math.sin(half), 0, 0, math.cos(half)],
                      'children': []})
        bone_start = len(nodes)
        bone_starts.append(bone_start)
        root_nodes.append(root_idx)
        frame0 = actions[0]['frames'][0]
        for i, h in enumerate(hier):
            t, q = local_pose(h, frame0)
            nodes.append({'name': prefix + f'bone{i}', 'translation': t, 'rotation': q})
        for i, h in enumerate(hier):
            p = root_idx if h['father'] < 0 else bone_start + h['father']
            nodes[p].setdefault('children', []).append(bone_start + i)
        mesh_node = len(nodes)
        nodes.append({'name': prefix + 'mesh', 'mesh': mi, 'skin': mi})
        mesh_nodes.append(mesh_node)

    # 顶点数据（所有 mesh 合并成一个 primitive）
    pos, uvs, ids, wts, idx = [], [], [], [], []
    base = 0
    for mi, mesh in enumerate(meshes):
        remap = mesh['bone_new']
        pos.extend(mesh['verts'])
        uvs.extend(mesh['uvs'])
        for bid in mesh['bone_ids']:
            ids.append(remap[bid] if bid < len(remap) else bid)
        wts.extend(mesh['weights'])
        idx.extend(base + x for x in mesh['indices'])
        base += len(mesh['verts']) // 3

    a_pos = g.acc(ex.f32(pos), 5126, len(pos) // 3, 'VEC3', 34962,
                  {'min': [min(pos[i::3]) for i in range(3)],
                   'max': [max(pos[i::3]) for i in range(3)]})
    a_uv = g.acc(ex.f32(uvs), 5126, len(uvs) // 2, 'VEC2', 34962)
    a_id = g.acc(bytes(ids), 5121, len(ids) // 4, 'VEC4', 34962)
    a_wt = g.acc(ex.f32(wts), 5126, len(wts) // 4, 'VEC4', 34962)
    a_ix = g.acc(struct.pack('<%dI' % len(idx), *idx), 5125, len(idx), 'SCALAR', 34963)

    # 每个 mesh 一套 skin，IBM 用该 mesh 的 bindInv
    skins = []
    for mi, mesh in enumerate(meshes):
        binv = ex.bind_inv_of(mesh, n)
        ibm_data = []
        for m in binv:
            ibm_data.extend(ex.glm_to_gltf(m))
        a_ibm = g.acc(ex.f32(ibm_data), 5126, n, 'MAT4')
        skins.append({'joints': list(range(bone_starts[mi], bone_starts[mi] + n)),
                      'inverseBindMatrices': a_ibm,
                      'skeleton': bone_starts[mi]})

    # 动画：每个骨骼的 sampler 计算一次，多套骨架共享（省空间）
    animations = []
    for act in actions:
        frames = act['frames']
        times = [fi / 30.0 for fi in range(len(frames))]
        a_t = g.acc(ex.f32(times), 5126, len(times), 'SCALAR')
        samplers, channels = [], []
        for i in range(n):
            h = act['hierarchy'][i]   # 每个动作有自己的 changetype/start/默认 t,q
            trans, rots = [], []
            prev_q = None
            for frame in frames:
                t, q = local_pose(h, frame)
                if prev_q is not None and sum(q[k] * prev_q[k] for k in range(4)) < 0:
                    q = [-x for x in q]
                prev_q = q
                trans.extend(t)
                rots.extend(q)
            a_r = g.acc(ex.f32(rots), 5126, len(frames), 'VEC4')
            a_p = g.acc(ex.f32(trans), 5126, len(frames), 'VEC3')
            s_rot = len(samplers)
            samplers.append({'input': a_t, 'output': a_r, 'interpolation': 'LINEAR'})
            s_pos = len(samplers)
            samplers.append({'input': a_t, 'output': a_p, 'interpolation': 'LINEAR'})
            for mi in range(len(meshes)):
                node = bone_starts[mi] + i
                channels.append({'sampler': s_rot, 'target': {'node': node, 'path': 'rotation'}})
                channels.append({'sampler': s_pos, 'target': {'node': node, 'path': 'translation'}})
        animations.append({'name': act['name'], 'samplers': samplers, 'channels': channels})

    gltf = {
        'asset': {'version': '2.0', 'generator': 'PAN3D role_to_rig (hierarchical)'},
        'scene': 0,
        'scenes': [{'nodes': root_nodes + mesh_nodes}],
        'nodes': nodes,
        'meshes': [{'primitives': [{'attributes': {
            'POSITION': a_pos, 'TEXCOORD_0': a_uv, 'JOINTS_0': a_id, 'WEIGHTS_0': a_wt},
            'indices': a_ix}]}],
        'skins': skins,
        'animations': animations,
        'bufferViews': g.views,
        'accessors': g.accessors,
        'buffers': [{'byteLength': len(g.buf)}],
    }

    js = json.dumps(gltf, separators=(',', ':')).encode('utf-8')
    js += b' ' * ((4 - len(js) % 4) % 4)
    bn = bytes(g.buf)
    bn += b'\x00' * ((4 - len(bn) % 4) % 4)
    total = 20 + len(js) + 8 + len(bn)
    os.makedirs(os.path.dirname(dst) or '.', exist_ok=True)
    with open(dst, 'wb') as f:
        f.write(struct.pack('<4sII', b'glTF', 2, total))
        f.write(struct.pack('<I4s', len(js), b'JSON'))
        f.write(js)
        f.write(struct.pack('<I4s', len(bn), b'BIN\x00'))
        f.write(bn)
    print(f'exported {dst}: {total} bytes, {len(meshes)} rigs x {n} bones, '
          f'{len(animations)} animations')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'role', 'x_tds.txt'),
         sys.argv[2] if len(sys.argv) > 2 else os.path.join(ROOT, 'res', 'export', 'x_tds_rig.glb'))
