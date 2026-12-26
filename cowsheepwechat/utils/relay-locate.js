// utils/relay-locate.js — 由数据分析估算中继自身的大致坐标与覆盖范围
// 中继无 GPS，但它转发了覆盖范围内设备的定位帧（lorastr 第1段 1/5，第3段 lat,lng），
// 且 positionConverge 的样本 rx[relayId] 记录了「哪些设备帧被这台中继收到」。
// 因此这些设备坐标就是中继覆盖范围内的采样点：中位数为中心，距离分位数为半径，
// 与 range-map 的范围圈 + 中心点口径一致（WGS-84 转 GCJ-02 后交给地图）。

const core = require('./position-converge.js')
const relayChange = require('./relay-change.js')
const { calcDistance, wgs84ToGcj02 } = require('./coord-transform.js')

const MIN_RADIUS = 80      // 范围下限（米），点很集中时也给一个可视圈
const MAX_RADIUS = 5000    // 范围上限（米），LoRa 中继覆盖一般不会超过几公里
// 互相核对的数据量门槛：样本与设备数都够了才给结论，避免数据量不稳定时误判
const MIN_CHECK_SAMPLES = 20
const MIN_CHECK_DEVICES = 3

function quantile(values, f) {
  const a = values.slice().sort((x, y) => x - y)
  if (!a.length) return 0
  const p = f * (a.length - 1)
  return a[Math.floor(p)] + (p - Math.floor(p)) * (a[Math.ceil(p)] - a[Math.floor(p)])
}
const median = a => quantile(a, 0.5)

function fmtWall(t) {
  if (!t) return ''
  const d = new Date(t)
  const p = n => String(n).padStart(2, '0')
  return d.getUTCFullYear() + '/' + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
}

// rows: analysisCache.loadCache 的展平行数组；relayId: 中继设备名
// options.days: 缓存天数（用于提示）；options.relaySet: 中继名集合（排除中继自身当设备）
function locate(rows, relayId, options = {}) {
  const empty = { ok: false, reason: '暂无足够的转发定位样本', count: 0 }
  if (!relayId || !Array.isArray(rows) || !rows.length) return empty

  let model
  try {
    model = core.train({ rows: rows }, options.days || 7, { relaySet: options.relaySet })
  } catch (e) {
    return { ok: false, reason: '数据分析失败：' + (e && e.message ? e.message : '未知错误'), count: 0 }
  }
  const samples = model.samples || []
  if (!samples.length) return empty

  // 与 visitSites 一致的过滤口径：屏蔽已确认移位/漂移前的旧样本，避免把老位置混进来
  const at = samples[samples.length - 1].ts
  const temporary = Object.assign(Object.create(null), model.cuts, model.motion)
  for (const c of (model.changes || [])) temporary[c.name] = c.ts
  const usable = relayChange.filter(samples, temporary, at)

  // 中继收到过、且自身带有效 GPS 的设备定位点
  const pts = []
  for (const s of usable) {
    if (s.lat == null || s.lng == null) continue
    if (!s.rx || !s.rx[relayId]) continue
    pts.push({ lat: s.lat, lng: s.lng, ts: s.ts, id: s.id, r: s.rx[relayId].r })
  }
  if (!pts.length) {
    return { ok: false, reason: '该中继近期没有收到带坐标的设备定位，无法估算', count: 0 }
  }

  const lat = median(pts.map(p => p.lat))
  const lng = median(pts.map(p => p.lng))
  const dists = pts.map(p => calcDistance(lat, lng, p.lat, p.lng))
  const radius = Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, Math.ceil(quantile(dists, 0.9))))
  const g = wgs84ToGcj02(lng, lat)
  const devices = new Set(pts.map(p => p.id))
  const latestTs = pts.reduce((m, p) => Math.max(m, p.ts), 0)
  const rssi = pts.map(p => p.r).filter(v => v != null && isFinite(v))
  const rssiMedian = rssi.length ? Math.round(median(rssi)) : null

  return {
    ok: true,
    lat: lat, lng: lng,
    gcjLat: g.lat, gcjLng: g.lng,
    radius: radius,
    count: pts.length,
    deviceCount: devices.size,
    latestTs: latestTs,
    latestText: fmtWall(latestTs),
    rssiMedian: rssiMedian,
    coordText: lat.toFixed(5) + ', ' + lng.toFixed(5),
    reason: ''
  }
}

