// 最近一次缓存上报与本地农场指纹。气泡和候选区域使用同一时间来源。
const analysisCache = require('../../utils/analysis-cache.js')
const dataCache = require('../../config/data-cache.js')
const positionConverge = require('../../utils/position-converge.js')
const store = require('../../utils/range-store.js')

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
    markers: [],           // 当前设备的候选点
    // 结果说明
    result: null,          // 仅保存展示字段
    deployment: '', editing: false, editDate: '', editTime: '', today: '', error: '',
    panelExpanded: false,  // 结果面板展开/收起（默认收起，给地图留空间）
    deviceCalloutShow: true // 设备气泡显示开关（点气泡隐藏，点 marker 恢复）
  },

  onTogglePanel() {
    this.setData({ panelExpanded: !this.data.panelExpanded, editing: false })
  },

  // ==================== 设备气泡 显示/隐藏 ====================
  // 点击设备 marker：气泡未显示时恢复显示（已显示则不做任何事）
  onMarkerTap(e) {
    const markerId = e && e.detail ? e.detail.markerId : -1
    if (markerId !== 1) return
    // 部分平台点击气泡会连带触发 markertap，隐藏后短暂忽略，避免"刚隐藏又显示"
    if (Date.now() - (this._lastCalloutHideTs || 0) < 350) return
    if (this.data.deviceCalloutShow) return
    this._setCalloutShow(true)
  },

  // 点击设备气泡 → 隐藏气泡
  onCalloutTap(e) {
    const markerId = e && e.detail ? e.detail.markerId : -1
    if (markerId !== 1) return
    if (!this.data.deviceCalloutShow) return
    this._lastCalloutHideTs = Date.now()
    this._setCalloutShow(false)
  },

  // 切换气泡显隐：改 marker callout.display（ALWAYS 常显 / BYCLICK 点击才显）
  _setCalloutShow(show) {
    const markers = (this.data.markers || []).map(m => {
      if (m.id !== 1 || !m.callout) return m
      return Object.assign({}, m, {
        callout: Object.assign({}, m.callout, { display: show ? 'ALWAYS' : 'BYCLICK' })
      })
    })
    this.setData({ deviceCalloutShow: show, markers: markers })
  },

  onLoad(options) {
    this._paramDeviceId = options && options.deviceId ? decodeURIComponent(options.deviceId) : ''
    const days = Number(options && options.days)
    this._start = store.startTime()
    this._updateDeployment()
    this.setData({ selectedDays: DAY_OPTIONS.includes(days) ? days : 7 })
    this._makeIcons(() => {
      if (this._unloaded) return
      const app = getApp()
      const cached = app.globalData.deviceCache || wx.getStorageSync('cache_device_list') || {}
      this._renameMap = Object.create(null)
      this._relaySet = Object.create(null)
      ;(cached.recordList || []).forEach(r => {
        if (!r.deviceId) return
        this._renameMap[r.deviceId] = r.rename || ''
        if (r.ProductKey && r.ProductKey !== '-') this._relaySet[r.deviceId] = true
      })
      this._loadCache()
    })
  },

  _now() {
    return analysisCache.parseWallTime(getApp().formatTime())
  },

  _updateDeployment() {
    const s = this._fmtWallFull(this._start || this._now())
    this.setData({ deployment: this._start ? s.slice(0, 16) : '', editDate: s.slice(0, 10).replace(/\//g, '-'),
      editTime: s.slice(11, 16), today: this._fmtWallFull(this._now()).slice(0, 10).replace(/\//g, '-') })
  },

  onEditDeployment() {
    this._updateDeployment()
    if (!this.data.editing) {
      const now = this._fmtWallFull(this._now())
      this.setData({ editDate: now.slice(0, 10).replace(/\//g, '-'), editTime: now.slice(11, 16) })
    }
    this.setData({ editing: !this.data.editing, panelExpanded: true })
  },
  onDate(e) { this.setData({ editDate: e.detail.value }) },
  onTime(e) { this.setData({ editTime: e.detail.value }) },
  onSetStart() {
    const s = this.data.editDate + ' ' + this.data.editTime
    const start = analysisCache.parseWallTime(s)
    if (!start || start > this._now()) return wx.showToast({ title: '请选择已过去的时间', icon: 'none' })
    wx.showModal({
      title: '确认部署起点',
      content: '仅使用 ' + s + ' 起的记录。更改起点后重新积累指纹，原始缓存保留。请选中继就位后的时间。',
      success: res => {
        if (!res.confirm || this._unloaded) return
        try { store.setStart(start) } catch (err) {
          wx.showToast({ title: '无法保存，请检查登录和本地空间', icon: 'none' })
          return
        }
        this._start = start
        this._updateDeployment()
        this.setData({ editing: false })
        this._loadCache()
      }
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
    if (days === this.data.selectedDays && !this.data.noCache) return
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
    const account = store.owner()
    const seq = this._seq = (this._seq || 0) + 1
    this._model = null
    this.setData({ loading: true, noCache: false, modelInfo: '', cacheInfo: '', error: '',
      circles: [], markers: [], result: null, deviceOptions: [], deviceLabels: [] })
    analysisCache.loadCache(days, (err, payload) => {
      if (this._unloaded || seq !== this._seq) return
      if (account !== store.owner() || err || !payload || !Array.isArray(payload.rows)) {
        this.setData({ loading: false, noCache: true })
        return
      }
      try {
        const start = this._start
        let previous = [], warning = ''
        try { previous = store.read(start) } catch (_) { warning = '历史指纹读取失败，本次只试算当前缓存。' }
        const model = positionConverge.train(payload, days, {
          relaySet: this._relaySet, start, previous, until: this._now() + 120000
        })
        if (start && !warning && model.samples.length && JSON.stringify(previous) !== JSON.stringify(model.samples)) {
          try { store.save(start, model.samples) } catch (_) { warning = '指纹保存失败，请检查本地空间。' }
        }
        this._onModelReady(model, payload, warning)
      } catch (err) {
        console.error('[范围估计]', err)
        this.setData({ loading: false, error: '缓存解析失败，请重新下载。' })
      }
    })
  },

  _onModelReady(model, payload, warning) {
    this._model = model
    const st = model.stats
    const options = Object.keys(model.lastEvent).sort().map(id => ({
      id, label: this._renameMap[id] ? id + '（' + this._renameMap[id] + '）' : id
    }))
    const cacheInfo = '下载于 ' + (payload.fetchedAt || '—') + ' · ' + st.rows + ' 条原始记录' +
      (st.rows >= 30000 ? '（已达下载上限）' : '')
    const modelInfo = '合并后 ' + st.batches + ' 次上报 · ' + st.relayCount + ' 台中继 · ' +
      st.sampleCount + ' 条候选指纹' + (st.sampleCount >= 6000 ? '（已按区域抽样）' : '')
    const wantId = this._paramDeviceId || dataCache.getRangeSelectedDevice()
    this._paramDeviceId = ''
    let idx = options.findIndex(o => o.id === wantId)
    if (idx < 0) idx = options.findIndex(o => model.lastEvent[o.id].type === '2')
    if (idx < 0) idx = 0
    const selectedId = options.length ? options[idx].id : ''
    if (selectedId) dataCache.setRangeSelectedDevice(selectedId)
    this.setData({ loading: false, deviceOptions: options, deviceLabels: options.map(o => o.label),
      selectedIndex: idx, selectedId, cacheInfo, modelInfo, error: warning }, () => this._applySelection())
  },

  _applySelection() {
    const model = this._model, id = this.data.selectedId
    if (!model || !id) return
    const r = positionConverge.infer(model, id)
    if (!r) return
    const label = this.data.deviceLabels[this.data.selectedIndex]
    const sourceText = { gps: '本次 GPS', fingerprint: '信号匹配', reference: '仅历史点',
      suspect: '待核实', none: '无法估计' }[r.source]
    const lastTime = this._fmtWallFull(r.lastTs)
    const main = r.areas[0]
    const result = {
      label, sourceText, sourceLevel: r.source === 'gps' ? 'ok' : 'warn',
      lastTime, lastTypeText: { '1': '定位', '2': '对时', '5': '定位 / 跟踪' }[r.lastType],
      training: r.zoneCount + ' 区 · ' + r.accepted + ' 条',
      skipped: '待积累 ' + r.pending + ' · 信号异常 ' + r.rejected,
      radiusText: !main || !main.radius ? '—' : main.radius + ' 米' + (r.areas.length > 1 ? ' 等 ' + r.areas.length + ' 区' : ''),
      coordText: main ? main.lat.toFixed(5) + ', ' + main.lng.toFixed(5) : '—',
      countText: r.heard.length + ' 台收到 · ' + r.used + ' 台有信号值',
      signals: r.heard.map(name => {
        const v = r.rx[name]
        return name + '  ' + (v.r == null ? '—' : v.r) + ' / ' + (v.s == null ? '—' : v.s)
      }).join('　'),
      missing: r.missing.join('、'), quiet: r.quiet.join('、'), tips: r.tips
    }
    const circles = [], markers = []
    const pinTime = r.referenceTs ? this._fmtWallFull(r.referenceTs) : lastTime
    r.areas.forEach((a, i) => {
      const pos = { latitude: a.gcjLat, longitude: a.gcjLng }
      if (a.radius) {
        const color = i ? '#2976D3' : '#E57E12'
        circles.push(Object.assign({}, pos, { radius: a.radius, fillColor: color + '33',
          strokeColor: color, strokeWidth: i ? 2 : 3 }))
      }
      const text = (i ? '候选 ' + (i + 1) : label + ' · ' + sourceText) +
        (a.radius ? ' · ' + a.radius + ' 米' : '') + '\n' + pinTime
      markers.push(Object.assign({}, pos, { id: i + 1, width: 24, height: 24,
        iconPath: (i || (r.source !== 'gps' && !a.radius) ? this._iconGray : this._iconGreen) || '',
        anchor: { x: 0.5, y: 0.5 },
        callout: { content: text, color: '#333', fontSize: 12, bgColor: '#ffffff',
          borderRadius: 6, padding: 6, display: i ? 'BYCLICK' : 'ALWAYS' } }))
    })
    const scale = !main ? 14 : main.radius > 1000 ? 12 : main.radius > 400 ? 13 : main.radius > 100 ? 15 : 16
    const visualOffset = 110 / Math.pow(2, scale)
    this.setData({ result, circles, markers, deviceCalloutShow: true, scale,
      centerLat: main ? main.gcjLat - visualOffset : this.data.centerLat,
      centerLng: main ? main.gcjLng : this.data.centerLng
    }, () => {
      if (!main || this._unloaded || model !== this._model || id !== this.data.selectedId) return
      if (markers.length > 1 || main.radius > 1000) {
        const points = []
        for (const a of r.areas) {
          const dy = a.radius / 111320, dx = dy / Math.cos(a.gcjLat * Math.PI / 180)
          for (const k of [-1, 1]) points.push({ latitude: a.gcjLat + k * dy, longitude: a.gcjLng + k * dx })
        }
        wx.createMapContext('rangeMap', this).includePoints({ points, padding: [95, 32, 175, 32] })
      } else this._refreshOverlays(this.data.centerLat, this.data.centerLng, scale + 1)
    })
  },

  _fmtWallFull(t) {
    const d = new Date(t)
    const p = n => String(n).padStart(2, '0')
    return d.getUTCFullYear() + '/' + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) +
      ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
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
    let failed = 0
    let firstErr = ''
    const total = toDownload.length
    console.log('[overlay] 加载高德瓦片 EZ=' + EZ + ' 需下载 ' + total + ' 片，中心 ' +
      lat.toFixed(5) + ',' + lng.toFixed(5))
    toDownload.forEach(function(t) {
      const bounds = that._tileToBounds(t.x, t.y, EZ)
      const url = that._buildAmapUrl(t.x, t.y, EZ)
      const overlayId = that._tileOverlayId(EZ, t.x, t.y)
      wx.downloadFile({
        url: url,
        success: function(res) {
          if (res.statusCode !== 200) {
            failed++
            if (!firstErr) firstErr = 'HTTP ' + res.statusCode + ' ' + url
            checkTileDone(); return
          }
          mapCtx.addGroundOverlay({
            id: overlayId,
            src: res.tempFilePath,
            bounds: bounds,
            opacity: 1,
            zIndex: 1000 + (t.x + t.y) % 100,
            success: function() { that._tileCache[t.key] = { id: overlayId, bounds: bounds } },
            fail: function(err) {
              failed++
              if (!firstErr) firstErr = 'addGroundOverlay: ' + JSON.stringify(err)
            }
          })
          checkTileDone()
        },
        fail: function(err) {
          failed++
          if (!firstErr) firstErr = 'downloadFile: ' + (err && err.errMsg)
          checkTileDone()
        }
      })
    })

    function checkTileDone() {
      loaded++
      if (loaded < total) return
      that._refreshingTiles = false
      if (that._refreshTimeout) { clearTimeout(that._refreshTimeout); that._refreshTimeout = null }
      if (failed > 0) {
        console.warn('[overlay] 瓦片加载完成：成功 ' + (total - failed) + '/' + total +
          '，失败 ' + failed + '。首错：' + firstErr)
        if (failed >= total) {
          wx.showToast({ title: '瓦片下载失败：请检查 downloadFile 合法域名', icon: 'none', duration: 3000 })
        }
      } else {
        console.log('[overlay] 瓦片全部加载成功：' + total + ' 片')
      }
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
    this._unloaded = true
    this._clearAllOverlays()
    if (this._refreshTimeout) clearTimeout(this._refreshTimeout)
  }
})
