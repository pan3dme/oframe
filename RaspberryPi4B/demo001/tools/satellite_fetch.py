# -*- coding: utf-8 -*-
"""下载高精度卫星影像，裁剪到与 DEM 完全一致的地理范围。

数据源：Esri World Imagery（免 key，中国区最高 zoom 18）。
关键：用 DEM 的 farm_meta.json 里的瓦片坐标和裁剪框，按比例换算到目标 zoom，
      保证卫星图和 DEM 严格对齐。
用法：python tools/satellite_fetch.py --zoom 17
输出：res/terrain/farm_satellite.jpg
"""
import argparse
import io
import json
import os
import time
import concurrent.futures

import requests
from PIL import Image

TILE_URL = ('https://server.arcgisonline.com/ArcGIS/rest/services/'
            'World_Imagery/MapServer/tile/{z}/{y}/{x}')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TDIR = os.path.join(ROOT, 'res', 'terrain')


def fetch_one(args):
    z, x, y = args
    url = TILE_URL.format(z=z, y=y, x=x)
    for attempt in range(5):
        try:
            r = requests.get(url, timeout=30)
            if r.status_code == 200 and len(r.content) > 3000:
                im = Image.open(io.BytesIO(r.content)).convert('RGB')
                # 检查是否是纯灰占位图（no imagery）
                if len(im.getcolors(20000) or []) > 200:
                    return x, y, im
        except Exception:
            pass
        time.sleep(0.3 * (attempt + 1))
    return x, y, None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--zoom', type=int, default=17)
    ap.add_argument('--max-px', type=int, default=4096)
    args = ap.parse_args()

    meta = json.load(open(os.path.join(TDIR, 'farm_meta.json'), encoding='utf-8'))
    base_z = meta['zoom']  # DEM 下载时的 zoom (14)
    scale = 2 ** (args.zoom - base_z)
    # 把 DEM 的瓦片范围和裁剪框换算到目标 zoom
    x0 = meta['x0'] * scale
    x1 = (meta['x1'] + 1) * scale - 1
    y0 = meta['y0'] * scale
    y1 = (meta['y1'] + 1) * scale - 1
    xlo = int(meta['crop_px'][0] * scale)
    ylo = int(meta['crop_px'][1] * scale)
    xhi = int(meta['crop_px'][2] * scale)
    yhi = int(meta['crop_px'][3] * scale)
    nx, ny = x1 - x0 + 1, y1 - y0 + 1
    print('zoom %d  scale=%d  tiles %dx%d=%d  crop=[%d,%d,%d,%d]' % (
        args.zoom, scale, nx, ny, nx * ny, xlo, ylo, xhi, yhi), flush=True)

    mosaic = Image.new('RGB', (nx * 256, ny * 256), (0, 0, 0))
    tasks = [(args.zoom, x, y) for y in range(y0, y1 + 1) for x in range(x0, x1 + 1)]
    failed = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
        for i, (x, y, tile) in enumerate(ex.map(fetch_one, tasks)):
            if tile is None:
                failed.append((x, y))
            else:
                mosaic.paste(tile, ((x - x0) * 256, (y - y0) * 256))
            if (i + 1) % 40 == 0:
                print('  %d/%d' % (i + 1, len(tasks)), flush=True)
    print('downloaded tiles=%d failed=%d' % (len(tasks), len(failed)), flush=True)
    if failed:
        print('FAILED first 10:', failed[:10], flush=True)

    # crop_px 是相对 DEM mosaic 起点的偏移，乘 scale 后就是相对新 mosaic 起点的偏移
    crop = mosaic.crop((xlo, ylo, xhi, yhi))
    print('crop size', crop.size, flush=True)
    if max(crop.size) > args.max_px:
        ratio = args.max_px / max(crop.size)
        crop = crop.resize((int(crop.width * ratio), int(crop.height * ratio)),
                           Image.LANCZOS)
        print('resized', crop.size, flush=True)

    out = os.path.join(TDIR, 'farm_satellite.jpg')
    crop.save(out, quality=94)
    print('SATELLITE', out, crop.size, os.path.getsize(out), flush=True)


if __name__ == '__main__':
    main()
