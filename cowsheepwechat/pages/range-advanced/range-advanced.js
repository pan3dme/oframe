// 范围估计 · 高级分析页。普通用户只需要简易页，这里集中放不同时期分析、
// 长时间自动验证收敛、手动调整、部署起点和云端备份等维护功能。
const analysisCache = require('../../utils/analysis-cache.js')
const dataCache = require('../../config/data-cache.js')
const store = require('../../utils/range-store.js')
const rangePolicy = require('../../utils/range-policy.js')
const rangeAuto = require('../../utils/range-auto.js')
const rangeCloud = require('../../utils/range-cloud.js')
const rangeBle = require('../../utils/range-ble.js')
const positionConverge = require('../../utils/position-converge.js')
const farm = require('../../utils/farm-scope.js')

const DAY_OPTIONS = [1, 2, 7]
const WINDOW_OPTIONS = rangeAuto.WINDOW_OPTIONS

Page({
  data: {
    farmLabel: '', loading: true, error: '', today: '',
    startText: '', hasStart: false, startDate: '', startTime: '', savingStart: false,
    cacheInfo: '', modelInfo: '', autoInfo: '',
    windowLabels: WINDOW_OPTIONS.map(o => o.label), winIndex: 1,
    endDate: '', endTime: '',
    periodLoading: false, periodLines: [],
    policyView: null,
    converging: false, convergeText: '', progress: 0,
    relayNames: [], relayIndex: 0, cutDate: '', cutTime: '',
    cloudBusy: false, cloudOp: '', cloudBadge: '待检查', cloudText: '', cloudLast: '', cloudWarn: false,
    verifyText: '', conflict: false
  },

  onLoad(options) {
    const days = Number(options && options.days)
    this._preferredDays = DAY_OPTIONS.includes(days) ? days : 0
    this._days = this._preferredDays || 7
    this._openingOwner = store.owner()
    this._enterFarm()
  },

  onShow() {
    if (!this._ready) return
    if (this._farm !== store.owner()) { this._enterFarm(); return }
    if (this._converging) return
    if (this._start !== store.startTime() || this._rev !== store.revision()) {
      this._start = store.startTime()
      this._updateStartFields()
      this._loadAll()
    }
  },

  onUnload() {
    this._unloaded = true
    this._cancelled = true
    this._jobSeq = (this._jobSeq || 0) + 1
  },

  _enterFarm() {
    const ctx = farm.context()
    this._farm = ctx ? ctx.key : ''
    this._seq = (this._seq || 0) + 1
    this._rows = []
    this._previous = []
    this._model = null
    this._ble = { rows: [], token: '', forwarded: 0 }
    this._start = ctx ? store.startTime() : 0
    this._relaySet = Object.create(null)
    this._cancelled = false
    this._converging = false
    this._rev = store.revision()
    this._renameMap = Object.create(null)
    const now = this._now()
    const nowFull = this._fmtWallFull(now)
    const nowDate = nowFull.slice(0, 10).replace(/\//g, '-')
    const nowTime = nowFull.slice(11, 16)
    this.setData({ farmLabel: ctx ? ctx.username : '', loading: !!ctx,
      error: ctx ? '' : '无法确认当前农场账号，请重新登录。',
      today: nowDate, endDate: nowDate, endTime: nowTime, cutDate: nowDate, cutTime: nowTime,
      cacheInfo: '', modelInfo: '', autoInfo: '', periodLines: [], policyView: null,
      convergeText: '', converging: false, progress: 0 })
    if (!ctx) { this._ready = true; this.setData({ loading: false }); return }
    const cached = dataCache.getFarmDeviceCache()
    for (const r of (cached && cached.recordList) || []) {
      if (!r.deviceId) continue
      this._renameMap[r.deviceId] = r.rename || ''
      if (r.ProductKey && r.ProductKey !== '-') this._relaySet[r.deviceId] = true
    }
    this._updateStartFields()
    this._updateCloudBadge()
    this._ready = true
    this._loadAll()
  },

  _active() { return !!this._farm && !this._unloaded && this._farm === store.owner() },
  _now() { return analysisCache.parseWallTime(getApp().formatTime()) },
  _fmtWallFull(t) {
    const d = new Date(t)
    const p = n => String(n).padStart(2, '0')
    return d.getUTCFullYear() + '/' + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) +
      ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
  },
  _fmtShort(t) { return t ? this._fmtWallFull(t).slice(0, 16) : '—' },
  _effectiveCuts() {
    return rangePolicy.effectiveCuts(this._start, this._start ? store.cutoffs(this._start) : {})
  },

  _updateStartFields() {
    const s = this._fmtWallFull(this._start || this._now())
    this.setData({
      hasStart: !!this._start,
      startText: this._start ? s.slice(0, 16) : '未设置（共址测试）',
      startDate: s.slice(0, 10).replace(/\//g, '-'), startTime: s.slice(11, 16),
      today: this._fmtWallFull(this._now()).slice(0, 10).replace(/\//g, '-')
    })
  },

  _loadAll() {
    if (!this._active()) return
    const seq = this._seq = (this._seq || 0) + 1
    const account = store.owner()
    this._ble = rangeBle.snapshot(this._now(), this._preferredDays || 7, this._start, this._relaySet)
    this.setData({ loading: true, error: '' })
    const order = []
    if (this._preferredDays) order.push(this._preferredDays)
    ;[7, 2, 1].forEach(d => { if (order.indexOf(d) < 0) order.push(d) })
    const finish = (payload, days) => {
      if (seq !== this._seq || !this._active()) return
      const bleRows = this._ble.rows || []
      const rows = ((payload && payload.rows) || []).concat(bleRows)
      const source = payload ? {
        rows, days, bleCount: bleRows.length, forwarded: this._ble.forwarded || 0,
        fetchedAt: payload.fetchedAt || '', fetchedAtMs: payload.fetchedAtMs || 0, owner: account
      } : { rows: bleRows, days: 0, bleCount: bleRows.length, forwarded: this._ble.forwarded || 0, owner: account }
      this._days = days
      this._payload = source
      this._rows = rows
      try { this._previous = this._start ? store.read(this._start) : [] } catch (_) { this._previous = [] }
      if (!rows.length && !this._previous.length) {
        this._model = null
        this.setData({ loading: false, error: '暂无可用缓存，请先同步蓝牙或前往数据分析下载最近 1/2/7 天日志。',
          cacheInfo: '', modelInfo: '', autoInfo: '', policyView: this._policyView() })
        return
      }
      this._rebuildModel()
      const lastTs = rows.reduce((m, r) => Math.max(m, Number(r && r._ts) || 0),
        this._previous.reduce((m, p) => Math.max(m, Number(p && p.ts) || 0), 0)) || this._now()
      const t = this._fmtWallFull(lastTs)
      if (this._start) this._savePrevious()
      this._rev = store.revision()
      this.setData({ endDate: t.slice(0, 10).replace(/\//g, '-'), endTime: t.slice(11, 16),
        loading: false, error: '', policyView: this._policyView() })
    }
    const tryNext = i => {
      if (seq !== this._seq || !this._active()) return
      if (i >= order.length) return finish(null, 0)
      const days = order[i]
      analysisCache.loadCache(days, (err, payload) => {
        if (seq !== this._seq || !this._active()) return
        if (err || !payload || !Array.isArray(payload.rows)) return tryNext(i + 1)
        finish(payload, days)
      })
    }
    tryNext(0)
  },

  _savePrevious() {
    if (!this._start || !this._model || !this._model.samples.length) return
    if (JSON.stringify(this._previous) === JSON.stringify(this._model.samples)) return
    try { store.save(this._start, this._model.samples) } catch (_) {}
  },

  _rebuildModel() {
    const start = this._start
    const payload = Object.assign({}, this._payload || { rows: this._rows }, { rows: this._rows })
    let model = null
    try {
      model = positionConverge.train(payload, this._days || 0, {
        cuts: this._effectiveCuts(), dismissed: store.dismissed(start),
        relaySet: this._relaySet, start, previous: this._previous, until: this._now() + 120000
      })
      this._model = model
    } catch (err) {
      console.error('[高级分析]', err)
      this._model = null
      this.setData({ loading: false, error: '缓存解析失败，请重新同步蓝牙或下载日志。' })
      return
    }
    const st = model.stats
    const net = Math.max(0, (st.rows || 0) - (st.ble || 0))
    const parts = []
    if (model.days) parts.push('近' + model.days + '天下载 ' + net + ' 条（' + (this._payload && this._payload.fetchedAt || '—') + '）')
    if (st.ble) parts.push('蓝牙 ' + st.ble + ' 条' + (st.forwarded ? '（转发 ' + st.forwarded + ' 条不使用中继间信号）' : ''))
    const cacheInfo = parts.join(' · ')
    const modelInfo = '合并 ' + st.batches + ' 次上报 · ' + st.relayCount + ' 台中继 · ' +
      st.sampleCount + ' 条候选指纹 · 有效学习 ' + model.samples.length + ' 条'
    const autoInfo = this._autoInfoText(model)
    const names = new Set(model.relayList)
    const cuts = this._effectiveCuts()
    for (const k of Object.keys(cuts)) names.add(k)
    const relayNames = Array.from(names).sort()
    const idx = Math.max(0, relayNames.indexOf(this.data.relayNames[this.data.relayIndex] || '')) || 0
    const cv = this._fmtWallFull(this._now())
    this.setData({ cacheInfo, modelInfo, autoInfo, relayNames,
      relayIndex: Math.min(this.data.relayIndex, Math.max(0, relayNames.length - 1)),
      cutDate: this.data.cutDate || cv.slice(0, 10).replace(/\//g, '-'),
      cutTime: this.data.cutTime || cv.slice(11, 16) })
  },

  _autoInfoText(model) {
    const parts = []
    const policy = rangePolicy.read(this._start)
    if (policy) parts.push('已验证收敛：' + (policy.accepted || []).length + ' 项中继调整')
    if (this._start && policy) {
      const cuts = this._effectiveCuts()
      const manual = store.cutoffs(this._start)
      const auto = Object.keys(cuts).filter(k => !manual[k] || cuts[k] > manual[k])
      if (auto.length) parts.push('自动排除 ' + auto.join('、'))
    }
    for (const c of (model && model.changes) || [])
      parts.push(c.name + ' 检测到移动：' + this._fmtShort(c.ts) + ' 前已排除')
    const unstable = Object.keys((model && model.motion) || {}).filter(k => !Number.isFinite(model.motion[k]))
    if (unstable.length) parts.push('信号不稳定暂不使用：' + unstable.join('、'))
    return parts.length ? parts.join(' · ') : '自动模式：未发现需要排除的中继'
  },

  _policyView() {
    const p = rangePolicy.read(this._start)
    if (!p) return null
    const w = p.window || {}
    const fmtScore = s => s ? ('匹配 ' + s.matched + '/' + s.total + ' · 150m 内 ' + s.near150 +
      ' · 50m 内 ' + s.near50 + ' · 中位误差 ' + (s.q50 == null ? '—' : Math.round(s.q50) + 'm')) : '—'
    return {
      updatedAt: this._fmtShort(p.updatedAt),
      windowText: this._fmtShort(w.start) + ' ~ ' + this._fmtShort(w.end) +
        '（' + (w.split === 'rolling' ? '时段内前后切分' : '历史训练→最新验证') + '，' + (w.targets || 0) + ' 条验证样本）',
      trainText: '训练 ' + (w.trainSamples || 0) + ' 条指纹 · ' + (w.rounds || 0) + ' 轮迭代',
      baselineText: fmtScore(p.baseline),
      finalText: fmtScore(p.final),
      accepted: (p.accepted || []).map(a => ({
        title: a.name + ' · ' + rangeAuto.modeLabel(a.mode) + ' · ' + this._fmtShort(a.ts) + ' 起',
        detail: '收敛前 ' + fmtScore(a.before) + ' → 收敛后 ' + fmtScore(a.after)
      }))
    }
  },

  onOpenSimple() {
    const stack = typeof getCurrentPages === 'function' ? getCurrentPages() : []
    const prev = stack[stack.length - 2]
    if (prev && prev.route === 'pages/range-map/range-map') wx.navigateBack()
    else wx.redirectTo({ url: '/pages/range-map/range-map?days=' + (this._days || 7) })
  },

  // ==================== 部署起点 ====================
  onStartDate(e) { this.setData({ startDate: e.detail.value }) },
  onStartTime(e) { this.setData({ startTime: e.detail.value }) },
  onSetStart() {
    if (!this._active() || this._converging) return
    const s = this.data.startDate + ' ' + this.data.startTime
    const start = analysisCache.parseWallTime(s)
    if (!start || start > this._now()) return wx.showToast({ title: '请选择已过去的时间', icon: 'none' })
    wx.showModal({ title: '确认部署起点', content: '仅使用 ' + s + ' 起的记录。更换起点后自动收敛策略按新部署生效，旧指纹保留在原部署下。',
      success: res => {
        if (!res.confirm || !this._active()) return
        try {
          store.setStart(start)
          if (rangeCloud.current()) rangeCloud.markDeployment(start)
        } catch (_) { return wx.showToast({ title: '保存失败，请检查登录和本地空间', icon: 'none' }) }
        this._start = start
        this._rev = store.revision()
        this._updateStartFields()
        this._loadAll()
      } })
  },

  // ==================== 手动中继变更 ====================
  onCutRelay(e) { this.setData({ relayIndex: Number(e.detail.value) || 0 }) },
  onCutDate(e) { this.setData({ cutDate: e.detail.value }) },
  onCutTime(e) { this.setData({ cutTime: e.detail.value }) },
  onSaveCut() {
    if (!this._active() || this._converging || this.data.cloudBusy) return
    const name = this.data.relayNames[this.data.relayIndex]
    const start = this._start
    const wall = this.data.cutDate + ' ' + this.data.cutTime
    const ts = analysisCache.parseWallTime(wall)
    if (!name || !start || ts <= Math.max(start, store.cutoffs(start)[name] || 0) || ts > this._now()) {
      return wx.showToast({ title: '请选择上次变更之后、当前时间以内的就位时间', icon: 'none' })
    }
    wx.showModal({ title: '确认中继变更', content: name + ' 只采用 ' + wall + ' 起的信号。此时间只能向后调整。',
      success: res => {
        if (!res.confirm || !this._active()) return
        try { store.markChange(start, name, ts) } catch (_) {
          return wx.showToast({ title: '保存失败，请重试', icon: 'none' })
        }
        this._loadAll()
      } })
  },

  // ==================== 时期分析 / 自动收敛 ====================
  onWindowChange(e) { this.setData({ winIndex: Number(e.detail.value) || 0 }) },
  onEndDate(e) { this.setData({ endDate: e.detail.value }) },
  onEndTime(e) { this.setData({ endTime: e.detail.value }) },

  _selectedWindow() {
    const win = WINDOW_OPTIONS[this.data.winIndex] || WINDOW_OPTIONS[1]
    let end = analysisCache.parseWallTime(this.data.endDate + ' ' + this.data.endTime)
    if (!end) end = this._now()
    return { win, end, from: end - win.ms }
  },

  onAnalyzePeriod() {
    if (!this._active() || this.data.loading || this.data.periodLoading || this._converging) return
    const sel = this._selectedWindow()
    if (this._start && sel.end <= this._start) return wx.showToast({ title: '截止时间必须晚于部署起点', icon: 'none' })
    const from = Math.max(this._start || 0, sel.from)
    if (from >= sel.end) return wx.showToast({ title: '所选时期过短', icon: 'none' })
    this.setData({ periodLoading: true, periodLines: [] })
    setTimeout(() => {
      if (!this._active() || this._converging) { this.setData({ periodLoading: false }); return }
      try {
        const r = rangeAuto.analyzePeriod({
          rows: this._rows, previous: this._start ? store.read(this._start) : [],
          start: this._start, from, end: sel.end, days: this._days || 0,
          cuts: this._effectiveCuts(), dismissed: this._start ? store.dismissed(this._start) : {},
          relaySet: this._relaySet
        })
        const lines = []
        lines.push('时段：' + this._fmtShort(from) + ' ~ ' + this._fmtShort(sel.end) +
          '（' + sel.win.label + '）')
        lines.push('有效上报 ' + (r.stats.batches || 0) + ' 次 · ' + (r.stats.relayCount || 0) +
          ' 台中继 · 候选指纹 ' + (r.stats.sampleCount || 0) + ' 条 · 可用 ' + r.zones +
          ' 区 · 入库 ' + r.accepted + ' 条')
        if (r.changes && r.changes.length) {
          lines.push('自动检测中继移动：' + r.changes.map(c => c.name + '（' + this._fmtShort(c.ts) + ' 起排除）').join('、'))
        } else {
          lines.push('该时期未检测到明显中继移动')
        }
        const unstable = Object.keys(r.motion || {}).filter(k => r.motion[k] == null)
        lines.push(unstable.length ? '信号不稳定暂不使用：' + unstable.join('、') : '信号稳定性正常')
        const cutKeys = Object.keys(r.cuts || {})
        if (cutKeys.length) {
          lines.push('当前生效排除：' + cutKeys.map(k => k + '（' + this._fmtShort(r.cuts[k]) + ' 起）').join('、'))
        }
        if (!r.stats.batches) lines.push('该时期没有可用记录，请换一个时段或先下载对应日志')
        this.setData({ periodLoading: false, periodLines: lines })
      } catch (err) {
        this.setData({ periodLoading: false, periodLines: ['分析失败：' + (err && err.message ? err.message : '所选时期数据不足')] })
      }
    }, 30)
  },

  async onRunConverge() {
    if (!this._active() || this.data.loading || this._converging) return
    if (!this._start) return wx.showToast({ title: '请先设置部署起点', icon: 'none' })
    if (!this._rows.length && !(this._previous && this._previous.length)) {
      return wx.showToast({ title: '没有可用历史数据', icon: 'none' })
    }
    const sel = this._selectedWindow()
    if (sel.end <= this._start) return wx.showToast({ title: '截止时间必须晚于部署起点', icon: 'none' })
    if (this._rows.reduce((m, r) => Math.max(m, Number(r._ts) || 0), 0) <= this._start &&
        !this._previous.length) return wx.showToast({ title: '部署起点之后暂无数据', icon: 'none' })
    const seq = this._jobSeq = (this._jobSeq || 0) + 1
    this._cancelled = false
    this._converging = true
    this.setData({ converging: true, convergeText: '准备自动验证…', progress: 0, error: '' })
    try {
      const policy = await rangeAuto.converge({
        rows: this._rows, previous: this._start ? store.read(this._start) : [],
        start: this._start, days: this._days || 0, end: sel.end, windowMs: sel.win.ms,
        cuts: store.cutoffs(this._start), dismissed: store.dismissed(this._start),
        relaySet: this._relaySet, now: this._now()
      }, info => {
        if (!this._active() || seq !== this._jobSeq || !this._converging) return
        const pct = info.total ? Math.min(100, Math.round(info.step / info.total * 100)) : 0
        this.setData({ convergeText: info.text || '正在验证…', progress: pct })
      }, () => this._unloaded || this._cancelled || seq !== this._jobSeq)
      if (!this._active() || seq !== this._jobSeq || this._cancelled) return
      rangePolicy.save(this._start, policy)
      this._rev = store.revision()
      this._previous = store.read(this._start)
      this._rebuildModel()
      this._savePrevious()
      this._rev = store.revision()
      this.setData({ converging: false, progress: 100, policyView: this._policyView(),
        convergeText: (policy.accepted || []).length
          ? '收敛完成并已自动应用 ' + policy.accepted.length + ' 项中继调整'
          : '收敛完成：当前指纹已较优，无需额外排除',
        periodLines: [] })
    } catch (err) {
      if (!this._active() || seq !== this._jobSeq) return
      this.setData({ converging: false, progress: 0,
        convergeText: '', error: err && err.cancelled ? '已停止自动验证' : ('自动验证失败：' + (err && err.message ? err.message : '请检查数据')) })
    } finally {
      if (seq === this._jobSeq) this._converging = false
    }
  },

  onStopConverge() {
    this._cancelled = true
    this._jobSeq = (this._jobSeq || 0) + 1
    this._converging = false
    this.setData({ converging: false, convergeText: '已停止自动验证', progress: 0 })
  },

  onClearPolicy() {
    if (!this._active() || !this._start || this._converging) return
    wx.showModal({ title: '清除自动收敛策略？', content: '清除后简易模式只保留自动移动检测，不再使用本次收敛选定的中继排除时间。',
      success: r => {
        if (!r.confirm || !this._active()) return
        rangePolicy.clear(this._start)
        this._rev = store.revision()
        this._rebuildModel()
        this.setData({ policyView: this._policyView(), periodLines: [] })
        wx.showToast({ title: '已清除自动策略', icon: 'none' })
      } })
  },

  // ==================== 云端备份（维护功能） ====================
  _cloudDate(ms) { return ms ? getApp().formatTime(new Date(ms)) : '' },
  _updateCloudBadge() {
    if (!this._active()) return
    const s = rangeCloud.status()
    this.setData({ cloudBadge: s.label + (s.count ? ' · ' + s.count + ' 条' : ''),
      cloudLast: this._cloudDate(s.last), cloudWarn: s.warn })
  },
  onCloudTest() {
    const account = rangeCloud.current()
    if (!account || !this._active() || this.data.cloudBusy) return
    wx.showModal({ title: '测试 OSS 私有读写', content: '只上传并读回测试文件，不修改正式备份。',
      success: async res => {
        if (!res.confirm || !this._active() || account !== rangeCloud.current()) return
        this.setData({ cloudBusy: true, cloudOp: '测试上传与读回', verifyText: '' })
        try {
          const via = await rangeCloud.probe()
          if (this._active()) this.setData({ verifyText: '私有上传和读回成功（' + via + '）。' })
        } catch (err) {
          if (this._active()) this.setData({ cloudWarn: true, verifyText: err.safe ? err.message : '测试未完成，请检查网络与存储。' })
        } finally { if (this._active()) this.setData({ cloudBusy: false, cloudOp: '' }) }
      } })
  },
  async onVerifyCloud() {
    const account = rangeCloud.current()
    if (!account || !this._active() || this.data.cloudBusy || !this._start) return
    this.setData({ cloudBusy: true, cloudOp: '核验云端', verifyText: '' })
    try {
      const v = await rangeCloud.verify()
      if (!this._active() || account !== rangeCloud.current()) return
      const text = !v.time ? '云端没有当前部署的备份' : ('已读回 ' + v.count + ' 条 · ' + this._fmtShort(v.time) +
        (v.matches ? ' · 与本机一致' : ' · 与本机不同'))
      this.setData({ verifyText: text, cloudWarn: !v.matches || !v.count })
    } catch (err) {
      if (this._active()) this.setData({ cloudWarn: true, verifyText: err.safe ? err.message : '核验失败，请检查网络与权限。' })
    } finally { if (this._active()) this.setData({ cloudBusy: false, cloudOp: '' }) }
  },
  onBackupNow() {
    if (!this._active() || this.data.cloudBusy || this._converging) return
    if (!rangeCloud.current()) return wx.showToast({ title: '请先登录', icon: 'none' })
    if (!this._start) return this._syncCloud(true)
    wx.showModal({ title: '立即备份？', content: '手动备份可跳过 24 小时间隔；没有新增数据时不会上传。',
      success: r => { if (r.confirm && this._active()) this._syncCloud(true) } })
  },
  async _syncCloud(manual) {
    const account = rangeCloud.current()
    if (!account || !this._active() || this.data.cloudBusy) return
    this.setData({ cloudBusy: true, cloudOp: '同步云端', verifyText: '' })
    try {
      const r = await rangeCloud.sync(manual)
      if (!this._active() || account !== rangeCloud.current()) return
      this._updateCloudBadge()
      this.setData({ cloudText: r.message || '', cloudWarn: !!(r.error || r.pending || r.conflict),
        conflict: !!r.conflict })
      if (r.changed || this._start !== store.startTime()) {
        this._start = store.startTime()
        this._rev = store.revision()
        this._updateStartFields()
        this._loadAll()
      }
    } catch (_) {
      if (this._active()) this.setData({ cloudWarn: true, cloudText: '同步未完成，请检查本地空间与网络。' })
    } finally { if (this._active()) this.setData({ cloudBusy: false, cloudOp: '' }) }
  },
  async onHistory() {
    const account = rangeCloud.current()
    if (!account || !this._active() || this.data.cloudBusy) return
    this.setData({ cloudBusy: true })
    try {
      const records = await rangeCloud.history()
      if (!this._active() || account !== rangeCloud.current()) return
      if (!records.length) return wx.showToast({ title: '暂无可用云备份', icon: 'none' })
      wx.showActionSheet({ itemList: records.map(r => this._cloudDate(r.time) + ' · ' + r.count + ' 条'),
        success: res => {
          const record = records[res.tapIndex]
          if (!record || !this._active()) return
          wx.showModal({ title: '恢复云端指纹？', content: '部署起点 ' + this._fmtShort(record.start) +
            '。' + (record.start === this._start ? '与本地合并去重。' : '将切换本机部署，请先备份未同步数据。'),
            success: async choice => {
              if (!choice.confirm || !this._active()) return
              this.setData({ cloudBusy: true })
              try {
                await rangeCloud.restore(record)
                if (!this._active()) return
                this._start = store.startTime()
                this._rev = store.revision()
                this._updateStartFields()
                this._loadAll()
              } catch (_) { wx.showToast({ title: '恢复失败，请重试', icon: 'none' }) }
              finally { if (this._active()) this.setData({ cloudBusy: false }) }
            } })
        } })
    } catch (err) {
      if (this._active()) this.setData({ cloudWarn: true, verifyText: err.safe ? err.message : '无法读取云备份' })
    } finally { if (this._active()) this.setData({ cloudBusy: false }) }
  }
})
