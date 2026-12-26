// pages/battery-chart/battery-chart.js — 设备电量走势图
// 数据来源：对时(2)/定位(1)/跟踪(5) 帧，电量都在 lorastr 第4段 parts[3]
//   - 对时帧 parts[2] 是设备真实时间（Unix 秒/毫秒）；定位/跟踪帧 parts[2] 是坐标，时间取 record.time
//   - parts[3] 为电量（0~1 小数或 0~100 百分比），空段表示没有电量
// 拉取方式：action=getDeviceLogbyId，每页 100 条翻页，直到凑够目标电量点数或没有更多数据

const dataCache = require('../../config/data-cache.js')
const bleManager = require('../../utils/ble-manager.js')

const LIMIT_OPTIONS = [10, 30, 50, 200, 400, 800] // 可选展示点数
const CONFIRM_LIMIT = 800                // 该档位需要二次确认（无需密码）
const PAGE_SIZE = 100                    // 每页最多 100 条
const MAX_PAGES = 20                 // 最多翻 20 页（2000 条原始记录），防止请求过多（凑够点数会提前停）
const JUMP_DELTA = 15                // 电量回升 ≥15 个百分点，计为一次换电/重新上电
const MIN_VALID = 0                  // 只排除 0 及以下无效读数，3%/16% 等低电量也算真实电量

// ============ 安全取全局配置（不在模块顶层调用 getApp） ============
function _app() {
  try {
    return (typeof getApp === 'function') ? getApp() : null
  } catch (e) {
    return null
  }
}

function _apiUrl() {
  const a = _app()
  return (a && a.globalData && a.globalData.api_device_Url) || ''
}

function _wechatId() {
  const a = _app()
  return (a && typeof a.getWechatId === 'function') ? a.getWechatId() : ''
}

function _now() {
  const a = _app()
  return (a && typeof a.formatTime === 'function') ? a.formatTime() : ''
}

// 电量归一：0~1 小数或 0~100 百分比 → 0~1，无效返回 null
function parseBatteryValue(v) {
  if (v === null || v === undefined || v === '') return null
  const n = parseFloat(v)
  if (isNaN(n) || n <= 0) return null
  return n > 1 ? n / 100 : n
}

// 从接口返回中取出原始记录数组
function rawList(data) {
  if (data && data.data && Array.isArray(data.data)) return data.data
  if (Array.isArray(data)) return data
  return []
}

