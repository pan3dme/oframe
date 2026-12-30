// config/data-cache.js — 全局数据缓存模块
// 设备列表和牛羊列表缓存，避免每次页面切换都请求服务器
const farm = require('../utils/farm-scope.js')
const records = require('../utils/relay-records.js')
const timeWindowCodec = require('../utils/time-window-codec.js')

// 修复：不在模块顶层调用 getApp()。
// 该模块由 app.js 在 onLaunch 中 require 加载，但 lib 3.16.1 下即使在 onLaunch 内
// 首次求值模块时 getApp() 仍可能返回 undefined，直接读 app.globalData 会抛
// "Cannot read properties of undefined"。改成惰性取值：首次访问时再调 getApp()。
let _app = null
function _getApp() {
  // 只缓存"真实"的 App 实例；一旦拿到就长期复用
  if (_app) return _app
  const a = getApp()
  if (a && a.globalData) {
    _app = a
    return _app
  }
  // 关键修复：App 尚未注册完成时（lib 3.16.1 下 onLaunch 内 getApp() 可能返回 undefined），
  // 只返回临时兜底对象、绝不缓存，等 App 注册完成后再次调用即可取到真实 globalData。
  // 旧实现把兜底对象永久缓存，导致后续所有请求 URL 取到空串 → "request:fail invalid url"。
  return { globalData: {} }
}
// 惰性 globalData 访问
function gd() {
  return _getApp().globalData
}

// 网络失败标记：供页面区分"真刷新成功"与"断网用本地缓存兜底"。
// 数据源请求 fail 时置位；页面在刷新开始时 resetNetworkFailed()、结束后 wasNetworkFailed() 读取。
let _networkFailed = false
function resetNetworkFailed() { _networkFailed = false }
function markNetworkFailed() { _networkFailed = true }
function wasNetworkFailed() { return _networkFailed }
// 服务器 API 地址（与 app.js globalData 保持一致）：作为最终兜底，
// 即使 getApp() 暂时不可用，也不会把请求发到空 URL（避免 request:fail invalid url）
const _DEFAULT_API_URLS = {
  api_device_Url: 'https://gpsmoveinfo.cn/fc/device',
  api_cowsheep_Url: 'https://gpsmoveinfo.cn/fc/cowsheep',
  api_route_place_Url: 'https://gpsmoveinfo.cn/fc/route_place'
}
// 惰性 API URL 访问
function API_DEVICE_URL()        { return gd().api_device_Url || _DEFAULT_API_URLS.api_device_Url }
function API_COWSHEEP_URL()     { return gd().api_cowsheep_Url || _DEFAULT_API_URLS.api_cowsheep_Url }
function API_ROUTE_PLACE_URL()  { return gd().api_route_place_Url || _DEFAULT_API_URLS.api_route_place_Url }
// 安全读取 wechatid（App 未就绪或没有 getWechatId 时返回空串，绝不抛错）
function _getWechatId() {
  try {
    const a = _getApp()
    return (a && typeof a.getWechatId === 'function') ? a.getWechatId() : ''
  } catch (e) {
    return ''
  }
}

// ==================== 请求去重：避免同时发出多个相同请求 ====================

// 每个农场独立缓存。销毁缓存时也废弃进行中的读取，避免迟到响应重新写入。
const pending = new Map()
let revision = 0
const freshness = {
  deviceCache: 1800000, livestockCache: 1800000, deviceConfigCache: 1800000,
  deviceGpsCache: 60000, deviceSyncCache: 60000, roadCache: 21600000, placeCache: 21600000
}

const _STORAGE_KEYS = {
  deviceCache: 'cache_device_list',
  livestockCache: 'cache_livestock_list',
  recentReports: 'cache_recent_reports',
  deviceSyncCache: 'cache_device_sync',
  deviceConfigCache: 'cache_device_config',
  deviceGpsCache: 'cache_device_gps',
  roadCache: 'cache_road_list',
  placeCache: 'cache_place_list',
  // 每台设备最近一次成功的电量（来自对时/定位/蓝牙），断网或同步表丢失时兜底显示
  deviceLastBattery: 'cache_device_last_battery',
  // 每台设备最近一条 type=8 记录解析出的 发射功率/固件版本
  deviceType8Cache: 'cache_device_type8'
}

// 从本地存储读缓存（任何异常都返回 null，绝不抛错）
function scoped(name, owner = farm.owner()) {
  return owner ? name + '_' + owner : ''
}
function readLocal(key) {
  if (!key) return null
  try { return wx.getStorageSync(key) || null } catch (_) { return null }
}
function removeLocal(key) {
  if (!key) return
  try { wx.removeStorageSync(key) } catch (_) { return false }
  return true
}
function readTable(field, ctx = farm.context()) {
  if (!ctx) return null
  const g = gd()
  if (g[field] && g[field].farm === ctx.key) return g[field]
  const saved = readLocal(scoped(_STORAGE_KEYS[field], ctx.key))
  g[field] = saved && saved.farm === ctx.key ? saved : null
  return g[field]
}
function saveTable(field, value, ctx = farm.context()) {
  if (!farm.same(ctx)) return false
  value.farm = ctx.key
  gd()[field] = value
  try {
    wx.setStorageSync(scoped(_STORAGE_KEYS[field], ctx.key), value)
    return true
  } catch (_) {
    console.warn('[缓存] 本地存储失败，仅保留在内存', field)
    return false
  }
}
function invalidate(field) {
  const owner = farm.owner()
  if (!owner) return false
  const key = scoped(_STORAGE_KEYS[field], owner)
  pending.delete(key)
  gd()[field] = null
  return removeLocal(key)
}
// 详情页只保留最后一轮上报的各中继副本，和下载日志分开，避免 7 天旧缓存掩盖刚读到的对时。
function rememberReports(deviceId, rows) {
  const ctx = farm.context()
  if (!farm.accepts(ctx,deviceId) || !Array.isArray(rows)) return
  const latest = rows.filter(r => r.deviceId === deviceId && r.upDateDevice !== 'wechat' &&
    /^[125]$/.test(r.msgType) && r.lorastr.split('|')[1] === deviceId && _parseTimeToTs(r.rawTime))
  const value = readTable('recentReports',ctx) || {byDevice:{}}
  const before = value.byDevice[deviceId]
  if (!rows.length) {
    if (!before) return
    delete value.byDevice[deviceId]
  } else {
    if (!latest.length) return
    const max = Math.max(...latest.map(r => _parseTimeToTs(r.rawTime)))
    if (before && before.ts > max) return
    const entries = latest.filter(r=>max-_parseTimeToTs(r.rawTime)<=10000 && r.lorastr.length <= 512).slice(0,10).map(r=>({
      deviceId,time:r.rawTime,lorastr:r.lorastr,upDateDevice:r.upDateDevice,rssi:r.rssi,snr:r.snr
    }))
    if (!entries.length) return
    if (before && JSON.stringify(before.rows) === JSON.stringify(entries)) return
    value.byDevice[deviceId] = {ts:max,rows:entries}
  }
  saveTable('recentReports',value,ctx)
}
function recentReports() {
  const cache = readTable('recentReports')
  const result = []
  if (cache) Object.keys(cache.byDevice).forEach(id=>result.push(...cache.byDevice[id].rows))
  return result
}
function cacheRevision() { return farm.owner() + '/' + revision }
function isStale(field) {
  const entry = readTable(field)
  const age = entry && Date.now() - entry.cacheTime
  return !entry || !(age >= 0 && age < freshness[field])
}

