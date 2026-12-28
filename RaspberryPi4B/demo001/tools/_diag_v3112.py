# -*- coding: utf-8 -*-
import os, sys, time
sys.path.insert(0, '/home/pan/demo001')
from tablestore import INF_MIN, INF_MAX, Direction
from crowui.wx_api import WxApi, DEVICE_LOG_TABLE, _row_to_dict

api = WxApi()
client = api._client()
out = []
def w(s):
    out.append(str(s).encode('ascii', 'replace').decode('ascii'))

start = [('deviceId', 'v3-112'), ('auto_id', INF_MIN)]
end = [('deviceId', 'v3-112'), ('auto_id', INF_MAX)]
rows = []
while True:
    _, next_pk, rs, _ = client.get_range(DEVICE_LOG_TABLE, Direction.FORWARD, start, end, limit=1000)
    rows.extend([_row_to_dict(r) for r in rs])
    if next_pk is None:
        break
    start = list(next_pk)
w('TOTAL v3-112 rows=%d' % len(rows))
from collections import Counter
w('BY TYPE %s' % Counter(str(r.get('type')) for r in rows))
rows_sorted = sorted(rows, key=lambda r: int(r.get('auto_id') or 0))
w('=== LAST 60 (asc by auto_id) ===')
for r in rows_sorted[-60:]:
    w('%s|type=%s|t=%s|upd=%s|lora=%s' % (
        r.get('auto_id'), r.get('type'), r.get('time'),
        r.get('upDateDevice'), str(r.get('lorastr')).encode('ascii','replace').decode('ascii')))
w('=== TYPE2 LAST 20 ===')
t2 = [r for r in rows_sorted if str(r.get('type')) == '2']
for r in t2[-20:]:
    w('%s|t=%s|upd=%s|lora=%s' % (
        r.get('auto_id'), r.get('time'), r.get('upDateDevice'),
        str(r.get('lorastr')).encode('ascii','replace').decode('ascii')))
open('/tmp/_diag_v3112.out', 'w').write('\n'.join(out) + '\n')
