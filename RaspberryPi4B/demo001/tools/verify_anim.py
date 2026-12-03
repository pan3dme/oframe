"""独立复现 PAN3D 运行时矩阵链，和 role_to_glb 导出的第一帧做对比。

用法：uv run --python 3.12 --no-project --with PyGLM python tools/verify_anim.py role/yezhu.txt walk
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import role_to_glb as ex
from pan3d.core.Quaternion import QuaternionPan3d
from pan3d.core.Matrix3D import Matrix3D


def pan3d_runtime_matrices(act, bind, n):
    """逐行对照 AnimManager.setFrameToMatrix + AnimDataProcessMesh.makeArrBoneQPAry"""
    frame = act['frames'][0]
    # --- frameToBone ---
    bones = []
    for i, h in enumerate(act['hierarchy']):
        b = {'father': h['father']}
        ct, k = h['changetype'], h['start']
        for key, default, bit in (('tx', h['t'][0], 1), ('ty', h['t'][1], 2), ('tz', h['t'][2], 4),
                                  ('qx', h['q'][0], 8), ('qy', h['q'][1], 16), ('qz', h['q'][2], 32)):
            if ct & bit:
                b[key] = frame[k] if k < len(frame) else default
                k += 1
            else:
                b[key] = default
        bones.append(b)

    # --- setFrameToMatrix ---
    frameMatrixAry = []
    for b in bones:
        Q0 = QuaternionPan3d(b['qx'], b['qy'], b['qz'])
        Q0.w = -(1 - (Q0.x ** 2 + Q0.y ** 2 + Q0.z ** 2)) ** 0.5 if (1 - (Q0.x ** 2 + Q0.y ** 2 + Q0.z ** 2)) > 0 else 0
        m = Q0.toMatrix3D()
        m.appendTranslation(b['tx'], b['ty'], b['tz'])
        if b['father'] == -1:
            m.appendRotation(-90, (1, 0, 0))
        else:
            m.append(frameMatrixAry[b['father']])
        frameMatrixAry.append(m)
    for m in frameMatrixAry:
        m.appendScale(-1, 1, 1)

    # --- conleMatrixArr + prepend bindInv ---
    conleM = [m.clone() for m in frameMatrixAry]
    for j in range(len(conleM)):
        bm = ex.pan_q(bind[j][:3]).toMatrix3D()
        bm.appendTranslation(bind[j][3], bind[j][4], bind[j][5])
        bm.invert()
        conleM[j].prepend(bm)

    # --- makeFrameDualQuatFloatArray: appendScale(-1,1,1) 后取 q/p ---
    results = []
    for j in range(len(conleM)):
        m = conleM[j].clone()
        m.appendScale(-1, 1, 1)
        q = ex.QuaternionPan3d()
        q.fromMatrix(m)
        p = m.position()
        results.append(([p.x, p.y, p.z], [q.x, q.y, q.z, q.w]))
    return results


def main(path, action_name):
    role = ex.parse_role(path)
    act = next(a for a in role['actions'] if a['name'] == action_name)
    bind = role['meshes'][0]['bind']
    n = len(act['hierarchy'])

    runtime = pan3d_runtime_matrices(act, bind, n)
    exported = ex.final_matrices(act, bind, n)[0]
    exported_trs = [ex.mat_to_qt(m) for m in exported]

    max_t_err = 0.0
    max_q_err = 0.0
    for i in range(n):
        rt, rq = runtime[i]
        et, eq = exported_trs[i]
        # 四元数 q/-q 等价
        if sum(rq[k] * eq[k] for k in range(4)) < 0:
            eq = [-x for x in eq]
        for k in range(3):
            max_t_err = max(max_t_err, abs(rt[k] - et[k]))
        for k in range(4):
            max_q_err = max(max_q_err, abs(rq[k] - eq[k]))

    print(f'bones={n} max_translation_error={max_t_err:.6f} max_quaternion_error={max_q_err:.6f}')
    if max_t_err < 1e-4 and max_q_err < 1e-4:
        print('OK: exporter matches PAN3D runtime')
    else:
        print('MISMATCH!')
        for i in range(min(5, n)):
            print(f'  bone {i}: runtime t={[round(x,3) for x in runtime[i][0]]} export t={[round(x,3) for x in exported_trs[i][0]]}')


if __name__ == '__main__':
    ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'role', 'yezhu.txt'),
         sys.argv[2] if len(sys.argv) > 2 else 'walk')