// 成功的空表和请求失败分别处理。失败时不改写离线副本，回调的第二个参数指示是否读到了可信结果。
function readList(field, action, parse, callback, force, url, empty) {
  const ctx = farm.context()
  const deliver = (data, ok) => { if (callback) callback(data || empty || null, ok) }
  if (!ctx) return deliver(null, false)
  const key = scoped(_STORAGE_KEYS[field], ctx.key)
  const cached = readTable(field, ctx)
  if (!force && cached && !isStale(field)) return deliver(cached, true)
  if (pending.has(key)) {
    pending.get(key).push(deliver)
    return
  }
  const queue = [deliver]
  pending.set(key, queue)
  const finish = res => {
    if (pending.get(key) !== queue) return
    pending.delete(key)
    if (!farm.same(ctx)) return
    const old = readTable(field, ctx)
    let value = null
    if (records.validList(res) && !(res.data && (res.data.success === false || res.data.error))) {
      try {
        const rows = Array.isArray(res.data) ? res.data : res.data.data
        if (rows.some(r => !r || typeof r !== 'object' || Array.isArray(r) || !Object.keys(r).length)) throw Error('invalid rows')
        const parsed = parse(rows, ctx, old)
        if (parsed) value = Object.assign({}, parsed, {cacheTime:Date.now()})
      } catch (_) { console.warn('[缓存] 忽略异常返回', action) }
    }
    if (value) saveTable(field, value, ctx)
    else markNetworkFailed()
    const rev = revision
    for (const cb of queue) {
      if (revision !== rev || !farm.same(ctx)) break
      try { cb(value || old, !!value) }
      catch (error) { console.error('[缓存] 页面回调异常',action,error) }
    }
  }
  const info = {wechatid:ctx.wid}
  if (field === 'deviceCache' || field === 'deviceSyncCache') info.limit = 99
  wx.request({url:url || API_DEVICE_URL(), method:'POST', data:{action, info},
    timeout:field === 'deviceSyncCache' ? 15000 : 8000, success:finish, fail:() => finish(null)})
}

function getFarmDeviceCache() { return readTable('deviceCache') }
function getDeviceList(callback, forceRefresh) {
  readList('deviceCache', 'getDeviceTaleAll', (rows, ctx) => {
    const recordList = _parseDeviceRecords(rows).filter(r => r.deviceId && r.deviceId !== '-' && farm.accepts(ctx, r.deviceId))
    if (rows.length && !recordList.length) return null
    const deviceBindMap = {}
    const ids = new Set()
    recordList.forEach(r => {
      ids.add(r.deviceId)
      if (r.link_cowsheep_id) deviceBindMap[r.deviceId] = r.link_cowsheep_id
    })
    return {recordList, deviceIdOptions:['未连接'].concat(Array.from(ids).sort()), deviceBindMap}
  }, callback, forceRefresh)
}
function endSession() {
  pending.clear()
  lookups.clear()
  revision++
  Object.keys(_STORAGE_KEYS).forEach(field => { gd()[field] = null })
}
function invalidateDeviceList() {
  // 修改设备信息后只让设备表过期，断网仍保留旧副本。
  const value = getFarmDeviceCache()
  pending.delete(scoped(_STORAGE_KEYS.deviceCache))
  if (value) saveTable('deviceCache', Object.assign({}, value, {cacheTime:0}))
  revision++
}

function refreshDeviceList(callback) {
  getDeviceList(callback, true)
}

// 解析设备记录（与 detail.js 的 parseRecordList 一致）
function _parseDeviceRecords(data) {
  let rawList = []
  if (data && data.data && Array.isArray(data.data)) {
    rawList = data.data
  } else if (Array.isArray(data)) {
    rawList = data
  }
  const records = rawList.map(record => {
    const attr = {}
    if (record.attributes) {
      record.attributes.forEach(item => {
        attr[item.columnName] = item.columnValue
      })
    }
    if (record.primaryKey) {
      record.primaryKey.forEach(item => {
        attr[item.name] = item.value
      })
    }
    const deviceId = attr.deviceId || attr.deviceid || record.deviceId || record.deviceid || '-'
    const deviceid = attr.deviceid || record.deviceid || ''
    const rename = attr.rename || record.rename || ''
    const lorastr = attr.lorastr || record.lorastr || '-'
    const link_cowsheep_id = attr.link_cowsheep_id || record.link_cowsheep_id || ''
    const picurl = attr.picurl || record.picurl || ''
    const ProductKey = attr.ProductKey || record.ProductKey || ''
    const DeviceName = attr.DeviceName || record.DeviceName || ''
    const DeviceSecret = attr.DeviceSecret || record.DeviceSecret || ''
    const visible = attr.visible === true || attr.visible === 'true' || attr.visible === 1 || attr.visible === '1'
    const rawTime = String(attr.time || record.time || '-')
    const [date, time_part] = rawTime.includes(' ') ? rawTime.split(' ') : [rawTime, '']
    return { deviceId, deviceid, rename, lorastr, link_cowsheep_id, picurl, ProductKey, DeviceName, DeviceSecret, visible, date: date || '-', time_part: time_part || '', rawTime }
  })
  records.sort((a, b) => {
    const ta = new Date(a.rawTime).getTime()
    const tb = new Date(b.rawTime).getTime()
    if (isNaN(ta) && isNaN(tb)) return 0
    if (isNaN(ta)) return 1
    if (isNaN(tb)) return -1
    return tb - ta
  })
  return records
}

// ==================== 牛羊列表缓存 ====================

/**
 * 获取牛羊列表数据
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { livestockList, livestockNames }
 * @param {boolean} forceRefresh - 是否强制刷新
 */
function getLivestockList(callback, forceRefresh) {
  readList('livestockCache', 'getLivestockList', rows => {
    const list = []
    rows.forEach(item => {
      let name = ''
      let cowsheepId = ''
      let birthday = ''
      let gender = false
      if (item.primaryKey && Array.isArray(item.primaryKey)) {
        item.primaryKey.forEach(pk => {
          if (pk.name === 'cowsheep_id') cowsheepId = String(pk.value)
        })
      }
      let avatar = ''
      if (item.attributes) {
        item.attributes.forEach(attr => {
          if (attr.columnName === 'rename') name = attr.columnValue
          if (attr.columnName === 'birthday') birthday = attr.columnValue
          if (attr.columnName === 'gender') gender = attr.columnValue === true || attr.columnValue === 'true'
          if (attr.columnName === 'avatar') avatar = attr.columnValue || ''
        })
      }
      if (name) {
        list.push({ name, cowsheepId, birthday: birthday || '-', gender: gender ? '公' : '母', avatar })
      }
    })
    if (rows.length && !list.length) return null
    return {livestockList:list, livestockNames:list.map(item => item.name)}
  }, callback, forceRefresh, API_COWSHEEP_URL())
}

function refreshLivestockList(callback) {
  getLivestockList(callback, true)
}

// ==================== 设备同步时间缓存 ====================

/**
 * 获取设备同步时间表 device_sync
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { syncMap }
 * @param {boolean} forceRefresh - 是否强制刷新
 */
function getDeviceSyncAll(callback, forceRefresh) {
  readList('deviceSyncCache', 'getDevicesyncAll', (rows, ctx, old) => {
    const syncMap = _parseDeviceSyncRecords(rows)
    for (const id of Object.keys(syncMap)) {
      if (!farm.accepts(ctx,id)) { delete syncMap[id]; continue }
      const prev = old && old.syncMap && old.syncMap[id]
      if (prev && _parseTimeToTs(prev.rawTime) > _parseTimeToTs(syncMap[id].rawTime)) syncMap[id] = prev
    }
    if (rows.length && !Object.keys(syncMap).length) return null
    return {syncMap}
  }, callback, forceRefresh, null, {syncMap:{}})
}

