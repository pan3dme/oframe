"""全面检查 PAN3D 模型数据异常：顶点、骨骼权重、bindPos、坐标系。"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from tools.role_to_glb import parse_role, quat_from_xyz, mat_inv, inverse_trs, build_bones

path = sys.argv[1] if len(sys.argv) > 1 else str(
    Path(__file__).resolve().parent.parent / 'role' / 'x_tds.txt')
r = parse_role(path)
print(f'== {path} ==')
print(f'version={r["version"]} scale={r["scale"]} meshes={len(r["meshes"])} '
      f'actions={len(r["actions"])}')

hier = r['actions'][0]['hierarchy']
bone_count = len(hier)
print(f'bones={bone_count}')

# 网格检查
all_verts = []
for mi, m in enumerate(r['meshes']):
    v = m['verts']
    ids = m['bone_ids']
    wts = m['weights']
    idx = m['indices']
    n = m['n']
    if len(v) != n * 3:
        print(f'  mesh[{mi}] WARN verts len {len(v)} != n*3 {n*3}')
    bounds = [[min(v[i::3]), max(v[i::3])] for i in range(3)]
    bad_w = sum(1 for w in wts if abs(w) > 1.001)
    bad_id = sum(1 for i in ids if i < 0 or i >= bone_count)
    wsum = [sum(wts[i:i+4]) for i in range(0, len(wts), 4)]
    wsum_bad = sum(1 for s in wsum if abs(s - 1.0) > 0.02)
    print(f'  mesh[{mi}] verts={n} tris={len(idx)//3} bounds={[[round(x,1) for x in b] for b in bounds]} '
          f'badWeight={bad_w} badBoneID={bad_id} weightSumBad={wsum_bad}/{len(wsum)}')
    all_verts.extend(v)

print(f'vertex bounds X[{min(all_verts[0::3]):.1f},{max(all_verts[0::3]):.1f}] '
      f'Y[{min(all_verts[1::3]):.1f},{max(all_verts[1::3]):.1f}] '
      f'Z[{min(all_verts[2::3]):.1f},{max(all_verts[2::3]):.1f}]')

# bindPos 检查
bind = r['meshes'][0]['bind']
print(f'bindPos count={len(bind)} (hierarchy={bone_count})')
zero_bind = sum(1 for b in bind if all(abs(x) < 1e-8 for x in b))
print(f'zero bindPos: {zero_bind}')

# 骨骼层级检查
roots = [i for i, h in enumerate(hier) if h['father'] < 0]
print(f'root bones: {roots}')
max_depth = 0
for i in range(bone_count):
    d = 0
    j = i
    while j >= 0 and hier[j]['father'] >= 0 and d < 200:
        j = hier[j]['father']
        d += 1
    max_depth = max(max_depth, d)
print(f'max hierarchy depth: {max_depth}')

# 骨骼静态位置范围
ts = [h['t'] for h in hier]
print(f'bone translate bounds X[{min(t[0] for t in ts):.1f},{max(t[0] for t in ts):.1f}] '
      f'Y[{min(t[1] for t in ts):.1f},{max(t[1] for t in ts):.1f}] '
      f'Z[{min(t[2] for t in ts):.1f},{max(t[2] for t in ts):.1f}]')

# 动作检查
for a in r['actions']:
    nf = len(a['frames'])
    vals = [v for f in a['frames'] for v in f]
    print(f'  anim {a["name"]:12s} frames={nf:3d} vals/range=[{min(vals):.1f},{max(vals):.1f}] '
          f'perFrame={len(a["frames"][0])}')
