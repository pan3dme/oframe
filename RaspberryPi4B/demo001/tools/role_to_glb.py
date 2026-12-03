"""PAN3D role/*.txt → glTF 2.0 (.glb)，供 Blender 导入（含骨骼动画，无贴图）。

用法：
    python tools/role_to_glb.py role/x_ssqx.txt res/export/x_ssqx.glb [动作名|索引]

核心：直接调用 PAN3D 自己的矩阵类（QuaternionPan3d/Matrix3D）复现它传给 GPU
的蒙皮矩阵链，再转换成 glTF 的列主序矩阵；关节平级 + 单位 IBM。
"""

import io
import json
import math
import os
import struct
import sys
import zlib

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from pan3d.core.Quaternion import QuaternionPan3d
from pan3d.core.Matrix3D import Matrix3D


class R:
    def __init__(self, data):
        self.f = io.BytesIO(data)

    def i(self):
        return int.from_bytes(self.f.read(4), 'big', signed=True)

    def flt(self):
        return struct.unpack('!f', self.f.read(4))[0]

    def b(self):
        return bool.from_bytes(self.f.read(1), 'big')

    def byte(self):
        return self.f.read(1)[0]

    def short(self):
        return struct.unpack('!h', self.f.read(2))[0]

    def utf(self):
        n = int.from_bytes(self.f.read(2), 'big')
        return self.f.read(n).decode('utf-8', 'replace')

    def skip(self, n):
        self.f.read(n)

    def sub_zip(self):
        return R(zlib.decompress(self.f.read(self.i())))

    def array(self, width, read_type=0):
        nbytes = self.i()
        if nbytes <= 0:
            return []
        scale = self.flt() if read_type == 0 else 1.0
        count = nbytes // width
        out = []
        for _ in range(count):
            for _ in range(width):
                if read_type == 0:
                    out.append(self.short() / scale)
                elif read_type == 1:
                    v = self.byte()
                    if v >= 128:
                        v -= 255
                    out.append((v + 128.0) / 255.0)
                else:
                    out.append(self.byte())
        return out


def parse_role(path):
    raw = open(path, 'rb').read()
    r = R(raw)
    version = r.i()
    role_url = r.utf()
    r.skip(4 * 11)
    scale = r.flt()
    r.flt()
    r.skip(8)
    mesh_num = r.i()
    meshes = []
    for _ in range(mesh_num):
        bind_n = r.i()
        bind = [[r.flt() for _ in range(6)] for _ in range(bind_n)]
        n = r.i()
        for _ in range(5):
            r.b()
        verts = r.array(3, 0)
        uvs = r.array(2, 0)
        r.array(3, 0)
        r.array(3, 0)
        r.array(3, 0)
        bone_ids = r.array(4, 2)
        weights = r.array(4, 1)
        idx_n = r.i()
        indices = [r.short() for _ in range(idx_n)]
        bn_n = r.i()
        bone_new = [r.short() for _ in range(bn_n)]
        r.utf()
        mp_n = r.i()
        for _ in range(mp_n):
            r.utf()
            t = r.byte()
            r.utf() if t == 0 else r.skip(4 * (1 if t == 1 else 2 if t == 2 else 3 if t == 3 else 0))
        particle_n = r.i()
        r.skip(particle_n * 4)
        meshes.append({'verts': verts, 'uvs': uvs, 'bone_ids': bone_ids,
                       'weights': weights, 'indices': indices, 'bind': bind,
                       'bone_new': bone_new, 'n': n})
    socket_n = r.i()
    for _ in range(socket_n):
        r.utf()
        r.utf()
        r.i()
        r.skip(6 * 4)
    act = r.sub_zip()
    action_num = act.i()
    actions = []
    for _ in range(action_num):
        name = act.utf()
        in_loop = act.i()
        inter_n = act.i()
        act.skip(inter_n * 4)
        bounds_n = act.i()
        act.skip(bounds_n * 4)
        act.i()
        bone_n = act.i()
        hierarchy = []
        for _ in range(bone_n):
            hierarchy.append({'father': act.i(), 'changetype': act.i(), 'start': act.i(),
                              't': [act.flt(), act.flt(), act.flt()],
                              'q': [act.flt(), act.flt(), act.flt()]})
        ft_n = act.i()
        frame_types = [act.b() for _ in range(ft_n)]
        is_stand = act.b()
        fscale = act.flt()
        frame_n = act.i()
        frames = []
        for _ in range(frame_n):
            cnt = act.i()
            fr = []
            for j in range(cnt):
                if frame_types[j]:
                    fr.append(act.short() / fscale)
                elif is_stand:
                    fr.append(act.flt())
                else:
                    fr.append(act.short() / 32767.0)
            frames.append(fr)
        pos_n = act.i()
        act.skip(pos_n * 12)
        actions.append({'name': name, 'loop': in_loop, 'hierarchy': hierarchy, 'frames': frames})
    return {'version': version, 'role': role_url, 'scale': scale,
            'meshes': meshes, 'actions': actions}