function _parseDeviceSyncRecords(data) {
  let rawList = []
  if (data && data.data && Array.isArray(data.data)) {
    rawList = data.data
  } else if (Array.isArray(data)) {
    rawList = data
  }
  const map = {}
  rawList.forEach(record => {
    const attr = {}
    if (record.attributes) {
      record.attributes.forEach(item => {
        attr[item.columnName] = item.columnValue
      })
    }
    if (record.primaryKey) {
      record.primaryKey.forEach(item => {
        attr[item.name] = item.value
      })
    }
    const deviceId = attr.deviceId || attr.deviceid || record.deviceId || record.deviceid || ''
    const rawTime = String(attr.time || record.time || '-')
    const upDateDevice = attr.upDateDevice || attr.updatedevice || record.upDateDevice || record.updatedevice || ''
    const rssi = attr.rssi != null ? attr.rssi : (record.rssi != null ? record.rssi : '')
    const snr = attr.snr != null ? attr.snr : (record.snr != null ? record.snr : '')
    const lorastr = attr.lorastr || record.lorastr || ''
    const parts = String(lorastr).split(/[｜|]/)
    if (!/^[125]$/.test(parts[0]) || parts[1] !== deviceId || upDateDevice === 'wechat') return
    const battery = parts[3] || ''
    const newTime = _parseTimeToTs(rawTime)
    if (deviceId && newTime) {
      const existing = map[deviceId]
      if (!existing || newTime > _parseTimeToTs(existing.rawTime)) {
        const [date, time_part] = rawTime.includes(' ') ? rawTime.split(' ') : [rawTime, '']
        // lorastr 一并保留：设备记录页断网兜底时需要用原始 LORA 数据渲染这条对时记录
        map[deviceId] = { rawTime, date: date || '-', time_part: time_part || '', battery, lorastr, upDateDevice, rssi, snr }
      }
    }
  })
  return map
}

function refreshDeviceSyncAll(callback) {
  getDeviceSyncAll(callback, true)
}

// ==================== 断网兜底：读取单设备缓存记录（对时表） ====================
// 设备记录页断网时，用这条缓存 + 蓝牙缓存拼出记录列表。
// 内存缓存优先，内存为空时回退本地存储（确认农场后按需读取）

/**
 * 取指定设备的对时表（device_sync）缓存记录
 * @param {string} deviceId
 * @returns {object|null} { rawTime, date, time_part, battery, lorastr, upDateDevice, rssi, snr } 或 null
 */
function getCachedDeviceSyncRecord(deviceId) {
  if (!deviceId) return null
  const cache = readTable('deviceSyncCache')
  const map = (cache && cache.syncMap) || {}
  return map[deviceId] || null
}

// ==================== 设备配置缓存 ====================

/**
 * 获取设备配置表 device_config（上报周期/开机时间/GPS工作时间等）
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { configMap }
 * @param {boolean} forceRefresh - 是否强制刷新
 */
function getDeviceConfigAll(callback, forceRefresh) {
  readList('deviceConfigCache', 'getDeviceConfigAll', (rows, ctx, old) => {
    const configMap = _parseDeviceConfigRecords(rows)
    for (const id of Object.keys(configMap)) {
      if (!farm.accepts(ctx,id)) { delete configMap[id]; continue }
      const prev = old && old.configMap && old.configMap[id]
      const curr = configMap[id]
      if (prev && prev._cfgFormat && (!curr._cfgFormat || prev._ts > curr._ts)) configMap[id] = prev
      else if (!curr._cfgFormat) delete configMap[id]
    }
    if (rows.length && !Object.keys(configMap).length) return null
    return {configMap}
  }, (data,ok) => {
    if (callback) callback(Object.assign({}, data, {configMap:_mergeBleLatestConfigs(data && data.configMap)}), ok)
  }, forceRefresh)
}

// 解析设备配置 lorastr 第3段(按|分)再按,分：上报周期,开机时间,GPS工作时间[,主周期]
// 返回 { reportInterval, mainPeriodMin, isDormant, powerOnTime, powerWin, gpsWin }
//   reportInterval - 上报周期(分钟)，未配置或解析失败默认 30
//   mainPeriodMin  - 主周期(分钟，参数 1-10 → 10-100分钟)，未配置=0
//   isDormant      - 当前时间是否在开机时间窗口之外（用于设备列表的颜色判断）
//   powerOnTime    - 开机时间窗口的格式化字符串（如 "08:00 ~ 18:00"），未配置='-'
//   powerWin       - 开机时间窗口 { start, end }（小时 0-23），未配置=null
//   gpsWin         - GPS工作时间窗口 { start, end }（小时 0-23），未配置=null
function _parseDeviceConfigFull(configLorastr) {
  // reportInterval 默认 30 分钟，兼容未配置或解析失败时的旧 fallback 行为（设备列表页用此推算下次预计时间）
  const result = { reportInterval: 30, mainPeriodMin: 0, isDormant: false, powerOnTime: '-', powerWin: null, gpsWin: null }
  if (!configLorastr) return result

  const parts = configLorastr.split('|')
  if (parts.length < 3 || !parts[2]) return result

  const configParts = parts[2].split(',')
  if (configParts.length < 1) return result

  // 上报周期（分钟），第3段第1项（工作时段内GPS按此周期上报）
  const intervalNum = parseInt(configParts[0].trim(), 10)
  if (intervalNum > 0) result.reportInterval = intervalNum

  // 主周期（分钟），第3段第4项：参数 1-10 = 10-100分钟（不在工作时段时使用）
  if (configParts.length >= 4) {
    const mainNum = parseInt(configParts[3].trim(), 10)
    if (!isNaN(mainNum) && mainNum >= 1 && mainNum <= 10) result.mainPeriodMin = mainNum * 10
  }

  if (configParts.length < 2 || !configParts[1]) return result

  const powerRaw = configParts[1].trim()
  result.powerOnTime = timeWindowCodec.formatTimeRange(powerRaw)

  // 开机时间窗口：区间内=活跃，区间外=休眠
  const win = timeWindowCodec.parseTimeWindow(powerRaw)
  if (!win) return result
  result.powerWin = { start: win.start, end: win.end }

  // GPS工作时间窗口：仅作信息展示，不参与倒计时/工作期判断
  if (configParts.length >= 3 && configParts[2]) {
    const gpsWin = timeWindowCodec.parseTimeWindow(configParts[2].trim())
    if (gpsWin) result.gpsWin = { start: gpsWin.start, end: gpsWin.end }
  }

  const now = new Date()
  const currentMinutes = now.getHours() * 60 + now.getMinutes()
  const startMinutes = win.start * 60
  // end=23 代表 23:59
  const endMinutes = win.end === 23 ? 23 * 60 + 59 : win.end * 60
  result.isDormant = currentMinutes < startMinutes || currentMinutes >= endMinutes
  return result
}

// 构造统一配置项（网络 device_config 与蓝牙 6 号配置共用同一结构）
function _buildDeviceConfigEntry(lorastr, ts, fromBle) {
  const cfgLorastr = lorastr || ''
  const parts = String(cfgLorastr).split(/[｜|]/)
  const cfgFormat = parts.length >= 3 && String(parts[2] || '').indexOf(',') >= 0
  const parsed = _parseDeviceConfigFull(cfgLorastr)
  return Object.assign({
    lorastr: cfgLorastr,
    _cfgFormat: cfgFormat,
    _ts: ts || 0,
    _fromBle: !!fromBle
  }, parsed)
}

