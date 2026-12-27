// 中继 WiFi 配网共用逻辑：获取当前手机连接的 WiFi 名、构造配网命令、生成反馈文案。
// 全局自动同步配置和按中继缓存的专属配置只保存在当前小程序本地（wx storage），
// 不写入云端设备表；蓝牙连接中继时优先下发设备专属配置，否则下发全局配置。

const aliyunProvision = require('./aliyun-provision.js')

const STORAGE_GLOBAL = 'relay_wifi_global_v1'
const STORAGE_OVERRIDES = 'relay_wifi_overrides_v1'
const SUFFIX_BAND_RE = /(?:[-_](433|915)|（(433|915)）|\((433|915)\))$/i

// 尝试读取手机当前连接的 WiFi 名称（SSID）。
// 微信小程序需 startWifi + 定位授权，iOS 通常拿不到；拿不到时返回空字符串，
// 由页面提示用户手动填写，不阻断配网流程。
function getCurrentWifiSsid(callback) {
  const done = (ssid) => callback(ssid || '')
  try {
    if (typeof wx.startWifi !== 'function' || typeof wx.getConnectedWifi !== 'function') {
      done('')
      return
    }
    wx.startWifi({
      success: () => {
        wx.getConnectedWifi({
          success: (res) => {
            const w = res && res.wifi
            done(w && w.SSID ? w.SSID : '')
          },
          fail: () => done('')
        })
      },
      fail: () => done('')
    })
  } catch (e) {
    done('')
  }
}

