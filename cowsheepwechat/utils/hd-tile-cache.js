// 腾讯卫星瓦片本地持久化缓存（与 utils/hd-map.js 配套，所有地图页共享）。
// 下载到 USER_DATA_PATH/hdtile_tx/ 下；地图页加载瓦片时优先命中本地文件，未命中则下载并自动沉淀。
const { wgs84ToGcj02 } = require('./coord-transform.js')

const ZOOM = 15            // 预缓存级别：覆盖最广、体积可控（5/10/20km ≈ 65/260/1046 片）
const CONC = 6             // 预缓存并发下载数
const DIR = () => (wx.env.USER_DATA_PATH || '') + '/hdtile_tx'
const META = () => DIR() + '/meta.json'

let _known = null          // 已缓存 key 集合（按目录实扫，避免索引与实际不一致）
let _task = null           // 当前预缓存任务，用于取消

function _fs() { return wx.getFileSystemManager() }
function _ensureDir() { try { _fs().mkdirSync(DIR()) } catch (e) { /* 已存在 */ } }
function _key(EZ, x, y) { return EZ + '_' + x + '_' + y }
function _path(key) { return DIR() + '/' + key + '.jpg' }

function _loadKnown() {
  if (_known) return _known
  _known = {}
  try {
    const files = _fs().readdirSync(DIR())
    for (const f of files) {
      const m = /^(\d+_\d+_\d+)\.jpg$/.exec(f)
      if (m) _known[m[1]] = true
    }
  } catch (e) { /* 目录尚未创建 */ }
  return _known
}

function latLngToTile(lat, lng, zoom) {
  const n = Math.pow(2, zoom)
  const x = Math.floor((lng + 180) / 360 * n)
  const rad = lat * Math.PI / 180
  const y = Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n)
  return { x, y }
}

function tileToBounds(tx, ty, zoom) {
  const n = Math.pow(2, zoom)
  return {
    southwest: { longitude: tx / n * 360 - 180, latitude: Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + 1) / n))) * 180 / Math.PI },
    northeast: { longitude: (tx + 1) / n * 360 - 180, latitude: Math.atan(Math.sinh(Math.PI * (1 - 2 * ty / n))) * 180 / Math.PI }
  }
}

function tileUrl(x, y, z) {
  const n = Math.pow(2, z)
  const reverseY = n - 1 - y
  const sx = Math.floor(x / 16)
  const sy = Math.floor(reverseY / 16)
  const s = (x + y) % 4
  return 'https://p' + s + '.map.gtimg.com/sateTiles/' + z + '/' + sx + '/' + sy + '/' + x + '_' + reverseY + '.jpg?version=400'
}

// 读农场中心（登录返回的 mapcenter），WGS-84 → GCJ-02，与高德瓦片/地图坐标系一致
function farmCenter() {
  let sd = null
  try {
    const app = getApp()
    sd = (app && app.globalData && app.globalData.serverData) || wx.getStorageSync('login_server_data')
  } catch (e) { /* ignore */ }
  let center = ''
  if (sd && sd.data) {
    const attrs = sd.data.attributes
    if (Array.isArray(attrs)) {
      const it = attrs.find(a => a && a.columnName === 'mapcenter')
      if (it && it.columnValue) center = String(it.columnValue)
    }
    if (!center && sd.data.mapcenter) center = String(sd.data.mapcenter)
  }
  const parts = String(center || '').split(/[｜|,，]\s*/)
  if (parts.length < 2) return null
  const lat = parseFloat(parts[0]), lng = parseFloat(parts[1])
  if (isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) return null
  return wgs84ToGcj02(lng, lat)
}

// 算出以 (lat,lng) 为圆心、radiusKm 为半径的圆内瓦片列表（GCJ-02 坐标）
function tilesInRadius(lat, lng, radiusKm, zoom) {
  const Z = zoom || ZOOM
  const dLat = radiusKm / 111.32
  const dLng = radiusKm / (111.32 * Math.cos(lat * Math.PI / 180))
  const a = latLngToTile(lat + dLat, lng - dLng, Z)
  const b = latLngToTile(lat - dLat, lng + dLng, Z)
  const out = []
  for (let x = a.x; x <= b.x; x++) {
    for (let y = a.y; y <= b.y; y++) {
      const bd = tileToBounds(x, y, Z)
      const clat = (bd.southwest.latitude + bd.northeast.latitude) / 2
      const clng = (bd.southwest.longitude + bd.northeast.longitude) / 2
      const dy = (clat - lat) * 111320
      const dx = (clng - lng) * 111320 * Math.cos(lat * Math.PI / 180)
      if (Math.sqrt(dx * dx + dy * dy) <= radiusKm * 1000) {
        out.push({ x: x, y: y, key: _key(Z, x, y) })
      }
    }
  }
  return out
}