// 取蓝牙 [LORA RX] 缓存里每台设备最新的 6 号配置（惰性 require 避免循环依赖）
function _getBleLatestConfigMap() {
  try {
    const bleManager = require('../utils/ble-manager.js')
    if (bleManager && typeof bleManager.getLoraRxLatestConfigByDevice === 'function') {
      return bleManager.getLoraRxLatestConfigByDevice() || {}
    }
  } catch (e) { /* ignore */ }
  return {}
}

// 网络配置 vs 蓝牙 6 号配置：时间更新的胜出；蓝牙必须是真配置格式（第3段含逗号）
function _pickLatestDeviceConfig(netCfg, bleCfg) {
  if (!bleCfg || !bleCfg.lorastr) return netCfg || null
  const bleEntry = _buildDeviceConfigEntry(bleCfg.lorastr, bleCfg.ts, true)
  if (!bleEntry._cfgFormat) return netCfg || null
  const netTs = (netCfg && netCfg._ts) ? netCfg._ts : 0
  if (bleEntry._ts && (!netCfg || bleEntry._ts > netTs)) return bleEntry
  return netCfg || null
}

// 把蓝牙最新 6 号配置合并进 configMap（按时间取最新）
function _mergeBleLatestConfigs(configMap) {
  const base = (configMap && typeof configMap === 'object') ? configMap : {}
  const out = Object.assign({}, base)
  const bleMap = _getBleLatestConfigMap()
  Object.keys(bleMap).forEach(deviceId => {
    const eff = _pickLatestDeviceConfig(base[deviceId] || null, bleMap[deviceId])
    if (eff) out[deviceId] = eff
  })
  return out
}

// 单台设备最终生效配置：传入网络配置时也与蓝牙 6 号配置比较，时间新的胜出
function getEffectiveDeviceConfig(deviceId, netConfig) {
  if (!deviceId) return netConfig || null
  let net = netConfig || null
  if (!net) {
    const cache = readTable('deviceConfigCache')
    net = (cache && cache.configMap && cache.configMap[deviceId]) ? cache.configMap[deviceId] : null
  }
  const bleMap = _getBleLatestConfigMap()
  return _pickLatestDeviceConfig(net, bleMap[deviceId] || null)
}

// 解析设备配置记录，返回 deviceId → { lorastr, reportInterval, mainPeriodMin, isDormant, powerOnTime, powerWin, gpsWin }
// 该结构既供 device.js 设备列表使用，也供 dtu-cmd / relay-dtu-cmd 弹框预填使用
// 同一 deviceId 有多条记录时不再"后写覆盖"（返回顺序不稳定会导致 gps value 来回跳），
// 而是固定选择：① 第3段含逗号的真配置格式优先 ② 时间最新的优先
function _parseDeviceConfigRecords(data) {
  let rawList = []
  if (data && data.data && Array.isArray(data.data)) {
    rawList = data.data
  } else if (Array.isArray(data)) {
    rawList = data
  }
  const map = {}
  rawList.forEach(record => {
    const attr = {}
    if (record.attributes) {
      record.attributes.forEach(item => { attr[item.columnName] = item.columnValue })
    }
    if (record.primaryKey) {
      record.primaryKey.forEach(item => { attr[item.name] = item.value })
    }
    if (record.lorastr) attr.lorastr = record.lorastr
    const deviceId = attr.deviceId || attr.deviceid || record.deviceId || record.deviceid || ''
    if (!deviceId) return
    const configLorastr = attr.lorastr || record.lorastr || ''
    const frame = String(configLorastr).split(/[｜|]/)
    if (frame[0] !== '6' || frame[1] !== deviceId) return
    const parsed = _parseDeviceConfigFull(configLorastr)
    // 候选记录的两个稳定度指标：
    //   cfgFormat - lorastr 第3段含逗号才算真配置（如 "30,0M,3t,6"），对时/定位记录不算
    //   ts        - 记录时间，越新越可信
    const parts = String(configLorastr).split(/[｜|]/)
    const cfgFormat = parts.length >= 3 && String(parts[2] || '').indexOf(',') >= 0
    const ts = _parseTimeToTs(attr.time || record.time || '')
    const existing = map[deviceId]
    if (!existing) {
      map[deviceId] = Object.assign({ lorastr: configLorastr, _cfgFormat: cfgFormat, _ts: ts }, parsed)
      return
    }
    const better = (cfgFormat && !existing._cfgFormat) ||
      (cfgFormat === existing._cfgFormat && ts > existing._ts)
    if (better) {
      map[deviceId] = Object.assign({ lorastr: configLorastr, _cfgFormat: cfgFormat, _ts: ts }, parsed)
    }
  })
  return map
}

function refreshDeviceConfigAll(callback) {
  getDeviceConfigAll(callback, true)
}

/**
 * 从缓存中取指定设备的配置（网络数据未返回前用于预显示）
 * @param {string} deviceId - 设备ID
 * @returns {object|null} configMap 中的 { lorastr, reportInterval, mainPeriodMin, isDormant, powerOnTime, powerWin, gpsWin }，无缓存时返回 null
 */
function getCachedDeviceConfig(deviceId) {
  const cache = readTable('deviceConfigCache')
  const net = (cache && cache.configMap && deviceId) ? cache.configMap[deviceId] : null
  return getEffectiveDeviceConfig(deviceId, net)
}

/**
 * 将 getDeviceConfigById 返回的单条配置记录合并进 deviceConfigAll 表（deviceConfigCache.configMap）
 * 详情页配置下发后调用，使首页/地图页/设备列表等依赖 getDeviceConfigAll 缓存的页面
 * 能立即读到该设备的最新配置，避免显示过期数据或重复请求整表。
 * 同时持久化到本地，断网重启也不丢。
 * @param {string} deviceId - 设备ID
 * @param {object} record - getDeviceConfigById 返回的单条记录（兼容 attributes/primaryKey/lorastr 三种形态）
 * @returns {boolean} 是否成功写入缓存
 */
function setDeviceConfigById(deviceId, record) {
  if (!deviceId || !record) return false
  // 复用 _parseDeviceConfigRecords 解析逻辑，保证结构与 getDeviceConfigAll 完全一致
  const tmp = _parseDeviceConfigRecords({ data: [record] })
  const parsed = tmp[deviceId]
  if (!parsed || !parsed._cfgFormat) return false
  const ctx = farm.context()
  if (!farm.accepts(ctx,deviceId)) return false
  const cache = readTable('deviceConfigCache') || {configMap:{}}
  const prev = cache.configMap[deviceId]
  if (prev && prev._cfgFormat && (!parsed._cfgFormat || prev._ts > parsed._ts)) return false
  cache.configMap[deviceId] = parsed
  saveTable('deviceConfigCache', cache, ctx)
  return true
}

// ==================== 设备GPS表 device_gps 缓存（地图中心设备标记点） ====================
// 表结构：主键 deviceId（STRING，每台设备一行，最大版本数 1），
//         属性列 lorastr / time / upDateDevice（STRING）
// 坐标信息在 lorastr 中：定位格式 type|deviceId|lat,lng|...（坐标在第 3 段，逗号分隔）

/**
 * 获取设备GPS表 device_gps（ACTION = getDeviceGpsAll）
 * 有效期内不重复请求网络：内存缓存 → 本地持久化缓存（cache_device_gps）→ 才发网络请求
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { gpsList, batteryMap }
 *   gpsList 每项：{ deviceId, lorastr, rawTime, upDateDevice, lat, lng, ts }
 *   batteryMap[deviceId]：{ battery, ts, lorastr }，兼容定位(1)/跟踪(5)帧第4段电量
 * @param {boolean} forceRefresh - 是否强制刷新
 */
