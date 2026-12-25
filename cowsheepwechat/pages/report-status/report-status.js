// pages/report-status/report-status.js — 每台设备上报状态分析（对时偏差 / 漏报丢包 / 定位情况）
// 数据源：本地缓存（不重复下载）；从大量上报记录中找规律，忽略失真与非业务帧。
const analysisCache = require('../../utils/analysis-cache.js')
const dataCache = require('../../config/data-cache.js')

const DAY_OPTIONS = [1, 2, 7]
const DAY_MS = 86400000
const MERGE_GAP_MS = 10 * 1000         // 同一上报经多中继转发，10秒内视为同一时间点（与 report-interval.js 一致）
const CLOCK_ERR_MS = DAY_MS            // 设备时间与服务器相差 >1天 → 时钟严重失准，剔除出偏差统计
const GAP_MISS_FACTOR = 1.6            // 相邻间隔 > 实际节奏的 1.6 倍才算疑似漏报
const GAP_LONG_FACTOR = 6              // 超过 6 倍节奏记为一次长静默（可能休眠/断电），不按次数累乘

Page({
  data: {
    dayOptions: DAY_OPTIONS,
    selectedDays: 7,
    loading: false,
    noCache: false,
    cacheInfo: '',
    devices: [],
    overview: null,
    sortBy: 'status',   // status=异常优先 / delta=按偏差 / loss=按丢包 / name=按设备名
    sortLabel: '异常优先'
  },

  onLoad() {
    dataCache.getDeviceList((deviceData) => {
      const list = (deviceData && deviceData.recordList) ? deviceData.recordList : []
      this._renameMap = {}
      list.forEach(r => { if (r.deviceId) this._renameMap[r.deviceId] = r.rename || '' })
      this._configInterval = {}
      list.forEach(r => {
        if (!r.deviceId) return
        try {
          const cfg = dataCache.getCachedDeviceConfig(r.deviceId)
          if (cfg && cfg.reportInterval > 0) this._configInterval[r.deviceId] = cfg.reportInterval
        } catch (e) { /* 无配置用默认30分钟 */ }
      })
      this._loadCache()
    })
  },

  onDayTap(e) {
    const days = Number(e.currentTarget.dataset.days)
    if (days === this.data.selectedDays) return
    this.setData({ selectedDays: days }, () => this._loadCache())
  },

  onResort() {
    const order = ['status', 'delta', 'loss', 'name']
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
      const events = analysisCache.extractReportPoints(payload.rows)
      const devices = this._groupByDevice(events, payload.fetchedAtMs || Date.now())
      this._rawDevices = devices
      const cacheInfo = '缓存时间 ' + (payload.fetchedAt || '—') + ' · 原始 ' + payload.count +
        ' 条 · 有效上报 ' + events.length + ' 次'
      this.setData({ loading: false, noCache: false, cacheInfo: cacheInfo })
      this._sortAndSet(devices)
    })
  },

  // 按设备分组，统计对时偏差 / 漏报 / 定位情况 / 状态
  _groupByDevice(events, cacheMs) {
    const map = {}
    events.forEach(ev => {
      if (!map[ev.deviceId]) map[ev.deviceId] = []
      map[ev.deviceId].push(ev)
    })

    const out = []
    Object.keys(map).forEach(id => {
      let pts = map[id]

      // 1) 升序 → 10秒内多中继转发合并为同一上报时间点（与 report-interval.js 一致）
      //    合并保留对时帧的 delta 与定位帧的坐标有效性 → 月份收敛过滤（丢掉跳到别的月的失真点）
      pts.sort((a, b) => a.ts - b.ts)
      const batches = []
      pts.forEach(p => {
        const last = batches[batches.length - 1]
        if (last && (p.ts - last.ts) <= MERGE_GAP_MS) {
          if (p.delta !== null && last.delta === null) last.delta = p.delta
          if (p.hasValidGps !== null && last.hasValidGps === null) last.hasValidGps = p.hasValidGps
          if (p.type === '2') last.hasSync = true
          if (p.type === '1') last.hasPos = true
          return
        }
        batches.push({
          ts: p.ts,
          delta: p.delta,
          hasValidGps: p.hasValidGps,
          hasSync: p.type === '2',
          hasPos: p.type === '1'
        })
      })
      pts = this._filterByMonth(batches)
      if (!pts.length) return

      // 2) 上报周期（配置优先，默认 30 分钟）；实际节奏由相邻间隔中位数推断
      const cfgInterval = (this._configInterval && this._configInterval[id]) || 30
      const gaps = []
      for (let i = 1; i < pts.length; i++) {
        const g = (pts[i].ts - pts[i - 1].ts) / 60000
        if (g > 0) gaps.push(g)
      }
      const medianGap = gaps.length ? this._median(gaps) : cfgInterval
      const rhythm = Math.max(1, Math.min(cfgInterval, medianGap))   // 实际节奏不超过配置周期

      // 3) 漏报 / 长静默：以实际节奏为基准
      let missed = 0, longSilences = 0, maxGapMin = 0
      gaps.forEach(g => {
        if (g > maxGapMin) maxGapMin = g
        if (g > GAP_MISS_FACTOR * rhythm) {
          if (g > GAP_LONG_FACTOR * rhythm) {
            longSilences++
          } else {
            missed += Math.max(1, Math.round(g / rhythm) - 1)
          }
        }
      })
      const lossDenom = pts.length + missed
      const lossPct = lossDenom > 0 ? Math.round(missed / lossDenom * 100) : 0

      // 4) 对时偏差统计（仅对时帧；时钟严重失准单独计数并剔除）
      const deltas = []
      let clockErrCount = 0
      let syncCount = 0, posCount = 0
      let gpsTotal = 0, gpsValid = 0
      pts.forEach(p => {
        if (p.hasSync) {
          syncCount++
          if (p.delta !== null) {
            if (p.delta > CLOCK_ERR_MS) clockErrCount++
            else deltas.push(p.delta)
          }
        }
        if (p.hasPos) {
          posCount++
          gpsTotal++
          if (p.hasValidGps) gpsValid++
        }
      })
      const deltaCount = deltas.length
      const avgDeltaMin = deltaCount ? (deltas.reduce((a, b) => a + b, 0) / deltaCount / 60000) : 0
      const maxDeltaMin = deltaCount ? (Math.max.apply(null, deltas) / 60000) : 0
      const medianDeltaMin = deltaCount ? (this._median(deltas) / 60000) : 0
      const deltaLimitMin = cfgInterval / 2
      const deltaOverCount = deltas.filter(d => d > deltaLimitMin * 60000).length

      // 5) 最近上报距缓存时刻
      const lastTs = pts[pts.length - 1].ts
      const offlineMin = Math.max(0, (cacheMs - lastTs) / 60000)
      const offlineLimitMin = Math.max(60, 3 * cfgInterval)

      // 6) 状态评级与异常原因
      const issues = []
      const levelRank = { ok: 0, warn: 1, danger: 2 }
      let level = 'ok'
      const raise = (lv) => { if (levelRank[lv] > levelRank[level]) level = lv }

      if (clockErrCount > 0) {
        issues.push({ text: '时钟失准 ' + clockErrCount + ' 次', level: 'danger' })
        raise('danger')
      }
      if (deltaCount > 0 && medianDeltaMin > deltaLimitMin) {
        issues.push({ text: '对时偏差偏大（中位 ' + this._fmtMin(medianDeltaMin) + '）', level: 'danger' })
        raise('danger')
      } else if (deltaOverCount >= 2 || (deltaCount > 0 && maxDeltaMin > deltaLimitMin)) {
        issues.push({ text: '对时超阈 ' + deltaOverCount + ' 次（最大 ' + this._fmtMin(maxDeltaMin) + '）', level: 'warn' })
        raise('warn')
      }
      if (lossPct >= 30) {
        issues.push({ text: '疑似丢包 ' + lossPct + '%（漏报 ' + missed + ' 次）', level: 'danger' })
        raise('danger')
      } else if (lossPct >= 10) {
        issues.push({ text: '疑似丢包 ' + lossPct + '%（漏报 ' + missed + ' 次）', level: 'warn' })
        raise('warn')
      }
      if (longSilences > 0) {
        issues.push({ text: '长静默 ' + longSilences + ' 次（最长 ' + this._fmtMin(maxGapMin) + '）', level: 'warn' })
        raise('warn')
      }
      if (offlineMin >= offlineLimitMin) {
        issues.push({ text: '久未上报 ' + this._fmtMin(offlineMin), level: 'danger' })
        raise('danger')
      }
      if (gpsTotal >= 3 && gpsValid / gpsTotal < 0.5) {
        issues.push({ text: '定位失败 ' + (gpsTotal - gpsValid) + '/' + gpsTotal, level: 'warn' })
        raise('warn')
      }
      if (!issues.length) issues.push({ text: '上报正常', level: 'ok' })

      const statusText = level === 'danger' ? '异常' : (level === 'warn' ? '关注' : '正常')
      const rename = this._renameMap && this._renameMap[id]
      out.push({
        deviceId: id,
        label: rename ? (id + '（' + rename + '）') : id,
        deviceType: (gpsTotal > 0 && syncCount === 0) ? '定位器' : (gpsTotal > syncCount ? '定位为主' : '常规'),
        statusLevel: level,
        statusText: statusText,
        issues: issues,
        reportCount: pts.length,
        intervalMin: cfgInterval,
        rhythmText: this._fmtMin(rhythm),
        deltaCount: deltaCount,
        deltaAvgText: deltaCount ? this._fmtMin(avgDeltaMin) : '—',
        deltaMaxText: deltaCount ? this._fmtMin(maxDeltaMin) : '—',
        deltaMedianText: deltaCount ? this._fmtMin(medianDeltaMin) : '—',
        deltaLimitText: this._fmtMin(deltaLimitMin),
        deltaOverCount: deltaOverCount,
        clockErrCount: clockErrCount,
        missed: missed,
        longSilences: longSilences,
        lossPct: lossPct,
        maxGapText: this._fmtMin(maxGapMin),
        gpsTotal: gpsTotal,
        gpsValid: gpsValid,
        gpsRate: gpsTotal ? Math.round(gpsValid / gpsTotal * 100) : 0,
        syncCount: syncCount,
        posCount: posCount,
        lastTime: this._fmtWall(lastTs),
        offlineText: this._fmtMin(offlineMin),
        avgDeltaMinNum: avgDeltaMin,
        lossPctNum: lossPct,
        rankNum: levelRank[level]
      })
    })
    return out
  },

  // 月份跨度收敛：以年-月中位数为锚点，丢掉相差超过 1 个自然月的失真点
  _filterByMonth(pts) {
    if (pts.length < 3) return pts
    const mis = pts.map(p => {
      const d = new Date(p.ts)
      return d.getUTCFullYear() * 12 + d.getUTCMonth()
    }).sort((a, b) => a - b)
    const anchor = mis[Math.floor(mis.length / 2)]
    return pts.filter(p => {
      const d = new Date(p.ts)
      return Math.abs((d.getUTCFullYear() * 12 + d.getUTCMonth()) - anchor) <= 1
    })
  },

  _median(arr) {
    const s = arr.slice().sort((a, b) => a - b)
    const m = Math.floor(s.length / 2)
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
  },

  _fmtMin(min) {
    if (min == null || isNaN(min) || min < 0) return '—'
    if (min < 1) return Math.round(min * 60) + '秒'
    if (min < 60) return (Math.round(min * 10) / 10) + '分'
    const h = min / 60
    if (h < 24) return (Math.round(h * 10) / 10) + '小时'
    return (Math.round(h / 24 * 10) / 10) + '天'
  },

  _fmtWall(t) {
    const d = new Date(t)
    const pad2 = n => String(n).padStart(2, '0')
    return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes())
  },

  _sortAndSet(devices) {
    const sortBy = this.data.sortBy
    const arr = devices.slice()
    if (sortBy === 'status') {
      arr.sort((a, b) => (b.rankNum - a.rankNum) || (b.lossPctNum - a.lossPctNum) || (b.avgDeltaMinNum - a.avgDeltaMinNum))
    } else if (sortBy === 'delta') {
      arr.sort((a, b) => b.avgDeltaMinNum - a.avgDeltaMinNum)
    } else if (sortBy === 'loss') {
      arr.sort((a, b) => b.lossPctNum - a.lossPctNum)
    } else {
      arr.sort((a, b) => (a.deviceId > b.deviceId ? 1 : (a.deviceId < b.deviceId ? -1 : 0)))
    }

    let danger = 0, warn = 0, sumDelta = 0, deltaCnt = 0, sumLoss = 0
    arr.forEach(d => {
      if (d.statusLevel === 'danger') danger++
      else if (d.statusLevel === 'warn') warn++
      if (d.deltaCount) { sumDelta += d.avgDeltaMinNum; deltaCnt++ }
      sumLoss += d.lossPctNum
    })
    const overview = arr.length ? {
      total: arr.length,
      danger: danger,
      warn: warn,
      avgDeltaText: deltaCnt ? this._fmtMin(sumDelta / deltaCnt) : '—',
      avgLossPct: Math.round(sumLoss / arr.length)
    } : null

    const sortLabel = sortBy === 'status' ? '异常优先' : (sortBy === 'delta' ? '按偏差' : (sortBy === 'loss' ? '按丢包' : '按设备名'))
    this.setData({ devices: arr, overview: overview, sortLabel: sortLabel })
  }
})
