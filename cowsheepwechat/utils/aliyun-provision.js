// 阿里云物联网三元组蓝牙下发：小程序按当前连接的中继名，
// 从设备表缓存中找对应三元组，组装 {"cmd":"aliyun",...} 直接写 BLE。
// 中继本地消费该命令并保存到 NVS，不经 LoRa 转发。
const dataCache = require('../config/data-cache.js')

const REGION_ID = 'cn-shanghai'
// 管理指令、状态回包和配网共用同一套名称规则。只匹配完整的频段后缀。
const SUFFIX_RE = /(?:[-_](433|915)|（(433|915)）|\((PI)?(433|915)\))$/

function relayIdentity(name) {
  const raw = String(name || '').trim()
  const m = raw.match(SUFFIX_RE)
  if (!m) return { id: raw, band: '', pi: false }
  return { id: raw.slice(0, m.index), band: m[1] || m[2] || m[4], pi: !!m[3] }
}

function bareName(name) {
  return relayIdentity(name).id
}

function sameRelayName(a, b) {
  const x = String(a || '').trim()
  const y = String(b || '').trim()
  if (!x || !y) return false
  return x === y || bareName(x) === bareName(y)
}

function usableTriple(rec) {
  if (!rec) return false
  const pk = String(rec.ProductKey || '').trim()
  const dn = String(rec.DeviceName || '').trim()
  const ds = String(rec.DeviceSecret || '').trim()
  return !!(pk && pk !== '-' && dn && dn !== '-' && ds && ds !== '-')
}

function findTriple(recordList, connectedName) {
  const raw = String(connectedName || '').trim()
  if (!raw || raw === '已连接设备') return null
  // ESP32 和 PI 广播名带频段，STM32 走 DTU。
  if (!SUFFIX_RE.test(raw)) return null
  const bare = bareName(raw)
  const list = Array.isArray(recordList) ? recordList : []
  let fallback = null
  for (let i = 0; i < list.length; i++) {
    const rec = list[i]
    if (!usableTriple(rec)) continue
    if (!sameRelayName(rec.deviceId, raw) && !sameRelayName(rec.DeviceName, raw)) continue
    // 优先匹配去掉 -433/-915 后缀的裸名
    if (bareName(rec.deviceId) === bare || bareName(rec.DeviceName) === bare) return rec
    if (!fallback) fallback = rec
  }
  return fallback
}

function buildCommand(rec) {
  const pk = String((rec && rec.ProductKey) || '').trim()
  const dn = String((rec && rec.DeviceName) || '').trim()
  const ds = String((rec && rec.DeviceSecret) || '').trim()
  if (!pk || !dn || !ds) return ''
  return JSON.stringify({
    cmd: 'aliyun',
    ProductKey: pk,
    DeviceName: dn,
    DeviceSecret: ds,
    region: REGION_ID
  })
}

function findTripleForConnected(connectedName, callback) {
  dataCache.getDeviceList((cacheData) => {
    const list = (cacheData && cacheData.recordList) || []
    if (typeof callback === 'function') callback(findTriple(list, connectedName))
  }, false)
}

module.exports = {
  REGION_ID,
  relayIdentity,
  bareName,
  findTriple,
  buildCommand,
  findTripleForConnected
}
