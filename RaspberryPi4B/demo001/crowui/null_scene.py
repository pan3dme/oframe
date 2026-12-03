"""3D 场景接口桩。

原项目把 GoogleScene3D 实例传给 LeftPanel/MapPanel 等业务页；本项目不启用 3D
引擎，用这个空实现保持接口兼容，业务页代码无需修改。
"""


class NullScene:
    def clear_all_device(self, *args, **kwargs):
        pass

    def clear_all_place(self, *args, **kwargs):
        pass

    def clear_all_load_line(self, *args, **kwargs):
        pass

    def clear_google_tiles(self, *args, **kwargs):
        pass

    def receive_device_to_scene3d(self, *args, **kwargs):
        pass

    def receive_place_to_scene3d(self, *args, **kwargs):
        pass

    def receive_gps_coordinates(self, *args, **kwargs):
        pass

    def receive_load_to_scene(self, *args, **kwargs):
        pass

    def receive_google_tiles(self, *args, **kwargs):
        return 0

    def keyPressEventDownSpace(self, *args, **kwargs):
        pass