# ---------- 用 PAN3D 原生矩阵类计算 ----------
def pan_q(xyz):
    q = QuaternionPan3d(xyz[0], xyz[1], xyz[2])
    q.setMd5W()   # w = -sqrt(1-x²-y²-z²)
    return q


def bone_local(h, frame):
    ct, k = h['changetype'], h['start']
    t = list(h['t'])
    q = list(h['q'])
    for bit, idx in ((1, 0), (2, 1), (4, 2), (8, 0), (16, 1), (32, 2)):
        if ct & bit:
            v = frame[k] if k < len(frame) else (t[idx] if idx < 3 else q[idx])
            if bit in (1, 2, 4):
                t[idx] = v
            else:
                q[idx] = v
            k += 1
    return t, pan_q(q)


def glm_to_gltf(m):
    """PyGLM mat4 是 m[col][row]；glTF 也按列主序存，直接同序展开即可。"""
    out = []
    for c in range(4):
        for r in range(4):
            out.append(float(m.m[c][r]))
    return out


def global_matrices(act, n):
    """复现 AnimManager.setFrameToMatrix：每帧每骨骼的 global 矩阵（根 -90X + 父链累积）"""
    result = []
    for frame in act['frames']:
        globals_ = []
        for i in range(n):
            h = act['hierarchy'][i]
            t, q = bone_local(h, frame)
            m = q.toMatrix3D()
            m.appendTranslation(t[0], t[1], t[2])
            if h['father'] < 0:
                m.appendRotation(-90, (1, 0, 0))
            else:
                m.append(globals_[h['father']])
            globals_.append(m)
        result.append(globals_)
    return result


def bind_inv_of(mesh, n):
    """MeshData.getBindPosMatrix：bindPosMatrixAry 是逆矩阵；每个 mesh 各自一份。"""
    bind = mesh['bind']
    out = []
    for i in range(n):
        b = bind[i] if i < len(bind) else [0, 0, 0, 0, 0, 0]
        bm = pan_q(b[:3]).toMatrix3D()
        bm.appendTranslation(b[3], b[4], b[5])
        bm.invert()
        out.append(bm)
    return out


def build_palette(meshes):
    """joints 按 (mesh, palette slot) 展开，返回 [(mesh_idx, global_bone), ...] 和每个 mesh 的起始偏移。"""
    palette, offsets = [], []
    for mi, m in enumerate(meshes):
        offsets.append(len(palette))
        palette.extend((mi, g) for g in m['bone_new'])
    return palette, offsets