Page({
  data: {
    // ---- 设备选择 ----
    deviceOptions: [],       // [{ id, label }]
    deviceLabels: [],        // picker 显示用
    selectedDeviceIndex: 0,
    selectedDeviceId: '',

    // ---- 点数选择 ----
    limitOptions: LIMIT_OPTIONS,
    selectedLimit: 10,

    // ---- 状态 ----
    loading: false,
    errorMsg: '',
    scannedRaw: 0,           // 扫描到的原始记录条数
    dataSource: '',          // 数据来源提示：'蓝牙缓存' / '网络+蓝牙' / ''

    // ---- 图表数据 ----
    points: [],              // [{ t, pct, timeStr }] 时间升序
    summary: null,           // { count, latest, max, min, spanText, jumpCount, firstTime, lastTime }
    hoverText: '',           // 触摸图表时显示的点信息
    hoverIndex: -1
  },

  onLoad(options) {
    // 从设备详情页跳转过来时带 deviceId，自动选中该设备
    this._presetDeviceId = (options && options.deviceId)
      ? decodeURIComponent(options.deviceId)
      : ''
    this._loadDevices()
  },

  // ============ 设备列表 ============
  _loadDevices() {
    dataCache.getDeviceList((deviceData) => {
      const list = (deviceData && deviceData.recordList) ? deviceData.recordList : []
      const seen = {}
      const options = []
      list.forEach(r => {
        if (!r.deviceId || r.deviceId === '-' || seen[r.deviceId]) return
        seen[r.deviceId] = true
        options.push({
          id: r.deviceId,
          label: r.rename ? (r.deviceId + '（' + r.rename + '）') : r.deviceId
        })
      })
      options.sort((a, b) => (a.id > b.id ? 1 : (a.id < b.id ? -1 : 0)))

      if (!options.length) {
        this.setData({ errorMsg: '未获取到设备列表，请检查网络' })
        return
      }

      // 默认选中：① 详情页带过来的设备ID → ② 首页当前选中的设备 → ③ 第一个
      let idx = 0
      if (this._presetDeviceId) {
        const i = options.findIndex(o => o.id === this._presetDeviceId)
        if (i >= 0) {
          idx = i
        } else {
          // 设备表里没有这台（未登记/历史设备）→ 直接置顶为可选项，保证仍能查
          options.unshift({ id: this._presetDeviceId, label: this._presetDeviceId })
          idx = 0
        }
      } else {
        try {
          const cur = dataCache.getHomeSelectedDevice()
          if (cur && typeof cur === 'string') {
            const i = options.findIndex(o => o.id === cur)
            if (i >= 0) idx = i
          }
        } catch (e) { /* ignore */ }
      }

      this.setData({
        deviceOptions: options,
        deviceLabels: options.map(o => o.label),
        selectedDeviceIndex: idx,
        selectedDeviceId: options[idx].id
      }, () => {
        this._query()
      })
    })
  },

  onDeviceChange(e) {
    const idx = parseInt(e.detail.value, 10)
    if (isNaN(idx)) return
    this.setData({
      selectedDeviceIndex: idx,
      selectedDeviceId: this.data.deviceOptions[idx].id
    }, () => this._query())
  },

  onLimitTap(e) {
    const n = parseInt(e.currentTarget.dataset.n, 10)
    if (isNaN(n) || n === this.data.selectedLimit) return
    // 800 条会明显增加服务器压力，二次确认即可（无需密码）
    if (n === CONFIRM_LIMIT) {
      this._confirmLargeQuery(() => {
        this.setData({ selectedLimit: n }, () => this._query())
      })
      return
    }
    this.setData({ selectedLimit: n }, () => this._query())
  },

  // 大批量查询二次确认：点确定即继续
  _confirmLargeQuery(onOk) {
    wx.showModal({
      title: '查询确认',
      content: '查询 ' + CONFIRM_LIMIT + ' 条会明显增加服务器压力，确定继续吗？',
      confirmText: '确定',
      cancelText: '取消',
      success: (res) => {
        if (res.confirm && onOk) onOk()
      }
    })
  },

  onRefresh() {
    this._query()
  },

  // ============ 数据拉取 ============
  _query() {
    const deviceId = this.data.selectedDeviceId
    if (!deviceId) {
      wx.showToast({ title: '请选择设备', icon: 'none' })
      return
    }
    const need = this.data.selectedLimit
    // 先读蓝牙缓存（[LORA RX] 已接收、尚未上传服务器的电量点），离网/弱网时兜底
    const blePts = this._extractBlePoints(deviceId)
    this._blePoints = blePts
    this.setData({
      loading: false,
      errorMsg: '',
      points: [],
      summary: null,
      hoverText: '',
      hoverIndex: -1,
      scannedRaw: 0,
      dataSource: ''
    })
    // 首屏先用蓝牙缓存秒显，再静默拉网络刷新合并（无需 loading 遮罩，避免闪烁）
    if (blePts.length) {
      this._finish(blePts, blePts.length, need, '蓝牙缓存')
    } else {
      wx.showLoading({ title: '加载中...' })
    }
    this._fetchPages(deviceId, need, 0, [], 0)
  },

  // 从 bleManager 的 [LORA RX] 持久化缓存中提取本设备电量点，时间口径与网络点一致
  // 行格式："[LORA RX] 2|v3-5|1797033601|99|1 dev=v3-5 t=1797033601 rssi=-78 snr=8"
  // 电量在 parts[3]（对时2 / 定位1 / 跟踪5），时间用墙面时间串 → Date.UTC 口径，与 _extractPoints 对齐
  _extractBlePoints(deviceId) {
    const out = []
    let list = []
    try { list = bleManager.getLoraRxList() || [] } catch (e) { list = [] }
    list.forEach((item) => {
      const text = (item && item.text !== undefined)
        ? item.text
        : (typeof item === 'string' ? item : '')
      const prefix = bleManager.loraBizPrefix(text)
      if (!prefix) return
      let body = String(text).substring(text.indexOf(prefix) + prefix.length).trim()
      body = body.replace(/\s+\w+=[^\s]+/g, '').trim()
      const parts = body.split('|')
      const type = (parts[0] || '').trim()
      if (type !== '1' && type !== '2' && type !== '5') return
      // 实际设备ID在 parts[1]（中继转发时设备名以下发为准）
      const innerDevice = (parts[1] || '').trim()
      if (deviceId && innerDevice && innerDevice !== deviceId) return
      const b = parts.length >= 4 ? parseBatteryValue(parts[3]) : null
      if (b === null || b < MIN_VALID) return
      // 与网络点统一用「墙面时间作 UTC」口径：蓝牙行 rawTime 已是墙面时间串
      const rawTime = (typeof bleManager.getLoraRxEffectiveRawTime === 'function')
        ? bleManager.getLoraRxEffectiveRawTime(item) : ''
      const t = this._parseWallTime(rawTime)
      if (!t) return
      out.push({ t: t, pct: Math.round(b * 1000) / 10, delta: 0, fromBle: true })
    })
    return out
  },

  // 翻页拉取，直到凑够 need 个电量点 / 无更多数据 / 达到页数上限
  _fetchPages(deviceId, need, page, acc, rawCount) {
    const that = this
    that._netAcc = acc
    that._netRaw = rawCount
    if (page >= MAX_PAGES) {
      that._finishWithBle(acc, rawCount, need, false)
      return
    }
    // 每次请求条数跟着目标点数走：选 10 就只拉 10 条原始记录，减少服务器压力；
    // 上限仍为 PAGE_SIZE(100)，选 200/400 时按每页 100 条翻页
    const limit = Math.min(need, PAGE_SIZE)
    wx.request({
      url: _apiUrl(),
      method: 'POST',
      data: {
        action: 'getDeviceLogbyId',
        info: {
          limit: limit,
          deviceId: deviceId,
          offset: page * limit,
          wechatid: _wechatId()
        },
        time: _now()
      },
      timeout: 10000,
      success: (res) => {
        const raw = rawList(res.data)
        const pts = that._extractPoints(raw, deviceId)
        const merged = acc.concat(pts)
        const totalRaw = rawCount + raw.length
        console.log('[电量走势] 第' + page + '页：原始' + raw.length +
          '条，电量点' + pts.length + '个，累计' + merged.length + '个')

        const noMore = raw.length < limit
        if (noMore || merged.length >= need || page + 1 >= MAX_PAGES) {
          that._finishWithBle(merged, totalRaw, need, false)
        } else {
          that._fetchPages(deviceId, need, page + 1, merged, totalRaw)
        }
      },
      fail: (err) => {
        console.error('[电量走势] 请求失败:', err)
        wx.hideLoading()
        const blePts = that._blePoints || []
        const accPts = that._netAcc || []
        if (blePts.length || accPts.length) {
          // 离网/请求失败：用已拉到的网络点 + 蓝牙缓存兜底渲染
          that._finishWithBle(accPts, that._netRaw || 0, need, true)
          wx.showToast({ title: '离线：已显示蓝牙缓存数据', icon: 'none', duration: 2000 })
        } else {
          that.setData({ loading: false, errorMsg: '网络请求失败，且无蓝牙缓存数据' })
        }
      }
    })
  },

  // 合并网络点与蓝牙缓存点（按时间去重，网络优先）后统一收尾
  _finishWithBle(netPoints, netRaw, need, offline) {
    const blePts = this._blePoints || []
    const source = blePts.length
      ? (offline ? '蓝牙缓存 · 离线' : (netPoints.length ? '网络 + 蓝牙' : '蓝牙缓存'))
      : '网络'
    this._finish(netPoints.concat(blePts), netRaw + blePts.length, need, source)
  },

  // 从原始记录中提取电量点（对时2 / 定位1 / 跟踪5，电量都在 parts[3]）
  _extractPoints(list, deviceId) {
    const out = []
    list.forEach((record) => {
      const attr = {}
      if (record.attributes && Array.isArray(record.attributes)) {
        record.attributes.forEach(i => { attr[i.columnName] = i.columnValue })
      }
      if (record.primaryKey && Array.isArray(record.primaryKey)) {
        record.primaryKey.forEach(i => { attr[i.name] = i.value })
      }

      const lorastr = attr.lorastr || record.lorastr || ''
      if (!lorastr) return
      const parts = String(lorastr).split('|')
      const type = parts[0]
      if (type !== '1' && type !== '2' && type !== '5') return

      // 实际设备ID在 parts[1]（中继转发时 record.deviceId 是中继）
      const innerDevice = parts[1] || ''
      const recDevice = attr.deviceId || attr.deviceid || record.deviceId || record.deviceid || ''
      const matchDevice = innerDevice || recDevice
      if (deviceId && matchDevice && matchDevice !== deviceId) return

      // 时间：对时(2) parts[2] 是设备时间戳；定位/跟踪 parts[2] 是坐标，只能用记录 time
      let t = 0
      if (type === '2' && parts.length >= 3) {
        const n = parseInt(parts[2], 10)
        if (!isNaN(n) && n > 0) t = n < 1e10 ? n * 1000 : n
      }
      // TIME：服务器接收时间字符串，按墙面时间口径解析
      const timeMs = this._parseWallTime(attr.time || record.time || '')
      // 偏差(ms)：对时帧两者都有才算；定位/跟踪只有 TIME，偏差记 0
      const delta = (t > 0 && timeMs > 0) ? Math.abs(t - timeMs) : 0
      if (!t && timeMs > 0) t = timeMs
      if (!t || isNaN(t)) return

      // 电量在 parts[3]；定位/跟踪帧空段就是没有电量
      let b = parts.length >= 4 ? parseBatteryValue(parts[3]) : null
      if (b === null && type === '2') {
        b = parseBatteryValue(attr.battery != null ? attr.battery : record.battery)
      }
      if (b === null || b < MIN_VALID) return

      out.push({ t: t, pct: Math.round(b * 1000) / 10, delta: delta })
    })
    return out
  },

  // 收尾：去重 → 升序 → 取最新 need 条 → 汇总 → 绘图
  _finish(allPoints, rawCount, need, source) {
    wx.hideLoading()
    const seen = {}
    let pts = []
    allPoints.forEach(p => {
      const key = String(p.t)
      if (seen[key]) return
      seen[key] = true
      pts.push(p)
    })
    pts.sort((a, b) => a.t - b.t)
    // 过滤 LORA 失真导致的明显跳跃时间点（年份/月份不在收敛区间的）
    const filtered = this._filterAbnormalTime(pts)
    if (filtered.dropped > 0) {
      console.log('[电量走势] 已过滤异常时间点 ' + filtered.dropped + ' 个（年份/月份不在收敛区间）')
    }
    pts = filtered.pts
    // 时间偏差过滤：TIME(服务器接收时间)与 lorastr 内设备时间的偏差
    // 超过"上报周期一半"的点视为失真，剔除
    let intervalMin = 30
    try {
      const cfg = dataCache.getCachedDeviceConfig(this.data.selectedDeviceId)
      if (cfg && cfg.reportInterval > 0) intervalMin = cfg.reportInterval
    } catch (e) { /* 取不到配置用默认30分钟 */ }
    const deltaLimitMs = intervalMin * 60000 / 2
    const beforeDelta = pts.length
    pts = pts.filter(p => !(p.delta !== undefined && p.delta > deltaLimitMs))
    if (beforeDelta - pts.length > 0) {
      console.log('[电量走势] 已剔除时间偏差超限 ' + (beforeDelta - pts.length) +
        ' 个点（偏差>' + (intervalMin / 2) + '分钟）')
    }
    // 只保留最新的 need 个点
    if (pts.length > need) pts = pts.slice(pts.length - need)

    if (!pts.length) {
      this.setData({
        loading: false,
        points: [],
        summary: null,
        scannedRaw: rawCount,
        dataSource: '',
        errorMsg: '未找到该设备的电量记录（已扫描 ' + rawCount + ' 条）'
      })
      return
    }

    let maxP = pts[0]
    let minP = pts[0]
    let jumpCount = 0
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]
      p.timeStr = this._fmtTime(p.t)
      if (p.pct > maxP.pct) maxP = p
      if (p.pct < minP.pct) minP = p
      if (i > 0 && (p.pct - pts[i - 1].pct) >= JUMP_DELTA) jumpCount++
    }

    // 时间偏差统计（供图例/说明用），小于1分钟显示秒
    let dMaxMs = 0
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].delta > dMaxMs) dMaxMs = pts[i].delta
    }
    const dMaxSec = dMaxMs / 1000
    const dMaxText = dMaxSec < 60
      ? (Math.round(dMaxSec * 10) / 10) + '秒'
      : (Math.round(dMaxSec / 60 * 10) / 10) + '分钟'

    const first = pts[0]
    const last = pts[pts.length - 1]
    const summary = {
      count: pts.length,
      latest: Math.round(last.pct),
      latestTime: last.timeStr,
      max: Math.round(maxP.pct),
      maxTime: maxP.timeStr,
      min: Math.round(minP.pct),
      minTime: minP.timeStr,
      spanText: this._fmtSpan(last.t - first.t),
      jumpCount: jumpCount,
      deltaMaxText: dMaxText,
      firstTime: first.timeStr,
      lastTime: last.timeStr
    }

    this.setData({
      loading: false,
      errorMsg: '',
      points: pts,
      summary: summary,
      scannedRaw: rawCount,
      dataSource: source || ''
    }, () => {
      // 等布局完成后再取 canvas 尺寸
      setTimeout(() => {
        this._drawChart()
        this._drawDeltaChart()
      }, 50)
    })
  },

  // ============ 格式化 ============
  _pad2(n) {
    return String(n).padStart(2, '0')
  },

  // ============ 异常时间过滤 ============
  // LORA 数据可能失真，记录时间偶发明显跳跃（如 1970 / 2099 年）。
  // 两级过滤：
  //   ① 绝对范围：早于 2020-01-01 或晚于"当前时间+2天"的直接丢弃（墙面时间口径）
  //   ② 月份跨度收敛：以剩余点"年-月"的中位数为锚点，与锚点相差超过 1 个自然月的丢弃
  //      （相邻月保留，如 10/31→11/1 都显示；跨 2 个月以上的视为失真）
  _filterAbnormalTime(pts) {
    if (!pts || pts.length < 3) return { pts: pts || [], dropped: 0 }
    const MIN_T = Date.UTC(2020, 0, 1)
    const MAX_T = Date.now() + 2 * 86400000
    let dropped = 0
    const kept = []
    pts.forEach(p => {
      if (p.t < MIN_T || p.t > MAX_T) { dropped++; return }
      kept.push(p)
    })
    if (kept.length >= 3) {
      const sorted = kept.slice().sort((a, b) => a.t - b.t)
      const mid = sorted[Math.floor(sorted.length / 2)]
      const ad = new Date(mid.t)
      // 月份序号 = 年*12 + 月，用于跨年相邻月比较（2025-12 与 2026-01 相差 1）
      const anchorMi = ad.getUTCFullYear() * 12 + ad.getUTCMonth()
      const converged = kept.filter(p => {
        const d = new Date(p.t)
        const mi = d.getUTCFullYear() * 12 + d.getUTCMonth()
        if (Math.abs(mi - anchorMi) > 1) { dropped++; return false }
        return true
      })
      // 收敛后至少还剩 2 个点才采用，否则认为锚点不可靠，退回只做绝对范围过滤
      if (converged.length >= 2) return { pts: converged, dropped: dropped }
    }
    return { pts: kept, dropped: dropped }
  },

  // 时间字符串 → 毫秒（墙面时间口径）：用 Date.UTC 编码，显示时用 getUTC* 才能还原原样
  // 兼容 "2026/8/10 23:13:33" / "2026-8-10 23:13" 等；解析失败返回 0
  _parseWallTime(s) {
    const m = String(s || '').match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/)
    if (!m) return 0
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
  },

  _fmtTime(t) {
    // 注意：对时帧 lorastr 的时间戳是"设备把北京时间墙面时间直接编码成的 Unix 秒"，
    // 与项目其它地方一致（如 device-detail._formatTsToDateTime）必须用 UTC 方法显示，
    // 不能用本地时区（+8）格式化，否则会多加 8 小时（23:22 显示成次日 07:22）
    const d = new Date(t)
    return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + ' ' +
      this._pad2(d.getUTCHours()) + ':' + this._pad2(d.getUTCMinutes())
  },

  _fmtSpan(ms) {
    if (!ms || ms < 0) return '—'
    const min = ms / 60000
    if (min < 60) return Math.round(min) + '分钟'
    const h = ms / 3600000
    if (h < 24) return (Math.round(h * 10) / 10) + '小时'
    return (Math.round(h / 24 * 10) / 10) + '天'
  },

  // ============ 绘制折线图（canvas 2d） ============
  _drawChart() {
    const pts = this.data.points
    if (!pts || !pts.length) return

    const query = wx.createSelectorQuery()
    query.select('#batteryCanvas').fields({ node: true, size: true }).exec((res) => {
      if (!res || !res[0] || !res[0].node) {
        console.warn('[电量走势] canvas 未就绪')
        return
      }
      const canvas = res[0].node
      const ctx = canvas.getContext('2d')
      const dpr = (wx.getSystemInfoSync().pixelRatio) || 2
      const W = res[0].width
      const H = res[0].height
      if (!W || !H) return

      canvas.width = W * dpr
      canvas.height = H * dpr
      ctx.scale(dpr, dpr)
      ctx.clearRect(0, 0, W, H)

      const padL = 42
      const padR = 14
      const padT = 26
      const padB = 30
      const plotW = W - padL - padR
      const plotH = H - padT - padB
      // 电量占满绘图区（时间偏差已拆到下方独立图表 _drawDeltaChart）
      const batH = plotH

      // ---- Y 轴固定 0%~100%（直观，不随数据区间缩放） ----
      const yMin = 0
      const yMax = 100

      // ---- X 轴时间范围 ----
      const t0 = pts[0].t
      const t1 = pts[pts.length - 1].t
      const tSpan = (t1 - t0) || 1

      const xs = []
      const ys = []
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i]
        const x = padL + (pts.length === 1 ? plotW / 2 : ((p.t - t0) / tSpan) * plotW)
        const y = padT + batH - ((p.pct - yMin) / (yMax - yMin)) * batH
        xs.push(x)
        ys.push(y)
      }
      // 缓存坐标，供触摸定位使用
      this._xs = xs
      this._ys = ys
      this._padL = padL
      this._plotW = plotW

      // ---- 网格 + Y 轴标签 ----
      ctx.font = '10px sans-serif'
      ctx.textAlign = 'right'
      ctx.textBaseline = 'middle'
      ctx.lineWidth = 1
      for (let i = 0; i <= 4; i++) {
        const v = yMin + (yMax - yMin) * i / 4
        const y = padT + batH - (batH * i / 4)
        ctx.strokeStyle = '#eeeeee'
        ctx.beginPath()
        ctx.moveTo(padL, y)
        ctx.lineTo(padL + plotW, y)
        ctx.stroke()
        ctx.fillStyle = '#999999'
        ctx.fillText(Math.round(v) + '%', padL - 6, y)
      }

      // ---- 折线下方填充 ----
      const grad = ctx.createLinearGradient(0, padT, 0, padT + batH)
      grad.addColorStop(0, 'rgba(7, 193, 96, 0.28)')
      grad.addColorStop(1, 'rgba(7, 193, 96, 0.02)')
      ctx.beginPath()
      ctx.moveTo(xs[0], padT + batH)
      for (let i = 0; i < xs.length; i++) ctx.lineTo(xs[i], ys[i])
      ctx.lineTo(xs[xs.length - 1], padT + batH)
      ctx.closePath()
      ctx.fillStyle = grad
      ctx.fill()

      // ---- 折线 ----
      ctx.beginPath()
      ctx.moveTo(xs[0], ys[0])
      for (let i = 1; i < xs.length; i++) ctx.lineTo(xs[i], ys[i])
      ctx.strokeStyle = '#07c160'
      ctx.lineWidth = 2
      ctx.lineJoin = 'round'
      ctx.stroke()

      // ---- 数据点（点数不多时才画，避免糊成一片） ----
      if (pts.length <= 80) {
        ctx.fillStyle = '#ffffff'
        ctx.strokeStyle = '#07c160'
        ctx.lineWidth = 1.5
        for (let i = 0; i < xs.length; i++) {
          ctx.beginPath()
          ctx.arc(xs[i], ys[i], 2.4, 0, Math.PI * 2)
          ctx.fill()
          ctx.stroke()
        }
      }

      // ---- 换电/回升标记（橙色圆圈） ----
      ctx.strokeStyle = '#ff9500'
      ctx.lineWidth = 1.5
      for (let i = 1; i < pts.length; i++) {
        if ((pts[i].pct - pts[i - 1].pct) >= JUMP_DELTA) {
          ctx.beginPath()
          ctx.arc(xs[i], ys[i], 5, 0, Math.PI * 2)
          ctx.stroke()
        }
      }

      // ---- 图例 ----
      ctx.textBaseline = 'middle'
      ctx.lineWidth = 2
      ctx.strokeStyle = '#07c160'
      ctx.beginPath()
      ctx.moveTo(padL + 4, padT - 11)
      ctx.lineTo(padL + 22, padT - 11)
      ctx.stroke()
      ctx.fillStyle = '#666666'
      ctx.textAlign = 'left'
      ctx.font = '10px sans-serif'
      ctx.fillText('电量%', padL + 26, padT - 11)

      // ---- X 轴时间标签（首、中、尾） ----
      ctx.fillStyle = '#999999'
      ctx.textBaseline = 'top'
      const labelY = padT + plotH + 8
      if (pts.length === 1) {
        ctx.textAlign = 'center'
        ctx.fillText(pts[0].timeStr, xs[0], labelY)
      } else {
        ctx.textAlign = 'left'
        ctx.fillText(pts[0].timeStr, padL, labelY)
        const mid = Math.floor((pts.length - 1) / 2)
        ctx.textAlign = 'center'
        ctx.fillText(pts[mid].timeStr, xs[mid], labelY)
        ctx.textAlign = 'right'
        ctx.fillText(pts[pts.length - 1].timeStr, padL + plotW, labelY)
      }

      // ---- 触摸指示（竖线 + 高亮点） ----
      const hoverIdx = this.data.hoverIndex
      if (hoverIdx >= 0 && hoverIdx < xs.length) {
        ctx.strokeStyle = 'rgba(25, 137, 250, 0.6)'
        ctx.lineWidth = 1
        ctx.setLineDash([3, 3])
        ctx.beginPath()
        ctx.moveTo(xs[hoverIdx], padT)
        ctx.lineTo(xs[hoverIdx], padT + plotH)
        ctx.stroke()
        ctx.setLineDash([])

        ctx.beginPath()
        ctx.arc(xs[hoverIdx], ys[hoverIdx], 4.5, 0, Math.PI * 2)
        ctx.fillStyle = '#1989fa'
        ctx.fill()
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 1.5
        ctx.stroke()
      }
    })
  },

  // ============ 时间偏差图（独立 canvas，电量走势下方） ============
  // 每个点高度 = √(偏差 / 最大偏差)：偏差越大越高（波浪），小偏差也有可见起伏
  _drawDeltaChart() {
    const pts = this.data.points
    if (!pts || !pts.length) return
    const query = wx.createSelectorQuery()
    query.select('#deltaCanvas').fields({ node: true, size: true }).exec((res) => {
      if (!res || !res[0] || !res[0].node) {
        console.warn('[电量走势] 偏差图 canvas 未就绪')
        return
      }
      const canvas = res[0].node
      const ctx = canvas.getContext('2d')
      const dpr = (wx.getSystemInfoSync().pixelRatio) || 2
      const W = res[0].width
      const H = res[0].height
      if (!W || !H) return

      canvas.width = W * dpr
      canvas.height = H * dpr
      ctx.scale(dpr, dpr)
      ctx.clearRect(0, 0, W, H)

      // 最大偏差（满量程基准）
      let dMaxMs = 0
      for (let i = 0; i < pts.length; i++) {
        if (pts[i].delta > dMaxMs) dMaxMs = pts[i].delta
      }

      const padL = 42
      const padR = 46
      const padT = 14
      const padB = 24
      const plotW = W - padL - padR
      const plotH = H - padT - padB

      // ---- 量程：最大偏差向上取整档（秒），高度开方压缩 ----
      const SECS = [5, 10, 20, 30, 60, 120, 300, 600, 1800, 3600, 7200, 14400, 86400]
      let dTopS = SECS[SECS.length - 1]
      const dMaxS = dMaxMs / 1000
      for (let si = 0; si < SECS.length; si++) {
        if (dMaxS <= SECS[si]) { dTopS = SECS[si]; break }
      }
      const dFrac = (ms) => {
        const s = (ms || 0) / 1000
        if (s <= 0) return 0
        return Math.sqrt(Math.min(s / dTopS, 1))
      }
      const fmtDelta = (sec) => sec < 60
        ? (Math.round(sec * 10) / 10) + '秒'
        : (Math.round(sec / 60 * 10) / 10) + '分'

      // ---- X 坐标 ----
      const t0 = pts[0].t
      const t1 = pts[pts.length - 1].t
      const tSpan = (t1 - t0) || 1
      const xs = []
      for (let i = 0; i < pts.length; i++) {
        xs.push(padL + (pts.length === 1 ? plotW / 2 : ((pts[i].t - t0) / tSpan) * plotW))
      }
      // 缓存坐标与量程，供触摸定位使用
      this._dxs = xs
      this._dMeta = { padL, plotW, plotH, dTopS }

      // ---- 基线（偏差=0）----
      const baseY = padT + plotH
      ctx.strokeStyle = '#eeeeee'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(padL, baseY)
      ctx.lineTo(padL + plotW, baseY)
      ctx.stroke()

      // ---- 偏差波浪线（紫色虚线）----
      ctx.strokeStyle = 'rgba(142, 36, 170, 0.85)'
      ctx.lineWidth = 1.5
      ctx.setLineDash([5, 4])
      ctx.beginPath()
      ctx.moveTo(xs[0], baseY - dFrac(pts[0].delta) * plotH)
      for (let i = 1; i < xs.length; i++) {
        ctx.lineTo(xs[i], baseY - dFrac(pts[i].delta) * plotH)
      }
      ctx.stroke()
      ctx.setLineDash([])

      // ---- 右侧刻度（0 / 半程 / 满程，秒或分自动）----
      ctx.fillStyle = '#8E24AA'
      ctx.textAlign = 'left'
      ctx.font = '10px sans-serif'
      ctx.textBaseline = 'middle'
      ctx.fillText('0', padL + plotW + 4, baseY)
      ctx.fillText(fmtDelta(dTopS / 2), padL + plotW + 4, padT + plotH / 2)
      ctx.fillText(fmtDelta(dTopS), padL + plotW + 4, padT)

      // ---- X 轴时间标签（首、尾）----
      ctx.fillStyle = '#999999'
      ctx.textBaseline = 'top'
      const labelY = baseY + 6
      ctx.textAlign = 'left'
      ctx.fillText(pts[0].timeStr, padL, labelY)
      if (pts.length > 1) {
        ctx.textAlign = 'right'
        ctx.fillText(pts[pts.length - 1].timeStr, padL + plotW, labelY)
      }

      // ---- 触摸指示（竖线 + 紫色高亮点） ----
      const dHover = this.data.hoverIndex
      if (dHover >= 0 && dHover < xs.length) {
        ctx.strokeStyle = 'rgba(25, 137, 250, 0.6)'
        ctx.lineWidth = 1
        ctx.setLineDash([3, 3])
        ctx.beginPath()
        ctx.moveTo(xs[dHover], padT)
        ctx.lineTo(xs[dHover], baseY)
        ctx.stroke()
        ctx.setLineDash([])

        ctx.beginPath()
        ctx.arc(xs[dHover], baseY - dFrac(pts[dHover].delta) * plotH, 4, 0, Math.PI * 2)
        ctx.fillStyle = '#8E24AA'
        ctx.fill()
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 1.5
        ctx.stroke()
      }
    })
  },

  // ============ 偏差图触摸查看某点（与主图联动高亮） ============
  onDeltaTouch(e) {
    const pts = this.data.points
    if (!pts || !pts.length || !this._dxs) return
    const x = (e.touches && e.touches[0]) ? e.touches[0].x : 0
    let best = 0
    let bestD = Infinity
    for (let i = 0; i < this._dxs.length; i++) {
      const d = Math.abs(this._dxs[i] - x)
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
    if (this.data.hoverIndex === best) return
    this._setHover(best)
  },

  onDeltaTouchEnd() {
    if (this.data.hoverIndex < 0) return
    this._setHover(-1)
  },

  // 统一设置触摸选中点：更新提示文字并重绘两张图（竖线联动）
  _setHover(idx) {
    const pts = this.data.points
    let hoverText = ''
    if (idx >= 0 && idx < pts.length) {
      const p = pts[idx]
      // 偏差提示：小于1分钟显示秒，否则显示分
      const dSec = (p.delta || 0) / 1000
      const deltaText = dSec < 60
        ? (Math.round(dSec * 10) / 10) + '秒'
        : (Math.round(dSec / 60 * 10) / 10) + '分'
      hoverText = p.timeStr + '  ' + p.pct + '%  偏差' + deltaText
    }
    this.setData({ hoverIndex: idx, hoverText: hoverText }, () => {
      this._drawChart()
      this._drawDeltaChart()
    })
  },

  // ============ 触摸查看某点（主图） ============
  onChartTouch(e) {
    const pts = this.data.points
    if (!pts || !pts.length || !this._xs) return
    const x = (e.touches && e.touches[0]) ? e.touches[0].x : 0
    let best = 0
    let bestD = Infinity
    for (let i = 0; i < this._xs.length; i++) {
      const d = Math.abs(this._xs[i] - x)
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
    if (this.data.hoverIndex === best) return
    this._setHover(best)
  },

  onChartTouchEnd() {
    if (this.data.hoverIndex < 0) return
    this._setHover(-1)
  }
})