function getTilePath(EZ, x, y) {
  const key = _key(EZ, x, y)
  return _loadKnown()[key] ? _path(key) : null
}

// 把下载好的临时瓦片落盘（仅首次，供各地图页共享）
function saveTile(EZ, x, y, tempFilePath) {
  if (!tempFilePath) return
  const known = _loadKnown()
  const key = _key(EZ, x, y)
  if (known[key]) return
  _ensureDir()
  try {
    _fs().saveFileSync(tempFilePath, _path(key))
    known[key] = true
  } catch (e) { /* 单片落盘失败忽略 */ }
}

function _writeMeta(center, radiusKm, total) {
  _ensureDir()
  try {
    _fs().writeFileSync(META(), JSON.stringify({
      center: center, radiusKm: radiusKm, zoom: ZOOM, total: total, createdAt: Date.now()
    }), 'utf8')
  } catch (e) { /* ignore */ }
}

// 预缓存农场周围 radiusKm 内 15 级瓦片；opts={onProgress(done,total),onDone(result)}
function prefetch(radiusKm, opts) {
  opts = opts || {}
  const center = farmCenter()
  if (!center) {
    opts.onDone && opts.onDone({ ok: false, msg: '未获取到农场中心坐标' })
    return
  }
  const tiles = tilesInRadius(center.lat, center.lng, radiusKm, ZOOM)
  const known = _loadKnown()
  const todo = tiles.filter(t => !known[t.key])
  const task = { canceled: false }
  _task = task
  const total = tiles.length
  const already = total - todo.length
  let idx = 0, done = already, failed = 0, reported = false

  function finishAll() {
    if (reported || task.canceled) return
    reported = true
    _writeMeta(center, radiusKm, total)
    opts.onDone && opts.onDone({ ok: true, total: total, downloaded: done - already, cached: already, failed: failed })
  }
  function worker() {
    if (task.canceled) return
    if (idx >= todo.length) { finishAll(); return }
    const t = todo[idx++]
    wx.downloadFile({
      url: tileUrl(t.x, t.y, ZOOM),
      success(res) {
        if (task.canceled) return
        if (res.statusCode === 200) { saveTile(ZOOM, t.x, t.y, res.tempFilePath); done++ }
        else failed++
        opts.onProgress && opts.onProgress(done, total)
        worker()
      },
      fail() {
        if (task.canceled) return
        failed++
        opts.onProgress && opts.onProgress(done, total)
        worker()
      }
    })
  }
  opts.onProgress && opts.onProgress(done, total)
  if (!todo.length) { finishAll(); return }
  for (let i = 0; i < CONC && i < todo.length; i++) worker()
}

function cancel() {
  if (_task) _task.canceled = true
}

function status() {
  const known = _loadKnown()
  let meta = null
  try { meta = JSON.parse(_fs().readFileSync(META(), 'utf8')) } catch (e) { /* 无索引 */ }
  const count = Object.keys(known).length
  return {
    center: (meta && meta.center) || null,
    radiusKm: (meta && meta.radiusKm) || 0,
    zoom: ZOOM,
    count: count,
    total: (meta && meta.total) || 0,
    ready: !!(meta && meta.radiusKm && count >= (meta.total || 1))
  }
}

function clear() {
  if (_task) _task.canceled = true
  const known = _loadKnown()
  const fs = _fs()
  for (const key in known) {
    try { fs.unlinkSync(_path(key)) } catch (e) { /* ignore */ }
  }
  try { fs.unlinkSync(META()) } catch (e) { /* ignore */ }
  _known = {}
}

module.exports = {
  ZOOM, farmCenter, tilesInRadius, tileUrl, getTilePath, saveTile, prefetch, cancel, status, clear
}
