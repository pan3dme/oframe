// 统一管理所有地图页的腾讯高清卫星瓦片叠加。
// 开关存于 setting_hd_map（默认开启），由设置页控制。
// 各地图页在 onLoad 调用 install(this, mapId) 即可获得一致的瓦片行为。
// 使用腾讯卫星瓦片（与开发工具原生底图同源），解决 iPhone 原生底图/高德旧图源不一致问题。

const KEY = 'setting_hd_map'
const THRESHOLD = 15   // 15 级以上才叠加高清瓦片，低缩放仅用原生底图
const MAX_ZOOM = 18    // 腾讯卫星瓦片最高 18 级
const tileCache = require('./hd-tile-cache.js')

function enabled() {
  try {
    const v = wx.getStorageSync(KEY)
    if (v === '' || v === undefined || v === null) return true
    return v === true || v === 'true'
  } catch (e) { return true }
}

function setEnabled(v) {
  wx.setStorageSync(KEY, !!v)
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

// 腾讯卫星瓦片：路径参数需要 x>>4 / reverseY>>4，且文件名使用反置 y。
function tileUrl(x, y, z) {
  const n = Math.pow(2, z)
  const reverseY = n - 1 - y
  const sx = Math.floor(x / 16)
  const sy = Math.floor(reverseY / 16)
  const s = (x + y) % 4
  return 'https://p' + s + '.map.gtimg.com/sateTiles/' + z + '/' + sx + '/' + sy + '/' + x + '_' + reverseY + '.jpg?version=400'
}

function tileKey(EZ, x, y) { return EZ + '_' + x + '_' + y }
function overlayId(EZ, x, y) { return 9000 + ((EZ * 1000000 + x * 10000 + y) % 98000) }

function clear(page) {
  const mapCtx = wx.createMapContext(page._hdMapId, page)
  if (page._tileCache) {
    for (const key in page._tileCache) mapCtx.removeGroundOverlay({ id: page._tileCache[key].id })
    page._tileCache = {}
  }
  page._lastOverlayKey = ''
}

function loadTiles(page, lat, lng, zoom) {
  if (!enabled() || page._unloaded) return
  const EZ = Math.max(8, Math.min(MAX_ZOOM, Math.floor(zoom)))
  const center = latLngToTile(lat, lng, EZ)
  // 5x5 瓦片足够覆盖当前视口并留出拖动余量，避免一次下载 49 片造成卡顿。
  const range = EZ <= 9 ? 1 : 2
  const newTiles = [], newSet = {}
  for (let dx = -range; dx <= range; dx++) {
    for (let dy = -range; dy <= range; dy++) {
      const tx = center.x + dx, ty = center.y + dy
      const key = tileKey(EZ, tx, ty)
      newTiles.push({ x: tx, y: ty, key: key })
      newSet[key] = true
    }
  }

  const seq = page._tileSeq = (page._tileSeq || 0) + 1
  page._refreshingTiles = true
  if (page._refreshTimeout) clearTimeout(page._refreshTimeout)
  page._refreshTimeout = setTimeout(() => { page._refreshingTiles = false }, 30000)

  const mapCtx = wx.createMapContext(page._hdMapId, page)
  if (!page._tileCache) page._tileCache = {}
  for (const oldKey in page._tileCache) {
    if (!newSet[oldKey]) {
      mapCtx.removeGroundOverlay({ id: page._tileCache[oldKey].id })
      delete page._tileCache[oldKey]
    }
  }
  const todo = newTiles.filter(t => !page._tileCache[t.key])
  if (!todo.length) { page._refreshingTiles = false; return }

  let done = 0, failed = 0
  const total = todo.length
  function finish(isFail) {
    if (page._unloaded || seq !== page._tileSeq) return
    if (isFail) failed++
    if (++done < total) return
    page._refreshingTiles = false
    if (page._refreshTimeout) { clearTimeout(page._refreshTimeout); page._refreshTimeout = null }
    if (failed >= total) {
      wx.showToast({ title: '高清瓦片下载失败：请检查 downloadFile 合法域名', icon: 'none', duration: 3000 })
    }
  }
  todo.forEach(t => {
    const bounds = tileToBounds(t.x, t.y, EZ)
    const id = overlayId(EZ, t.x, t.y)
    function addOverlay(src) {
      if (page._unloaded || seq !== page._tileSeq || !enabled()) return
      mapCtx.addGroundOverlay({
        id, src: src, bounds, opacity: 1, zIndex: 1000 + (t.x + t.y) % 100,
        success() { page._tileCache[t.key] = { id, bounds } },
        fail() { /* 单片失败忽略 */ }
      })
      finish()
    }
    // 优先命中本地持久化缓存；使用独立目录避免命中旧高德缓存。
    const local = tileCache.getTilePath(EZ, t.x, t.y)
    if (local) return addOverlay(local)
    const url = tileUrl(t.x, t.y, EZ)
    wx.downloadFile({
      url: url,
      success(res) {
        if (page._unloaded || seq !== page._tileSeq || !enabled()) return
        if (res.statusCode !== 200) return finish(true)
        tileCache.saveTile(EZ, t.x, t.y, res.tempFilePath)
        addOverlay(res.tempFilePath)
      },
      fail() {
        // 下载接口被域名限制时，尝试直接交给地图组件加载网络图片。
        if (page._unloaded || seq !== page._tileSeq || !enabled()) return
        addOverlay(url)
      }
    })
  })
}

function refresh(page, lat, lng, zoom) {
  if (!enabled() || page._unloaded) { clear(page); return }
  const key = lat.toFixed(4) + ',' + lng.toFixed(4) + ',' + zoom
  if (page._lastOverlayKey === key) return
  page._lastOverlayKey = key
  if (zoom < THRESHOLD) { clear(page); return }
  if (page.data && page.data.isSatellite === false) page.setData({ isSatellite: true })
  loadTiles(page, lat, lng, zoom)
}

// 按当前视野中心与缩放刷新；供 onRegionChange/开关切换后调用
function refreshRegion(page, fallbackScale) {
  if (!enabled() || page._unloaded) return
  const mapCtx = wx.createMapContext(page._hdMapId, page)
  mapCtx.getRegion({
    success(region) {
      if (!region || !region.southwest || !region.northeast) return
      const sw = region.southwest, ne = region.northeast
      const cLat = (parseFloat(sw.latitude) + parseFloat(ne.latitude)) / 2
      const cLng = (parseFloat(sw.longitude) + parseFloat(ne.longitude)) / 2
      mapCtx.getScale({
        success: r => refresh(page, cLat, cLng, r.scale),
        fail: () => refresh(page, cLat, cLng, fallbackScale || (page.data && (page.data.nativeScale || page.data.scale)) || 15)
      })
    }
  })
}

// 在页面 onLoad 调用，注入统一瓦片方法并挂钩 onShow/onUnload/onReady
function install(page, mapId) {
  if (page._hdInstalled) return
  page._hdInstalled = true
  page._hdMapId = mapId
  page._tileCache = {}
  page._tileSeq = 0
  page._refreshingTiles = false
  page._lastOverlayKey = ''

  page._latLngToTile = latLngToTile
  page._tileToBounds = tileToBounds
  page._buildAmapUrl = tileUrl
  page._tileKey = tileKey
  page._tileOverlayId = overlayId
  page._loadOverlayTile = (lat, lng, zoom) => loadTiles(page, lat, lng, zoom)
  page._refreshOverlays = (lat, lng, zoom) => refresh(page, lat, lng, zoom)
  page._clearAllOverlays = () => clear(page)
  page._hdRefreshRegion = (fallback) => refreshRegion(page, fallback)

  const origShow = page.onShow
  page.onShow = function() {
    if (origShow) origShow.apply(this, arguments)
    if (!enabled()) this._clearAllOverlays()
    else if (this._hdReady) { this._lastOverlayKey = ''; this._hdRefreshRegion() }
  }
  const origReady = page.onReady
  page.onReady = function() {
    if (origReady) origReady.apply(this, arguments)
    this._hdReady = true
    if (enabled()) this._hdRefreshRegion()
  }
  const origUnload = page.onUnload
  page.onUnload = function() {
    this._tileSeq = (this._tileSeq || 0) + 1
    if (this._refreshTimeout) clearTimeout(this._refreshTimeout)
    this._clearAllOverlays()
    if (origUnload) origUnload.apply(this, arguments)
  }
}

module.exports = { KEY, enabled, setEnabled, install, refresh, refreshRegion, clear }
