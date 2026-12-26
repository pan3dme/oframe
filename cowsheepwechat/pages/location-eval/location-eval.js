// pages/location-eval/location-eval.js — 定位评估核对：逐条有效 5 对比上报 GPS 与当前指纹模型预估位置
const analysisCache = require('../../utils/analysis-cache.js')
const positionConverge = require('../../utils/position-converge.js')
const rangeBle = require('../../utils/range-ble.js')
const dataCache = require('../../config/data-cache.js')
const store = require('../../utils/range-store.js')
const farm = require('../../utils/farm-scope.js')

const DAY_OPTIONS = [7, 2, 1]   // 自动选择可用缓存：优先较长天数，覆盖更多上报
const MAX_ROWS = 100            // 逐条对比上限，避免一次性建模过多导致页面卡死
const SELECTED_KEY = 'loc_eval_selected_device'

function fmt(t) {
  const d = new Date(t)
  const p = n => String(n).padStart(2, '0')
  return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + ' ' +
    p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
}

function reportLabel(e) {
  const name = { P: '预搜早报', R: '续搜补报', U: '主动定位', T: '连续跟踪' }[e.tag]
  return (name || '定位') + ' · 5' + (e.stars != null ? ' · ' + e.stars + '星' : '')
}

// 有效 5：有有效坐标、非冲突、星数足够、且有中继读数
function isValid5(e) {
  return e.type === '5' && e.lat != null && !e.ambiguous &&
    (e.stars == null || e.stars >= 4) && Object.keys(e.rx).some(k => e.rx[k].r != null)
}

