// utils/analysis-cache.js — 数据分析本地缓存
// 下载页统一只下载最近 7 天云端原始日志并缓存到本地文件；
// 落盘后本地切出最近 1/2 天缓存（零额外请求），供各分析页的天数切换读取。

const farm = require('./farm-scope.js')
const changed = () => new Error('登录账号已切换，请重新下载')
const PAGE_LIMIT = 100
const MAX_ROWS = 30000        // 单次最多缓存记录条数（按时间最新优先截断）
const MAX_PAGES = Math.ceil(MAX_ROWS / PAGE_LIMIT)
const DOWNLOAD_DAYS = 7       // 统一下载天数：最近 7 天
const SLICE_DAYS = [1, 2]     // 由 7 天缓存本地切出的短周期缓存
const CACHE_TTL_DAYS = 7     // 缓存有效期：超过 7 天视为过期并删除
const CACHE_FILE_RE = /^analysis_cache_(?:v2_.+_)?(\d+)d\.json$/

function _app() {
  try { return (typeof getApp === 'function') ? getApp() : null } catch (e) { return null }
}
function _apiUrl() {
  const a = _app()
  return (a && a.globalData && a.globalData.api_device_Url) || ''
}

function _now() {
  const a = _app()
  return (a && typeof a.formatTime === 'function') ? a.formatTime() : ''
}

// 墙面时间 → Date.UTC 毫秒（与 battery-chart.js 一致，显示时用 getUTC* 还原）
function parseWallTime(s) {
  const m = String(s || '').match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/)
  if (!m) return 0
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))
}

function cachePath(days, owner = farm.owner()) {
  return wx.env.USER_DATA_PATH + '/analysis_cache_v2_' + farm.filePart(owner) + '_' + days + 'd.json'
}

// 即使缓存文件在同一秒被相同长度的新日志覆盖，范围页也要重新分析。
const changes = Object.create(null)
function generation(days, owner = farm.owner()) {
  const k = 'rangeLogGen_' + owner + '_' + days
  return changes[k] || wx.getStorageSync(k) || 0
}
function invalidate(days, owner) {
  const k = 'rangeLogGen_' + owner + '_' + days
  const next = Math.max(Date.now(), Number(generation(days, owner)) + 1)
  changes[k] = next
  try { wx.setStorageSync(k, next) } catch (_) {}
}

function saveCache(days, rows, cb, source, ctx = farm.context()) {
  if (!farm.same(ctx) || (source && source.owner && source.owner !== ctx.key)) {
    if (cb) cb(changed())
    return
  }
  const payload = {
    days: days,
    owner: ctx.key,
    fetchedAt: source ? source.fetchedAt : _now(),
    fetchedAtMs: source ? source.fetchedAtMs : Date.now(),
    count: rows.length,
    rows: rows
  }
  try {
    wx.getFileSystemManager().writeFile({
      filePath: cachePath(days, ctx.key),
      data: JSON.stringify(payload),
      encoding: 'utf8',
      success: () => {
        invalidate(days, ctx.key)
        if (cb) farm.same(ctx) ? cb(null, payload) : cb(changed())
      },
      fail: (err) => cb && cb(err)
    })
  } catch (e) {
    cb && cb(e)
  }
}

// 缓存是否超过 7 天（无时间戳也按过期处理）
function isExpired(payload) {
  if (!payload || !payload.fetchedAtMs) return true
  return (Date.now() - payload.fetchedAtMs) > CACHE_TTL_DAYS * 86400000
}

function deleteCache(days, cb, ctx = farm.context()) {
  if (!farm.same(ctx)) { if (cb) cb(changed()); return }
  try {
    wx.getFileSystemManager().unlink({
      filePath: cachePath(days),
      success: () => cb && cb(null),
      fail: () => cb && cb(null)   // 文件不存在也算删除成功
    })
  } catch (e) {
    cb && cb(null)
  }
}

