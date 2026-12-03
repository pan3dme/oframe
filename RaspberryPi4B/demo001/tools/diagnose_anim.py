"""诊断 PAN3D 角色动画数据：骨骼层级一致性、关键帧合理性。"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from tools.role_to_glb import parse_role, bone_pose

path = sys.argv[1] if len(sys.argv) > 1 else str(
    Path(__file__).resolve().parent.parent / 'role' / 'x_ssqx.txt')
r = parse_role(path)
hier0 = r['actions'][0]['hierarchy']
print(f'actions={len(r["actions"])}  bones(action0)={len(hier0)}')
print(f'father0[:20]={[h["father"] for h in hier0[:20]]}')

for a in r['actions']:
    h = a['hierarchy']
    same = len(h) == len(hier0) and all(
        x['father'] == y['father'] for x, y in zip(h, hier0))
    print(f'{a["name"]:12s} bones={len(h):3d} frames={len(a["frames"]):3d} '
          f'hierarchy_same={same}')

# 第一帧 vs 静态姿势差异
a = r['actions'][0]
fr = a['frames'][0]
diffs = []
for bi in range(min(len(a['hierarchy']), 10)):
    t, q = bone_pose(a['hierarchy'], fr, bi)
    h = a['hierarchy'][bi]
    dt = max(abs(t[k] - h['t'][k]) for k in range(3))
    dq = max(abs(q[k] - [-0, 0, 0, 1][k]) for k in range(4))
    print(f'bone[{bi}] t={[round(x,3) for x in t]} q={[round(x,3) for x in q]} '
          f'static_t={[round(x,3) for x in h["t"]]} dt={dt:.3f}')
    diffs.append(dt)

# 关键帧数值范围
allv = [v for f in a['frames'] for v in f]
print(f'frame values: min={min(allv):.4f} max={max(allv):.4f} '
      f'count_per_frame={[len(f) for f in a["frames"][:5]]}')
print(f'frame_types len={len(a["frames"][0])}')
