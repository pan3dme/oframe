"""逐字段打印角色文件解析位置，定位 yezhu 与 x_tds 的格式差异。"""

import io
import struct
import sys
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from tools.role_to_glb import R


def diag(path):
    raw = Path(path).read_bytes()
    r = R(raw)
    print(f'== {path} size={len(raw)} ==')
    print(f'version={r.i()} at {r.f.tell()}')
    print(f'roleURL={r.utf()} at {r.f.tell()}')
    r.skip(44)
    print(f'scale={r.flt():.3f} at {r.f.tell()}')
    r.flt()
    r.skip(8)
    mesh_num = r.i()
    print(f'meshNum={mesh_num} at {r.f.tell()}')
    for mi in range(mesh_num):
        bind_n = r.i()
        r.skip(bind_n * 24)
        n = r.i()
        flags = [r.b() for _ in range(5)]
        print(f'  mesh[{mi}] bind={bind_n} verts={n} flags={flags} at {r.f.tell()}')
        for name, rt in (('verts', 0), ('uvs', 0), ('normals', 0), ('tangents', 0),
                         ('bitangents', 0), ('boneID', 2), ('weight', 1)):
            nb = r.i()
            if nb > 0 and rt == 0:
                r.flt()
            r.skip(nb)
            print(f'    {name}: nbytes={nb} at {r.f.tell()}')
        idx_n = r.i()
        r.skip(idx_n * 2)
        bn_n = r.i()
        r.skip(bn_n * 2)
        mat = r.utf()
        mp_n = r.i()
        print(f'    index={idx_n} boneNew={bn_n} mat={mat!r} materialParams={mp_n} at {r.f.tell()}')
        for _ in range(mp_n):
            r.utf()
            t = r.byte()
            print(f'      paramType={t} at {r.f.tell()}')
            if t == 0:
                r.utf()
            elif t in (1, 2, 3):
                r.skip(4 * t)
            else:
                print(f'      WARN unknown type={t}')
        pn = r.i()
        print(f'    particleNum={pn} at {r.f.tell()}')
        r.skip(pn * 4)
    sock_n = r.i()
    print(f'boneSockets={sock_n} at {r.f.tell()}')
    for _ in range(sock_n):
        r.utf()
        r.utf()
        r.skip(32)
    print(f'before zip: pos={r.f.tell()} next4={raw[r.f.tell():r.f.tell()+4].hex()}')
    zlen = r.i()
    print(f'zipLen={zlen} at {r.f.tell()} first16={raw[r.f.tell():r.f.tell()+16].hex()}')
    try:
        z = zlib.decompress(raw[r.f.tell():r.f.tell() + zlen])
        print(f'decompressed={len(z)} OK')
    except Exception as e:
        print(f'DECOMPRESS FAIL: {e}')


for p in sys.argv[1:] or ['role/yezhu.txt', 'role/x_tds.txt']:
    diag(p)