// 读取缓存；若超过 7 天则删除并当作无缓存
function loadCache(days, cb) {
  const ctx = farm.context()
  if (!ctx) { if (cb) cb(changed()); return }
  try {
    wx.getFileSystemManager().readFile({
      filePath: cachePath(days),
      encoding: 'utf8',
      success: (res) => {
        if (!farm.same(ctx)) { if (cb) cb(changed()); return }
        let payload
        try { payload = JSON.parse(res.data) } catch (e) { payload = null }
        if (!payload || !Array.isArray(payload.rows) || isExpired(payload)) {
          deleteCache(days, () => cb && cb(null))
          return
        }
        if (payload.owner !== ctx.key || payload.days !== days) { cb && cb(null, null); return }
        cb && cb(null, payload)
      },
      fail: err => {
        // 旧版以用户名和 wechatid 为联合键。仅从完全匹配的旧缓存接续，不改动原文件。
        if (!farm.same(ctx) || !ctx.legacy) return cb && cb(err)
        wx.getFileSystemManager().readFile({
          filePath: cachePath(days, ctx.legacy), encoding: 'utf8',
          success: res => {
            if (!farm.same(ctx)) return cb && cb(changed())
            let old
            try { old = JSON.parse(res.data) } catch (_) {}
            if (!old || old.owner !== ctx.legacy || old.days !== days || !Array.isArray(old.rows) || isExpired(old)) {
              return cb && cb(null, null)
            }
            cb && cb(null, { ...old, owner: ctx.key })
          },
          fail: () => cb && cb(err)
        })
      }
    })
  } catch (e) {
    cb && cb(e)
  }
}

// 启动时清理所有超过 7 天的缓存文件
function cleanExpiredCaches(cb) {
  let fs
  try { fs = wx.getFileSystemManager() } catch (e) { cb && cb(); return }
  let files
  try { files = fs.readdirSync(wx.env.USER_DATA_PATH) } catch (e) { cb && cb(); return }
  const ctx = farm.context()
  if (!ctx) { cb && cb(); return }
  const prefix = 'analysis_cache_v2_' + farm.filePart(ctx.key) + '_'
  const targets = (files || []).filter(f => [1,2,7].some(d=>f === prefix + d + 'd.json'))
  let done = 0
  const finish = () => { if (++done >= targets.length) cb && cb() }
  if (!targets.length) { cb && cb(); return }
  targets.forEach(f => {
    const full = wx.env.USER_DATA_PATH + '/' + f
    fs.readFile({
      filePath: full,
      encoding: 'utf8',
      success: (res) => {
        let payload
        try { payload = JSON.parse(res.data) } catch (e) { payload = null }
        if (!farm.same(ctx)) { finish(); return }
        if (!payload || isExpired(payload)) {
          fs.unlink({ filePath: full, success: finish, fail: finish })
        } else {
          finish()
        }
      },
      fail: finish
    })
  })
}

// 展平单条云端记录（与 cloud-records.js parseRecordList 一致）
function flattenRow(record) {
  const attr = {}
  if (record.attributes && Array.isArray(record.attributes)) {
    record.attributes.forEach(i => { attr[i.columnName] = i.columnValue })
  }
  if (record.primaryKey && Array.isArray(record.primaryKey)) {
    record.primaryKey.forEach(i => { attr[i.name] = i.value })
  }
  const deviceId = attr.deviceId || attr.deviceid || record.deviceId || record.deviceid || '-'
  const upDateDevice = attr.upDateDevice || attr.updatedevice || record.upDateDevice || record.updatedevice || '-'
  const lorastr = attr.lorastr || record.lorastr || '-'
  const time = attr.time || record.time || '-'
  const rssi = attr.rssi != null ? attr.rssi : (record.rssi != null ? record.rssi : '')
  const snr = attr.snr != null ? attr.snr : (record.snr != null ? record.snr : '')
  const msgType = lorastr && lorastr !== '-' ? (lorastr.split('|')[0] || '-') : '-'
  return {
    time: time, deviceId: deviceId, upDateDevice: upDateDevice,
    lorastr: lorastr, rssi: rssi, snr: snr, msgType: msgType,
    _ts: parseWallTime(time)
  }
}

