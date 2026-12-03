"""全局配置：从原 Python 项目裁剪掉 pan3d 依赖，仅保留数据层所需字段。"""


class _Vec:
    """轻量坐标占位，替代 pan3d.core.Vector3D（3D 场景不在本项目启用）。"""

    def __init__(self, x=0.0, y=0.0, z=0.0):
        self.x, self.y, self.z = x, y, z

    def __repr__(self):
        return f"Vector3D({self.x}, {self.y}, {self.z})"


class _Config:
    DEBUG = True
    DATABASE_URL = "mysql://localhost:3306/db"
    API_KEY = "12345"
    LOG_TABLE_NAME = 'devicelog001'
    DEVICETTABLE_NAME = 'devicetable001'
    DEVICE_LOC_REFRESH_TABLE_NAME = 'device_lot_refrsh'
    COWSHEEP_TABLE_NAME = 'cowsheep002'
    ROUTETABLE_NAME = 'routetabel001'
    PLACETABLE_NAME = 'placetable001'

    scaleSceneX = 18000
    scaleSceneZ = 15000
    current_mode = "small_2d"
    baseCamDis100 = -100
    gps_bounds = {
        'top_left': (26.542654, 109.358596),
        'bottom_right': (26.504617, 109.440105),
    }
    centenGps = (26.525115, 109.394106)
    GOOGLE_MAPS_API_KEY = ''
    GOOGLE_3D_RADIUS_DEG = 0.004
    GOOGLE_3D_MAX_TILES = 120
    GOOGLE_3D_GE_ERROR = 12.0

    def gps_to_world_pos(self, gps):
        latitude, longitude = gps
        return _Vec(-1 * (latitude - self.centenGps[0]) * self.scaleSceneX, 0,
                    (longitude - self.centenGps[1]) * self.scaleSceneZ)

    def world_pos_to_gps(self, pos):
        latitude = self.centenGps[0] + pos.x / self.scaleSceneX
        longitude = self.centenGps[1] - pos.z / self.scaleSceneZ
        return round(latitude, 6), round(longitude, 6)


settings = _Config()
