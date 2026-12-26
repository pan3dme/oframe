// road/detail/detail.js - 单条道路地图展示
// 卫星瓦片叠加：参考地图中心实现，超过 16 级自动用 16 级瓦片放大替代（没有对放的瓦片信息用上一级放大显示）
const { wgs84ToGcj02, parseRoadPoints, calcDistance } = require('../../../utils/coord-transform.js')
const hdMap = require('../../../utils/hd-map.js')

Page({
  data: {
    roadId: '',
    roadName: '道路详情',
    pointCount: 0,
    roadLength: '',
    mapCenter: { lat: 26.529950, lng: 109.390224 },
    scale: 14,
    polylines: []
  },

  onLoad() {
    hdMap.install(this, 'roadMap')
    const item = getApp().globalData._roadDetailItem
    if (!item) {
      wx.showToast({ title: '无道路数据', icon: 'none' })
      setTimeout(() => wx.navigateBack(), 1500)
      return
    }

    const points = parseRoadPoints(item.points || '')
    if (points.length < 2) {
      wx.showToast({ title: '该道路无有效坐标', icon: 'none' })
      setTimeout(() => wx.navigateBack(), 1500)
      return
    }

    // 计算道路总长度（WGS-84 逐段累加）
    let totalMeters = 0
    for (let i = 1; i < points.length; i++) {
      totalMeters += calcDistance(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng)
    }
    const roadLength = totalMeters >= 1000
      ? (totalMeters / 1000).toFixed(2) + ' 公里'
      : Math.round(totalMeters) + ' 米'

    // WGS-84 → GCJ-02
    const gcjPoints = points.map(p => {
      const gcj = wgs84ToGcj02(p.lng, p.lat)
      return { latitude: gcj.lat, longitude: gcj.lng }
    })

    // 计算地图中心点（所有点的均值）
    let sumLat = 0, sumLng = 0
    gcjPoints.forEach(p => { sumLat += p.latitude; sumLng += p.longitude })
    const mapCenter = {
      lat: sumLat / gcjPoints.length,
      lng: sumLng / gcjPoints.length
    }

    this.setData({
      roadId: item.roadId || '',
      roadName: item.name || '未命名道路',
      pointCount: points.length,
      roadLength,
      mapCenter,
      polylines: [{
        points: gcjPoints,
        color: '#C8C8C8',
        width: 4,
        borderColor: '#808080',
        borderWidth: 1.5,
        arrowLine: false,
        dottedLine: false
      }]
    })

    // 自动缩放到包含所有点
    const that = this
    setTimeout(() => {
      const mapCtx = wx.createMapContext('roadMap', this)
      mapCtx.includePoints({
        points: gcjPoints,
        padding: [60, 40, 60, 40],
        success: () => {
          // includePoints 是程序化缩放（causedBy=update），onRegionChange 会跳过，
          // 这里手动按实际缩放级别加载卫星瓦片
          mapCtx.getScale({
            success: (res) => {
              mapCtx.getRegion({
                success: (region) => {
                  const sw = region.southwest || {}
                  const ne = region.northeast || {}
                  const cLat = (parseFloat(sw.latitude) + parseFloat(ne.latitude)) / 2
                  const cLng = (parseFloat(sw.longitude) + parseFloat(ne.longitude)) / 2
                  that._refreshOverlays(cLat, cLng, res.scale)
                }
              })
            }
          })
        }
      })
    }, 400)

    // 用完清除
    getApp().globalData._roadDetailItem = null
  },

  // 页面销毁：清除所有瓦片覆盖
  onUnload() {
    this._clearAllOverlays()
  },

  // 手势缩放/拖动 → 刷新瓦片
  onRegionChange(e) {
    if (e.type !== 'end') return
    if (this._refreshingTiles) {
      console.log('[overlay] regionChange 被忽略（瓦片加载中）')
      return
    }
    const mapCtx = wx.createMapContext('roadMap', this)
    const isProgrammatic = e.causedBy === 'update'
    const that = this

    mapCtx.getRegion({
      success: (region) => {
        const sw = region.southwest || {}
        const ne = region.northeast || {}
        const cLat = (parseFloat(sw.latitude) + parseFloat(ne.latitude)) / 2
        const cLng = (parseFloat(sw.longitude) + parseFloat(ne.longitude)) / 2

        const doRefresh = function(newScale) {
          that.setData({ scale: newScale })
          console.log('[overlay] regionChange 刷新瓦片: lat=', cLat.toFixed(4), 'lng=', cLng.toFixed(4), 'scale=', newScale)
          that._refreshOverlays(cLat, cLng, newScale)
        }

        if (isProgrammatic) return
        mapCtx.getScale({
          success: function(res) { doRefresh(res.scale) },
          fail: function() { doRefresh(that.data.scale) }
        })
      }
    })
  },

  // ==================== 高德卫星瓦片叠加（参考地图中心） ====================


})
