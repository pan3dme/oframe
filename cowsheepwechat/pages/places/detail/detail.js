// places/detail/detail.js - 单个地名地图展示（地名+附近设备叠加）
const { wgs84ToGcj02, calcDistance } = require('../../../utils/coord-transform.js')
const dataCache = require('../../../config/data-cache.js')
const hdMap = require('../../../utils/hd-map.js')

Page({
  data: {
    placeId: '',
    placeName: '地名详情',
    gpsText: '-',
    mapCenter: { lat: 26.529950, lng: 109.390224 },
    scale: 14,
    markers: [],
    isSatellite: true,
    deviceCount: 0
  },

  onLoad() {
    hdMap.install(this, 'placeMap')
    const item = getApp().globalData._placeDetailItem
    if (!item) {
      wx.showToast({ title: '无地名数据', icon: 'none' })
      setTimeout(() => wx.navigateBack(), 1500)
      return
    }

    const coord = this._parseSingleGPS(item.gps || '')
    if (!coord) {
      wx.showToast({ title: '该地名无有效坐标', icon: 'none' })
      setTimeout(() => wx.navigateBack(), 1500)
      return
    }

    // WGS-84 → GCJ-02
    const gcj = wgs84ToGcj02(coord.lng, coord.lat)
    const name = item.name || '未命名地名'

    this.setData({
      placeId: item.placeId || '',
      placeName: name,
      gpsText: coord.lat.toFixed(5) + ', ' + coord.lng.toFixed(5),
      mapCenter: { lat: gcj.lat, lng: gcj.lng },
      markers: [this._buildPlaceMarker(gcj, name)]
    }, () => {
      this._refreshOverlays(gcj.lat, gcj.lng, this.data.scale)
    })

    // 保存坐标和地名 marker（供 _loadNearbyDevices 复用）
    this._placeGcj = gcj
    this._placeMarker = this._buildPlaceMarker(gcj, name)
    this._loadNearbyDevices()

    // 用完清除
    getApp().globalData._placeDetailItem = null
  },

  // ===== 地名 marker：红色定位图钉 /images/place_pin.png =====
  _buildPlaceMarker(gcj, name) {
    return {
      id: 0,
      latitude: gcj.lat,
      longitude: gcj.lng,
      width: 30,
      height: 32,
      iconPath: '/images/place_pin.png',
      title: name,
      anchor: { x: 0.5, y: 1 },
      zIndex: 100,
      callout: {
        content: name,
        display: 'ALWAYS',
        textAlign: 'center',
        fontSize: 13,
        bgColor: '#ffffff',
        color: '#333333',
        borderColor: '#cccccc',
        borderWidth: 1,
        borderRadius: 6,
        padding: 6
      }
    }
  },

  // ===== 设备 marker：绿色圆形 + 白底气泡显示设备号（始终显示） =====
  _buildDeviceMarker(gcj, deviceId, rename, idx) {
    const tail = rename ? '\n(' + rename + ')' : ''
    return {
      id: idx,
      latitude: gcj.lat,
      longitude: gcj.lng,
      width: 28,
      height: 28,
      iconPath: '/images/device_pin.png',
      title: '设备: ' + deviceId,
      anchor: { x: 0.5, y: 0.5 },
      zIndex: 50,
      callout: {
        content: deviceId + tail,
        display: 'ALWAYS',
        textAlign: 'center',
        fontSize: 12,
        bgColor: '#ffffff',
        color: '#333333',
        borderColor: '#cccccc',
        borderWidth: 1,
        borderRadius: 6,
        padding: 6
      }
    }
  },

  // 加载附近设备：按距离过滤，加为 marker
  _loadNearbyDevices() {
    const that = this
    dataCache.getDeviceList((cached) => {
      const list = (cached && cached.recordList) || []
      const placeGcj = that._placeGcj
      // 地名 marker（设备图）+ 设备 marker
      const markers = that._placeMarker ? [that._placeMarker] : []
      let deviceCount = 0
      // 距离阈值（米）：50 km 内都显示
      const MAX_DIST = 50000

      list.forEach(function(d) {
        if (!d.visible) return
        if (!d.lorastr || d.lorastr === '-') return
        const c = that._parseSingleGPS(d.lorastr)
        if (!c) return
        // WGS-84 → GCJ-02
        const gcj = wgs84ToGcj02(c.lng, c.lat)
        const dist = calcDistance(placeGcj.lat, placeGcj.lng, gcj.lat, gcj.lng)
        if (dist > MAX_DIST) return
        deviceCount++
        markers.push(that._buildDeviceMarker(gcj, d.deviceId, d.rename, 100 + deviceCount))
      })

      that.setData({ markers, deviceCount })
    })
  },


  onRegionChange(e) {
    if (e.type !== 'end') return
    if (this._refreshingTiles) return
    if (e.detail && e.detail.scale) {
      this.setData({ scale: e.detail.scale })
    }
    const mapCtx = wx.createMapContext('placeMap')
    const that = this
    mapCtx.getRegion({
      success: (region) => {
        const sw = region.southwest || {}
        const ne = region.northeast || {}
        const cLat = (parseFloat(sw.latitude) + parseFloat(ne.latitude)) / 2
        const cLng = (parseFloat(sw.longitude) + parseFloat(ne.longitude)) / 2
        if (e.causedBy === 'update') return
        mapCtx.getScale({
          success: function(res) { that._refreshOverlays(cLat, cLng, res.scale) },
          fail: function() { that._refreshOverlays(cLat, cLng, that.data.scale) }
        })
      }
    })
  },

  // ====== GPS 解析（单点） ======
  _parseSingleGPS(gps) {
    if (!gps || gps === '-') return null

    // 尝试 | 分隔（lorastr 可能是 crow_idx|lat|lng，取最后两段）
    let parts = gps.split(/[｜|]/)
    if (parts.length >= 2) {
      const tail = parts.slice(-2)
      const lat = parseFloat(tail[0])
      const lng = parseFloat(tail[1])
      if (!isNaN(lat) && !isNaN(lng)) return { lat, lng }
    }

    // 尝试 , 分隔
    parts = gps.split(/[,，]\s*/)
    if (parts.length >= 2) {
      const lat = parseFloat(parts[0])
      const lng = parseFloat(parts[1])
      if (!isNaN(lat) && !isNaN(lng)) return { lat, lng }
    }

    return null
  },

})