// 提取用户手动上报的中继坐标（最新一条）：
// 手动设置提交的是 insertlog "1|中继ID|lat,lng|88|"（upDateDevice=wechat，88 为手动标记）。
// 返回 WGS-84 坐标与 GCJ-02 地图坐标，供核对与地图打点。
function reportedCoord(rows, relayId) {
  if (!relayId || !Array.isArray(rows)) return null
  let best = null
  for (const row of rows) {
    const ls = row && row.lorastr
    if (!ls || ls === '-') continue
    const segs = String(ls).split('|')
    if (segs.length < 4) continue
    const type = (segs[0] || '').trim()
    const id = (segs[1] || '').trim()
    const mark = (segs[3] || '').trim()
    const upd = ((row.upDateDevice || row.updatedevice || '') + '').trim()
    // 手动上报由微信提交（upDateDevice=wechat，lorastr 末段 88/88!），
    // 避免把普通设备定位帧里恰好等于 88 的电量值误判为上报坐标
    if (type !== '1' || id !== relayId || upd !== 'wechat' || !/^88!?$/.test(mark)) continue
    const parts = (segs[2] || '').split(/[,，]\s*/)
    if (parts.length < 2) continue
    const lat = parseFloat(parts[0])
    const lng = parseFloat(parts[1])
    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) continue
    const ts = row._ts || 0
    if (!best || ts >= best.ts) {
      const g = wgs84ToGcj02(lng, lat)
      best = {
        lat: lat, lng: lng, gcjLat: g.lat, gcjLng: g.lng,
        ts: ts, timeText: row.time || '',
        coordText: lat.toFixed(5) + ', ' + lng.toFixed(5)
      }
    }
  }
  return best
}

// 互相核对：上报坐标 vs 数据分析估算坐标
// 数据量不足（样本/设备数未达门槛）时只返回「暂不核对」，不硬给结论；
// 达标后按上报点与分析中心的距离、相对分析半径的关系给出提示。
function crossCheck(analysis, reported, options = {}) {
  const minSamples = options.minSamples || MIN_CHECK_SAMPLES
  const minDevices = options.minDevices || MIN_CHECK_DEVICES
  if (!analysis || !analysis.ok) return { status: 'none', brief: '', text: '暂无分析结果，无法核对' }
  if (!reported) return { status: 'no-report', brief: '未上报坐标', text: '尚未手动上报坐标，可在下方设置后开始核对' }

  const dist = Math.round(calcDistance(analysis.lat, analysis.lng, reported.lat, reported.lng))
  const radius = analysis.radius
  const enough = analysis.count >= minSamples && analysis.deviceCount >= minDevices
  if (!enough) {
    return {
      status: 'insufficient', brief: '数据量不足，暂不核对', dist: dist, radius: radius,
      needSamples: minSamples, needDevices: minDevices,
      count: analysis.count, deviceCount: analysis.deviceCount,
      text: '数据量不足，暂不核对（当前 ' + analysis.count + ' 条 / ' + analysis.deviceCount +
        ' 台设备，需 ≥ ' + minSamples + ' 条且 ≥ ' + minDevices + ' 台设备，请过几天再核对）'
    }
  }

  // 上报点落在分析范围内 → 一致；略超范围 → 留意；明显偏离 → 提示双方复核
  let status, brief, text, advice
  if (dist <= radius) {
    status = 'consistent'
    brief = '上报与分析一致（偏差 ' + dist + ' 米）'
    text = '上报坐标落在分析范围内（偏差 ' + dist + ' 米 ≤ 半径 ' + radius + ' 米），两者一致'
    advice = '当前上报与分析吻合，可继续观察。'
  } else if (dist <= radius * 2) {
    status = 'near'
    brief = '大致吻合（偏差 ' + dist + ' 米）'
    text = '上报坐标略超出分析范围（偏差 ' + dist + ' 米，半径 ' + radius + ' 米），基本吻合'
    advice = '建议结合现场核对，暂无需修改；数据积累后可再确认。'
  } else {
    status = 'far'
    brief = '偏差较大（' + dist + ' 米），请核对'
    text = '上报坐标与分析范围偏差较大（偏差 ' + dist + ' 米，半径 ' + radius + ' 米）'
    advice = '请核对手动上报坐标是否准确，或等待更多定位样本后重新分析。'
  }
  return { status: status, brief: brief, dist: dist, radius: radius, text: text, advice: advice, enough: true }
}

module.exports = { locate, reportedCoord, crossCheck }
