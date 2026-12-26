// config/data-cache.js — 全局数据缓存模块
// 设备列表和牛羊列表缓存，避免每次页面切换都请求服务器
const farm = require('../utils/farm-scope.js')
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

// 正在进行的请求回调队列，key 为请求标识
const _pendingCallbacks = {}

// ==================== 持久化存储：断网兜底 ====================
// 4 张表（设备/同步/配置/设备GPS）需要本地持久化：冷启动 + 网络失败时都能使用本地数据
// 此外道路/地名列表也加入持久化（永久缓存）：有缓存就不必网上去找了
// 存储 key 命名空间加 cache_ 前缀，避免与其他 storage 项冲突
const _STORAGE_KEYS = {
  deviceCache: 'cache_device_list',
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
function _loadFromStorage(storageKey) {
  try {
    const v = wx.getStorageSync(storageKey)
    return v || null
  } catch (e) {
    console.error('[data-cache] 读取本地缓存失败:', storageKey, e)
    return null
  }
}

// 写入本地存储（任何异常都吞掉，不影响主流程）
function _saveToStorage(storageKey, data) {
  try {
    wx.setStorageSync(storageKey, data)
  } catch (e) {
    console.error('[data-cache] 写入本地缓存失败:', storageKey, e)
  }
}

// 从本地存储清除指定缓存
function _removeFromStorage(storageKey) {
  try {
    wx.removeStorageSync(storageKey)
  } catch (e) { /* ignore */ }
}

/**
 * 通用加载器：有缓存直接回，有进行中的请求则排队，否则发起新请求
 * @param {string} key - 请求唯一标识
 * @param {object} cacheObj - globalData 上的缓存字段名
 * @param {function} fetchFn - 发起请求的函数 (successCallback)
 * @param {function} callback - 外部回调
 * @param {boolean} forceRefresh - 是否强制刷新
 * @param {string} [storageKey] - 本地持久化缓存 key（可选）。
 *   传入后非强制刷新时多一层本地缓存：内存为空但本地有数据 → 回填内存并直接返回，
 *   不发网络请求（与道路/地名列表的永久缓存模式一致）
 */
function _loadWithDedup(key, cacheObj, fetchFn, callback, forceRefresh, storageKey) {
  // 第一层：内存缓存命中 → 直接返回，不请求网络
  if (!forceRefresh && gd()[cacheObj]) {
    callback(gd()[cacheObj])
    return
  }
  // 第二层：本地持久化缓存命中 → 回填内存后直接返回，不请求网络
  if (!forceRefresh && storageKey) {
    const localData = _loadFromStorage(storageKey)
    if (localData) {
      gd()[cacheObj] = localData
      callback(localData)
      return
    }
  }
  if (_pendingCallbacks[key]) {
    _pendingCallbacks[key].push(callback)
    return
  }
  _pendingCallbacks[key] = [callback]
  fetchFn((cachedData) => {
    const queue = _pendingCallbacks[key] || []
    delete _pendingCallbacks[key]
    queue.forEach(cb => {
      try { cb(cachedData) } catch (e) { console.error(e) }
    })
  })
}

// ==================== 设备数据缓存 ====================

/**
 * 获取设备列表数据
 * 仅复用当前登录农场的设备列表。
 * 非强制刷新时只要任一层有缓存即直接返回；forceRefresh=true（下拉刷新/新增设备后）才绕过缓存。
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { recordList, deviceIdOptions, deviceBindMap }
 * @param {boolean} forceRefresh - 是否强制刷新
 */
function getFarmDeviceCache() {
  const key = farm.owner()
  if (!key) return null
  const memory = gd().deviceCache
  if (memory && memory.farm === key) return memory
  const saved = _loadFromStorage(_STORAGE_KEYS.deviceCache + '_' + key)
  return saved && saved.farm === key ? saved : null
}

function getDeviceList(callback, forceRefresh) {
  const ctx = farm.context()
  if (!ctx) { callback(null); return }
  const storage = _STORAGE_KEYS.deviceCache + '_' + ctx.key
  gd().deviceCache = getFarmDeviceCache()
  _loadWithDedup('deviceList_' + ctx.key, 'deviceCache', (done) => {
    wx.request({
      url: API_DEVICE_URL(),
      method: 'POST',
      data: { action: 'getDeviceTaleAll', info: { limit: 30, wechatid: _getWechatId() } },
      timeout: 8000,
      success: (res) => {
        if (!farm.same(ctx)) { done(null); return }
        const recordList = _parseDeviceRecords(res.data).filter(r => farm.accepts(ctx, r.deviceId))
        const idSet = new Set()
        const bindMap = {}
        recordList.forEach(r => {
          if (r.deviceId && r.deviceId !== '-') {
            idSet.add(r.deviceId)
            if (!bindMap[r.deviceId] && r.link_cowsheep_id) {
              bindMap[r.deviceId] = r.link_cowsheep_id
            }
          }
        })
        const deviceIdOptions = Array.from(idSet).sort()
        deviceIdOptions.unshift('未连接')
        const cachedData = { farm: ctx.key, recordList, deviceIdOptions, deviceBindMap: bindMap }
        gd().deviceCache = cachedData
        // 持久化到本地（断网时使用）
        _saveToStorage(storage, cachedData)
        done(cachedData)
      },
      fail: (err) => {
        if (!farm.same(ctx)) { done(null); return }
        console.error('获取设备列表失败:', err)
        markNetworkFailed()
        // 断网兜底：内存为空时尝试从本地存储恢复
        if (!gd().deviceCache) {
          gd().deviceCache = getFarmDeviceCache()
        }
        done(gd().deviceCache || null)
      }
    })
  }, result => { if (farm.same(ctx)) callback(result) }, forceRefresh)
}

/**
 * 强制刷新设备数据
 */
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
    const rawTime = attr.time || record.time || '-'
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
  _loadWithDedup('livestockList', 'livestockCache', (done) => {
    wx.request({
      url: API_COWSHEEP_URL(),
      method: 'POST',
      data: { action: 'getLivestockList', info: { wechatid: _getWechatId() } },
      timeout: 8000,
      success: (res) => {
        const list = []
        const data = res.data
        if (data && data.data && Array.isArray(data.data)) {
          data.data.forEach(item => {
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
        }
        const names = list.map(item => item.name)
        const cachedData = { livestockList: list, livestockNames: names }
        gd().livestockCache = cachedData
        done(cachedData)
      },
      fail: (err) => {
        console.error('获取牛羊列表失败:', err)
        done(gd().livestockCache || null)
      }
    })
  }, callback, forceRefresh)
}

/**
 * 强制刷新牛羊列表
 */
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
  _loadWithDedup('deviceSync', 'deviceSyncCache', (done) => {
    wx.request({
      url: API_DEVICE_URL(),
      method: 'POST',
      data: { action: 'getDevicesyncAll', info: { limit: 30, wechatid: _getWechatId() } },
      // 云函数冷启动首次可能较慢，放宽到 15s（其它 fast 接口仍 8s）
      timeout: 15000,
      success: (res) => {
        const syncMap = _parseDeviceSyncRecords(res.data)
        const cachedData = { syncMap }
        gd().deviceSyncCache = cachedData
        // 持久化到本地（断网时使用）
        _saveToStorage(_STORAGE_KEYS.deviceSyncCache, cachedData)
        done(cachedData)
      },
      fail: (err) => {
        console.error('获取设备同步时间失败:', err)
        markNetworkFailed()
        // 断网兜底：内存为空时尝试从本地存储恢复
        if (!gd().deviceSyncCache) {
          gd().deviceSyncCache = _loadFromStorage(_STORAGE_KEYS.deviceSyncCache)
        }
        done(gd().deviceSyncCache || { syncMap: {} })
      }
    })
  }, callback, forceRefresh)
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
    const deviceId = attr.deviceId || attr.deviceid || ''
    const rawTime = attr.time || record.time || '-'
    const upDateDevice = attr.upDateDevice || attr.updatedevice || record.upDateDevice || record.updatedevice || ''
    const rssi = attr.rssi != null ? attr.rssi : (record.rssi != null ? record.rssi : '')
    const snr = attr.snr != null ? attr.snr : (record.snr != null ? record.snr : '')
    // 电量只存在于"对时记录"的 lorastr 第4段（索引3），如 "2|v3-18|2026/8/10 23:13:33|1.0|4.2|0" 中 1.0；
    // 定位记录（1|/5|）第4段不是电量，必须排除，否则会显示成错误电量
    let battery = ''
    const lorastr = attr.lorastr || record.lorastr || ''
    if (lorastr) {
      const parts = String(lorastr).split(/[｜|]/)
      if ((parts[0] || '').trim() === '2' && parts.length > 3) battery = parts[3]
    }
    if (deviceId && rawTime && rawTime !== '-') {
      const existing = map[deviceId]
      const newTime = new Date(rawTime).getTime()
      if (!existing || (newTime > new Date(existing.rawTime || '').getTime())) {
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
// 内存缓存优先，内存为空时回退本地存储（App 启动已 restoreFromStorage，此处再兜一层）

/**
 * 取指定设备的对时表（device_sync）缓存记录
 * @param {string} deviceId
 * @returns {object|null} { rawTime, date, time_part, battery, lorastr, upDateDevice, rssi, snr } 或 null
 */
function getCachedDeviceSyncRecord(deviceId) {
  if (!deviceId) return null
  let cache = gd().deviceSyncCache
  if (!cache || !cache.syncMap) cache = _loadFromStorage(_STORAGE_KEYS.deviceSyncCache)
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
  // 统一出口：网络配置表与蓝牙 6 号配置按时间取最新，所有调用方直接拿到合并后的 configMap
  const deliver = (data) => {
    if (typeof callback !== 'function') return
    const baseMap = (data && data.configMap) ? data.configMap : {}
    const configMap = _mergeBleLatestConfigs(baseMap)
    callback(Object.assign({}, data || {}, { configMap }))
  }
  _loadWithDedup('deviceConfig', 'deviceConfigCache', (done) => {
    wx.request({
      url: API_DEVICE_URL(),
      method: 'POST',
      data: { action: 'getDeviceConfigAll', info: { wechatid: _getWechatId() } },
      timeout: 8000,
      success: (res) => {
        const configMap = _parseDeviceConfigRecords(res.data)
        const cachedData = { configMap }
        gd().deviceConfigCache = cachedData
        // 持久化到本地（断网时使用）
        _saveToStorage(_STORAGE_KEYS.deviceConfigCache, cachedData)
        done(cachedData)
      },
      fail: (err) => {
        console.error('获取设备配置失败:', err)
        markNetworkFailed()
        // 断网兜底：内存为空时尝试从本地存储恢复
        if (!gd().deviceConfigCache) {
          gd().deviceConfigCache = _loadFromStorage(_STORAGE_KEYS.deviceConfigCache)
        }
        done(gd().deviceConfigCache || { configMap: {} })
      }
    })
  }, deliver, forceRefresh)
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
    const cache = gd().deviceConfigCache
    net = (cache && cache.configMap && cache.configMap[deviceId]) ? cache.configMap[deviceId] : null
  }
  const bleMap = _getBleLatestConfigMap()
  return _pickLatestDeviceConfig(net, bleMap[deviceId] || null)
}

// 解析设备配置记录，返回 deviceId → { lorastr, reportInterval, mainPeriodMin, isDormant, powerOnTime, powerWin, gpsWin }
// 该结构既供 device.js 设备列表使用，也供 dtu-cmd / relay-dtu-cmd 弹框预填使用
// 同一 deviceId 有多条记录时不再"后写覆盖"（返回顺序不稳定会导致 upgps value 来回跳），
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
  const cache = gd().deviceConfigCache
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
  if (!parsed) return false
  // 确保 deviceConfigCache / configMap 存在
  let cache = gd().deviceConfigCache
  if (!cache || typeof cache !== 'object') {
    cache = { configMap: {} }
    gd().deviceConfigCache = cache
  }
  if (!cache.configMap || typeof cache.configMap !== 'object') {
    cache.configMap = {}
  }
  cache.configMap[deviceId] = parsed
  // 持久化（断网重启后仍可读到该设备的最新配置）
  _saveToStorage(_STORAGE_KEYS.deviceConfigCache, cache)
  return true
}

// ==================== 设备GPS表 device_gps 缓存（地图中心设备标记点） ====================
// 表结构：主键 deviceId（STRING，每台设备一行，最大版本数 1），
//         属性列 lorastr / time / upDateDevice（STRING）
// 坐标信息在 lorastr 中：定位格式 type|deviceId|lat,lng|...（坐标在第 3 段，逗号分隔）

/**
 * 获取设备GPS表 device_gps（ACTION = getDeviceGpsAll）
 * 有缓存就不请求网络：内存缓存 → 本地持久化缓存（cache_device_gps）→ 才发网络请求
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { gpsList, batteryMap }
 *   gpsList 每项：{ deviceId, lorastr, rawTime, upDateDevice, lat, lng, ts }
 *   batteryMap[deviceId]：{ battery, ts, lorastr }，兼容定位(1)/跟踪(5)帧第4段电量
 * @param {boolean} forceRefresh - 是否强制刷新
 */
function getDeviceGpsAll(callback, forceRefresh) {
  _loadWithDedup('deviceGps', 'deviceGpsCache', (done) => {
    wx.request({
      url: API_DEVICE_URL(),
      method: 'POST',
      data: { action: 'getDeviceGpsAll', info: { wechatid: _getWechatId() } },
      timeout: 8000,
      success: (res) => {
        const cachedData = _parseDeviceGpsRecords(res.data)
        gd().deviceGpsCache = cachedData
        // 持久化到本地（断网时使用）
        _saveToStorage(_STORAGE_KEYS.deviceGpsCache, cachedData)
        done(cachedData)
      },
      fail: (err) => {
        console.error('获取设备GPS失败:', err)
        // 断网兜底：内存为空时尝试从本地存储恢复
        if (!gd().deviceGpsCache) {
          gd().deviceGpsCache = _loadFromStorage(_STORAGE_KEYS.deviceGpsCache)
        }
        done(gd().deviceGpsCache || { gpsList: [] })
      }
    })
  }, callback, forceRefresh, _STORAGE_KEYS.deviceGpsCache)
}

/**
 * 取指定设备的 device_gps 缓存记录（按 deviceId 匹配）
 * 内存缓存优先，内存为空时回退本地存储；纯本地读，不发网络请求
 * @param {string} deviceId
 * @returns {object|null} { deviceId, lorastr, rawTime, upDateDevice, lat, lng, ts } 或 null
 */
function getCachedDeviceGps(deviceId) {
  if (!deviceId) return null
  let cache = gd().deviceGpsCache
  if (!cache || !cache.gpsList) cache = _loadFromStorage(_STORAGE_KEYS.deviceGpsCache)
  const list = (cache && cache.gpsList) || []
  return list.find(r => r && r.deviceId === deviceId) || null
}

/**
 * 写入/更新单条 device_gps 缓存（供蓝牙实时定位使用）。
 * 结构对齐 getCachedDeviceGps 的返回：{ deviceId, lorastr, rawTime, upDateDevice, lat, lng, ts }
 * 同时写内存与本地存储，保证首页实时定位、设备详情获取定位、地图页 marker 都能立即读到最新点，
 * 且冷启动/断网不丢。仅在 rec.ts 更新的 ts 才覆盖（避免旧数据回写冲掉较新的网络数据）。
 * @param {string} deviceId
 * @param {object} rec
 * @returns {boolean} 是否成功写入
 */
function setCachedDeviceGps(deviceId, rec) {
  if (!deviceId || !rec || isNaN(rec.lat) || isNaN(rec.lng)) return false
  let cache = gd().deviceGpsCache
  if (!cache || typeof cache !== 'object') cache = {}
  if (!Array.isArray(cache.gpsList)) {
    const saved = _loadFromStorage(_STORAGE_KEYS.deviceGpsCache)
    cache.gpsList = (saved && Array.isArray(saved.gpsList)) ? saved.gpsList.slice() : []
  }
  const list = cache.gpsList
  const idx = list.findIndex(r => r && r.deviceId === deviceId)
  const existing = idx >= 0 ? list[idx] : null
  const newTs = rec.ts || _parseTimeToTs(rec.rawTime) || 0
  if (existing && existing.ts && newTs && newTs <= existing.ts) return false
  const entry = {
    deviceId,
    lorastr: rec.lorastr || '',
    rawTime: rec.rawTime || '',
    upDateDevice: rec.upDateDevice || '',
    lat: rec.lat,
    lng: rec.lng,
    ts: newTs
  }
  if (idx >= 0) list[idx] = entry
  else list.push(entry)
  gd().deviceGpsCache = cache
  _saveToStorage(_STORAGE_KEYS.deviceGpsCache, cache)
  return true
}

// ==================== 每台设备最近一次电量缓存 ====================
// 设备列表"电量"列的兜底来源：只要对时/定位/蓝牙任一来源能拿到电量，就会把该设备最近一次电量持久化到本地，
// 下次列表页电量所有来源都拿不到时（断网 / 同步表被清理 / 设备只上报定位且 device_gps 缓存被清），
// 仍能展示"上次对时/上报时的电量"，避免显示空。

/**
 * 读取单台设备最近一次成功缓存的电量（按 deviceId 匹配）
 * @param {string} deviceId
 * @returns {string} 原始电量字符串（如 "1.0" / "99"），无缓存返回 ''
 */
function getCachedDeviceLastBattery(deviceId) {
  if (!deviceId) return ''
  const map = _loadFromStorage(_STORAGE_KEYS.deviceLastBattery) || {}
  return map[deviceId] || ''
}

/**
 * 写入/更新单台设备最近一次电量（持久化到本地）
 * @param {string} deviceId
 * @param {string|number} battery  - 归一化前的原始电量（直接缓存原始值，显示时再 _formatBatteryPercent）
 * @returns {boolean}
 */
function setCachedDeviceLastBattery(deviceId, battery) {
  if (!deviceId || battery === undefined || battery === null || battery === '') return false
  const map = _loadFromStorage(_STORAGE_KEYS.deviceLastBattery) || {}
  if (map[deviceId] === String(battery)) return true
  map[deviceId] = String(battery)
  _saveToStorage(_STORAGE_KEYS.deviceLastBattery, map)
  return true
}

/**
 * 强制刷新设备GPS数据（地图TAB无感刷新时调用）
 */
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
function _parseDeviceGpsRecords(data) {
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
    if (!deviceId) return
    const lorastr = attr.lorastr || record.lorastr || ''
    const rawTime = attr.time || record.time || ''
    const upDateDevice = attr.upDateDevice || attr.updatedevice || record.upDateDevice || record.updatedevice || ''
    const ts = _parseTimeToTs(rawTime)
    const battery = _parseGpsBattery(lorastr)
    if (deviceId && battery) {
      const prevBattery = batteryMap[deviceId]
      if (!prevBattery || (ts || 0) > (prevBattery.ts || 0)) {
        batteryMap[deviceId] = { battery, ts, lorastr }
      }
    }
    // 坐标在 lorastr 中：优先第 3 段 "lat,lng"，兜底整串
    let lat = null
    let lng = null
    if (lorastr) {
      const segs = String(lorastr).split(/[｜|]/)
      const coordSeg = segs.length >= 3 ? segs[2] : String(lorastr)
      const parts = coordSeg.split(/[,，]\s*/)
      if (parts.length >= 2) {
        lat = parseFloat(parts[0])
        lng = parseFloat(parts[1])
      }
    }
    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) return
    const existing = map[deviceId]
    if (!existing || (ts && ts > (existing.ts || 0))) {
      map[deviceId] = { deviceId, lorastr, rawTime, upDateDevice, lat, lng, ts }
    }
  })
  return { gpsList: Object.keys(map).map(k => map[k]), batteryMap }
}