Page({
  data: {
    farmLabel: '', deviceOptions: [], deviceLabels: [], selectedIndex: 0, selectedId: '',
    loading: false, progress: '', noCache: false, error: '',
    cacheInfo: '', modelInfo: '', summary: null, rows: [],
    sortBy: 'time', sortLabel: '按时间(新→旧)', showUnmatched: true
  },

  onLoad() { this._enter() },
  onShow() {
    const ctx = farm.context()
    if ((ctx ? ctx.key : '') !== this._farm || (ctx && this._ble &&
        (store.startTime() !== this._start || store.revision() !== this._revision ||
          this._ble.token !== rangeBle.snapshot(this._now(), 7, this._start, this._relaySet).token))) this._enter()
  },
  onUnload() { this._unloaded = true },

  _now() {
    return analysisCache.parseWallTime(getApp().formatTime())
  },

  _selectedKey() {
    const key = farm.owner()
    return key ? SELECTED_KEY + '_' + key : ''
  },

  _enter() {
    const ctx = farm.context()
    this._farm = ctx ? ctx.key : ''
    this._seq = (this._seq || 0) + 1
    this._ble = this._model = null
    this._rows = []
    this._completed = new Map()
    this.setData({
      farmLabel: ctx ? ctx.username : '', deviceOptions: [], deviceLabels: [],
      selectedIndex: 0, selectedId: '', loading: false, progress: '', noCache: false,
      cacheInfo: '', modelInfo: '', summary: null, rows: [],
      error: ctx ? '' : '无法确认当前农场账号，请重新登录。'
    })
    if (!ctx) return
    const cached = dataCache.getFarmDeviceCache()
    this._renameMap = Object.create(null)
    this._relaySet = Object.create(null)
    for (const r of (cached && cached.recordList) || []) {
      if (!r.deviceId) continue
      this._renameMap[r.deviceId] = r.rename || ''
      if (r.ProductKey && r.ProductKey !== '-') this._relaySet[r.deviceId] = true
    }
    this._start = store.startTime()
    this._revision = store.revision()
    this._ble = rangeBle.snapshot(this._now(), 7, this._start, this._relaySet)
    this.setData({loading:true})
    this._tryLoadCache(0, this._seq)
  },

  _active(seq) {
    return !this._unloaded && seq === this._seq && this._farm && this._farm === farm.owner()
  },

  // 自动选缓存：7 天 → 2 天 → 1 天，取第一份有效缓存
  _tryLoadCache(i, seq) {
    if (!this._active(seq)) return
    if (i >= DAY_OPTIONS.length) {
      if (this._ble.rows.length) return this._build({rows:[]}, 0)
      this.setData({ loading: false, noCache: true })
      return
    }
    const days = DAY_OPTIONS[i]
    analysisCache.loadCache(days, (err, payload) => {
      if (!this._active(seq)) return
      if (err || !payload || payload.owner !== this._farm || !Array.isArray(payload.rows)) {
        this._tryLoadCache(i + 1, seq)
        return
      }
      this._build(payload, days)
    })
  },

  _build(payload, days) {
    try {
      const start = this._start
      const until = this._now() + 120000
      const netCount = payload.rows.length
      const ble = this._ble
      payload = { ...payload, rows:payload.rows.concat(ble.rows), bleCount:ble.rows.length, forwarded:ble.forwarded }
      const previous = start ? store.read(start) : []
      const model = positionConverge.train(payload, days, {
        cuts: store.cutoffs(start), dismissed: store.dismissed(start),
        relaySet: this._relaySet, start, previous, until, includeEvents:true
      })
      const events = model.events
      // 候选设备：缓存中有有效 5 上报、且不是中继的定位器
      const ids = new Set()
      for (const e of events) if (isValid5(e) && !this._relaySet[e.id]) ids.add(e.id)
      const optionsList = Array.from(ids).sort().map(id => ({
        id, label: this._renameMap[id] ? id + '（' + this._renameMap[id] + '）' : id
      }))
      if (!optionsList.length) {
        this.setData({ loading: false, noCache: false, deviceOptions: [], deviceLabels: [],
          rows: [], summary: null, error: '当前缓存里没有可用的类型 5 定位上报。' })
        return
      }
      this._model = model
      const cacheInfo = (days ? '近 ' + days + ' 天下载 ' + netCount + ' 条 · ' + (payload.fetchedAt || '—') + ' · ' : '') +
        '近 7 天蓝牙 ' + ble.rows.length + ' 条 · 合并重复 ' + model.stats.repeated + ' 条'
      const modelInfo = '当前指纹库 ' + model.samples.length + ' 条样本 · ' +
        model.relayList.length + ' 台中继 · ' + Object.keys(model.cuts || {}).length + ' 条中继变更' +
        (model.start ? ' · 部署起点 ' + fmt(model.start) : ' · 共址测试')
      const selKey = this._selectedKey()
      const want = selKey ? wx.getStorageSync(selKey) : ''
      let idx = optionsList.findIndex(o => o.id === want)
      if (idx < 0) idx = 0
      const selectedId = optionsList[idx].id
      this.setData({
        deviceOptions: optionsList, deviceLabels: optionsList.map(o => o.label),
        selectedIndex: idx, selectedId, cacheInfo, modelInfo, error: ''
      }, () => this._analyze())
    } catch (err) {
      console.error('[定位评估]', err)
      this.setData({ loading: false, error: '缓存解析失败，请重新下载。' })
    }
  },

  onDeviceChange(e) {
    const idx = parseInt(e.detail.value, 10)
    if (isNaN(idx) || !this.data.deviceOptions[idx]) return
    const id = this.data.deviceOptions[idx].id
    const selKey = this._selectedKey()
    if (selKey) wx.setStorageSync(selKey, id)
    this.setData({ selectedIndex: idx, selectedId: id }, () => this._analyze())
  },

  onSort() {
    const order = ['time', 'errDesc', 'errAsc']
    const next = order[(order.indexOf(this.data.sortBy) + 1) % order.length]
    this.setData({ sortBy: next, sortLabel: { time: '按时间(新→旧)', errDesc: '偏差(大→小)', errAsc: '偏差(小→大)' }[next],
      rows: this._sortRows(this._rows || []) })
  },

  onToggleUnmatched() {
    this.setData({ showUnmatched: !this.data.showUnmatched }, () => {
      this.setData({ rows: this._sortRows(this._rows || []) })
    })
  },

  onGoDownload() {
    wx.navigateBack()
  },

  _sortRows(rows) {
    const by = this.data.sortBy
    let list = this.data.showUnmatched ? rows.slice() : rows.filter(r => r.error != null)
    if (by === 'errDesc') list.sort((a, b) => (b.error == null ? -1 : a.error == null ? 1 : b.error - a.error) || b.ts - a.ts)
    else if (by === 'errAsc') list.sort((a, b) => (a.error == null ? 1 : b.error == null ? -1 : a.error - b.error) || b.ts - a.ts)
    else list.sort((a, b) => b.ts - a.ts)
    return list
  },

  _analyze() {
    const model = this._model, events = model && model.events, deviceId = this.data.selectedId
    if (!model || !events || !deviceId) return
    const seq = this._seq = (this._seq || 0) + 1
    const prior = this._completed.get(deviceId)
    if (prior) {
      this._rows = prior.rows
      this.setData({loading:false, progress:'', error:'', rows:this._sortRows(prior.rows), summary:prior.summary})
      return
    }
    const allTargets = events.filter(e => e.id === deviceId && isValid5(e) && !this._relaySet[e.id])
      .sort((a, b) => a.ts - b.ts)
    if (!allTargets.length) {
      this.setData({ loading: false, progress: '', rows: [], summary: null,
        error: '这台设备在当前缓存里没有有效 5 上报。' })
      return
    }
    // 上报过多时只核对最近 MAX_ROWS 条，避免逐条建模卡死；历史样本仍完整参与留出估计
    const totalTargets = allTargets.length
    const targets = allTargets.slice(-MAX_ROWS).reverse()
    this._rows = []
    this.setData({ loading: true, progress: '已核对 0/' + targets.length, error: '', rows: [], summary: null })
    const out = []
    let i = 0
    let lastPaint = 0
    const batch = () => {
      if (!this._active(seq)) return
      const began = Date.now()
      const end = Math.min(i + 6, targets.length)
      while (i < end) {
        const e = targets[i++]
        let r
        try { r = positionConverge.evaluate(model, e) } catch (err) {
          console.error('[定位评估]', err)
          this.setData({loading:false, progress:'', error:'本次核对未完成，请重新打开评估页。'})
          return
        }
        const m = r.areas[0], err = r.error
        out.push({
          ts: e.ts, time: fmt(e.ts), label: reportLabel(e),
          gpsLat: e.lat.toFixed(5), gpsLng: e.lng.toFixed(5),
          estLat: m ? m.lat.toFixed(5) : '—', estLng: m ? m.lng.toFixed(5) : '—',
          error: err, errorText: err == null ? '未匹配' : Math.round(err) + ' 米',
          level: err == null ? 'none' : (err < 50 ? 'ok' : (err <= 150 ? 'warn' : 'bad')),
          shared: r.shared || 0, radius: m ? m.radius : 0, candidates: r.areas.length,
          zones: r.zoneCount, heard: r.heard.length, firstHit:r.firstHit, anyHit:r.anyHit,
          hitText:r.firstHit ? '首选圈命中' : r.anyHit ? '其他圈命中' : '圈外',
          adapted:r.adapted, adaptation:r.adaptation
        })
        if (Date.now() - began >= 25) break
      }
      const done = i === targets.length
      if (done || !lastPaint || Date.now() - lastPaint >= 500) {
        lastPaint = Date.now()
        this._rows = out.slice()
        const summary = this._summary(this._rows, totalTargets)
        if (done) {
          if (this._completed.size >= 5) this._completed.delete(this._completed.keys().next().value)
          this._completed.set(deviceId, {rows:this._rows, summary})
        }
        this.setData({
          loading: !done, progress: done ? '' : '核对中 ' + i + '/' + targets.length + ' · 当前为部分结果',
          rows: this._sortRows(this._rows), summary
        })
      }
      if (!done) setTimeout(batch, 0)
    }
    setTimeout(batch, 0)
  },

  _summary(rows, totalTargets) {
    const matched = rows.filter(r => r.error != null)
    const errs = matched.map(r => r.error).sort((a, b) => a - b)
    const pick = f => errs.length ? Math.round(errs[Math.ceil(errs.length * f) - 1]) : null
    const avg = errs.length ? Math.round(errs.reduce((s, x) => s + x, 0) / errs.length) : null
    const near = errs.filter(x => x < 50).length
    const mid = errs.filter(x => x >= 50 && x <= 150).length
    const far = errs.filter(x => x > 150).length
    const first = rows.filter(r => r.firstHit).length
    const any = rows.filter(r => r.anyHit).length
    const latest = rows[0]
    return {
      first, any, firstRate: Math.round(first * 100 / rows.length), anyRate: Math.round(any * 100 / rows.length),
      adaptation:latest.adaptation, adapted:rows.filter(r => r.adapted).length, zones:latest.zones,
      total: rows.length, matched: matched.length,
      totalTargets: totalTargets || rows.length,
      capped: totalTargets > MAX_ROWS && rows.length === MAX_ROWS,
      rate: rows.length ? Math.round(matched.length / rows.length * 100) : 0,
      avg: avg == null ? '—' : avg + ' 米',
      median: pick(0.5) == null ? '—' : pick(0.5) + ' 米',
      q90: pick(0.9) == null ? '—' : pick(0.9) + ' 米',
      max: pick(1) == null ? '—' : pick(1) + ' 米',
      near, mid, far,
      unmatched: rows.length - matched.length
    }
  }
})
