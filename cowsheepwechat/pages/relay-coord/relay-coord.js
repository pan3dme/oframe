// pages/relay-coord/relay-coord.js — 中继坐标估算：由数据分析算出中继大致范围与中心点
// 与 range-map 共用缓存/蓝牙/移位口径与 hd-map 卫星瓦片底层，视觉一致（范围圈 + 中心点）。
const analysisCache = require('../../utils/analysis-cache.js')
const positionConverge = require('../../utils/position-converge.js')
const relayLocate = require('../../utils/relay-locate.js')
const rangeBle = require('../../utils/range-ble.js')
const store = require('../../utils/range-store.js')
const farm = require('../../utils/farm-scope.js')
const relayRecords = require('../../utils/relay-records.js')
const dataCache = require('../../config/data-cache.js')
const hdMap = require('../../utils/hd-map.js')
const { calcDistance } = require('../../utils/coord-transform.js')

const DAY_OPTIONS = [7, 2, 1]

function fmtWall(t) {
  if (!t) return ''
  const d = new Date(t)
  const p = n => String(n).padStart(2, '0')
  return d.getUTCFullYear() + '/' + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
}

Page({
  data: {
    relayId: '',
    relayLabel: '',
    centerLat: 26.529950,
    centerLng: 109.390224,
    scale: 14,
    circles: [],
    markers: [],
    loading: true,
    error: '',
    info: null,          // { coordText, radiusText, count, deviceCount, latestText, rssiText, cacheInfo }
    panelExpanded: false, // 默认收起，只显示简要信息
    isSatellite: true
  },

  onLoad(options) {
    hdMap.install(this, 'relayCoordMap')
    this._relayId = options && options.relayId ? decodeURIComponent(options.relayId) : ''
    this._iconGreen = '/images/range-dot-green.png'
    this._iconGray = '/images/range-dot-gray.png'
    this._enter()
  },

  _enter() {
    const ctx = farm.context()
    this._farm = ctx ? ctx.key : ''
    this._seq = (this._seq || 0) + 1
    const label = this._relayId
    this.setData({
      relayId: this._relayId,
      relayLabel: label,
      loading: true,
      error: ctx ? '' : '无法确认当前农场账号，请重新登录。',
      circles: [], markers: [], info: null
    })
    if (!ctx) { this.setData({ loading: false }); return }
    const cached = dataCache.getFarmDeviceCache()
    this._relaySet = Object.create(null)
    for (const r of (cached && cached.recordList) || []) {
      if (r.ProductKey && r.ProductKey !== '-') this._relaySet[r.deviceId] = true
    }
    this._start = store.startTime()
    this._ble = rangeBle.snapshot(this._now(), 7, this._start, this._relaySet)
    this._tryLoadCache(0, this._seq)
  },

  _active(seq) {
    return !this._unloaded && seq === this._seq && this._farm && this._farm === farm.owner()
  },

  _now() {
    const a = (typeof getApp === 'function') ? getApp() : null
    return (a && typeof a.formatTime === 'function') ? a.formatTime() : fmtWall(Date.now())
  },

  // 自动选缓存：7 天 → 2 天 → 1 天，取第一份有效缓存
  _tryLoadCache(i, seq) {
    if (!this._active(seq)) return
    if (i >= DAY_OPTIONS.length) {
      if (this._ble && this._ble.rows.length) return this._build({ rows: [] }, 0)
      this.setData({ loading: false, error: '暂无数据分析缓存，请先在「数据分析」页下载日志。' })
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
    const ble = this._ble || { rows: [] }
    const rows = (payload.rows || []).concat(ble.rows)
    const res = relayLocate.locate(rows, this._relayId, {
      days: days, relaySet: this._relaySet
    })
    if (!res.ok) {
      this.setData({ loading: false, error: res.reason || '无法估算中继坐标', circles: [], markers: [] })
      return
    }
    const pos = { latitude: res.gcjLat, longitude: res.gcjLng }
    const circles = [{
      latitude: pos.latitude, longitude: pos.longitude,
      radius: res.radius, fillColor: '#E57E1233', strokeColor: '#E57E12', strokeWidth: 3
    }]
    const callout = '分析中心 · 大致范围 ' + res.radius + ' 米\n' +
      '由 ' + res.deviceCount + ' 台设备 ' + res.count + ' 条定位推算\n' + res.latestText
    const markers = [{
      id: 1, latitude: pos.latitude, longitude: pos.longitude,
      width: 24, height: 24, iconPath: this._iconGreen,
      anchor: { x: 0.5, y: 0.5 },
      callout: { content: callout, color: '#333', fontSize: 12, bgColor: '#ffffff',
        borderRadius: 6, padding: 6, display: 'ALWAYS' }
    }]
    // 提取用户手动上报坐标，与分析坐标互相核对；有上报点时地图同时标出（灰点）
    const reported = relayLocate.reportedCoord(rows, this._relayId)
    const check = relayLocate.crossCheck(res, reported)
    let centerLat = pos.latitude
    let centerLng = pos.longitude
    if (reported) {
      markers.push({
        id: 2, latitude: reported.gcjLat, longitude: reported.gcjLng,
        width: 24, height: 24, iconPath: this._iconGray,
        anchor: { x: 0.5, y: 0.5 },
        callout: { content: '手动上报坐标\n' + reported.coordText + '\n' + reported.timeText,
          color: '#333', fontSize: 12, bgColor: '#ffffff',
          borderRadius: 6, padding: 6, display: 'ALWAYS' }
      })
      // 视野中心取两点中点，确保上报点与分析范围都在画面内
      centerLat = (pos.latitude + reported.gcjLat) / 2
      centerLng = (pos.longitude + reported.gcjLng) / 2
    }
    const gap = reported ? calcDistance(pos.latitude, pos.longitude, reported.gcjLat, reported.gcjLng) : 0
    const scale = Math.max(
      res.radius > 1000 ? 12 : res.radius > 400 ? 13 : res.radius > 100 ? 15 : 16,
      gap > 1500 ? 12 : gap > 600 ? 13 : gap > 150 ? 14 : 0
    )
    const visualOffset = 110 / Math.pow(2, scale)
    const cacheInfo = (days ? '近 ' + days + ' 天缓存 ' + (payload.rows || []).length + ' 条' : '仅蓝牙缓存') +
      ' + 蓝牙 ' + ble.rows.length + ' 条'
    const info = {
      coordText: res.coordText,
      radiusText: res.radius + ' 米',
      count: res.count,
      deviceCount: res.deviceCount,
      latestText: res.latestText,
      rssiText: res.rssiMedian == null ? '—' : res.rssiMedian + ' dBm',
      cacheInfo: cacheInfo,
      reportedCoord: reported ? reported.coordText : '',
      reportedTime: reported ? reported.timeText : '',
      checkStatus: check.status,
      checkBrief: check.brief || '',
      checkText: check.text,
      checkAdvice: check.advice || ''
    }
    this.setData({
      loading: false, error: '', info: info, circles: circles, markers: markers,
      centerLat: centerLat - visualOffset, centerLng: centerLng, scale: scale
    }, () => {
      if (!this._unloaded) this._refreshOverlays(centerLat, centerLng, scale)
    })
  },

  onRegionChange(e) {
    if (e && e.type === 'end' && this._hdRefreshRegion) this._hdRefreshRegion(this.data.scale)
  },

  onTogglePanel() {
    this.setData({ panelExpanded: !this.data.panelExpanded })
  },

  // 手动校正：保留原手动设置入口，供估算不准时修正
  onManualSet() {
    const that = this
    const id = this._relayId
    wx.showModal({
      title: '手动设置中继坐标',
      content: '估算坐标仅供参考，是否打开地图手动选取更准确的中继坐标？',
      success(res) {
        if (!res.confirm) return
        const gps = that.data.info ? that.data.info.coordText : ''
        const url = '/pages/places/picker/picker' + (gps ? '?lat=' + gps.split(',')[0].trim() + '&lng=' + gps.split(',')[1].trim() : '')
        getApp().globalData._onPlacePicked = (picked) => {
          wx.showModal({
            title: '设置中继坐标',
            content: '已选取坐标 ' + picked + '，提交到服务器？',
            success(r) {
              if (r.confirm) that._submitGps(id, picked)
            }
          })
        }
        wx.navigateTo({ url: url })
      }
    })
  },

  _submitGps(deviceId, gps) {
    if (!deviceId || !gps) return
    const app = getApp()
    wx.showLoading({ title: '提交中...' })
    wx.request({
      url: app.globalData.api_device_Url,
      method: 'POST',
      timeout: 15000,
      data: {
        time: app.formatTime(),
        action: 'insertlog',
        info: {
          deviceId: deviceId,
          lorastr: '1|' + deviceId + '|' + gps + '|88|',
          upDateDevice: 'wechat',
          time: app.formatTime(),
          rssi: '0', snr: '0',
          wechatid: app.getWechatId()
        }
      },
      success: (res) => {
        wx.hideLoading()
        if (!relayRecords.writeOK(res, '坐标已设置')) return
        this._enter()
      },
      fail: () => {
        wx.hideLoading()
        wx.showToast({ title: '提交失败', icon: 'error', duration: 2000 })
      }
    })
  },

  onUnload() {
    this._unloaded = true
    if (this._clearAllOverlays) this._clearAllOverlays()
  }
})