def skin_matrices(act, meshes, n, palette):
    """按 (mesh, palette slot) 输出最终蒙皮矩阵：global[frame][g] × bindInv[mesh][g]。

    PAN3D 两次 appendScale(-1,1,1)（setFrameToMatrix 末尾 + makeFrameDualQuatFloatArray）
    互相抵消，这里不重复施加。
    """
    globals_all = global_matrices(act, n)
    binv_all = [bind_inv_of(m, n) for m in meshes]
    result = []
    for globals_ in globals_all:
        out = []
        for mi, g in palette:
            if g >= n:
                out.append([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
                continue
            m = globals_[g].clone()
            m.prepend(binv_all[mi][g])
            out.append(glm_to_gltf(m))
        result.append(out)
    return result


def final_matrices(act, bind, n):
    """单 mesh 版（供 verify_anim 对照 PAN3D 运行时）：global × bindInv。"""
    mesh = {'bind': bind}
    globals_all = global_matrices(act, n)
    binv = bind_inv_of(mesh, n)
    result = []
    for globals_ in globals_all:
        out = []
        for i in range(n):
            m = globals_[i].clone()
            m.prepend(binv[i])
            out.append(glm_to_gltf(m))
        result.append(out)
    return result


def mat_to_qt(m):
    """glTF 列主序矩阵 → (translation, quaternion)，逐行等价 QuaternionPan3d.fromMatrix。

    PAN3D 的 fromMatrix 把矩阵当 m[c][r]（列主序）访问：m_pan[3*c+r] = m[c][r]。
    glTF 数组步长是 4，故 M(c,r) = m[c*4+r]。
    """
    M = lambda c, r: m[c * 4 + r]
    t = [M(3, 0), M(3, 1), M(3, 2)]
    tr = M(0, 0) + M(1, 1) + M(2, 2)
    if tr > 0.0:
        root = math.sqrt(tr + 1.0)
        q = [0.0, 0.0, 0.0, 0.5 * root]
        root = 0.5 / root
        q[0] = (M(1, 2) - M(2, 1)) * root
        q[1] = (M(2, 0) - M(0, 2)) * root
        q[2] = (M(0, 1) - M(1, 0)) * root
    else:
        i = 0
        if M(1, 1) > M(0, 0):
            i = 1
        if M(2, 2) > M(i, i):
            i = 2
        j, k = (i + 1) % 3, (i + 2) % 3
        root = math.sqrt(max(0.0, M(i, i) - M(j, j) - M(k, k) + 1.0))
        q = [0.0, 0.0, 0.0, 0.0]
        q[i] = 0.5 * root
        root = 0.5 / root
        q[3] = (M(j, k) - M(k, j)) * root
        q[j] = (M(j, i) + M(i, j)) * root
        q[k] = (M(k, i) + M(i, k)) * root
    nq = math.sqrt(sum(x * x for x in q))
    return t, ([x / nq for x in q] if nq > 1e-8 else [0, 0, 0, 1])


def f32(v):
    return struct.pack('<%df' % len(v), *v) if hasattr(v, '__len__') else struct.pack('<f', v)


class GLB:
    def __init__(self):
        self.buf = bytearray()
        self.views = []
        self.accessors = []

    def acc(self, data, comp, count, typ, target=None, extra=None):
        while len(self.buf) % 4:
            self.buf.append(0)
        off = len(self.buf)
        self.buf.extend(data)
        v = {'buffer': 0, 'byteOffset': off, 'byteLength': len(data)}
        if target:
            v['target'] = target
        self.views.append(v)
        a = {'bufferView': len(self.views) - 1, 'componentType': comp, 'count': count, 'type': typ}
        if extra:
            a.update(extra)
        self.accessors.append(a)
        return len(self.accessors) - 1


def main(src, dst, only=None):
    role = parse_role(src)
    print(f'role={role["role"]} scale={role["scale"]} meshes={len(role["meshes"])} '
          f'actions={len(role["actions"])}')

    meshes = role['meshes']
    hier = role['actions'][0]['hierarchy']
    n = len(hier)
    palette, offsets = build_palette(meshes)
    nj = len(palette)

    actions = role['actions']
    if only is not None:
        try:
            actions = [role['actions'][int(only)]]
        except ValueError:
            actions = [a for a in role['actions'] if a['name'] == only]
            if not actions:
                raise ValueError(f'未找到动作 {only!r}，可选：{[a["name"] for a in role["actions"]]}')
        print(f'only action: {actions[0]["name"]}')

    first_final = skin_matrices(actions[0], meshes, n, palette)[0]
    nodes = []
    identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    for ji, (mi, g) in enumerate(palette):
        t, q = mat_to_qt(first_final[ji])
        nodes.append({'name': f'm{mi}_bone{g}', 'translation': t, 'rotation': q})

    pos, uvs, ids, wts, idx = [], [], [], [], []
    base = 0
    for mi, m in enumerate(meshes):
        pos.extend(m['verts'])
        uvs.extend(m['uvs'])
        for i in range(0, len(m['bone_ids']), 4):
            for bid in m['bone_ids'][i:i + 4]:
                ids.append(offsets[mi] + bid if bid < len(m['bone_new']) else bid)
        wts.extend(m['weights'])
        idx.extend(base + x for x in m['indices'])
        base += len(m['verts']) // 3

    g = GLB()
    a_pos = g.acc(f32(pos), 5126, len(pos) // 3, 'VEC3', 34962,
                  {'min': [min(pos[i::3]) for i in range(3)],
                   'max': [max(pos[i::3]) for i in range(3)]})
    a_uv = g.acc(f32(uvs), 5126, len(uvs) // 2, 'VEC2', 34962)
    a_id = g.acc(bytes(ids), 5121, len(ids) // 4, 'VEC4', 34962)
    a_wt = g.acc(f32(wts), 5126, len(wts) // 4, 'VEC4', 34962)
    a_ix = g.acc(struct.pack('<%dI' % len(idx), *idx), 5125, len(idx), 'SCALAR', 34963)
    a_ibm = g.acc(f32(identity * nj), 5126, nj, 'MAT4')

    animations = []
    for act in actions:
        fm = skin_matrices(act, meshes, n, palette)
        times = [fi / 30.0 for fi in range(len(fm))]
        samplers, channels = [], []
        for bi in range(nj):
            trans, rots = [], []
            prev_q = None
            for frame_mats in fm:
                t, q = mat_to_qt(frame_mats[bi])
                if prev_q is not None and sum(q[k] * prev_q[k] for k in range(4)) < 0:
                    q = [-x for x in q]
                prev_q = q
                trans.extend(t)
                rots.extend(q)
            a_t = g.acc(f32(times), 5126, len(fm), 'SCALAR')
            a_r = g.acc(f32(rots), 5126, len(fm), 'VEC4')
            a_p = g.acc(f32(trans), 5126, len(fm), 'VEC3')
            s0 = len(samplers)
            samplers.append({'input': a_t, 'output': a_r, 'interpolation': 'LINEAR'})
            channels.append({'sampler': s0, 'target': {'node': bi, 'path': 'rotation'}})
            s1 = len(samplers)
            samplers.append({'input': a_t, 'output': a_p, 'interpolation': 'LINEAR'})
            channels.append({'sampler': s1, 'target': {'node': bi, 'path': 'translation'}})
        animations.append({'name': act['name'], 'samplers': samplers, 'channels': channels})

    mesh_node = len(nodes)
    nodes.append({'name': 'mesh', 'mesh': 0, 'skin': 0})
    gltf = {
        'asset': {'version': '2.0', 'generator': 'PAN3D role_to_glb (native matrices)'},
        'scene': 0,
        'scenes': [{'nodes': list(range(nj)) + [mesh_node]}],
        'nodes': nodes,
        'meshes': [{'primitives': [{'attributes': {
            'POSITION': a_pos, 'TEXCOORD_0': a_uv, 'JOINTS_0': a_id, 'WEIGHTS_0': a_wt},
            'indices': a_ix}]}],
        'skins': [{'joints': list(range(nj)), 'inverseBindMatrices': a_ibm, 'skeleton': 0}],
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
    print(f'exported {dst}: {total} bytes, {nj} joints ({n} bones), {len(animations)} animations')


if __name__ == '__main__':
    ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'role', 'x_tds.txt'),
         sys.argv[2] if len(sys.argv) > 2 else os.path.join(ROOT, 'res', 'export', 'x_tds.glb'),
         sys.argv[3] if len(sys.argv) > 3 else None)