// 一行缓存记录的身份键：用于增量下载时判断是否已到达上次缓存的位置
function rowKey(row) {
  return [row.time, row.deviceId, row.upDateDevice, row.lorastr].join('|')
}

// 同一农场的多份日志分别存储，只在范围页读取时合并。用户指定天数时仍遵守取样范围。
// 版本信息也纳入预览键，更新 1 天缓存会让旧的 7 天结果失效。
function relatedFiles(days, ctx) {
  const out = []
  if (!ctx || !days) return out
  for (const d of [1,2,7]) {
    if (d === days) continue
    try {
      const fs = wx.getFileSystemManager()
      const raw = fs.statSync(cachePath(d,ctx.key))
      const st = raw.stats || raw
      if (st.size) out.push([d,st.size,st.lastModifiedTime || st.mtimeMs || 0,generation(d,ctx.key)])
    } catch (_) { /* 没有该天数的缓存 */ }
  }
  return out
}
function rangeStamp(days) {
  return JSON.stringify(relatedFiles(days,farm.context()))
}
function loadForRange(days, now, callback) {
  const ctx = farm.context()
  module.exports.loadCache(days,(err,main) => {
    if (!farm.same(ctx)) return callback(changed())
    if (err || !main || !Array.isArray(main.rows)) return callback(err,main)
    const rest = relatedFiles(days,ctx)
    if (!rest.length) return callback(null,main)
    const seen = new Set(main.rows.map(rowKey))
    const rows = main.rows.slice()
    const cutoff = now - days * 86400000
    function next() {
      if (!farm.same(ctx)) return callback(changed())
      if (!rest.length) {
        rows.sort((a,b)=>b._ts-a._ts)
        return callback(null,Object.assign({},main,{rows,count:rows.length,
          supplemental:rows.length-main.rows.length, fetchedAt:main.fetchedAt,
          fetchedAtMs:main.fetchedAtMs}))
      }
      const d = rest.shift()[0]
      module.exports.loadCache(d,(error,payload) => {
        if (!farm.same(ctx)) return callback(changed())
        if (!error && payload && payload.owner === ctx.key && Array.isArray(payload.rows)) {
          for (const row of payload.rows) {
            if (!row || !(row._ts >= cutoff && row._ts <= now+120000)) continue
            const key = rowKey(row)
            if (!seen.has(key)) { rows.push(row); seen.add(key) }
          }
        }
        next()
      })
    }
    next()
  })
}

// 把 7 天缓存按时间切出最近 1/2 天并写入各自缓存文件（本地操作，不请求云端），
// 让电池健康/上报状态/高级分析等页面的「1/2/7 天」切换都有数据可读。
function _writeSlices(payload, ctx, cb) {
  if (!payload || !Array.isArray(payload.rows)) { cb && cb(); return }
  const nowWall = parseWallTime(payload.fetchedAt) || parseWallTime(_now())
  let left = SLICE_DAYS.length
  const step = () => { if (--left <= 0) cb && cb() }
  SLICE_DAYS.forEach(d => {
    const cutoff = nowWall - d * 86400000
    const rows = payload.rows.filter(r => !isNaN(r._ts) && r._ts >= cutoff)
    saveCache(d, rows, () => step(), payload, ctx)
  })
}

// 旧版只下载过 7 天缓存时补写 1/2 天派生缓存；已有短周期缓存则跳过。
function ensureSlices(cb) {
  const ctx = farm.context()
  if (!ctx) { cb && cb(); return }
  let fs
  try { fs = wx.getFileSystemManager() } catch (e) { cb && cb(); return }
  let missing = false
  for (const d of SLICE_DAYS) {
    try { fs.statSync(cachePath(d, ctx.key)) } catch (_) { missing = true }
  }
  if (!missing) { cb && cb(); return }
  loadCache(DOWNLOAD_DAYS, (err, payload) => {
    if (err || !payload || !Array.isArray(payload.rows)) { cb && cb(); return }
    _writeSlices(payload, ctx, cb)
  })
}