function getDeviceGpsAll(callback, forceRefresh) {
  readList('deviceGpsCache', 'getDeviceGpsAll', (rows,ctx,old) => {
    const data = _parseDeviceGpsRecords(rows, ctx)
    if (rows.length && !data.ids.length) return null
    // 空表或已删除的行不复活。仍有设备行时，失败帧或较旧的回传不能抹掉有效点。
    const ids = new Set(data.ids)
    if (old && old.ids) old.ids.forEach(id=>{ if (!ids.has(id)) lookups.delete(scoped(id,ctx.key)) })
    const points = new Map(data.gpsList.map(r => [r.deviceId,r]))
    for (const prev of (old && old.gpsList) || []) {
      if (!ids.has(prev.deviceId)) continue
      const curr = points.get(prev.deviceId)
      if (!curr || prev.ts > curr.ts) points.set(prev.deviceId,prev)
    }
    data.gpsList = Array.from(points.values())
    return data
  }, callback, forceRefresh, null, {gpsList:[],batteryMap:{},ids:[]})
}

function getCachedDeviceGps(deviceId) {
  const cache = readTable('deviceGpsCache')
  return (cache && cache.gpsList || []).find(row => row.deviceId === deviceId) || null
}

function mergeGps(items) {
  const ctx = farm.context()
  if (!ctx) return false
  const cache = readTable('deviceGpsCache',ctx) || {gpsList:[],batteryMap:{},ids:[]}
  const byId = new Map(cache.gpsList.map(r => [r.deviceId,r]))
  let changed = false
  for (const rec of items) {
    const id = rec.deviceId
    if (!id || !farm.accepts(ctx,id)) continue
    const raw = rec.lorastr || ''
    const point = records.coordinates(raw,rec.upDateDevice)
    if (!point || raw.split(/[|｜]/)[1] !== id) continue
    const ts = Number(rec.ts) || _parseTimeToTs(rec.rawTime)
    const prev = byId.get(id)
    if (!ts || !Number.isFinite(ts) || (prev && prev.ts >= ts)) continue
    byId.set(id,Object.assign({},rec,point,{ts}))
    changed = true
  }
  if (changed) {
    cache.gpsList = Array.from(byId.values())
    saveTable('deviceGpsCache',cache,ctx)
  }
  return changed
}
function setCachedDeviceGps(deviceId, rec) {
  if (!rec || !deviceId) return false
  return mergeGps([Object.assign({},rec,{deviceId})])
}

// 仅对 GPS 表仍有记录、但没有有效坐标的已登记定位器，按需补查最近 100 条定位。
// 只读历史，绝不触发 insertlog。失败时保留旧点，下次可以重试。
const lookups = new Map()
function recoverGps(ids, onPoint, onDone) {
  const done = () => { if (onDone) onDone() }
  const ctx = farm.context()
  const rev = cacheRevision()
  const todo = Array.from(new Set(ids))
  function next() {
    if (!farm.same(ctx) || rev !== cacheRevision()) return done()
    const table = readTable('deviceGpsCache')
    if (!table || !table.ids) return done()
    while (todo.length) {
      const id = todo.shift()
      if (!table.ids.includes(id) || !farm.accepts(ctx,id) || getCachedDeviceGps(id)) continue
      const key = scoped(id,ctx.key)
      if (lookups.has(key) && Date.now() - lookups.get(key) < 1800000) continue
      lookups.set(key,Date.now())
      wx.request({
        url:API_DEVICE_URL(), method:'POST', timeout:10000,
        data:{action:'getDeviceLogbyId',info:{deviceId:id,wechatid:ctx.wid,type:1,offset:0,limit:100}},
        success(res) {
          if (!farm.same(ctx) || rev !== cacheRevision()) return
          if (!records.validList(res)) { lookups.delete(key); return }
          const current = readTable('deviceGpsCache')
          if (!current || !current.ids.includes(id)) return
          const best = _parseDeviceGpsRecords(res.data,ctx).gpsList.find(p => p.deviceId === id)
          if (best && mergeGps([Object.assign({},best,{historical:true})]) && onPoint) onPoint(best)
        },
        fail() { lookups.delete(key) },
        complete:next
      })
      return
    }
    done()
  }
  next()
}

function getBatteryHistory() {
  const entry = readTable('deviceLastBattery')
  return entry && entry.values || {}
}
function saveBatteries(changes) {
  const ctx = farm.context()
  if (!ctx) return
  const values = getBatteryHistory()
  let dirty = false
  for (const id of Object.keys(changes)) {
    const item = changes[id]
    if (!farm.accepts(ctx,id) || !item || !item.ts || !/^\d{1,3}$/.test(item.pct) || +item.pct > 100) continue
    if (values[id] && values[id].ts >= item.ts) continue
    values[id] = item
    dirty = true
  }
  if (dirty) saveTable('deviceLastBattery',{values},ctx)
}
function getCachedDeviceLastBattery(id) {
  const item = getBatteryHistory()[id]
  return item ? item.pct : ''
}
function setCachedDeviceLastBattery(id, pct, ts) {
  if (!id || !ts) return false
  saveBatteries({[id]:{pct:String(pct),ts}})
  return true
}

function refreshDeviceGpsAll(callback) {
  getDeviceGpsAll(callback, true)
}

/**
 * 从定位/跟踪帧中解析电量（段4 = 索引3）。
 * 新固件格式示例：
 *   1|v3-6|0.0,0.0|99|0B|240|X|V2.23|14|
 *   5|v3-10|0.0,0.0|69|65.41K|241|W|V2.27|7|
 * 第4段就是电量，空段表示没有电量；取值为 0~1 小数或 0~100 整数。
 */
function _parseGpsBattery(lorastr) {
  if (!lorastr) return ''
  const parts = String(lorastr).split(/[｜|]/).map(s => String(s || '').trim())
  const type = parts[0]
  if (type !== '1' && type !== '5') return ''
  const raw = parts[3]
  if (!raw) return ''
  const n = Number(raw)
  if (!isFinite(n)) return ''
  if (raw.indexOf('.') >= 0) return (n >= 0 && n <= 1) ? raw : ''
  return (n >= 0 && n <= 100) ? raw : ''
}

/**
 * 解析 device_gps 表记录：
 * 坐标从 lorastr 第 3 段提取（type|deviceId|lat,lng|...），
 * 段数不足时兜底整串按 "lat,lng"/"lat|lng" 解析；无有效坐标的记录跳过。
 * 同一 deviceId 多条时保留 time 最新的一条。
 * 电量单独进 batteryMap：即使坐标为 0,0（定位失败）也不会丢。
 */