function utf8ByteLength(text) {
  const s = String(text || '')
  let bytes = 0
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function validateWifiCredentials(ssid, pass) {
  const name = String(ssid || '').trim()
  const password = String(pass || '')
  if (!name) return { ok: false, msg: '请填写 WiFi 名称' }
  if (utf8ByteLength(name) > 32) return { ok: false, msg: 'WiFi 名称不能超过 32 字节' }
  if (password.length > 0 && password.length < 8) {
    return { ok: false, msg: 'WiFi 密码至少 8 位（开放网络可留空）' }
  }
  if (utf8ByteLength(password) > 63) return { ok: false, msg: 'WiFi 密码不能超过 63 字节' }
  return { ok: true, ssid: name, pass: password }
}

function normalizeGlobalConfig(raw) {
  const src = (raw && typeof raw === 'object') ? raw : {}
  return {
    ssid: String(src.ssid || '').trim(),
    pass: String(src.pass || ''),
    enabled: src.enabled === true || src.enabled === 'true' || src.enabled === 1 || src.enabled === '1',
    updatedAt: Number(src.updatedAt) || 0
  }
}

function loadGlobalConfig() {
  try {
    return normalizeGlobalConfig(wx.getStorageSync(STORAGE_GLOBAL))
  } catch (e) {
    return normalizeGlobalConfig(null)
  }
}

function saveGlobalConfig(ssid, pass, enabled) {
  const v = validateWifiCredentials(ssid, pass)
  if (!v.ok) return null
  const cfg = {
    ssid: v.ssid,
    pass: v.pass,
    enabled: enabled === true || enabled === 'true' || enabled === 1 || enabled === '1',
    updatedAt: Date.now()
  }
  try {
    wx.setStorageSync(STORAGE_GLOBAL, cfg)
  } catch (e) {
    return null
  }
  return cfg
}

function clearGlobalConfig() {
  try {
    if (typeof wx.removeStorageSync === 'function') wx.removeStorageSync(STORAGE_GLOBAL)
    else wx.setStorageSync(STORAGE_GLOBAL, normalizeGlobalConfig(null))
    return true
  } catch (e) {
    return false
  }
}

function relayStorageKey(name) {
  const raw = String(name || '').trim()
  if (!raw || raw === '已连接设备') return ''
  const m = raw.match(SUFFIX_BAND_RE)
  if (!m) return raw
  const band = String(m[1] || m[2] || m[3] || '').toUpperCase()
  return aliyunProvision.bareName(raw) + '|' + band
}

function getOverrides() {
  try {
    const raw = wx.getStorageSync(STORAGE_OVERRIDES)
    return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
  } catch (e) {
    return {}
  }
}

function getDeviceOverride(connectedName) {
  const key = relayStorageKey(connectedName)
  if (!key) return null
  const item = getOverrides()[key]
  if (!item || typeof item !== 'object') return null
  const ssid = String(item.ssid || '').trim()
  if (!ssid) return null
  return { ssid: ssid, pass: String(item.pass || ''), updatedAt: Number(item.updatedAt) || 0 }
}

function saveDeviceOverride(connectedName, ssid, pass) {
  const key = relayStorageKey(connectedName)
  if (!key) return null
  const v = validateWifiCredentials(ssid, pass)
  if (!v.ok) return null
  const all = getOverrides()
  all[key] = { ssid: v.ssid, pass: v.pass, updatedAt: Date.now() }
  try {
    wx.setStorageSync(STORAGE_OVERRIDES, all)
  } catch (e) {
    return null
  }
  return all[key]
}

function getDeviceOverrideCount() {
  const all = getOverrides()
  let count = 0
  Object.keys(all).forEach((key) => {
    const item = all[key]
    if (item && typeof item === 'object' && String(item.ssid || '').trim()) count++
  })
  return count
}

function clearDeviceOverrides() {
  try {
    if (typeof wx.removeStorageSync === 'function') wx.removeStorageSync(STORAGE_OVERRIDES)
    else wx.setStorageSync(STORAGE_OVERRIDES, {})
    return true
  } catch (e) {
    return false
  }
}

function resolveConfigForConnected(connectedName) {
  const globalCfg = loadGlobalConfig()
  if (!globalCfg.enabled) return null
  const override = getDeviceOverride(connectedName)
  if (override) {
    return { source: 'device', ssid: override.ssid, pass: override.pass }
  }
  if (!globalCfg.ssid) return null
  return { source: 'global', ssid: globalCfg.ssid, pass: globalCfg.pass }
}

// 构造 ESP32 配网命令：ssid/pass 走原始帧字段（value 仅 32 字节装不下）。
// options.auto=true 用于 BLE 连接后的自动同步，固件据此在配置未变化时静默去重。
function buildWifiCommand(ssid, pass, deviceId, options) {
  const cmd = {
    cmd: 'wifi',
    ssid: String(ssid || ''),
    pass: String(pass || ''),
    deviceId: deviceId || '',
    time: 0
  }
  if (options && options.auto) cmd.auto = 1
  return JSON.stringify(cmd)
}

// 把 [WIFI] 回报转成弹窗标题与内容；返回 null 表示无需弹窗。
function feedbackOf(status) {
  if (!status) return null
  const ssid = status.ssid ? '「' + status.ssid + '」' : ''
  const detail = status.detail || ''
  if (status.state === 'connected') {
    return {
      ok: true,
      title: 'WiFi 连接成功',
      content: '中继已连接 ' + ssid + '\nIP：' + (detail || '已获取')
    }
  }
  if (status.state === 'connecting') {
    return {
      ok: null,
      title: '正在连接 WiFi',
      content: '中继正在连接 ' + ssid + '，请稍候…'
    }
  }
  if (status.state === 'failed') {
    const reason = { 'no-ap': '未找到该 WiFi 网络', 'auth': '密码错误或认证失败', 'timeout': '连接超时' }[detail] || detail || '连接失败'
    return {
      ok: false,
      title: 'WiFi 连接失败',
      content: ssid + reason + '\n请检查 WiFi 名称与密码后重试。'
    }
  }
  if (status.state === 'disconnected') {
    return {
      ok: false,
      title: 'WiFi 已断开',
      content: ssid + '已断开，中继会尝试自动重连。'
    }
  }
  return null
}

module.exports = {
  getCurrentWifiSsid,
  validateWifiCredentials,
  loadGlobalConfig,
  saveGlobalConfig,
  clearGlobalConfig,
  relayStorageKey,
  getDeviceOverride,
  saveDeviceOverride,
  getDeviceOverrideCount,
  clearDeviceOverrides,
  resolveConfigForConnected,
  buildWifiCommand,
  feedbackOf
}

