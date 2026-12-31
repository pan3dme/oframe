// pages/data-analysis/data-analysis.js — 缓存云端数据 + 分析入口
const analysisCache = require('../../utils/analysis-cache.js')

const farm = require('../../utils/farm-scope.js')
Page({
  data: {
    farmLabel: '', days: 7, maxRows: analysisCache.MAX_ROWS,
    downloading: false,
    progress: '',
    errorMsg: '',
    result: null,          // { summary }
    cachedMap: {},         // { 7: true } 已有有效 7 天缓存
    extraBtns: [
      { id: 1, icon: '🔋', label: '电池健康分析' },
      { id: 2, icon: '📡', label: '上报状态分析' },
      { id: 3, icon: '🗺️', label: '设备范围估计' },
      { id: 4, icon: '📶', label: '定位评估核对' },
      { id: 5, icon: '⏱️', label: '预留分析 5' },
      { id: 6, icon: '📋', label: '预留分析 6' }
    ]
  },

  onLoad() {
    // 清理超过 7 天的缓存，再刷新各天缓存状态
    analysisCache.cleanExpiredCaches()
  },

  onShow() {
    const ctx = farm.context()
    const key = ctx ? ctx.key : ''
    if (this._farm !== key) {
      this._farm = key
      this.setData({ farmLabel: ctx ? ctx.username : '', days: 7, result: null, progress: '',
        downloading: false, errorMsg: ctx ? '' : '请先登录农场账号', cachedMap: {} })
    }
    if (ctx) {
      this._refreshCachedDays()
      // 旧版只下载过 7 天缓存时，后台补写 1/2 天本地切片（不请求云端）
      analysisCache.ensureSlices()
    }
  },

  onUnload() { this._closed = true },

  _refreshCachedDays() {
    const ctx = farm.context()
    if (!ctx || this._closed) return
    analysisCache.loadCache(7, (err, payload) => {
      if (this._closed || !farm.same(ctx)) return
      this.setData({ cachedMap: { 7: !!(payload && !err) } })
    })
  },

  // 命中有效缓存则直接跳过下载；否则拉取并缓存
  onDownloadTap(e) {
    const ctx = farm.context()
    if (!ctx || this._closed) return
    if (this.data.downloading) return
    const days = Number(e.currentTarget.dataset.days) || 7
    this.setData({ days, downloading: true, progress: '', errorMsg: '', result: null })
    const that = this
    analysisCache.loadCache(days, (err, payload) => {
      if (this._closed || !farm.same(ctx)) return
      if (!err && payload) {
        that.setData({
          downloading: false,
          result: { summary: that._summaryOf(days, payload, true) }
        })
        return
      }
      // 精确缓存没有 → 尝试从已覆盖的更长天数缓存派生（零网络请求）
      analysisCache.deriveCache(days, (errD, derived) => {
        if (this._closed || !farm.same(ctx)) return
        if (!errD && derived) {
          that.setData({
            downloading: false,
            result: { summary: that._summaryOf(days, derived, true, '由已下载的长缓存切出') }
          })
          that._refreshCachedDays()
          return
        }
        // 无长缓存可派生 → 下载
        analysisCache.fetchAndCache(days, (count) => {
          if (that._closed || !farm.same(ctx)) return
          that.setData({ progress: '（已读取 ' + count + ' 条）' })
        }, (err2, payload2) => {
          if (that._closed || !farm.same(ctx)) return
          if (err2) {
            that.setData({ downloading: false, errorMsg: '下载失败，请重试' })
            return
          }
          that.setData({ downloading: false, progress: '', result: { summary: that._summaryOf(days, payload2, false) } })
          that._refreshCachedDays()
        })
      })
    })
  },

  onRefreshTap() {
    const ctx = farm.context()
    if (!ctx || this._closed) return
    if (this.data.downloading) return
    const days = this.data.days || 7
    const previous = this.data.result
    this.setData({ downloading: true, progress: '', errorMsg: '', result: null })
    analysisCache.fetchAndCache(days, n => !this._closed && farm.same(ctx) && this.setData({ progress: '（已读取 ' + n + ' 条）' }), (err, payload) => {
      if (this._closed || !farm.same(ctx)) return
      if (err) {
        this.setData({ downloading: false, result:previous, errorMsg: '更新失败，原有缓存已保留，请稍后重试', progress: '' })
        return
      }
      const note = payload && payload.incremental ? '增量更新，命中已缓存部分即停止' : ''
      this.setData({ downloading: false, progress: '', result: { summary: this._summaryOf(days, payload, false, note) } })
      this._refreshCachedDays()
    })
  },

  _summaryOf(days, payload, reused, note) {
    const rows = payload.rows || []
    let first = '', last = ''
    if (rows.length) {
      const ts = rows.map(r => r._ts).filter(t => !isNaN(t)).sort((a, b) => a - b)
      if (ts.length) {
        first = this._fmtWall(ts[0])
        last = this._fmtWall(ts[ts.length - 1])
      }
    }
    const prefix = reused ? '已有缓存，无需重复下载' : '已缓存'
    const limitNote = payload.truncated ? '（已达下载上限 ' + (payload.maxRows || analysisCache.MAX_ROWS) + ' 条，仅保留最近部分）' : ''
    return prefix + (note ? '（' + note + '）' : '') + '：最近 ' + days + ' 天 ' + rows.length + ' 条记录' +
      (rows.length ? ('（' + first + ' ~ ' + last + '）') : '（无数据）') + limitNote +
      ' · 缓存于 ' + (payload.fetchedAt || '—')
  },

  _fmtWall(t) {
    const d = new Date(t)
    const pad2 = n => String(n).padStart(2, '0')
    return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes())
  },

  onExtraTap(e) {
    const id = Number(e.currentTarget.dataset.id)
    if (id === 1) {
      wx.navigateTo({ url: '/pages/battery-health/battery-health' })
      return
    }
    if (id === 2) {
      wx.navigateTo({ url: '/pages/report-status/report-status' })
      return
    }
    if (id === 3) {
      if (this.data.downloading) {
        wx.showToast({ title: '请等待缓存下载完成', icon: 'none' })
        return
      }
      const days = this.data.days || [7, 2, 1].find(d => this.data.cachedMap[d]) || 7
      wx.navigateTo({ url: '/pages/range-map/range-map?days=' + days })
      return
    }
    if (id === 4) {
      wx.navigateTo({ url: '/pages/location-eval/location-eval' })
      return
    }
    const btn = this.data.extraBtns.find(b => b.id === id)
    wx.showToast({ title: (btn ? btn.label : '该分析') + ' 暂未开放', icon: 'none' })
  }
})
