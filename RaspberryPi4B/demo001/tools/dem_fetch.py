# -*- coding: utf-8 -*-
"""从公开 DEM 瓦片下载指定坐标周围的高程，导出 OBJ/PNG/JSON 供 Blender 验证。

数据源：AWS Terrarium Tiles（SRTM/ASTER GDEM，全球覆盖，免 key）
编码：height_m = R*256 + G + B/256 - 32768

用法：
    python tools/dem_fetch.py --lat 26.3423 --lng 112.4840 --radius-km 5 --zoom 13
"""
import argparse
import io
import json
import math
import os
import sys

import numpy as np
import requests
from PIL import Image

TILE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def deg2num(lat, lon, zoom):
    n = 2.0 ** zoom
    xt = (lon + 180.0) / 360.0 * n
    lat_r = math.radians(lat)
    yt = (1.0 - math.asinh(math.tan(lat_r)) / math.pi) / 2.0 * n
    return xt, yt


def num2deg(xt, yt, zoom):
    n = 2.0 ** zoom
    lon = xt / n * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * yt / n))))
    return lat, lon


def fetch_dem(lat, lon, radius_km, zoom):
    """下载覆盖目标范围的最小瓦片矩形，裁剪出约 2*radius 的方形高程数组。"""
    dlat = radius_km / 111.0
    dlon = radius_km / (111.0 * math.cos(math.radians(lat)))
    xt0, yt0 = deg2num(lat + dlat, lon - dlon, zoom)  # 左上（y 小）
    xt1, yt1 = deg2num(lat - dlat, lon + dlon, zoom)  # 右下（y 大）
    x0, x1 = int(math.floor(xt0)), int(math.floor(xt1))
    y0, y1 = int(math.floor(yt0)), int(math.floor(yt1))
    print('tiles x:[%d,%d] y:[%d,%d] total=%d' % (
        x0, x1, y0, y1, (x1 - x0 + 1) * (y1 - y0 + 1)), flush=True)

    H = (y1 - y0 + 1) * 256
    W = (x1 - x0 + 1) * 256
    dem = np.zeros((H, W), dtype=np.float32)
    for ty in range(y0, y1 + 1):
        for tx in range(x0, x1 + 1):
            url = TILE_URL.format(z=zoom, x=tx, y=ty)
            r = requests.get(url, timeout=30)
            if r.status_code != 200:
                raise RuntimeError('HTTP %d %s' % (r.status_code, url))
            img = np.array(Image.open(io.BytesIO(r.content)).convert('RGB'), dtype=np.float32)
            h = img[:, :, 0] * 256.0 + img[:, :, 1] + img[:, :, 2] / 256.0 - 32768.0
            dem[(ty - y0) * 256:(ty - y0 + 1) * 256,
                (tx - x0) * 256:(tx - x0 + 1) * 256] = h
            print('  tile %d/%d %d/%d ok' % (tx, ty, zoom, zoom), flush=True) if False else None
    print('downloaded DEM %dx%d' % (W, H), flush=True)

    # 裁剪：中心点在整幅图中的像素坐标
    ctx, cty = deg2num(lat, lon, zoom)
    cx = (ctx - x0) * 256.0
    cy = (cty - y0) * 256.0
    # 半径对应的像素数（用瓦片分辨率反推）
    lat_top, lon_left = num2deg(x0, y0, zoom)
    lat_bot, lon_right = num2deg(x0 + 1, y0 + 1, zoom)
    px_per_km_lon = 256.0 / ((lon_right - lon_left) * 111.0 * math.cos(math.radians(lat)))
    px_per_km_lat = 256.0 / ((lat_top - lat_bot) * 111.0)
    rx = int(radius_km * px_per_km_lon)
    ry = int(radius_km * px_per_km_lat)
    xlo = max(0, int(cx) - rx)
    xhi = min(W, int(cx) + rx)
    ylo = max(0, int(cy) - ry)
    yhi = min(H, int(cy) + ry)
    crop = dem[ylo:yhi, xlo:xhi]
    print('cropped %dx%d  center=(%.0f,%.0f) rx=%d ry=%d' % (
        crop.shape[1], crop.shape[0], cx, cy, rx, ry), flush=True)
    return crop, dict(lat=lat, lon=lon, zoom=zoom, radius_km=radius_km,
                      x0=x0, x1=x1, y0=y0, y1=y1,
                      crop_px=[xlo, ylo, xhi, yhi],
                      lat_top=lat_top, lon_left=lon_left,
                      lat_bot=lat_bot, lon_right=lon_right)