/**
 * 时间字符串 → 毫秒时间戳（兼容 "2026/8/10 23:13:33" / "2026-8-10" / 10位秒级Unix）
 * 解析失败返回 0
 */
function _parseTimeToTs(rawTime) {
  if (!rawTime) return 0
  let t = new Date(String(rawTime).replace(/-/g, '/')).getTime()
  if (isNaN(t) || t <= 0) {
    const n = parseInt(rawTime, 10)
    if (!isNaN(n) && n > 0) t = n < 1e10 ? n * 1000 : n
  }
  return (isNaN(t) || t <= 0) ? 0 : t
}

// ==================== 上报GPS(upgps)取值：按目标设备工作周期/大周期 ====================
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
 * 当前应生效的 GPS 上报间隔（分钟），供 {"cmd":"upgps","value":X} 使用
 * 工作周期(在开机时间窗口内) → 上报周期(cfg[0]，如30分钟)
 * 大周期(不在开机时间)     → 主周期(cfg[3]*10，如6*10=60分钟)，未配置主周期时回退上报周期
 * 无配置/无法解析 → 0（保持旧逻辑，不改变设备行为）
 */
function calcUpgpsValue(configLorastr, now) {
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
 * 取指定设备当前应使用的 upgps value（分钟）；无配置返回 0
 * 先读缓存，缓存无该设备时再从网络配置表取
 */
function getUpgpsValue(deviceId, callback) {
  const cached = getCachedDeviceConfig(deviceId)
  if (cached && cached.lorastr) {
    const v = calcUpgpsValue(cached.lorastr)
    if (v > 0) {
      console.log('[upgps] 设备 ' + deviceId + ' 上报间隔(缓存): ' + v + ' 分钟, 配置=' + cached.lorastr)
      if (callback) callback(v)
      return
    }
  }
  getDeviceConfigAll((data) => {
    const map = (data && data.configMap) || {}
    const cfg = map[deviceId]
    const v = calcUpgpsValue((cfg && cfg.lorastr) || '')
    console.log('[upgps] 设备 ' + deviceId + ' 上报间隔: ' + v + ' 分钟(工作周期/大周期判定), 配置=' + ((cfg && cfg.lorastr) || '无'))
    if (callback) callback(v)
  }, false)
}

/**
 * 生成 upgps 指令文本：优先用调用方内存中已解析的配置 lorastr（免网络），
 * 其次查全局配置缓存/网络，取不到配置时 value 保持 0
 * @param {string} deviceId - 目标设备ID
 * @param {string} localLorastr - 页面内存中的设备配置 lorastr（可为空）
 * @param {function} callback - (cmdText)
 */
function resolveUpgpsCmdText(deviceId, localLorastr, callback) {
  if (!deviceId) {
    if (callback) callback(JSON.stringify({ cmd: 'gps', value: 0 }))
    return
  }
  const localVal = calcUpgpsValue(localLorastr || '')
  if (localVal > 0) {
    console.log('[upgps] 设备 ' + deviceId + ' 上报间隔(内存配置): ' + localVal + ' 分钟')
    if (callback) callback(JSON.stringify({ cmd: 'gps', value: localVal }))
    return
  }
  getUpgpsValue(deviceId, (v) => {
    if (callback) callback(JSON.stringify({ cmd: 'gps', value: v || 0 }))
  })
}

// ==================== 道路列表永久缓存（有缓存就不必网上去找） ====================
// 行为变更：去掉「一天只请求一次」的 _isToday 判断，改为永久缓存。
// 内存 + 本地双层：网络成功时同时写两份；冷启动由 restoreFromStorage 恢复内存；
// 网络失败时优先回退到本地（断网场景）。CRUD 后由调用方传 forceRefresh=true 强刷。

/**
 * 获取道路列表数据
 * 永久缓存：内存优先，内存为空时读本地，本地为空才请求网络
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { roadList }
 * @param {boolean} forceRefresh - 是否强制刷新（绕过永久缓存，直接请求网络）
 */
function getRoadListFromCache(callback, forceRefresh) {
  // 非强制刷新：内存命中 → 直接回调（永久有效，不再按"今天"判断）
  if (!forceRefresh && gd().roadCache) {
    callback(gd().roadCache)
    return
  }
  // 内存为空时先尝试本地（断网/冷启动场景），命中则回调且把内存补齐，下次走内存命中
  if (!forceRefresh) {
    const localData = _loadFromStorage(_STORAGE_KEYS.roadCache)
    if (localData) {
      gd().roadCache = localData
      gd().roadCacheTime = localData.cacheTime || gd().roadCacheTime || null
      callback(localData)
      return
    }
  }

  wx.request({
    url: API_ROUTE_PLACE_URL(),
    method: 'POST',
    data: { action: 'getroutetableall', info: { wechatid: _getWechatId() } },
    success: (res) => {
      console.log('[道路缓存] 网络请求返回:', JSON.stringify(res.data))
      const roadList = _parseRoadRecords(res.data)
      const cachedData = { roadList, cacheTime: Date.now() }
      gd().roadCache = cachedData
      gd().roadCacheTime = cachedData.cacheTime
      // 持久化到本地（永久缓存，下次启动直接用，不必再上网络）
      _saveToStorage(_STORAGE_KEYS.roadCache, cachedData)
      callback(cachedData)
    },
    fail: (err) => {
      console.error('[道路缓存] 获取失败:', err)
      // 网络失败兜底：本地优先
      const localData = _loadFromStorage(_STORAGE_KEYS.roadCache)
      if (localData) {
        gd().roadCache = localData
        callback(localData)
      } else if (gd().roadCache) {
        callback(gd().roadCache)
      } else {
        callback({ roadList: [] })
      }
    }
  })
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
function clearRoadCache() {
  gd().roadCache = null
  gd().roadCacheTime = null
  // 同步清理本地持久化，避免下次又被读出来
  _removeFromStorage(_STORAGE_KEYS.roadCache)
}

// ==================== 地名列表永久缓存（有缓存就不必网上去找） ====================
// 与道路列表一致：内存 + 本地双层永久缓存。

/**
 * 获取地名列表数据
 * 永久缓存：内存优先，内存为空时读本地，本地为空才请求网络
 * @param {function} callback - 回调 (cachedData)，cachedData 为 { placeList }
 * @param {boolean} forceRefresh - 是否强制刷新（绕过永久缓存，直接请求网络）
 */
function getPlaceListFromCache(callback, forceRefresh) {
  if (!forceRefresh && gd().placeCache) {
    callback(gd().placeCache)
    return
  }
  // 内存为空时先尝试本地（断网/冷启动场景）
  if (!forceRefresh) {
    const localData = _loadFromStorage(_STORAGE_KEYS.placeCache)
    if (localData) {
      gd().placeCache = localData
      gd().placeCacheTime = localData.cacheTime || gd().placeCacheTime || null
      callback(localData)
      return
    }
  }

  wx.request({
    url: API_ROUTE_PLACE_URL(),
    method: 'POST',
    data: { action: 'getplacetableall', info: { wechatid: _getWechatId() } },
    success: (res) => {
      console.log('[地名缓存] 网络请求返回:', JSON.stringify(res.data))
      const placeList = _parsePlaceRecords(res.data)
      const cachedData = { placeList, cacheTime: Date.now() }
      gd().placeCache = cachedData
      gd().placeCacheTime = cachedData.cacheTime
      // 持久化到本地（永久缓存，下次启动直接用，不必再上网络）
      _saveToStorage(_STORAGE_KEYS.placeCache, cachedData)
      callback(cachedData)
    },
    fail: (err) => {
      console.error('[地名缓存] 获取失败:', err)
      // 网络失败兜底：本地优先
      const localData = _loadFromStorage(_STORAGE_KEYS.placeCache)
      if (localData) {
        gd().placeCache = localData
        callback(localData)
      } else if (gd().placeCache) {
        callback(gd().placeCache)
      } else {
        callback({ placeList: [] })
      }
    }
  })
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
function clearPlaceCache() {
  gd().placeCache = null
  gd().placeCacheTime = null
  // 同步清理本地持久化，避免下次又被读出来
  _removeFromStorage(_STORAGE_KEYS.placeCache)
}

// ==================== 首页选中设备缓存（持久化，每天打开首页恢复上次选择的设备） ====================

const HOME_SELECTED_KEY = 'home_selected_device_id'

/**
 * 读取首页选中的设备ID
 * @returns {string} 设备ID，未选择时返回 ''
 */
function getHomeSelectedDevice() {
  try {
    const v = wx.getStorageSync(HOME_SELECTED_KEY)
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
  try {
    if (deviceId) {
      wx.setStorageSync(HOME_SELECTED_KEY, String(deviceId))
    } else {
      wx.removeStorageSync(HOME_SELECTED_KEY)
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
    const v = wx.getStorageSync(MAP_SELECTED_KEY)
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
  try {
    if (deviceId) {
      wx.setStorageSync(MAP_SELECTED_KEY, String(deviceId))
    } else {
      wx.removeStorageSync(MAP_SELECTED_KEY)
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
    const v = wx.getStorageSync(MAP_LAYER_KEY)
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
  try {
    const show = state && (state.showRoadLayer === true || state.showRoadLayer === 'true' || state.showRoadLayer === 1)
    const lv = parseInt(state && state.currentLevel, 10)
    if (show && !isNaN(lv) && lv > 0) {
      wx.setStorageSync(MAP_LAYER_KEY, { showRoadLayer: true, currentLevel: lv })
    } else {
      wx.removeStorageSync(MAP_LAYER_KEY)
    }
  } catch (e) { /* ignore */ }
}

/**
 * 清除所有缓存（一般不需要手动调用）
 */
function clearCache() {
  if (farm.owner()) _removeFromStorage(_STORAGE_KEYS.deviceCache + '_' + farm.owner())
  gd().deviceCache = null
  gd().livestockCache = null
  gd().deviceSyncCache = null
  gd().deviceConfigCache = null
  gd().roadCache = null
  gd().roadCacheTime = null
  gd().placeCache = null
  gd().placeCacheTime = null
  // 同时清理持久化存储（包括道路/地名的永久缓存键）
  Object.values(_STORAGE_KEYS).forEach(_removeFromStorage)
}

/**
 * App 启动时从本地存储恢复各表缓存到内存
 * @param {object} [target] - 显式指定写入的 globalData（app.js 传 this.globalData）。
 *   若不传则回退到 gd()：但 onLaunch 阶段 getApp() 可能不可用，务必显式传入以确保写入真实 App。
 * 仅在内存为空时填充（避免覆盖仍在使用的运行时数据）
 */
function restoreFromStorage(target) {
  const g = (target && typeof target === 'object') ? target : gd()
  Object.keys(_STORAGE_KEYS).forEach((cacheField) => {
    // 设备缓存只在账号确认后按农场读取，跳过上个版本的全局缓存。
    if (cacheField === 'deviceCache' || g[cacheField]) return
    const data = _loadFromStorage(_STORAGE_KEYS[cacheField])
    if (data) {
      g[cacheField] = data
      console.log('[data-cache] 从本地恢复缓存:', cacheField)
    }
  })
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
  const g = gd()
  const map = g.deviceType8Cache || {}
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
      if (!deviceId || deviceId === '-') return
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
    g.deviceType8Cache = map
    _saveToStorage(_STORAGE_KEYS.deviceType8Cache, map)
  }
}

/**
 * 取设备的功率/版本缓存：{ txPower, version, ts }，无则 null
 */
function getType8Info(deviceId) {
  if (!deviceId) return null
  const g = gd()
  if (!g.deviceType8Cache) {
    g.deviceType8Cache = _loadFromStorage(_STORAGE_KEYS.deviceType8Cache) || {}
  }
  return g.deviceType8Cache[deviceId] || null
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
  calcUpgpsValue,
  getUpgpsValue,
  resolveUpgpsCmdText,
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
  restoreFromStorage,
  clearCache
}
