// pages/battery-health/battery-health.js — 所有设备电池健康状态（从本地缓存分析，不重复下载）
const analysisCache = require('../../utils/analysis-cache.js')
const dataCache = require('../../config/data-cache.js')

const DAY_OPTIONS = [1, 2, 7]
const JUMP_DELTA = 15   // 相邻回升 ≥15% 记为一次换电/重新上电

Page({
  data: {
    dayOptions: DAY_OPTIONS,
    selectedDays: 7,
    loading: false,
    noCache: false,
    cacheInfo: '',
    devices: [],         // [{ deviceId, label, latest, max, min, avg, count, jumpCount, lowCount, firstPct, lastPct, delta, health, healthText, healthLevel, barColor }]
    overview: null,      // { total, danger, warn, avgLatest, avgHealth }
    sortBy: 'health'     // health=按电量升序 / delta=按变化 / name=按设备名
  },

  onLoad() {
    dataCache.getDeviceList((deviceData) => {
      const list = (deviceData && deviceData.recordList) ? deviceData.recordList : []
      this._renameMap = {}
      list.forEach(r => { if (r.deviceId) this._renameMap[r.deviceId] = r.rename || '' })
      this._loadCache()
    })
  },

  onDayTap(e) {
    const days = Number(e.currentTarget.dataset.days)
    if (days === this.data.selectedDays) return
    this.setData({ selectedDays: days }, () => this._loadCache())
  },

  onResort() {
    const order = ['health', 'delta', 'name']
    const next = order[(order.indexOf(this.data.sortBy) + 1) % order.length]
    this.setData({ sortBy: next }, () => this._sortAndSet(this._rawDevices || []))
  },

  onGoDownload() {
    wx.navigateBack()
  },

  _loadCache() {
    const days = this.data.selectedDays
    this.setData({ loading: true, noCache: false })
    analysisCache.loadCache(days, (err, payload) => {
      if (err || !payload || !Array.isArray(payload.rows)) {
        this.setData({ loading: false, noCache: true, devices: [], overview: null, cacheInfo: '' })
        return
      }
      const points = analysisCache.extractBatteryPoints(payload.rows)
      const devices = this._groupByDevice(points)
      this._rawDevices = devices
      const cacheInfo = '缓存时间 ' + (payload.fetchedAt || '—') + ' · 原始 ' + payload.count + ' 条 · 电量点 ' + points.length + ' 个'
      this.setData({ loading: false, noCache: false, cacheInfo: cacheInfo })
      this._sortAndSet(devices)
    })
  },

  // 按设备分组统计电量状态
  _groupByDevice(points) {
    const map = {}
    points.forEach(p => {
      const id = p.deviceId
      if (!map[id]) map[id] = []
      map[id].push(p)
    })
    const out = []
    Object.keys(map).forEach(id => {
      let pts = map[id]
      // 去重（按时间）+ 异常时间过滤 + 升序
      const seen = {}
      pts = pts.filter(p => {
        const k = String(p.t)
        if (seen[k]) return false
        seen[k] = true
        return p.t >= Date.UTC(2020, 0, 1) && p.t <= Date.now() + 2 * 86400000
      })
      pts.sort((a, b) => a.t - b.t)
      if (!pts.length) return

      let max = pts[0], min = pts[0], sum = 0, jumpCount = 0, lowCount = 0
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i]
        sum += p.pct
        if (p.pct > max.pct) max = p
        if (p.pct < min.pct) min = p
        if (p.pct < 20) lowCount++
        if (i > 0 && (p.pct - pts[i - 1].pct) >= JUMP_DELTA) jumpCount++
      }
      const first = pts[0], last = pts[pts.length - 1]
      const total = pts.length
      const latest = Math.round(last.pct)
      const avg = Math.round(sum / total)
      const lowPct = Math.round(lowCount / total * 100)
      const delta = Math.round(last.pct - first.pct)
      const health = this._healthOf(latest, lowPct, jumpCount)
      const rename = this._renameMap && this._renameMap[id]
      out.push({
        deviceId: id,
        label: rename ? (id + '（' + rename + '）') : id,
        latest: latest,
        max: Math.round(max.pct),
        min: Math.round(min.pct),
        avg: avg,
        count: total,
        jumpCount: jumpCount,
        lowCount: lowCount,
        lowPct: lowPct,
        firstPct: Math.round(first.pct),
        lastPct: latest,
        delta: delta,
        deltaText: (delta > 0 ? '+' : '') + delta + '%',
        healthText: health.text,
        healthLevel: health.level,
        barColor: health.color
      })
    })
    return out
  },

  // 健康评级：以最新电量为主，结合低电占比与换电频次
  _healthOf(latest, lowPct, jumpCount) {
    if (latest < 20 || lowPct >= 50) {
      return { level: 'danger', text: '需换电', color: '#e53935' }
    }
    if (latest < 40 || lowPct >= 25 || jumpCount >= 3) {
      return { level: 'warn', text: '偏低', color: '#fb8c00' }
    }
    if (latest < 60) {
      return { level: 'normal', text: '一般', color: '#1e88e5' }
    }
    return { level: 'ok', text: '良好', color: '#07c160' }
  },

  _sortAndSet(devices) {
    const sortBy = this.data.sortBy
    const arr = devices.slice()
    if (sortBy === 'health') {
      arr.sort((a, b) => a.latest - b.latest || (a.deviceId > b.deviceId ? 1 : -1))
    } else if (sortBy === 'delta') {
      arr.sort((a, b) => a.delta - b.delta)
    } else {
      arr.sort((a, b) => (a.deviceId > b.deviceId ? 1 : (a.deviceId < b.deviceId ? -1 : 0)))
    }

    let danger = 0, warn = 0, sumLatest = 0
    arr.forEach(d => {
      if (d.healthLevel === 'danger') danger++
      else if (d.healthLevel === 'warn') warn++
      sumLatest += d.latest
    })
    const overview = arr.length ? {
      total: arr.length,
      danger: danger,
      warn: warn,
      avgLatest: Math.round(sumLatest / arr.length)
    } : null

    const sortLabel = sortBy === 'health' ? '按电量升序' : (sortBy === 'delta' ? '按电量变化' : '按设备名')
    this.setData({ devices: arr, overview: overview, sortLabel: sortLabel })
  }
})