def export(crop, meta, out_dir, step=4, z_exag=3.0):
    """导出 OBJ / PNG / JSON。step 降采样控制顶点数。"""
    os.makedirs(out_dir, exist_ok=True)
    h, w = crop.shape
    sub = crop[::step, ::step]
    sh, sw = sub.shape
    hmin, hmax = float(sub.min()), float(sub.max())
    print('export grid %dx%d  h=%.1f..%.1f m (range %.1f)' % (
        sw, sh, hmin, hmax, hmax - hmin), flush=True)

    # 1) OBJ：XZ 为水平面，Y 为高度（米），乘夸张系数便于 Blender 观察
    obj_path = os.path.join(out_dir, 'farm.obj')
    # 把水平尺度也转成米（5km 对应 SW 个采样点）
    span_m = 2 * meta['radius_km'] * 1000.0
    dx = span_m / (sw - 1)
    dz = span_m / (sh - 1)
    with open(obj_path, 'w', encoding='utf-8') as f:
        f.write('# farm DEM  lat=%.6f lon=%.6f zoom=%d\n' % (
            meta['lat'], meta['lon'], meta['zoom']))
        for j in range(sh):
            for i in range(sw):
                x = (i - (sw - 1) / 2.0) * dx
                z = (j - (sh - 1) / 2.0) * dz
                y = (float(sub[j, i]) - hmin) * z_exag
                f.write('v %.3f %.3f %.3f\n' % (x, y, z))
        for j in range(sh - 1):
            for i in range(sw - 1):
                a = j * sw + i + 1
                b = a + 1
                c = a + sw
                d = c + 1
                f.write('f %d %d %d\n' % (a, c, b))
                f.write('f %d %d %d\n' % (b, c, d))
    print('OBJ', obj_path, flush=True)

    # 2) 灰度高度图 PNG（归一化到 0..255，供场景直接加载）
    png_path = os.path.join(out_dir, 'farm_height.png')
    norm = (sub - hmin) / max(1e-6, (hmax - hmin)) * 255.0
    Image.fromarray(norm.astype(np.uint8), mode='L').save(png_path)
    print('PNG', png_path, flush=True)

    # 3) 原始 float32 高度（米，未减基准）
    raw_path = os.path.join(out_dir, 'farm_height.npy')
    np.save(raw_path, sub)
    print('NPY', raw_path, flush=True)

    # 4) 元数据
    meta.update(dict(hmin=hmin, hmax=hmax, grid=[sw, sh],
                     span_m=span_m, z_exag=z_exag, step=step))
    json_path = os.path.join(out_dir, 'farm_meta.json')
    with open(json_path, 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    print('JSON', json_path, flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--lat', type=float, default=26.3423)
    ap.add_argument('--lng', type=float, default=112.4840)
    ap.add_argument('--radius-km', type=float, default=5.0)
    ap.add_argument('--zoom', type=int, default=13)
    ap.add_argument('--step', type=int, default=4, help='OBJ 降采样步长')
    ap.add_argument('--z-exag', type=float, default=3.0, help='Blender 高度夸张')
    args = ap.parse_args()

    crop, meta = fetch_dem(args.lat, args.lng, args.radius_km, args.zoom)
    export(crop, meta, os.path.join(ROOT, 'res', 'terrain'),
           step=args.step, z_exag=args.z_exag)


if __name__ == '__main__':
    main()
