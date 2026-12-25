// pages/range-map/range-map.js — 从缓存收敛设备大致位置，在地图上画范围圆圈
const analysisCache = require('../../utils/analysis-cache.js')
const dataCache = require('../../config/data-cache.js')
const positionConverge = require('../../utils/position-converge.js')
const { wgs84ToGcj02 } = require('../../utils/coord-transform.js')

const DAY_OPTIONS = [1, 2, 7]

Page({
  data: {
    dayOptions: DAY_OPTIONS,
    selectedDays: 7,
    loading: false,
    noCache: false,
    cacheInfo: '',
    modelInfo: '',         // 训练/命中状态说明
    deviceOptions: [],     // [{ id, label }]
    deviceLabels: [],
    selectedIndex: 0,
    selectedId: '',
    // 地图
    centerLat: 26.529950,
    centerLng: 109.390224,
    scale: 14,
    circles: [],           // 主范围圆圈
    markers: [],           // 中心点 + 参考设备点
    // 结果说明
    result: null,          // estimateRange 结果的可展示字段
    gpsDots: [],           // 收敛内点的原始 GPS 散点（可选叠加）
    panelExpanded: false   // 结果面板展开/收起（默认收起，给地图留空间）
  },

  onTogglePanel() {
    this.setData({ panelExpanded: !this.data.panelExpanded })
  },

  onLoad(options) {
    const that = this
    // 支持从设备详情带 deviceId 参数进来，优先选中该设备
    this._paramDeviceId = (options && options.deviceId) ? decodeURIComponent(options.deviceId) : ''
    this._makeIcons(() => {
      dataCache.getDeviceList((deviceData) => {
        const list = (deviceData && deviceData.recordList) ? deviceData.recordList : []
        that._renameMap = {}
        that._relaySet = {}
        list.forEach(r => {
          if (r.deviceId) that._renameMap[r.deviceId] = r.rename || ''
          // 中继设备判定与 device.js 一致：有有效 ProductKey
          if (r.deviceId && r.ProductKey && r.ProductKey !== '-') that._relaySet[r.deviceId] = true
        })
        that._loadCache()
      })
    })
  },

  // 用隐藏 canvas 生成绿/灰圆点图标（微信 map marker 必须带 iconPath）
  _makeIcons(done) {
    const that = this
    const dir = wx.env.USER_DATA_PATH || ''
    const specs = [
      { sel: '#dotGreenCanvas', color: '#07C160', ring: '#ffffff', path: dir + '/range_dot_green.png', key: '_iconGreen' },
      { sel: '#dotGrayCanvas', color: '#9E9E9E', ring: '#ffffff', path: dir + '/range_dot_gray.png', key: '_iconGray' }
    ]
    let left = specs.length
    const finish = () => { if (--left <= 0) done && done() }
    const query = wx.createSelectorQuery()
    specs.forEach(s => query.select(s.sel).fields({ node: true, size: true }))
    query.exec((res) => {
      specs.forEach((s, i) => {
        const item = res && res[i]
        if (!item || !item.node) { finish(); return }
        const canvas = item.node
        const ctx = canvas.getContext('2d')
        const dpr = (wx.getSystemInfoSync().pixelRatio) || 2
        const W = 28, H = 28
        canvas.width = W * dpr
        canvas.height = H * dpr
        ctx.scale(dpr, dpr)
        ctx.clearRect(0, 0, W, H)
        ctx.beginPath()
        ctx.arc(14, 14, 11, 0, Math.PI * 2)
        ctx.fillStyle = s.color
        ctx.fill()
        ctx.lineWidth = 2.5
        ctx.strokeStyle = s.ring
        ctx.stroke()
        wx.canvasToTempFilePath({
          canvas: canvas,
          fileType: 'png',
          filePath: s.path,
          success: (r) => { that[s.key] = r.tempFilePath; finish() },
          fail: () => finish()
        })
      })
    })
  },

  onDayTap(e) {
    const days = Number(e.currentTarget.dataset.days)
    if (days === this.data.selectedDays) return
    this.setData({ selectedDays: days }, () => this._loadCache())
  },

  onDeviceChange(e) {
    const idx = parseInt(e.detail.value, 10)
    if (isNaN(idx) || !this.data.deviceOptions[idx]) return
    const id = this.data.deviceOptions[idx].id
    dataCache.setRangeSelectedDevice(id)
    this.setData({ selectedIndex: idx, selectedId: id }, () => this._applySelection())
  },

  onGoDownload() {
    wx.navigateBack()
  },

  _loadCache() {
    const days = this.data.selectedDays
    this.setData({ loading: true, noCache: false, modelInfo: '' })
    analysisCache.loadCache(days, (err, payload) => {
      if (err || !payload || !Array.isArray(payload.rows)) {
        this.setData({ loading: false, noCache: true, circles: [], markers: [], result: null, cacheInfo: '', modelInfo: '' })
        return
      }
      // 训练/推理分离：先查已存盘模型，命中则零计算直接用；未命中才全量训练并存盘
      positionConverge.loadModel(days, payload, (err2, model) => {
        if (model) {
          this._onModelReady(model, payload, false)
        } else {
          // 离线训练阶段：跑全量缓存，收敛每台设备 + 建指纹样本库 + 预计算推理结果
          const trained = positionConverge.train(payload, days)
          this._onModelReady(trained, payload, true)
          positionConverge.saveModel(days, trained)
        }
      })
    })
  },

  _onModelReady(model, payload, justTrained) {
    this._model = model
    const st = model.stats || {}
    const relaySet = this._relaySet || {}
    // 切换设备列表只保留定位器，排除中继设备（中继定位后续独立做）
    const ids = Object.keys(model.lastEvent || {})
      .filter(id => !relaySet[id])
      .sort((a, b) => (a > b ? 1 : (a < b ? -1 : 0)))
    const options = ids.map(id => ({
      id: id,
      label: this._renameMap[id] ? (id + '（' + this._renameMap[id] + '）') : id
    }))
    const cacheInfo = '缓存时间 ' + (payload.fetchedAt || '—') + ' · 原始 ' + st.rows +
      ' 条 · 有效 GPS ' + st.gpsCount + ' 个 · 收敛设备 ' + st.convDeviceCount + ' 台'
    const modelInfo = (justTrained ? '⚙️ 已训练并保存模型' : '⚡ 已加载训练模型，秒开') +
      ' · 模式：' + (st.mode || '—') + ' · 中继 ' + st.relayCount + ' 台 · 指纹样本 ' + st.sampleCount + ' 条'
    if (!options.length) {
      this.setData({ loading: false, noCache: false, deviceOptions: [], deviceLabels: [],
        cacheInfo: cacheInfo, modelInfo: modelInfo, circles: [], markers: [], result: null })
      return
    }
    // 默认设备优先级：① 参数带入的 deviceId → ② 上次所选 → ③ 最后一条是对时的设备 → ④ 第一台
    const wantId = this._paramDeviceId || dataCache.getRangeSelectedDevice()
    this._paramDeviceId = ''   // 参数仅首次生效，之后以用户手动选择为准
    let idx = wantId ? options.findIndex(o => o.id === wantId) : -1
    if (idx < 0) idx = options.findIndex(o => model.lastEvent[o.id] && model.lastEvent[o.id].type === '2')
    if (idx < 0) idx = 0
    dataCache.setRangeSelectedDevice(options[idx].id)
    this.setData({
      loading: false,
      deviceOptions: options,
      deviceLabels: options.map(o => o.label),
      selectedIndex: idx,
      selectedId: options[idx].id,
      cacheInfo: cacheInfo,
      modelInfo: modelInfo
    }, () => this._applySelection())
  },

  _applySelection() {
    const model = this._model
    const id = this.data.selectedId
    if (!model || !id) return
    // 在线推理：直接读预计算好的结果，零重扫
    const r = positionConverge.infer(model, id)
    if (!r) return
    const rename = this._renameMap[id]
    const label = rename ? (id + '（' + rename + '）') : id
    const tips = (r.tips || []).slice()
    if (!tips.length) tips.push('GPS 收敛稳定，圆圈表示设备常驻范围')

    const srcText = { gps: 'GPS 最密核收敛', fingerprint: 'RSSI 指纹融合', reference: '参考邻近设备', none: '无数据' }
    const result = {
      label: label,
      sourceText: srcText[r.source] || r.source,
      sourceLevel: (r.source === 'gps' || r.source === 'fingerprint') ? (r.enough ? 'ok' : 'warn') : 'warn',
      coordText: r.lat != null ? (r.lat.toFixed(5) + ', ' + r.lng.toFixed(5)) : '—',
      radiusText: r.radius ? (r.radius + ' 米') : '—',
      lastTypeText: r.lastType === '2' ? '对时(2)' : (r.lastType === '1' ? '定位(1)' : (r.lastType === '5' ? '跟踪(5)' : '—')),
      lastTime: r.lastTs ? this._fmtWall(r.lastTs) : '—',
      innerCount: r.conv ? r.conv.innerCount : 0,
      outlierCount: r.conv ? r.conv.outlierCount : 0,
      sampleCount: r.sampleCount || 0,
      tips: tips
    }

    const circles = []
    const markers = []
    if (r.gcjLat != null && r.radius > 0) {
      circles.push({
        latitude: r.gcjLat,
        longitude: r.gcjLng,
        radius: r.radius,
        fillColor: r.source === 'gps' ? '#07C16033' : '#FF950033',
        strokeColor: r.source === 'gps' ? '#07C160' : '#FF9500',
        strokeWidth: 3
      })
      markers.push({
        id: 1,
        latitude: r.gcjLat,
        longitude: r.gcjLng,
        iconPath: this._iconGreen || '',
        width: 28,
        height: 28,
        callout: {
          content: label + ' · 约' + r.radius + '米范围',
          color: '#333',
          fontSize: 12,
          bgColor: '#ffffff',
          padding: 6,
          borderRadius: 6,
          display: 'ALWAYS'
        }
      })
    }

    // 叠加其他已收敛设备的中心点作参考（最多 30 个，避免拥挤）
    const converged = model.converged || {}
    let refIdx = 2
    Object.keys(converged).forEach(otherId => {
      if (otherId === id || refIdx > 31) return
      const c = converged[otherId]
      if (!c || c.innerCount < 3) return
      const gcj = wgs84ToGcj02(c.lng, c.lat)
      markers.push({
        id: refIdx++,
        latitude: gcj.lat,
        longitude: gcj.lng,
        iconPath: this._iconGray || '',
        width: 20,
        height: 20,
        callout: {
          content: this._renameMap[otherId] || otherId,
          color: '#666',
          fontSize: 10,
          bgColor: '#ffffff',
          padding: 4,
          borderRadius: 4,
          display: 'BYCLICK'
        }
      })
    })

    const scale = r.radius > 1000 ? 12 : (r.radius > 400 ? 13 : 14)
    // 底部面板占了屏幕下方：地图中心纬度略南移，使目标圆圈显示在可视区偏上
    // 每像素对应纬度 ∝ 1/2^scale，故固定上移像素量用 k/2^scale，各缩放级别观感一致
    const visualOffset = 110 / Math.pow(2, scale)
    this.setData({
      result: result,
      circles: circles,
      markers: markers,
      centerLat: r.gcjLat != null ? (r.gcjLat - visualOffset) : this.data.centerLat,
      centerLng: r.gcjLng != null ? r.gcjLng : this.data.centerLng,
      scale: scale
    }, () => {
      // 以地图中心为基准加载高德高清卫星瓦片（比地图高 1 级更清晰，上限 16 级；再放大用 16 级放大替代）
      if (r.gcjLat != null) this._refreshOverlays(this.data.centerLat, this.data.centerLng, scale + 1)
    })
  },

  _fmtWall(t) {
    const d = new Date(t)
    const p = n => String(n).padStart(2, '0')
    return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
  },

  // ==================== 高德卫星瓦片叠加（参考 location-map.js / map.js） ====================
  // 以地图中心为基准加载高德高清卫星瓦片；放大超过 16 级时用 16 级瓦片放大替代
  _latLngToTile(lat, lng, zoom) {
    const n = Math.pow(2, zoom)
    const x = Math.floor((lng + 180) / 360 * n)
    const latRad = lat * Math.PI / 180
    const y = Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n)
    return { x, y }
  },

  _tileToBounds(tx, ty, zoom) {
    const n = Math.pow(2, zoom)
    return {
      southwest: { longitude: tx / n * 360 - 180, latitude: Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + 1) / n))) * 180 / Math.PI },
      northeast: { longitude: (tx + 1) / n * 360 - 180, latitude: Math.atan(Math.sinh(Math.PI * (1 - 2 * ty / n))) * 180 / Math.PI }
    }
  },

  _buildAmapUrl(x, y, z) {
    const s = ((x + y) % 4) + 1
    return 'https://webst0' + s + '.is.autonavi.com/appmaptile?style=6&x=' + x + '&y=' + y + '&z=' + z
  },

  _tileOverlayId(EZ, x, y) {
    return 9000 + ((EZ * 1000000 + x * 10000 + y) % 98000)
  },

  _tileKey(EZ, x, y) {
    return EZ + '_' + x + '_' + y
  },

  // 加载以 (lat,lng) 为中心的一圈高德卫星瓦片，增量更新（已显示的不动）
  _loadOverlayTile(lat, lng, zoom) {
    const EZ = Math.max(8, Math.min(16, Math.floor(zoom)))
    const center = this._latLngToTile(lat, lng, EZ)
    const range = EZ <= 9 ? 1 : (EZ <= 12 ? 2 : 3)
    const newTiles = []
    const newKeySet = {}
    for (let dx = -range; dx <= range; dx++) {
      for (let dy = -range; dy <= range; dy++) {
        const tx = center.x + dx
        const ty = center.y + dy
        const key = this._tileKey(EZ, tx, ty)
        newTiles.push({ x: tx, y: ty, key: key })
        newKeySet[key] = true
      }
    }

    this._refreshingTiles = true
    if (this._refreshTimeout) clearTimeout(this._refreshTimeout)
    this._refreshTimeout = setTimeout(() => { this._refreshingTiles = false }, 30000)

    const that = this
    const mapCtx = wx.createMapContext('rangeMap')
    if (!this._tileCache) this._tileCache = {}

    // 1. 删除不在新范围内的旧瓦片
    for (const oldKey in this._tileCache) {
      if (!newKeySet[oldKey]) {
        mapCtx.removeGroundOverlay({ id: this._tileCache[oldKey].id })
        delete this._tileCache[oldKey]
      }
    }

    // 2. 过滤已缓存的瓦片
    const toDownload = newTiles.filter(t => !that._tileCache[t.key])
    if (toDownload.length === 0) {
      that._refreshingTiles = false
      return
    }

    let loaded = 0
    const total = toDownload.length
    toDownload.forEach(function(t) {
      const bounds = that._tileToBounds(t.x, t.y, EZ)
      const url = that._buildAmapUrl(t.x, t.y, EZ)
      const overlayId = that._tileOverlayId(EZ, t.x, t.y)
      wx.downloadFile({
        url: url,
        success: function(res) {
          if (res.statusCode !== 200) { checkTileDone(); return }
          mapCtx.addGroundOverlay({
            id: overlayId,
            src: res.tempFilePath,
            bounds: bounds,
            opacity: 1,
            zIndex: 1000 + (t.x + t.y) % 100,
            success: function() { that._tileCache[t.key] = { id: overlayId, bounds: bounds } },
            fail: function() {}
          })
          checkTileDone()
        },
        fail: function() { checkTileDone() }
      })
    })

    function checkTileDone() {
      loaded++
      if (loaded < total) return
      that._refreshingTiles = false
      if (that._refreshTimeout) { clearTimeout(that._refreshTimeout); that._refreshTimeout = null }
    }
  },

  _refreshOverlays(lat, lng, zoom) {
    const key = lat.toFixed(4) + ',' + lng.toFixed(4) + ',' + zoom
    if (this._lastOverlayKey === key) return
    this._lastOverlayKey = key
    // 放大超过 16 级时 EZ 钳在 16，用 16 级瓦片放大替代（高德卫星最高 16 级）
    this._loadOverlayTile(lat, lng, zoom)
  },

  _clearAllOverlays() {
    const mapCtx = wx.createMapContext('rangeMap')
    if (this._tileCache) {
      for (const key in this._tileCache) mapCtx.removeGroundOverlay({ id: this._tileCache[key].id })
      this._tileCache = {}
    }
  },

  // 手势缩放/拖动 → 以新的地图中心刷新高清瓦片
  onRegionChange(e) {
    if (e.type !== 'end') return
    if (e.causedBy === 'update') return
    if (this._refreshingTiles) return
    const mapCtx = wx.createMapContext('rangeMap')
    const that = this
    mapCtx.getRegion({
      success: (region) => {
        const sw = region.southwest || {}, ne = region.northeast || {}
        const cLat = (parseFloat(sw.latitude) + parseFloat(ne.latitude)) / 2
        const cLng = (parseFloat(sw.longitude) + parseFloat(ne.longitude)) / 2
        mapCtx.getScale({
          success: (res) => that._refreshOverlays(cLat, cLng, res.scale + 1),
          fail: () => that._refreshOverlays(cLat, cLng, that.data.scale + 1)
        })
      }
    })
  },

  onUnload() {
    this._clearAllOverlays()
    if (this._refreshTimeout) clearTimeout(this._refreshTimeout)
  }
})