// 拉取最近 days 天全部云端数据并写入本地缓存；
// 网络库为顺序（追加）存储、接口按最新在前返回：若已有同天数缓存，
// 一旦翻到已缓存的记录即停止下载，把新数据并入旧缓存，避免重复拉取。
// 最多缓存 MAX_ROWS 条（最新优先），达到上限时 payload.truncated=true。
function fetchAndCache(days, onProgress, cb, opts) {
  const ctx = farm.context()
  if (!ctx) { if (cb) cb(changed()); return }
  const cutoff = parseWallTime(_now()) - days * 86400000
  const start = (oldRows, stopKeys) => {
    const acc = []
    const seen = new Set()
    _fetchPage(ctx, 0, cutoff, acc, seen, stopKeys, onProgress, MAX_ROWS, (err, empty, truncated) => {
      if (err) { cb && cb(err); return }
      let merged = empty ? [] : acc.concat(oldRows.filter(r => !seen.has(rowKey(r))))
      merged.sort((a, b) => b._ts - a._ts)
      if (merged.length > MAX_ROWS) { merged = merged.slice(0, MAX_ROWS); truncated = true }
      saveCache(days, merged, (err2, payload) => {
        if (err2) { cb && cb(err2); return }
        if (payload) {
          payload.incremental = !empty && stopKeys.size > 0
          payload.truncated = !!truncated
          payload.maxRows = MAX_ROWS
        }
        if (days === DOWNLOAD_DAYS && payload) {
          _writeSlices(payload, ctx, () => cb && cb(null, payload))
        } else {
          cb && cb(null, payload)
        }
      }, null, ctx)
    })
  }
  if (opts && opts.force) return start([], new Set())
  loadCache(days, (err, payload) => {
    if (!farm.same(ctx)) { if (cb) cb(changed()); return }
    const oldRows = (!err && payload && Array.isArray(payload.rows))
      ? payload.rows.filter(r => !isNaN(r._ts) && r._ts >= cutoff)
      : []
    start(oldRows, new Set(oldRows.map(rowKey)))
  })
}

function _fetchPage(ctx, page, cutoff, acc, seen, stopKeys, onProgress, maxRows, cb) {
  if (!farm.same(ctx)) { cb(changed()); return }
  wx.request({
    url: _apiUrl(),
    method: 'POST',
    data: {
      action: 'getlastlog',
      info: { page: page, limit: PAGE_LIMIT, wechatid: ctx.wid },
      time: _now()
    },
    timeout: 15000,
    success(res) {
      if (!farm.same(ctx)) { cb(changed()); return }
      const rawList = Array.isArray(res.data) ? res.data : (res.data && res.data.data)
      if ((res.statusCode && res.statusCode !== 200) || !Array.isArray(rawList) ||
          (res.data && res.data.status && res.data.status !== 'success')) {
        cb && cb(new Error('日志接口未返回记录列表'))
        return
      }
      let pageMaxMs = -Infinity
      let hit = false
      for (let i = 0; i < rawList.length; i++) {
        if (!rawList[i] || typeof rawList[i] !== 'object') return cb(new Error('日志记录格式异常'))
        let row
        try { row = flattenRow(rawList[i]) }
        catch (_) { return cb(new Error('日志格式异常，旧缓存未覆盖')) }
        if (!isNaN(row._ts)) pageMaxMs = Math.max(pageMaxMs, row._ts)
        const id = String(row.lorastr).split('|')[1] || row.deviceId
        if (!farm.accepts(ctx, id) || isNaN(row._ts) || row._ts < cutoff) continue
        const key = rowKey(row)
        // 命中旧记录后仍核对本页其余行，以免同批到达的其他中继漏收
        if (stopKeys && stopKeys.size && stopKeys.has(key)) { hit = true; continue }
        if (seen.has(key)) continue
        seen.add(key)
        acc.push(row)
      }
      const capped = acc.length >= maxRows
      const done = hit || capped || rawList.length < PAGE_LIMIT ||
        (pageMaxMs > -Infinity && pageMaxMs < cutoff) ||
        (page + 1 >= MAX_PAGES)
      onProgress && onProgress(acc.length)
      if (page === 0 && rawList.length && !(pageMaxMs > 0)) return cb && cb(new Error('日志缺少有效时间'))
      if (done) {
        cb && cb(null, page === 0 && rawList.length === 0, capped && !hit)
      } else {
        _fetchPage(ctx, page + 1, cutoff, acc, seen, stopKeys, onProgress, maxRows, cb)
      }
    },
    fail(err) {
      console.error('[分析缓存] 拉取失败:', err)
      cb && cb(err)
    }
  })
}