function _parseDeviceGpsRecords(data, ctx) {
  const ids = new Set()
  let rawList = []
  if (data && data.data && Array.isArray(data.data)) {
    rawList = data.data
  } else if (Array.isArray(data)) {
    rawList = data
  }
  const map = {}
  const batteryMap = {}
  rawList.forEach(record => {
    const attr = {}
    if (record.attributes) {
      record.attributes.forEach(item => { attr[item.columnName] = item.columnValue })
    }
    if (record.primaryKey) {
      record.primaryKey.forEach(item => { attr[item.name] = item.value })
    }
    const deviceId = attr.deviceId || attr.deviceid || record.deviceId || record.deviceid || ''
    if (!deviceId || !farm.accepts(ctx,deviceId)) return
    const lorastr = attr.lorastr || record.lorastr || ''
    const rawTime = attr.time || record.time || ''
    const upDateDevice = attr.upDateDevice || attr.updatedevice || record.upDateDevice || record.updatedevice || ''
    const ts = _parseTimeToTs(rawTime)
    const fields = String(lorastr).split(/[|｜]/)
    if (!/^[15]$/.test(fields[0]) || fields[1] !== deviceId || !ts) return
    ids.add(deviceId)
    const battery = upDateDevice === 'wechat' ? '' : _parseGpsBattery(lorastr)
    if (deviceId && upDateDevice !== 'wechat') {
      const prevBattery = batteryMap[deviceId]
      if (!prevBattery || (ts || 0) > (prevBattery.ts || 0)) {
        batteryMap[deviceId] = { battery, ts, lorastr, rawTime }
      }
    }
    const point = records.coordinates(lorastr,upDateDevice)
    if (!point) return
    const {lat,lng} = point
    const existing = map[deviceId]
    if (!existing || (ts && ts > (existing.ts || 0))) {
      map[deviceId] = { deviceId, lorastr, rawTime, upDateDevice, lat, lng, ts }
    }
  })
  return { gpsList: Object.keys(map).map(k => map[k]), batteryMap, ids:Array.from(ids) }
}

/**
 * 时间字符串 → 毫秒时间戳（兼容 "2026/8/10 23:13:33" / "2026-8-10" / 10位秒级Unix）
 * 解析失败返回 0
 */
function _parseTimeToTs(rawTime) {
  const s = String(rawTime || '').trim()
  if (/^\d{10}$/.test(s)) return Number(s) * 1000
  if (/^\d{13}$/.test(s)) return Number(s)
  const t = new Date(s.replace(/-/g,'/').replace('T',' ')).getTime()
  return Number.isFinite(t) && t > 0 ? t : 0
}

// ==================== 上报GPS(gps)取值：按目标设备工作周期/大周期 ====================
// 设备配置 lorastr 第3段(按|分)再按,分：
//   [0]上报周期(分钟，工作/开机时间内GPS上报间隔) [1]开机时间代号 [2]GPS工作时间代号 [,3]主周期参数(1-10 = 10-100分钟，非工作时间使用)
// 例 "30,0M,3t,6"：工作时间内按 30 分钟，不在工作时间(大周期)按 6*10=60 分钟

/**
 * 解析设备配置 lorastr → { reportIntervalMin, mainPeriodMin, powerWin, gpsWin }
 * powerWin/gpsWin 为 { start, end } 或 null
 */
function parseDeviceConfigLorastr(configLorastr) {
  const res = { reportIntervalMin: 0, mainPeriodMin: 0, powerWin: null, gpsWin: null }
  if (!configLorastr) return res
  const parts = String(configLorastr).split('|')
  if (parts.length < 3 || !parts[2]) return res
  const cfg = parts[2].split(',')
  if (!cfg.length) return res

  const intervalNum = parseInt((cfg[0] || '').trim(), 10)
  if (!isNaN(intervalNum) && intervalNum > 0) res.reportIntervalMin = intervalNum

  if (cfg.length >= 2) {
    const win = timeWindowCodec.parseTimeWindow((cfg[1] || '').trim())
    if (win) res.powerWin = { start: win.start, end: win.end }
  }
  if (cfg.length >= 3) {
    const win = timeWindowCodec.parseTimeWindow((cfg[2] || '').trim())
    if (win) res.gpsWin = { start: win.start, end: win.end }
  }
  if (cfg.length >= 4) {
    const mp = parseInt((cfg[3] || '').trim(), 10)
    if (!isNaN(mp) && mp >= 1 && mp <= 10) res.mainPeriodMin = mp * 10
  }
  return res
}

/**
 * 当前应生效的 GPS 上报间隔（分钟），供 {"cmd":"gps","value":X} 使用
 * 工作周期(在开机时间窗口内) → 上报周期(cfg[0]，如30分钟)
 * 大周期(不在开机时间)     → 主周期(cfg[3]*10，如6*10=60分钟)，未配置主周期时回退上报周期
 * 无配置/无法解析 → 0（保持旧逻辑，不改变设备行为）
 */
function calcGpsValue(configLorastr, now) {
  const cfg = parseDeviceConfigLorastr(configLorastr)
  if (!cfg.reportIntervalMin && !cfg.mainPeriodMin) return 0
  const d = now ? new Date(now) : new Date()
  const currentMinutes = d.getHours() * 60 + d.getMinutes()
  // 开机时间窗口用于区分"工作周期/大周期"（与设备列表页 isDormant 判断一致）
  if (cfg.powerWin) {
    const startMinutes = cfg.powerWin.start * 60
    // end=23 代表 23:59
    const endMinutes = cfg.powerWin.end === 23 ? 23 * 60 + 59 : cfg.powerWin.end * 60
    const inWork = currentMinutes >= startMinutes && currentMinutes < endMinutes
    if (!inWork && cfg.mainPeriodMin > 0) {
      // 大周期（非工作时间）
      return cfg.mainPeriodMin
    }
  }
  // 工作周期（或未配置窗口视为全天工作）
  return cfg.reportIntervalMin || 0
}

/**
 * 取指定设备当前应使用的 gps value（分钟）；无配置返回 0
 * 先读缓存，缓存无该设备时再从网络配置表取
 */
function getGpsValue(deviceId, callback) {
  const cached = getCachedDeviceConfig(deviceId)
  if (cached && cached.lorastr) {
    const v = calcGpsValue(cached.lorastr)
    if (v > 0) {
      console.log('[gps] 设备 ' + deviceId + ' 上报间隔(缓存): ' + v + ' 分钟, 配置=' + cached.lorastr)
      if (callback) callback(v)
      return
    }
  }
  getDeviceConfigAll((data) => {
    const map = (data && data.configMap) || {}
    const cfg = map[deviceId]
    const v = calcGpsValue((cfg && cfg.lorastr) || '')
    console.log('[gps] 设备 ' + deviceId + ' 上报间隔: ' + v + ' 分钟(工作周期/大周期判定), 配置=' + ((cfg && cfg.lorastr) || '无'))
    if (callback) callback(v)
  }, false)
}

/**
 * 生成 gps 指令文本：优先用调用方内存中已解析的配置 lorastr（免网络），
 * 其次查全局配置缓存/网络，取不到配置时 value 保持 0
 * @param {string} deviceId - 目标设备ID
 * @param {string} localLorastr - 页面内存中的设备配置 lorastr（可为空）
 * @param {function} callback - (cmdText)
 */
function resolveGpsCmdText(deviceId, localLorastr, callback) {
  if (!deviceId) {
    if (callback) callback(JSON.stringify({ cmd: 'gps', value: 0 }))
    return
  }
  const localVal = calcGpsValue(localLorastr || '')
  if (localVal > 0) {
    console.log('[gps] 设备 ' + deviceId + ' 上报间隔(内存配置): ' + localVal + ' 分钟')
    if (callback) callback(JSON.stringify({ cmd: 'gps', value: localVal }))
    return
  }
  getGpsValue(deviceId, (v) => {
    if (callback) callback(JSON.stringify({ cmd: 'gps', value: v || 0 }))
  })
}

// ==================== 道路缓存 ====================
// 内存 + 本地双层：网络成功时同时写两份；确认农场后按需恢复内存；
// 网络失败时优先回退到本地（断网场景）。CRUD 后由调用方传 forceRefresh=true 强刷。

/**
 * 获取道路列表数据
 * 内存和本地按农场读取，过期时联网更新，失败保留旧副本
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { roadList }
 * @param {boolean} forceRefresh - 是否强制刷新（绕过永久缓存，直接请求网络）
 */
