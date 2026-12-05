# -*- coding: utf-8 -*-
"""3D 场景地名标签：把 place_names.json 的经纬度投影到屏幕，用 QLabel 跟随显示。

坐标映射与 Terrain3D 一致（DEM 覆盖范围 + 东西镜像）：
    world_x = (center_lon - lon) / dlon * half     # 东(lon大)→世界 -X→屏幕右
    world_z = (lat - center_lat) / dlat * half     # 北(lat大)→世界 +Z→远处
    world_y = terrain.height_at(world_x, world_z) + 高度偏移
"""

import json
import math
import os

import glm
from PyQt6.QtCore import Qt
from PyQt6.QtWidgets import QLabel

from crowui import theme


class PlaceLabels:
    def __init__(self, parent, scene_getter, center_lat, center_lon,
                 radius_km, json_path):
        self.parent = parent
        self._scene_getter = scene_getter
        self.center_lat = center_lat
        self.center_lon = center_lon
        self.radius_km = radius_km
        self.dlat = radius_km / 111.0
        self.dlon = radius_km / (111.0 * math.cos(math.radians(center_lat)))
        self.labels = []
        self.enabled = True
        self._items = []
        self.load(json_path)

    def load(self, path):
        if not os.path.exists(path):
            return
        try:
            with open(path, encoding='utf-8') as f:
                items = json.load(f)
            for it in items:
                name = it.get('name')
                lat, lon = it.get('lat'), it.get('lon')
                if not name or lat is None or lon is None:
                    continue
                lbl = QLabel(name, self.parent)
                lbl.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents, True)
                lbl.setStyleSheet("""
                    QLabel {
                        color: #FFFFFF; background-color: rgba(20, 60, 20, 190);
                        border: 1px solid #A7F0BA; border-radius: 6px;
                        padding: 2px 6px; font-weight: bold;
                    }
                """)
                lbl.setFont(theme.font(12, bold=True))
                lbl.adjustSize()
                lbl.hide()
                self._items.append((it, lbl))
            self.labels = [x[0] for x in self._items]
        except Exception:
            pass

    def world_pos(self, lat, lon, terrain):
        half = terrain.half
        wx = (self.center_lon - lon) / self.dlon * half
        wz = (lat - self.center_lat) / self.dlat * half
        wy = terrain.height_at(wx, wz) + 30.0
        return wx, wy, wz

    def update(self):
        if not self.enabled:
            for _, lbl in self._items:
                lbl.hide()
            return
        scene = self._scene_getter()
        if scene is None:
            return
        terrain = None
        for o in scene.displayList:
            if hasattr(o, 'dem'):
                terrain = o
                break
        if terrain is None:
            return
        cam = scene.camera3D
        w, h = cam.widWidth, cam.widHeight
        vp = cam.vpMatrix3D.m
        for it, lbl in self._items:
            wx, wy, wz = self.world_pos(it['lat'], it['lon'], terrain)
            clip = vp * glm.vec4(wx, wy, wz, 1.0)
            if clip.w <= 0.01:
                lbl.hide()
                continue
            ndc_x = clip.x / clip.w
            ndc_y = clip.y / clip.w
            sx = int((ndc_x + 1.0) * 0.5 * w)
            sy = int((1.0 - ndc_y) * 0.5 * h)
            if sx < -50 or sx > w + 50 or sy < -30 or sy > h + 30:
                lbl.hide()
                continue
            lbl.move(sx - lbl.width() // 2, sy - lbl.height() // 2)
            lbl.show()
            lbl.raise_()

    def hide_all(self):
        for _, lbl in self._items:
            lbl.hide()