// 判断已有更长天数缓存能否派生出目标天数：
//   数据按时间倒序存放，长缓存已完整覆盖短天数区间 → 按 cutoff 切出即可，无需重复下载
//   要求：① 源缓存天数 > 目标天数；② 源缓存本身新鲜（下载时刻距今 ≤ DERIVE_FRESH_MS）；
//         ③ 源缓存实际最早数据 ≤ 目标 cutoff（确保时间跨度真的覆盖到）
const DERIVE_FRESH_MS = 2 * 3600000   // 源缓存下载时刻超过 2 小时视为不够新，改走正常下载

function deriveCache(targetDays, cb) {
  const ctx = farm.context()
  if (!ctx) { if (cb) cb(changed()); return }
  const cutoff = parseWallTime(_now()) - targetDays * 86400000
  const now = Date.now()
  let fs
  try { fs = wx.getFileSystemManager() } catch (e) { cb && cb(null, null); return }
  let files
  try { files = fs.readdirSync(wx.env.USER_DATA_PATH) } catch (e) { cb && cb(null, null); return }
  const cands = (files || []).map(f => {
    const m = String(f).match(CACHE_FILE_RE)
    return m && cachePath(Number(m[1]), ctx.key) === wx.env.USER_DATA_PATH + '/' + f ? { days: Number(m[1]), file: f } : null
  }).filter(x => x && x.days > targetDays).sort((a, b) => b.days - a.days)

  let idx = 0
  function tryNext() {
    if (!farm.same(ctx)) { cb && cb(changed()); return }
    if (idx >= cands.length) { cb && cb(null, null); return }
    const c = cands[idx++]
    loadCache(c.days, (err, payload) => {
      if (err || !payload || !Array.isArray(payload.rows)) { tryNext(); return }
      // 新鲜度：缓存是多久前下载的（而非设备最后上报时间，设备离线不影响覆盖判断）
      if (!payload.fetchedAtMs || (now - payload.fetchedAtMs) > DERIVE_FRESH_MS) { tryNext(); return }
      let minTs = Infinity
      for (let i = 0; i < payload.rows.length; i++) {
        const t = payload.rows[i]._ts
        if (!isNaN(t) && t < minTs) minTs = t
      }
      // 覆盖度：源缓存最早记录要早于目标截止时间
      if (!(minTs <= cutoff)) { tryNext(); return }
      const sliced = payload.rows.filter(r => !isNaN(r._ts) && r._ts >= cutoff)
      saveCache(targetDays, sliced, (err2, saved) => {
        cb && cb(err2 || null, err2 ? null : saved)
      }, payload, ctx)
    })
  }
  tryNext()
}

// 电量归一：0~1 小数或 0~100 百分比 → 0~1，无效返回 null
function parseBatteryValue(v) {
  if (v === null || v === undefined || v === '') return null
  const n = parseFloat(v)
  if (isNaN(n) || n <= 0) return null
  return n > 1 ? n / 100 : n
}