function getRoadListFromCache(callback, forceRefresh) {
  readList('roadCache','getroutetableall', rows => ({roadList:_parseRoadRecords(rows)}),
    callback, forceRefresh, API_ROUTE_PLACE_URL(), {roadList:[]})
}

function _parseRoadRecords(data) {
  let rawList = []
  if (data && data.data && Array.isArray(data.data)) {
    rawList = data.data
  } else if (Array.isArray(data)) {
    rawList = data
  }
  return rawList.map(record => {
    const attr = {}
    if (record.attributes) {
      record.attributes.forEach(item => {
        attr[item.columnName] = item.columnValue
      })
    }
    if (record.primaryKey) {
      record.primaryKey.forEach(item => {
        attr[item.name] = item.value
      })
    }
    return {
      route_id: attr.route_id || record.route_id || '-',
      roadname: attr.roadname || record.roadname || '',
      roadinfo: attr.roadinfo || record.roadinfo || '',
      level: attr.level || record.level || '1'
    }
  })
}

/**
 * 强制刷新道路数据（CRUD 后调用）
 */
function refreshRoadList(callback) {
  getRoadListFromCache(callback, true)
}

/**
 * 清除道路缓存
 */
function clearRoadCache() { invalidate('roadCache') }

// ==================== 地名缓存 ====================
// 与道路列表一致：内存 + 本地双层永久缓存。

/**
 * 获取地名列表数据
 * 内存和本地按农场读取，过期时联网更新，失败保留旧副本
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { placeList }
 * @param {boolean} forceRefresh - 是否强制刷新（绕过永久缓存，直接请求网络）
 */
function getPlaceListFromCache(callback, forceRefresh) {
  readList('placeCache','getplacetableall', rows => ({placeList:_parsePlaceRecords(rows)}),
    callback, forceRefresh, API_ROUTE_PLACE_URL(), {placeList:[]})
}

function _parsePlaceRecords(data) {
  let rawList = []
  if (data && data.data && Array.isArray(data.data)) {
    rawList = data.data
  } else if (Array.isArray(data)) {
    rawList = data
  }
  return rawList.map(record => {
    const attr = {}
    if (record.attributes) {
      record.attributes.forEach(item => {
        attr[item.columnName] = item.columnValue
      })
    }
    if (record.primaryKey) {
      record.primaryKey.forEach(item => {
        attr[item.name] = item.value
      })
    }
    return {
      placeid: attr.placeid || record.placeid || '-',
      name: attr.name || record.name || '',
      gps: attr.gps || record.gps || '',
      level: attr.level || record.level || '1'
    }
  })
}

/**
 * 强制刷新地名数据（CRUD 后调用）
 */
function refreshPlaceList(callback) {
  getPlaceListFromCache(callback, true)
}

/**
 * 清除地名缓存
 */
function clearPlaceCache() { invalidate('placeCache') }

// ==================== 首页选中设备缓存（持久化，每天打开首页恢复上次选择的设备） ====================

const HOME_SELECTED_KEY = 'home_selected_device_id'

/**
 * 读取首页选中的设备ID
 * @returns {string} 设备ID，未选择时返回 ''
 */
function getHomeSelectedDevice() {
  try {
    const v = wx.getStorageSync(scoped(HOME_SELECTED_KEY))
    return v ? String(v) : ''
  } catch (e) {
    return ''
  }
}

/**
 * 保存首页选中的设备ID（设备列表点击设备时写入）
 * @param {string} deviceId - 设备ID，传空串表示清除
 */
function setHomeSelectedDevice(deviceId) {
  if (!farm.owner()) return
  try {
    if (deviceId) {
      wx.setStorageSync(scoped(HOME_SELECTED_KEY), String(deviceId))
    } else {
      wx.removeStorageSync(scoped(HOME_SELECTED_KEY))
    }
  } catch (e) { /* ignore */ }
}

// ==================== 地图选中设备缓存（持久化，跨页传递地图中心选中的设备） ====================
// 用法：在地图页面点选 marker → setMapSelectedDevice(deviceId)；切到设备列表 → getMapSelectedDevice() 高亮对应行
// 与 HOME_SELECTED_KEY 区分，互不影响（地图选中和首页选中是两个独立的选中态）

const MAP_SELECTED_KEY = 'map_selected_device_id'

/**
 * 读取地图选中的设备ID
 * @returns {string} 设备ID，未选择时返回 ''
 */
function getMapSelectedDevice() {
  try {
    const v = wx.getStorageSync(scoped(MAP_SELECTED_KEY))
    return v ? String(v) : ''
  } catch (e) {
    return ''
  }
}

/**
 * 保存地图选中的设备ID（地图页面点击 marker 时写入；点击 callout 收起时清空）
 * @param {string} deviceId - 设备ID，传空串表示清除
 */
function setMapSelectedDevice(deviceId) {
  if (!farm.owner()) return
  try {
    if (deviceId) {
      wx.setStorageSync(scoped(MAP_SELECTED_KEY), String(deviceId))
    } else {
      wx.removeStorageSync(scoped(MAP_SELECTED_KEY))
    }
  } catch (e) { /* ignore */ }
}

// ==================== 设备范围估计页上次所选设备（与首页/地图选中独立） ====================
const RANGE_SELECTED_KEY = 'range_selected_device_id'

function getRangeSelectedDevice() {
  try {
    const key = farm.owner()
    if (!key) return ''
    const v = wx.getStorageSync(RANGE_SELECTED_KEY + '_' + key)
    return v ? String(v) : ''
  } catch (e) {
    return ''
  }
}

function setRangeSelectedDevice(deviceId) {
  try {
    if (deviceId) {
      if (farm.owner()) wx.setStorageSync(RANGE_SELECTED_KEY + '_' + farm.owner(), String(deviceId))
    } else {
      if (farm.owner()) wx.removeStorageSync(RANGE_SELECTED_KEY + '_' + farm.owner())
    }
  } catch (e) { /* ignore */ }
}

// ==================== 地图图层状态缓存（持久化，跨次进入地图页恢复显示状态） ====================
// 用途：用户在地图页点击左下角"图层"按钮开启/切换等级后，状态写入本地；
// 下次进入地图页 onLoad 时恢复相同的"是否显示道路+地名"以及"显示等级"。
// 与 map_selected_device_id 是独立的存储键，互不影响。

const MAP_LAYER_KEY = 'map_layer_state'

/**
 * 读取地图图层状态
 * @returns {object|null} { showRoadLayer:boolean, currentLevel:number }，未设置时返回 null
 */
function getMapLayerState() {
  try {
    const v = wx.getStorageSync(scoped(MAP_LAYER_KEY))
    if (!v || typeof v !== 'object') return null
    // 防御性读取：旧数据 / 异常结构都按"未设置"处理
    const show = v.showRoadLayer === true || v.showRoadLayer === 'true' || v.showRoadLayer === 1
    const lv = parseInt(v.currentLevel, 10)
    if (!show || isNaN(lv) || lv < 1) return null
    return { showRoadLayer: true, currentLevel: lv }
  } catch (e) {
    return null
  }
}

/**
 * 保存地图图层状态
 * 关闭图层（showRoadLayer=false 或 currentLevel<=0）时清除缓存，
 * 下次进入地图页时回到"默认关闭"状态。
 * @param {object} state - { showRoadLayer:boolean, currentLevel:number }
 */
