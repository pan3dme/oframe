// 最近一次缓存上报与本地农场指纹。气泡和候选区域使用同一时间来源。
const analysisCache = require('../../utils/analysis-cache.js')
const dataCache = require('../../config/data-cache.js')
const positionConverge = require('../../utils/position-converge.js')
const store = require('../../utils/range-store.js')

const cloud = require('../../utils/range-cloud.js')

const farm = require('../../utils/farm-scope.js')
const preview = require('../../utils/range-preview.js')
const rangeBle = require('../../utils/range-ble.js')
const layer = require('../../utils/range-layer.js')
const DAY_OPTIONS = [1, 2, 7]

Page({
  data: {
    farmLabel: '', moveNames: [], moveIndex: 0, moving: false, suspect: '', lastCut: '',
    timing: '', cloudBadge: '待检查', cloudCount: 0, cloudNext: '', verifyText: '', cloudOp: '', hdTiles: false,
    loading: false,
    cloudText: '登录后可同步指纹', cloudLast: '', cloudBusy: false, cloudWarn: false, conflict: false,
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
    layerOpen: false, layerBusy: false, layerModes: layer.modes, layerIndex: 0,
    layerRelays: [], layerRelay: 0, layerLegend: [], layerNote: '', layerCount: '',
    // 结果说明
    result: null,          // 仅保存展示字段
    deployment: '', editing: false, editDate: '', editTime: '', today: '', error: '',
    panelExpanded: false,  // 结果面板展开/收起（默认收起，给地图留空间）
    deviceCalloutShow: true // 设备气泡显示开关（点气泡隐藏，点 marker 恢复）
  },

  onTogglePanel() {
    this.setData({ panelExpanded: !this.data.panelExpanded, editing: false, moving: false })
  },

  // ==================== 设备气泡 显示/隐藏 ====================
  // 点击设备 marker：气泡未显示时恢复显示（已显示则不做任何事）
  onMarkerTap(e) {
    const markerId = e && e.detail ? e.detail.markerId : -1
    if (this.data.layerOpen) {
      const site = this._layer && this._layer.sites[Number(markerId)-1000]
      if (!site || !this._activeFarm()) return
      const relay = this.data.layerIndex === 3 ? this._layer.relays[this.data.layerRelay] : ''
      wx.showModal({ title:'采样区域', content:layer.details(site, relay, this._fmtWallFull),
        showCancel:false, confirmText:'关闭' })
      return
    }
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
    this._opened = Date.now()
    this._paramDeviceId = options && options.deviceId ? decodeURIComponent(options.deviceId) : ''
    const days = Number(options && options.days)
    // 优先使用数据分析页传入的天数缓存；否则自动在已下载缓存中按 7→2→1 兜底
    this._preferredDays = DAY_OPTIONS.includes(days) ? days : 0
    this._openingOwner = store.owner()
    this._iconGray = '/images/range-dot-gray.png'
    this._iconGreen = '/images/range-dot-green.png'
    this._iconsReady = true
    this._enterFarm()
  },

  _enterFarm() {
    this._resetLayer()
    const ctx = farm.context()
    if (this._farm !== undefined || !ctx || this._openingOwner !== ctx.key) this._paramDeviceId = ''
    this._farm = ctx ? ctx.key : ''
    this._seq = (this._seq || 0) + 1
    this._otherDeployment = this._model = null
    this._readyForSync = false
    this._start = ctx ? store.startTime() : 0
    this._suggestion = null
    this._renameMap = Object.create(null)
    this._relaySet = Object.create(null)
    if (this._tileCache) this._clearAllOverlays()
    this._lastOverlayKey = ''
    this.setData({ cloudBadge: ctx ? '待检查' : '未登录', cloudOp: '', hdTiles: false, cloudNext: '',
      cloudCount: 0, verifyText: '', timing: '', farmLabel: ctx ? ctx.username : '', selectedId: '', selectedIndex: 0,
      deviceOptions: [], deviceLabels: [], markers: [], circles: [], result: null,
      centerLat: 26.529950, centerLng: 109.390224, scale: 14,
      moveNames: [], moving: false, moveIndex: 0, suspect: '', lastCut: '',
      deployment: '', editing: false, conflict: false, cloudBusy: false, cloudWarn: false,
      cloudLast: '', cloudText: ctx ? '待检查云端' : '请重新登录', modelInfo: '', cacheInfo: '',
      loading: false, noCache: false, error: ctx ? '' : '无法确认当前农场账号，请重新登录。' })
    if (!ctx) return
    this._updateDeployment()
    this._updateCloudBadge()
    const cached = dataCache.getFarmDeviceCache()
    for (const r of (cached && cached.recordList) || []) {
      if (!r.deviceId) continue
      this._renameMap[r.deviceId] = r.rename || ''
      if (r.ProductKey && r.ProductKey !== '-') this._relaySet[r.deviceId] = true
    }
    this._loadCache()
  },

  _activeFarm() {
    return !!this._farm && !this._unloaded && this._farm === store.owner()
  },

  onShow() {
    if (!this._iconsReady) return
    if (this._farm !== store.owner()) { this._enterFarm(); return }
    if (this._activeFarm() && (this._start !== store.startTime() || this._layerRevision !== store.revision())) {
      this._start = store.startTime()
      this._updateDeployment()
      this._loadCache()
      return
    }
    if (this._reloadOnShow || (!this.data.loading && this._ble && this._ble.token !== this._readBle().token)) {
      this._reloadOnShow = false
      this._loadCache()
      return
    }
    if (this._readyForSync && !this.data.loading && !this.data.verifyText) this._syncCloud(false)
  },

  _cloudDate(ms) {
    return ms ? getApp().formatTime(new Date(ms)) : ''
  },

  _updateCloudBadge() {
    if (!this._activeFarm()) return
    const s = cloud.status()
    const t = this._cloudDate(s.last)
    const count = s.count ? ' · ' + s.count + ' 条' : ''
    this.setData({
      cloudBadge: s.label + count, cloudLast: t, cloudCount: s.count || 0,
      cloudWarn: s.warn, cloudNext: s.label === '有更新待备份' && s.next > Date.now() ? this._cloudDate(s.next) : ''
    })
  },

  onCloudTest() {
    const account = cloud.current()
    if (!account || !this._activeFarm() || this.data.cloudBusy || this.data.loading) return
    wx.showModal({
      title: '测试 OSS 私有读写',
      content: '上传并读回一个仅含测试标记和时间的小文件。重复测试覆盖同一测试文件，不会上传坐标或更改正式备份。',
      confirmText: '开始测试',
      success: async res => {
        if (!res.confirm || this._unloaded || account !== cloud.current() || this.data.cloudBusy) return
        this.setData({ cloudBusy: true, cloudOp: '测试私有上传与读回', verifyText: '' })
        try {
          const via = await cloud.probe()
          if (!this._unloaded && account === cloud.current()) this.setData({
            verifyText: '私有上传和读回成功（' + via + '）。这次只测试连接，没有备份指纹。'
          })
        } catch (err) {
          if (!this._unloaded && account === cloud.current()) this.setData({
            cloudWarn: true, verifyText: err.safe ? err.message : '测试未完成，请检查本机空间和网络。'
          })
        } finally {
          if (!this._unloaded && account === cloud.current()) this.setData({ cloudBusy: false, cloudOp: '' })
        }
      }
    })
  },

  async onVerifyCloud() {
    const account = cloud.current()
    if (!account || !this._activeFarm() || this.data.cloudBusy || this.data.loading) return
    const start = this._start
    this.setData({ cloudBusy: true, verifyText: '', cloudOp: '正在核验云端文件' })
    try {
      const v = await cloud.verify()
      if (!this._activeFarm() || this._farm !== account || this._start !== start) return
      const text = !v.time ? (v.other ? '只有其他部署的备份，当前部署未备份' : '云端没有本农场的备份') :
        ('已读回并校验 ' + v.count + ' 条 · ' + this._cloudDate(v.time) +
          (v.matches ? ' · 与本机一致' : ' · 与本机不同'))
      this.setData({ verifyText: text, cloudWarn: !v.matches || !v.count,
        cloudBadge: !v.time ? '未找到当前备份' : !v.count ? '仅已存中继变更' :
          (v.matches ? '核验一致 · ' : '云端与本机不同 · ') + v.count + ' 条' })
    } catch (err) {
      if (this._activeFarm() && this._farm === account) this.setData({
        cloudWarn: true, cloudBadge: start ? '核验失败' : '测试中，未上传',
        verifyText: err.safe ? err.message : '未能核验备份，请检查网络、权限或其他备份版本。'
      })
    } finally {
      if (this._activeFarm() && this._farm === account) this.setData({ cloudBusy: false, cloudOp: '' })
    }
  },

  _afterResult(skipSync, warning) {
    this._readyForSync = !warning
    this._updateCloudBadge()
    if (warning) {
      this.setData({ cloudBadge: '本地保存异常', cloudWarn: true })
      return
    }
    if (!skipSync) this._syncCloud(false)
  },

  async _syncCloud(manual) {
    const account = cloud.current()
    if (!account || !this._activeFarm() || this.data.cloudBusy) return
    this.setData({ cloudBusy: true, cloudOp: '检查云备份', verifyText: '' })
    try {
      const r = await cloud.sync(manual)
      if (this._unloaded || account !== cloud.current()) return
      this._otherDeployment = r.conflict ? r.head : null
      this._updateCloudBadge()
      this.setData({ cloudText: r.error && !this._start ? '云端检查失败，未发起指纹上传。' + r.message : r.message,
        conflict: !!r.conflict, cloudWarn: !!(r.error || r.pending || r.conflict || this.data.cloudWarn) })
      if (r.changed || this._start !== store.startTime()) {
        this._paramDeviceId = this.data.selectedId || this._paramDeviceId
        this._start = store.startTime()
        this._updateDeployment()
        this._loadCache(true)
      }
    } catch (_) {
      if (this._activeFarm() && account === this._farm) this.setData({ cloudBadge: '同步未完成', cloudText: '同步未完成，请检查本地空间与网络', cloudWarn: true })
    } finally {
      if (this._activeFarm() && this._farm === account) this.setData({ cloudBusy: false, cloudOp: '' })
    }
  },

  onBackupNow() {
    if (!this._activeFarm()) return
    if (this.data.cloudBusy || this.data.loading) return
    const head = this._otherDeployment
    const account = cloud.current()
    const start = this._start
    if (!account) return wx.showToast({ title: '请先登录', icon: 'none' })
    if (!start) return this._syncCloud(true)
    wx.showModal({
      title: head ? '采用本机部署？' : '立即备份？',
      content: head ? '本机和云端的部署时间不同。确认后按本机起点单独备份，其他部署不合并。' :
        '手动备份可跳过 24 小时间隔。没有新增数据时不会上传。',
      success: res => {
        if (!res.confirm || this._unloaded || account !== cloud.current() || start !== store.startTime()) return
        if (head) cloud.markDeployment(start, head)
        this._syncCloud(true)
      }
    })
  },

  async onHistory() {
    if (!this._activeFarm()) return
    if (this.data.cloudBusy || this.data.loading) return
    const id = cloud.current()
    if (!id) return wx.showToast({ title: '请先登录', icon: 'none' })
    this.setData({ cloudBusy: true })
    try {
      const records = await cloud.history()
      if (this._unloaded || id !== cloud.current()) return
      if (!records.length) return wx.showToast({ title: '暂无可用云备份', icon: 'none' })
      wx.showActionSheet({
        itemList: records.map(r => this._cloudDate(r.time) + ' · ' + r.count + ' 条'),
        success: result => {
          const record = records[result.tapIndex]
          if (!record || this._unloaded || id !== cloud.current()) return
          wx.showModal({
            title: '恢复云端指纹？',
            content: '部署起点 ' + this._fmtWallFull(record.start) + '。' +
              (record.start === this._start ? '与本地指纹合并去重。' : '将切换本机部署，请先备份本机未同步的数据。'),
            success: async choice => {
              if (!choice.confirm || this._unloaded || id !== cloud.current() || this.data.cloudBusy) return
              this.setData({ cloudBusy: true })
              try {
                const n = await cloud.restore(record)
                if (this._unloaded || id !== cloud.current()) return
                this._start = store.startTime()
                this._otherDeployment = null
                this._updateDeployment()
                this.setData({ cloudText: '已恢复，本机 ' + n + ' 条指纹', cloudLast: '', conflict: false, cloudWarn: false })
                this._loadCache(true)
              } catch (_) {
                wx.showToast({ title: '恢复失败，请检查连接或选择其他版本', icon: 'none' })
              } finally {
                if (this._activeFarm() && this._farm === id) this.setData({ cloudBusy: false })
              }
            }
          })
        }
      })
    } catch (err) {
      if (this._activeFarm() && id === this._farm) this.setData({
        verifyText: err.safe ? err.message : '无法读取云备份，请检查网络与权限', cloudWarn: true
      })
    } finally {
      if (this._activeFarm() && this._farm === id) this.setData({ cloudBusy: false })
    }
  },

  _now() {
    return analysisCache.parseWallTime(getApp().formatTime())
  },

  _updateDeployment() {
    const s = this._fmtWallFull(this._start || this._now())
    this.setData({ deployment: this._start ? s.slice(0, 16) : '', editDate: s.slice(0, 10).replace(/\//g, '-'),
      editTime: s.slice(11, 16), today: this._fmtWallFull(this._now()).slice(0, 10).replace(/\//g, '-') })
  },

  _loadRelays(model) {
    const cuts = store.cutoffs(this._start)
    const names = new Set(Object.keys(cuts))
    for (const k of Object.keys(this._relaySet || {})) names.add(k)
    if (model) for (const k of model.relayList) names.add(k)
    else if (this._start) {
      try {
        for (const p of store.read(this._start)) for (const k of Object.keys(p.rx)) names.add(k)
      } catch (_) { /* 由缓存加载流程显示错误 */ }
    }
    const change = model && model.changes && model.changes[0]
    this._suggestion = change || null
    const list = Array.from(names).sort()
    const name = change ? change.name : list[0]
    this.setData({ moveNames: list, moveIndex: Math.max(0, list.indexOf(name)), moving: false,
      suspect: this._start && change ? change.name + ' 在多个地点信号持续变化，近期移动或更换过吗？' : '',
      lastCut: name && cuts[name] ? this._fmtWallFull(cuts[name]).slice(0,16) : '' })
  },

  onMoveEdit(e) {
    if (!this._activeFarm() || !this._start) return
    const change = this._suggestion
    const suggested = e && e.currentTarget && e.currentTarget.dataset.suggest
    const idx = suggested && change ? this.data.moveNames.indexOf(change.name) : this.data.moveIndex
    const t = this._fmtWallFull(change && this.data.moveNames[idx] === change.name ? change.ts : this._now())
    this.setData({ moving: suggested ? true : !this.data.moving, editing: false, panelExpanded: true,
      today: this._fmtWallFull(this._now()).slice(0,10).replace(/\//g,'-'),
      editDate: t.slice(0,10).replace(/\//g,'-'), editTime: t.slice(11,16) })
    this.onMoveRelay({ detail: { value: idx } })
  },

  onMoveRelay(e) {
    const idx = Number(e.detail.value)
    const name = this.data.moveNames[idx]
    if (!name || !this._activeFarm()) return
    const last = store.cutoffs(this._start)[name]
    this.setData({ moveIndex: idx, lastCut: last ? this._fmtWallFull(last).slice(0,16) : '' })
  },

  onMoveNo() {
    if (!this._activeFarm() || !this._suggestion) return
    store.dismiss(this._start, this._suggestion.name, this._now())
    this._loadCache(true)
  },

  onMoveSave() {
    if (!this._activeFarm() || this.data.cloudBusy || this.data.loading) return
    const key = this._farm, start = this._start
    const name = this.data.moveNames[this.data.moveIndex]
    const wall = this.data.editDate + ' ' + this.data.editTime
    const ts = analysisCache.parseWallTime(wall)
    if (!name || !start || ts <= Math.max(start, store.cutoffs(start)[name] || 0) || ts > this._now()) {
      return wx.showToast({ title: '请选择上次变更之后、当前时间以内的就位时间', icon: 'none' })
    }
    wx.showModal({ title: '确认中继变更', content: name + ' 只采用 ' + wall +
      ' 起的信号。此时间只能向后调整，其他中继保留原有记录。', success: res => {
      if (!res.confirm || !this._activeFarm() || key !== this._farm || start !== store.startTime()) return
      try { store.markChange(start, name, ts) } catch (_) {
        return wx.showToast({ title: '未能保存，请重试', icon: 'none' })
      }
      this.setData({ moving: false })
      this._loadCache()
    } })
  },

  onEditDeployment() {
    if (!this._activeFarm()) return
    this._updateDeployment()
    if (!this.data.editing) {
      const now = this._fmtWallFull(this._now())
      this.setData({ editDate: now.slice(0, 10).replace(/\//g, '-'), editTime: now.slice(11, 16) })
    }
    this.setData({ moving: false, editing: !this.data.editing, panelExpanded: true })
  },
  onDate(e) { this.setData({ editDate: e.detail.value }) },
  onTime(e) { this.setData({ editTime: e.detail.value }) },
  onSetStart() {
    if (!this._activeFarm()) return
    const openingFarm = this._farm
    if (this.data.cloudBusy) return wx.showToast({ title: '请等待同步完成', icon: 'none' })
    const s = this.data.editDate + ' ' + this.data.editTime
    const start = analysisCache.parseWallTime(s)
    if (!start || start > this._now()) return wx.showToast({ title: '请选择已过去的时间', icon: 'none' })
    wx.showModal({
      title: '确认部署起点',
      content: '仅使用 ' + s + ' 起的记录。更改起点后重新积累指纹，原始缓存保留。请选中继就位后的时间。',
      success: res => {
        if (!res.confirm || !this._activeFarm() || openingFarm !== this._farm) return
        try {
          store.setStart(start)
          if (cloud.current()) cloud.markDeployment(start)
        } catch (err) {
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

  onToggleHD() {
    const enabled = !this.data.hdTiles
    this.setData({ hdTiles: enabled })
    if (enabled) this.onRegionChange({ type: 'end' })
    else {
      this._tileSeq = (this._tileSeq || 0) + 1
      this._refreshingTiles = false
      this._lastOverlayKey = ''
      this._clearAllOverlays()
    }
  },

  onDeviceChange(e) {
    if (!this._activeFarm()) return
    const idx = parseInt(e.detail.value, 10)
    if (isNaN(idx) || !this.data.deviceOptions[idx]) return
    const id = this.data.deviceOptions[idx].id
    dataCache.setRangeSelectedDevice(id)
    this._perf = { begin: Date.now(), read: 0, train: 0, mode: '切换设备' }
    this.setData({ selectedIndex: idx, selectedId: id }, () => this._applySelection())
  },

  onGoDownload() {
    const stack = typeof getCurrentPages === 'function' ? getCurrentPages() : []
    const prev = stack[stack.length - 2]
    if (prev && prev.route === 'pages/data-analysis/data-analysis') wx.navigateBack()
    else {
      this._reloadOnShow = true
      wx.navigateTo({ url: '/pages/data-analysis/data-analysis' })
    }
  },

  // 自动选缓存：优先数据分析页带入的天数，其次 7 天 → 2 天 → 1 天
  _cacheOrder() {
    const order = []
    if (this._preferredDays) order.push(this._preferredDays)
    ;[7, 2, 1].forEach(d => { if (order.indexOf(d) < 0) order.push(d) })
    if (this._ble.rows.length) order.push(0) // 下载缓存都不可用时，仅用蓝牙。
    return order
  },

  _readBle() {
    return rangeBle.snapshot(this._now(), this._preferredDays || 7, this._start, this._relaySet)
  },

  _loadCache(skipSync) {
    if (!this._activeFarm()) return
    this._resetLayer()
    const account = store.owner()
    this._perf = { begin: this._opened || Date.now(), mode: '重新分析', train: 0, read: 0 }
    this._opened = 0
    this._preview = null
    this._layerRevision = store.revision()
    this._ble = this._readBle()
    const seq = this._seq = (this._seq || 0) + 1
    this._model = null
    this._suggestion = null
    this.setData({ suspect: '', moving: false })
    this.setData({ loading: true, timing: '', verifyText: '', noCache: false, modelInfo: '', cacheInfo: '', error: '',
      circles: [], markers: [], result: null, deviceOptions: [], deviceLabels: [] })
    this._tryLoadCache(this._cacheOrder(), 0, account, seq, skipSync)
  },

  _tryLoadCache(order, i, account, seq, skipSync) {
    if (this._unloaded || seq !== this._seq) return
    if (!this._activeFarm() || account !== this._farm) return
    if (i >= order.length) {
      this._loadRelays()
      this._updateCloudBadge()
      this.setData({ loading: false, noCache: true })
      this._readyForSync = true
      if (!skipSync && account === store.owner()) this._syncCloud(false)
      return
    }
    const days = order[i]
    const wantId = this._paramDeviceId || dataCache.getRangeSelectedDevice()
    const ble = this._ble
    const token = preview.stamp(days, this._start, this._relaySet, ble.token)
    const entry = preview.find(days, token, wantId)
    if (entry) {
      this._preview = entry
      this._perf.mode = entry.disk ? '本地结果' : '内存模型'
      this._perf.read = Date.now() - this._perf.begin
      this._onModelReady(entry.model, entry.header, '', skipSync)
      return
    }
    const analyze = (err, payload) => {
      if (this._unloaded || seq !== this._seq) return
      if (!this._activeFarm() || account !== this._farm) return
      if (err || !payload || payload.owner !== account || !Array.isArray(payload.rows)) {
        this._tryLoadCache(order, i + 1, account, seq, skipSync)
        return
      }
      try {
        if (ble.rows.length) {
          // 合并仅发生在范围页，电量、上报统计仍按原下载日志计算。
          payload = { ...payload, rows: payload.rows.concat(ble.rows),
            bleCount: ble.rows.length, forwarded: ble.forwarded }
        }
        const start = this._start
        const readStart = Date.now()
        this._perf.read = readStart - this._perf.begin
        let previous = [], warning = ''
        try { previous = store.read(start) } catch (_) { warning = '历史指纹读取失败，本次只试算当前缓存。' }
        if (start && !warning && (!store.hasPrimary() || (!previous.length && !Object.keys(store.cutoffs(start)).length))) cloud.markMissing(start)
        const model = positionConverge.train(payload, days, {
          cuts: store.cutoffs(start), dismissed: store.dismissed(start),
          relaySet: this._relaySet, start, previous, until: this._now() + 120000
        })
        if (start && !warning && model.samples.length && JSON.stringify(previous) !== JSON.stringify(model.samples)) {
          try { store.save(start, model.samples) } catch (_) { warning = '指纹保存失败，请检查本地空间。' }
        }
        this._perf.train = Date.now() - readStart
        if (!warning && token) {
          const after = preview.stamp(days, start, this._relaySet, ble.token)
          if (after && preview.sameLog(token, after)) this._preview = preview.remember(model, payload, after)
        }
        this._onModelReady(model, payload, warning, skipSync)
      } catch (err) {
        console.error('[范围估计]', err)
        this.setData({ loading: false, error: '缓存解析失败，请重新同步蓝牙或下载日志。' })
      }
    }
    if (days) analysisCache.loadCache(days, analyze)
    else analyze(null, { owner: account, fetchedAtMs: Date.now(), rows: [] })
  },

  _onModelReady(model, payload, warning, skipSync) {
    this._model = model
    this._layerRevision = store.revision()
    this._loadRelays(model)
    const st = model.stats
    const options = Object.keys(model.lastEvent).sort().map(id => ({
      id, label: this._renameMap[id] ? id + '（' + this._renameMap[id] + '）' : id
    }))
    const net = st.rows - st.ble
    const sources = []
    if (model.days) sources.push('近' + model.days + '天下载 ' + net + ' 条' +
      (net >= 30000 ? '（已达下载上限）' : '') + '（' + (payload.fetchedAt || '—') + '）')
    if (st.ble) sources.push('近' + (this._preferredDays || 7) + '天蓝牙 ' + st.ble + ' 条')
    if (st.repeated) sources.push('合并同中继重复记录 ' + st.repeated + ' 条')
    if (st.forwarded) sources.push('蓝牙转发 ' + st.forwarded + ' 条不使用中继间信号')
    const cacheInfo = sources.join(' · ')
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
      selectedIndex: idx, selectedId, cacheInfo, modelInfo, error: warning }, () => {
      if (this._model !== model || !this._activeFarm()) return
      this._applySelection()
      if (this._model === model) this._afterResult(skipSync, warning)
    })
  },

  _applySelection() {
    if (!this._activeFarm()) return
    const model = this._model, id = this.data.selectedId
    if (!model || !id) return
    const cached = this._preview && Object.prototype.hasOwnProperty.call(this._preview.header.results, id) &&
      this._preview.header.results[id]
    if (!cached && this._preview && this._preview.disk) {
      // 精简结果不含指纹。切换到尚未计算的设备才读原日志。
      this._paramDeviceId = id
      this._loadCache(true)
      return
    }
    const t = Date.now()
    const r = cached || positionConverge.infer(model, id)
    if (!r) return
    if (!cached) preview.saveResult(this._preview, id, r)
    const perf = this._perf
    const cost = Date.now() - perf.begin
    const timing = (cached ? '复用结果' : perf.mode) + ' · 到结果 ' + cost +
      ' ms（读取 ' + perf.read + ' / 建模 ' + perf.train + ' / 估计 ' + (Date.now() - t) + ' ms）'
    const label = this.data.deviceLabels[this.data.selectedIndex]
    const sourceText = { gps: '本次 GPS', fingerprint: '信号匹配', reference: '仅历史点',
      scheduled: '预搜参考', suspect: '待核实', none: '无法估计' }[r.source]
    const lastTime = this._fmtWallFull(r.lastTs)
    const main = r.areas[0]
    const result = {
      label, sourceText, sourceLevel: r.source === 'gps' ? 'ok' : 'warn',
      lastTime, lastTypeText: r.reportLabel,
      windowSummary: '近 7 天 ' + r.recent + ' 条 · 更早 ' + r.historical + ' 条',
      oldest: r.oldest ? '最早样本 ' + this._fmtWallFull(r.oldest).slice(0, 10) : '',
      sources: '类型 5 共 ' + r.type5 + ' 条 · 类型 1 共 ' + (r.accepted - r.type5) + ' 条',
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
    this.setData({ result, timing, circles, markers, deviceCalloutShow: true, scale,
      centerLat: main ? main.gcjLat - visualOffset : this.data.centerLat,
      centerLng: main ? main.gcjLng : this.data.centerLng
    }, () => {
      if (!main || this._unloaded || model !== this._model || id !== this.data.selectedId || this.data.layerOpen) return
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

  _resetLayer() {
    this._layer = this._layerView = this._savedMap = null
    this._stopChecks()
    if (this.data.layerOpen || this.data.layerBusy || this.data.layerRelays.length) {
      this.setData({ layerOpen:false, layerBusy:false, layerRelays:[], layerNote:'', layerCount:'' })
    }
  },

  _stopChecks() {
    if (this._layerTimer) clearTimeout(this._layerTimer)
    this._layerTimer = null
  },

  // 日常看设备仍走小摘要。只有打开指纹图时才按需读取完整的本场样本。
  onOpenLayer() {
    if (!this._activeFarm() || this.data.loading || this.data.layerBusy || this.data.layerOpen) return
    const seq = this._seq
    const current = () => this._activeFarm() && seq === this._seq && this.data.layerBusy
    this.setData({layerBusy:true})
    const fail = message => {
      if (!current()) return
      this.setData({layerBusy:false})
      wx.showToast({title:message,icon:'none'})
    }
    const show = model => {
      if (!current()) return
      try {
        if (!this._layer) this._layer = layer.build(model,this._now())
        if (!this._layer.sites.length) return fail('暂无可用的指纹采样')
        this._savedMap = { markers:this.data.markers, circles:this.data.circles,
          centerLat:this.data.centerLat, centerLng:this.data.centerLng, scale:this.data.scale }
        this._layerView = null
        this.setData({layerBusy:false, layerOpen:true, layerIndex:0, layerRelay:0, panelExpanded:false,
          editing:false, moving:false, layerRelays:this._layer.relays, circles:[], markers:[]},
          () => this._drawLayer(true))
      } catch (_) { fail('指纹读取失败，请重新打开地图') }
    }
    if (this._layer || (this._model && this._model.samples)) return show(this._model)
    const days = this._model && this._model.days
    const restore = (err, payload) => {
      if (!current()) return
      try {
        const start = this._start
        const previous = store.read(start)
        const rows = !err && payload && payload.owner === this._farm ? payload.rows : []
        const combined = rows.concat(this._ble.rows)
        if (!combined.length && !previous.length) return fail('请先同步蓝牙或下载上报记录')
        show(positionConverge.train({rows:combined}, days || 0, {
          start, previous, cuts:store.cutoffs(start), dismissed:store.dismissed(start),
          relaySet:this._relaySet, until:this._now()+120000
        }))
      } catch (_) { fail('读取本场指纹失败') }
    }
    if (days) analysisCache.loadCache(days, restore)
    else restore(null,null)
  },

  onCloseLayer() {
    if (!this._savedMap || !this._activeFarm()) return
    this._stopChecks()
    const saved = this._savedMap
    this._savedMap = this._layerView = null
    this.setData({ ...saved, layerOpen:false, layerNote:'', layerCount:'' }, () => {
      if (!this._activeFarm() || this.data.layerOpen) return
      // 多候选时按原来的所有范围重新取景，单点时恢复设备中心。
      if (saved.markers.length > 1 || saved.circles.some(c=>c.radius > 1000)) this._applySelection()
      else this._refreshOverlays(saved.centerLat, saved.centerLng, saved.scale+1)
    })
  },

  onLayerMode(e) {
    const index = Number(e.detail.value)
    if (!this.data.layerOpen || !layer.modes[index] || !this._activeFarm()) return
    this._stopChecks()
    this.setData({layerIndex:index}, () => {
      this._drawLayer(true)
      if (index === 1 || index === 2) this._runChecks()
    })
  },

  onLayerRelay(e) {
    const index = Number(e.detail.value)
    if (!this.data.layerOpen || !this.data.layerRelays[index] || !this._activeFarm()) return
    this.setData({layerRelay:index}, () => this._drawLayer(true))
  },

  _runChecks() {
    const view = this._layer
    if (!view || !this.data.layerOpen || !this._activeFarm()) return
    const total = layer.targets(view).length
    if (view.done >= total) return
    const batch = () => {
      if (view !== this._layer || !this.data.layerOpen || !this._activeFarm() ||
          ![1,2].includes(this.data.layerIndex)) return
      const began = Date.now()
      try {
        do { layer.checkNext(view) } while (view.done < total && Date.now()-began < 24)
      } catch (_) {
        this.setData({layerNote:'本次回测未完成，请重新打开地图'})
        return
      }
      if (view.done === total || !view.painted || Date.now()-view.painted >= 450) {
        view.painted = Date.now()
        this._drawLayer(false)
      }
      if (view.done < total) this._layerTimer = setTimeout(batch, 20)
    }
    this._layerTimer = setTimeout(batch, 30)
  },

  _drawLayer(fit) {
    const view = this._layer
    if (!this.data.layerOpen || !view || !this._activeFarm()) return
    if (fit) this._layerView = null
    const index = this.data.layerIndex
    const result = layer.render(view,index,view.relays[this.data.layerRelay],this._layerView)
    const data = { markers:result.markers, layerLegend:layer.legends[index],
      layerCount:(this._start ? '全场' : '共址测试') + ' · ' + result.total + ' 区' }
    const hint = result.visible > result.markers.length ? '放大查看更多' : '点色斑看详情'
    data.layerNote = index === 3 ? '实测 RSSI 中位数（dBm） · ' + hint : '按采样条数着色 · ' + hint
    if (index === 1 || index === 2) {
      const total = layer.targets(view).length
      data.layerNote = view.done < total ? '正在回测 ' + view.done + '/' + total + ' · 暂为部分结果' :
        (index === 1 ? '任一圈命中率' : '首选点90分位偏差') + ' · 灰色为未成区或不足 ' + layer.CHECK_MIN +
        (index === 1 ? ' 次核对' : ' 次匹配')
    }
    if (fit && result.box) {
      const sw = result.box.southwest, ne = result.box.northeast
      data.centerLat = (sw.latitude + ne.latitude)/2
      data.centerLng = (sw.longitude + ne.longitude)/2
      data.scale = 16
    }
    this.setData(data, () => {
      if (!fit || !result.box || !this.data.layerOpen || this._layer !== view || !this._activeFarm()) return
      const ctx = wx.createMapContext('rangeMap',this)
      ctx.includePoints({points:[result.box.southwest,result.box.northeast],padding:[50,32,185,32]})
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

    const tileSeq = this._tileSeq = (this._tileSeq || 0) + 1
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
          if (that._unloaded || tileSeq !== that._tileSeq || !that.data.hdTiles) return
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
      if (that._unloaded || tileSeq !== that._tileSeq) return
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
    if (!this.data.hdTiles || this._unloaded) return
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
    if (this._unloaded) return
    if (e.type !== 'end') return
    if (this.data.layerOpen && this._layer && e.causedBy !== 'update') {
      const view = this._layer
      wx.createMapContext('rangeMap',this).getRegion({success:region => {
        if (!this.data.layerOpen || this._layer !== view || !this._activeFarm()) return
        if (!region.southwest || !region.northeast) return
        if (this._layerView && JSON.stringify(this._layerView) === JSON.stringify(region)) return
        this._layerView = region
        this._drawLayer(false)
      }})
    }
    if (!this.data.hdTiles) return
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
    this._stopChecks()
    this._layer = this._savedMap = null
    this._clearAllOverlays()
    if (this._refreshTimeout) clearTimeout(this._refreshTimeout)
  }
})