// 从展平后的缓存行提取电量点：{ deviceId, t(ms), pct }
// 口径与 battery-chart.js 一致：对时2/定位1/跟踪5，电量在 parts[3]；
// 实际设备ID在 parts[1]（中继转发时 deviceId 是中继）
function extractBatteryPoints(rows) {
  const out = []
  ;(rows || []).forEach((row) => {
    const lorastr = row.lorastr || ''
    if (!lorastr || lorastr === '-') return
    const parts = String(lorastr).split('|')
    const type = parts[0]
    if (type !== '1' && type !== '2' && type !== '5') return

    const deviceId = parts[1] || (row.deviceId && row.deviceId !== '-' ? row.deviceId : '')
    if (!deviceId) return

    let t = 0
    if (type === '2' && parts.length >= 3) {
      const n = parseInt(parts[2], 10)
      if (!isNaN(n) && n > 0) t = n < 1e10 ? n * 1000 : n
    }
    const timeMs = parseWallTime(row.time)
    if (!t && timeMs > 0) t = timeMs
    if (!t || isNaN(t)) return

    const b = parts.length >= 4 ? parseBatteryValue(parts[3]) : null
    if (b === null) return
    out.push({ deviceId: deviceId, t: t, pct: Math.round(b * 1000) / 10 })
  })
  return out
}

// 从展平后的缓存行提取「上报事件」，供上报状态分析使用。
// 只统计 1=定位 / 2=对时 两种帧（与 config/report-interval.js 口径一致），其余全部忽略
// 只有对时帧(2)能算对时偏差：|设备时间(parts[2]) - 服务器接收时间(time)|
// 实际设备ID在 parts[1]（中继转发时 row.deviceId 是中继）
function extractReportPoints(rows) {
  const out = []
  const MIN_T = Date.UTC(2020, 0, 1)
  const MAX_T = Date.now() + 2 * 86400000
  ;(rows || []).forEach((row) => {
    const lorastr = row.lorastr || ''
    if (!lorastr || lorastr === '-') return
    const parts = String(lorastr).split('|')
    const type = parts[0]
    // 只保留定位(1) / 对时(2)，其余类型（3/5/6/8...）一律忽略
    if (type !== '1' && type !== '2') return

    const deviceId = parts[1] || (row.deviceId && row.deviceId !== '-' ? row.deviceId : '')
    if (!deviceId) return

    const ts = parseWallTime(row.time)
    if (!ts || isNaN(ts) || ts < MIN_T || ts > MAX_T) return

    let delta = null
    let deviceTs = 0
    if (type === '2' && parts.length >= 3) {
      const n = parseInt(parts[2], 10)
      if (!isNaN(n) && n > 0) {
        deviceTs = n < 1e10 ? n * 1000 : n
        delta = Math.abs(deviceTs - ts)
      }
    }

    let hasValidGps = null
    if (type === '1') {
      const coord = parts[2] || ''
      const c = coord.split(',')
      const lat = parseFloat(c[0])
      const lng = parseFloat(c[1])
      hasValidGps = !(isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0))
    }

    out.push({
      deviceId: deviceId,
      ts: ts,
      type: type,
      delta: delta,
      deviceTs: deviceTs,
      hasValidGps: hasValidGps,
      rssi: row.rssi,
      snr: row.snr
    })
  })
  return out
}

module.exports = {
  generation,
  loadForRange,
  rangeStamp,
  isExpired,
  cachePath: cachePath,
  saveCache: saveCache,
  loadCache: loadCache,
  deleteCache: deleteCache,
  cleanExpiredCaches: cleanExpiredCaches,
  flattenRow: flattenRow,
  fetchAndCache: fetchAndCache,
  deriveCache: deriveCache,
  ensureSlices: ensureSlices,
  MAX_ROWS: MAX_ROWS,
  DOWNLOAD_DAYS: DOWNLOAD_DAYS,
  parseWallTime: parseWallTime,
  parseBatteryValue: parseBatteryValue,
  extractBatteryPoints: extractBatteryPoints,
  extractReportPoints: extractReportPoints
}