function setMapLayerState(state) {
  if (!farm.owner()) return
  try {
    const show = state && (state.showRoadLayer === true || state.showRoadLayer === 'true' || state.showRoadLayer === 1)
    const lv = parseInt(state && state.currentLevel, 10)
    if (show && !isNaN(lv) && lv > 0) {
      wx.setStorageSync(scoped(MAP_LAYER_KEY), { showRoadLayer: true, currentLevel: lv })
    } else {
      wx.removeStorageSync(scoped(MAP_LAYER_KEY))
    }
  } catch (e) { /* ignore */ }
}

/**
 * 清除当前农场的可重建业务缓存，保护独立的本地历史。
 */
function clearCache() {
  if (!farm.owner()) return false
  revision++
  lookups.clear()
  let ok = true
  Object.keys(_STORAGE_KEYS).forEach(field => { if (!invalidate(field)) ok = false })
  // 下载日志、指纹、蓝牙历史、换电历史和账号设置由各自的入口管理。
  return ok
}

// ============ 设备功率/版本缓存（type=8 记录） ============
// type=8 是通用信息通道，不是每条 type=8 都和版本相关！
// 只有 lorastr 中含 "dbm" 段的才是功率/版本报文，格式：8|v3-10|15T|16dbm|V1.4|3|
//   段0=类型  段1=设备ID
//   段2=15T → 农场配置的设备数（15台，用于对时分段；暂未使用）
//   段3=16dbm → 发射功率
//   段4=V1.4 → 固件版本（详情页显示在设备别名后）
//   段5=335 → 上报数（不使用）
// 其余内容的 type=8（其它通用信息）一律不缓存
// 每台设备只保留最新一条；记录时间远大于当前时间（>2天）视为脏数据直接忽略
function _parseRecordTimeTs(s) {
  const t = new Date(String(s || '').replace(/-/g, '/')).getTime()
  return isNaN(t) ? 0 : t
}

/**
 * 从设备记录原始返回中扫描 type=8 记录，更新功率/版本缓存
 * @param {*} data - getDeviceLogbyId / getlastlog 的原始返回（含 data 数组或直接数组）
 * 任何设备重复出现时保留时间最新的一条；时间异常的记录跳过不覆盖
 */
function cacheType8FromRecords(data) {
  let rawList = []
  if (data && data.data && Array.isArray(data.data)) rawList = data.data
  else if (Array.isArray(data)) rawList = data
  if (!rawList.length) return
  const ctx = farm.context()
  if (!ctx) return
  const cached = readTable('deviceType8Cache',ctx)
  const map = cached && cached.values || {}
  let changed = false
  rawList.forEach(record => {
    try {
      const attr = {}
      if (record.attributes) {
        record.attributes.forEach(item => { attr[item.columnName] = item.columnValue })
      }
      if (record.primaryKey) {
        record.primaryKey.forEach(item => { attr[item.name] = item.value })
      }
      if (record.lorastr) attr.lorastr = record.lorastr
      const lorastr = attr.lorastr || ''
      if (!lorastr) return
      const segs = String(lorastr).split(/[｜|]/)
      if ((segs[0] || '').trim() !== '8') return
      // 提取发射功率（如 16dbm）与固件版本（如 V1.4）
      let txPower = ''
      let version = ''
      for (let i = 2; i < segs.length; i++) {
        const seg = String(segs[i] || '').trim()
        if (!seg) continue
        const m = seg.match(/^(\d+(?:\.\d+)?)\s*dbm$/i)
        if (m && !txPower) { txPower = m[1] + 'dbm'; continue }
        if (/^v\d/i.test(seg) && !version) { version = seg }
      }
      // 内容核对：type=8 是通用信息通道，只有含 dbm 的记录才是功率/版本报文，
      // 没有 dbm 段的（其它通用信息）直接跳过，绝不缓存
      if (!txPower) return
      // 版本号格式核对（V1.4 / V2 这类）；格式不符就当没有版本号，功率仍有效
      if (version && !/^v\d+(\.\d+)*$/i.test(version)) version = ''
      // 设备归属：只按记录归属字段（primaryKey/attributes 的 deviceId）缓存——
      // 每台设备只存自己的一条，详情页只显示自己的功率/版本
      const deviceId = attr.deviceId || attr.deviceid || record.deviceId || record.deviceid || (segs[1] || '').trim()
      if (!deviceId || deviceId === '-' || !farm.accepts(ctx,deviceId)) return
      // 时间核对：记录时间远大于当前时间（>2天）说明数据有错，忽略
      const ts = _parseRecordTimeTs(attr.time || record.time || '')
      if (!ts) return
      if (ts - Date.now() > 2 * 86400000) {
        console.log('[type8缓存] 记录时间异常，忽略:', attr.time || record.time)
        return
      }
      // 新旧判断用 auto_id（primaryKey 里的数据库自增id，严格递增，比时间字符串准确）
      // 没有auto_id时回退用解析时间比较
      const autoIdRaw = Number(attr.auto_id || attr.autoId || record.auto_id || 0)
      const autoId = (!isNaN(autoIdRaw) && autoIdRaw > 0) ? autoIdRaw : 0
      // 每台设备只缓存一条：已有更新的就跳过
      const existing = map[deviceId]
      if (existing) {
        if (autoId > 0 || existing.autoId > 0) {
          // 有auto_id → 按auto_id比；新记录没有auto_id → 不覆盖已有
          if (autoId <= (existing.autoId || 0)) return
        } else {
          // 都没有auto_id → 回退按时间比
          if (existing.ts >= ts) return
        }
      }
      map[deviceId] = { txPower: txPower, version: version, ts: ts, autoId: autoId }
      changed = true
      console.log('[type8缓存] ' + deviceId + ' → ' + txPower + ' ' + version + ' (auto_id=' + autoId + ')')
    } catch (e) { /* 单条解析失败不影响其它 */ }
  })
  if (changed) {
    saveTable('deviceType8Cache',{values:map},ctx)
  }
}

/**
 * 取设备的功率/版本缓存：{ txPower, version, ts }，无则 null
 */
function getType8Info(deviceId) {
  const entry = readTable('deviceType8Cache')
  return entry && entry.values[deviceId] || null
}

module.exports = {
  resetNetworkFailed,
  markNetworkFailed,
  wasNetworkFailed,
  getDeviceList,
  refreshDeviceList,
  getLivestockList,
  refreshLivestockList,
  getDeviceSyncAll,
  refreshDeviceSyncAll,
  getCachedDeviceSyncRecord,
  getDeviceGpsAll,
  refreshDeviceGpsAll,
  getCachedDeviceGps,
  setCachedDeviceGps,
  getCachedDeviceLastBattery,
  setCachedDeviceLastBattery,
  cacheType8FromRecords,
  getType8Info,
  getDeviceConfigAll,
  refreshDeviceConfigAll,
  getCachedDeviceConfig,
  getEffectiveDeviceConfig,
  setDeviceConfigById,
  parseDeviceConfigLorastr,
  calcGpsValue,
  getGpsValue,
  resolveGpsCmdText,
  getRoadListFromCache,
  refreshRoadList,
  clearRoadCache,
  getPlaceListFromCache,
  refreshPlaceList,
  clearPlaceCache,
  getHomeSelectedDevice,
  setHomeSelectedDevice,
  getMapSelectedDevice,
  setMapSelectedDevice,
  getFarmDeviceCache,
  getRangeSelectedDevice,
  setRangeSelectedDevice,
  getMapLayerState,
  setMapLayerState,
  invalidateDeviceList,
  rememberReports,
  recentReports,
  cacheRevision,
  endSession,
  isStale,
  peek(field) { return freshness[field] ? readTable(field) : null },
  mergeGps,
  recoverGps,
  getBatteryHistory,
  saveBatteries,
  clearCache
}
