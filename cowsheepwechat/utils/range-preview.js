// 保留一个农场的一份已计算模型。另存小型摘要，重启后重看设备也无需解析数万行。
// 结果缓存可以随时丢失，不参与训练、同步或恢复。
const farm = require('./farm-scope.js')
const logs = require('./analysis-cache.js')
const store = require('./range-store.js')
const VERSION = 6
let hot = null

function pathFor(owner, days) {
  return wx.env.USER_DATA_PATH + '/range_view_' + farm.filePart(owner) + '_' + days + '.json'
}
function stamp(days, start, relays, bleToken = '') {
  const ctx = farm.context()
  if (!ctx || start !== store.startTime()) return ''
  try {
    const fs = wx.getFileSystemManager()
    if (!fs.statSync || (start && store.revision() && !store.hasPrimary())) return ''
    let path = '', size = 0, modified = 0
    if (days) {
      path = logs.cachePath(days, ctx.key)
      let info
      try { info = fs.statSync(path) } catch (_) {
        path = logs.cachePath(days, ctx.legacy)
        info = fs.statSync(path)
      }
      info = info.stats || info
      size = info.size
      modified = info.lastModifiedTime || info.mtimeMs || info.mtime || logs.generation(days)
      if (!size || !modified) return ''
    } else if (!bleToken) {
      return ''
    }
    return JSON.stringify([VERSION, ctx.key, days, path, size, modified, logs.generation(days), [bleToken,logs.rangeStamp(days)],
      start, store.revision(), store.cutoffs(start), store.dismissed(start), Object.keys(relays).sort()])
  } catch (_) { return '' }
}
function sameLog(a,b) {
  return JSON.stringify(JSON.parse(a).slice(0,9)) === JSON.stringify(JSON.parse(b).slice(0,9))
}
function available(header, token) {
  return header && header.token === token && header.fetchedAtMs > 0 &&
    !logs.isExpired(header) && header.owner === farm.owner()
}
function find(days, token, wanted) {
  if (!token) return null
  if (hot && available(hot.header, token)) return hot
  if (hot && hot.header.owner !== farm.owner()) hot = null
  try {
    const path = pathFor(farm.owner(), days)
    const fs = wx.getFileSystemManager()
    const header = JSON.parse(fs.readFileSync(path, 'utf8'))
    if (!available(header, token) || !header.model || header.model.days !== days || !header.results ||
        !header.model.lastEvent || !Array.isArray(header.model.relayList) || !header.model.stats) return null
    if (!wanted || !Object.prototype.hasOwnProperty.call(header.results, wanted) ||
        header.results[wanted].deviceId !== wanted || !Array.isArray(header.results[wanted].areas)) return null
    return { header, model: header.model, disk: true }
  } catch (_) { return null }
}
function remember(model, payload, token) {
  if (!token || !payload.fetchedAtMs || logs.isExpired(payload)) return null
  const results = Object.create(null)
  if (hot && available(hot.header, token)) Object.assign(results, hot.header.results)
  else {
    // 重启后打开新设备，保留同一份日志里其他设备的已算结果。
    try {
      const prior = JSON.parse(wx.getFileSystemManager().readFileSync(pathFor(payload.owner, model.days), 'utf8'))
      if (available(prior, token) && prior.results && Object.keys(prior.results).length <= 24) {
        for (const k of Object.keys(prior.results)) {
          const r = prior.results[k]
          if (r && r.deviceId === k && Array.isArray(r.areas) && Array.isArray(r.tips) && r.rx) results[k] = r
        }
      }
    } catch (_) {}
  }
  const lastEvent = Object.create(null)
  for (const id of Object.keys(model.lastEvent)) lastEvent[id] = { type: model.lastEvent[id].type }
  const header = { owner: payload.owner, token, fetchedAt: payload.fetchedAt, fetchedAtMs: payload.fetchedAtMs,
    recentCount:payload.recentCount || 0, supplemental:payload.supplemental || 0,
    model: { days: model.days, start: model.start, lastEvent, stats: model.stats,
      relayList: model.relayList, changes: model.changes }, results }
  hot = { model, header }
  return hot
}
function saveResult(entry, id, r) {
  if (!entry || entry.disk || !r || entry !== hot || entry.header.owner !== farm.owner()) return
  const h = entry.header
  if (h.results[id]) return
  const keys = Object.keys(h.results)
  if (keys.length >= 24) delete h.results[keys[0]]
  h.results[id] = r
  try {
    const data = JSON.stringify(h)
    if (data.length > 256000) return
    wx.getFileSystemManager().writeFile({
      filePath: pathFor(h.owner, h.model.days), data, encoding: 'utf8', fail() {}
    })
  } catch (_) { /* 仅保留内存缓存 */ }
}
function forget() { hot = null }
module.exports = { sameLog, stamp, find, remember, saveResult, forget }
