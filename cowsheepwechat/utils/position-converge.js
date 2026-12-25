// utils/position-converge.js — 位置范围「离线训练 / 在线推理」引擎
//
// 设计范式同 YOLO 的训练/推理分离：
//   训练(train)：慢慢跑全量缓存 → 每台设备收敛出稳定位置 + RSSI 指纹样本库 → 一次性序列化存盘
//   推理(infer)：进入页面选设备时只读模型里该设备那一条，O(1) 出范围圆圈，不重扫原始日志
//
// 算法要点（适配"GPS 大概率几米级、小概率飞远" + "中继共址→未来分散固定"）：
//   - GPS 收敛：网格密度峰找最密核 + 几何中位数(Weiszfeld) + 时间加权 + 变点分段
//   - 空间分集自检：中继共址时自动退化为纯 GPS 收敛(档位A)，不硬套 RSSI
//   - 分集足够 + 样本够：启用 RSSI 指纹加权 KNN 自训练(档位B)，GPS 准点当标签
//   - 新缓存到达才触发重训；模型带 cacheKey 校验
const { calcDistance, wgs84ToGcj02 } = require('./coord-transform.js')

const MODEL_VERSION = 1
const MIN_T = Date.UTC(2020, 0, 1)
const MAX_FUTURE_MS = 2 * 86400000
const CIRCLE_R_MIN = 15             // 米级 GPS 的半径下限（不再硬设 120m）
const CIRCLE_R_MAX = 3000
const DENSE_GRID_M = 20             // 最密核网格边长（米）
const DENSE_CORE_R = 45             // 最密核半径（米）
const TIME_DECAY_TAU = 7 * 86400000 // 时间加权衰减常数（7天）
const TIME_DRIFT_PER_HOUR = 60      // 距最后 GPS 每小时不确定性增量（米）
const TIME_DRIFT_CAP = 800
const CHANGEPOINT_GAP_M = 150       // 变点分段：前后段中心相差超过此值视为设备搬家
const MAX_SAMPLES_PER_DEV = 200     // 单设备指纹样本库上限（聚类抽样，控制模型体积）
const REPORT_WINDOW_MS = 10 * 1000  // 同一次上报经多中继转发的到达窗口（与 report-interval.js 一致）
const GPS_CONV_K = 2.0              // GPS 半径随内点数收敛系数（1 + K/√n → 1）
const FP_CONV_K = 3.0               // 指纹半径随样本数收敛系数

function _median(arr) {
  if (!arr || !arr.length) return 0
  const s = arr.slice().sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

function _quantile(arr, q) {
  if (!arr || !arr.length) return 0
  const s = arr.slice().sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))
  return s[idx]
}

function _validCoord(lat, lng) {
  if (!isFinite(lat) || !isFinite(lng)) return false
  if (lat === 0 && lng === 0) return false
  if (lat < 1 || lat > 80 || lng < 70 || lng > 140) return false
  return true
}

// 局部米坐标（相对参考点，用于网格密度峰）
function _toMeters(lat, lng, refLat, refLng) {
  const mPerLat = 111320
  const mPerLng = 111320 * Math.cos(refLat * Math.PI / 180)
  return { x: (lng - refLng) * mPerLng, y: (lat - refLat) * mPerLat }
}

// 几何中位数（Weiszfeld 迭代），抗核内偶发偏点
function _geometricMedian(points, weights) {
  if (!points.length) return { lat: 0, lng: 0 }
  let lat = _median(points.map(p => p.lat))
  let lng = _median(points.map(p => p.lng))
  for (let it = 0; it < 12; it++) {
    let sw = 0, slat = 0, slng = 0
    for (let i = 0; i < points.length; i++) {
      const d = Math.max(0.5, calcDistance(lat, lng, points[i].lat, points[i].lng))
      const w = (weights ? weights[i] : 1) / d
      sw += w; slat += w * points[i].lat; slng += w * points[i].lng
    }
    if (sw <= 0) break
    const nlat = slat / sw, nlng = slng / sw
    if (calcDistance(lat, lng, nlat, nlng) < 0.05) { lat = nlat; lng = nlng; break }
    lat = nlat; lng = nlng
  }
  return { lat, lng }
}

// 从一批 GPS 点里找「几米级最密核」→ 稳定中心、半径、内点数
function _denseCore(points, refTs) {
  if (!points.length) return null
  const refLat = _median(points.map(p => p.lat))
  const refLng = _median(points.map(p => p.lng))
  // 1) 网格密度峰：统计每格点数，取 Top 候选格
  const grid = {}
  points.forEach(p => {
    const m = _toMeters(p.lat, p.lng, refLat, refLng)
    const gx = Math.floor(m.x / DENSE_GRID_M), gy = Math.floor(m.y / DENSE_GRID_M)
    const k = gx + ',' + gy
    if (!grid[k]) grid[k] = { gx, gy, n: 0 }
    grid[k].n++
  })
  const cands = Object.keys(grid).map(k => grid[k]).sort((a, b) => b.n - a.n).slice(0, 8)
  // 2) 以候选格中心为圆心，取 DENSE_CORE_R 内点数最多者为最密核
  let best = null
  cands.forEach(c => {
    const clat = refLat + (c.gy + 0.5) * DENSE_GRID_M / 111320
    const clng = refLng + (c.gx + 0.5) * DENSE_GRID_M / (111320 * Math.cos(refLat * Math.PI / 180))
    const inner = points.filter(p => calcDistance(clat, clng, p.lat, p.lng) <= DENSE_CORE_R)
    if (!best || inner.length > best.inner.length) best = { inner }
  })
  const inner = best ? best.inner : points
  // 3) 时间加权几何中位数（近点权重大）
  const weights = refTs ? inner.map(p => Math.exp(-Math.max(0, refTs - p.ts) / TIME_DECAY_TAU)) : null
  const center = _geometricMedian(inner, weights)
  const dists = inner.map(p => calcDistance(center.lat, center.lng, p.lat, p.lng))
  const radius = Math.min(CIRCLE_R_MAX, Math.max(CIRCLE_R_MIN, _quantile(dists, 0.9) * 1.35))
  return { lat: center.lat, lng: center.lng, radius, inner, dists }
}

// 变点分段：设备真搬家时取最新稳定段，避免新旧混算收敛到错误中间点
function _latestStableSegment(points) {
  if (points.length < 6) return points
  const sorted = points.slice().sort((a, b) => a.ts - b.ts)
  const mid = Math.floor(sorted.length / 2)
  const early = sorted.slice(0, mid), late = sorted.slice(mid)
  const ce = _denseCore(early, 0), cl = _denseCore(late, 0)
  if (ce && cl && cl.inner.length >= 3 && calcDistance(ce.lat, ce.lng, cl.lat, cl.lng) > CHANGEPOINT_GAP_M) {
    return late   // 后半段明显搬到新位置 → 只用后半段
  }
  return points
}

// 单台设备 GPS 收敛（对外保留兼容）
function convergeDevice(points) {
  const total = points.length
  if (!total) return null
  const seg = _latestStableSegment(points)
  const refTs = seg.reduce((m, p) => Math.max(m, p.ts), 0)
  const core = _denseCore(seg, refTs)
  if (!core) return null
  // lastGpsTs 取核内点的最新时间：飞远/异常点虽被剔除，其时间戳不能当成有效 GPS 时刻
  const lastGpsTs = core.inner.reduce((m, p) => Math.max(m, p.ts), 0)
  // 半径 = 核内离散(噪声地板) × (1 + K/√n)：数据越多估计越稳，逐步收敛到噪声地板，不会无限缩小
  const n = core.inner.length
  const radius = Math.min(CIRCLE_R_MAX, Math.max(CIRCLE_R_MIN,
    core.radius * (1 + GPS_CONV_K / Math.sqrt(n))))
  return {
    lat: core.lat, lng: core.lng, radius: radius,
    innerCount: n,
    outlierCount: total - n,
    lastGpsTs: lastGpsTs,
    spread: Math.round(radius)
  }
}

// 从展平缓存行解析 GPS 点与上报事件
function extractObservations(rows) {
  const gps = []
  const events = []
  ;(rows || []).forEach((row) => {
    const lorastr = row.lorastr || ''
    if (!lorastr || lorastr === '-') return
    const parts = String(lorastr).split('|')
    const type = parts[0]
    if (type !== '1' && type !== '2' && type !== '5') return
    const deviceId = parts[1] || (row.deviceId && row.deviceId !== '-' ? row.deviceId : '')
    if (!deviceId) return
    const ts = row._ts || 0
    if (!ts || isNaN(ts) || ts < MIN_T || ts > Date.now() + MAX_FUTURE_MS) return
    const rssi = row.rssi !== '' && row.rssi != null ? Number(row.rssi) : NaN
    const snr = row.snr !== '' && row.snr != null ? Number(row.snr) : NaN
    const upDateDevice = row.upDateDevice || ''
    let lat = NaN, lng = NaN
    if (type === '1' || type === '5') {
      const c = (parts[2] || '').split(',')
      lat = parseFloat(c[0]); lng = parseFloat(c[1])
    }
    const hasCoord = _validCoord(lat, lng)
    if (type === '1' || type === '5' ? !hasCoord : false) return  // 定位帧但坐标无效 → 不算 GPS 观测
    const ev = { deviceId, ts, type, rssi: isNaN(rssi) ? null : rssi, snr: isNaN(snr) ? null : snr,
      upDateDevice, lat: hasCoord ? lat : null, lng: hasCoord ? lng : null, hasCoord }
    events.push(ev)
    if (hasCoord) gps.push({ deviceId, lat, lng, ts, rssi: ev.rssi, upDateDevice })
  })
  return { gps, events }
}

// 把一次上报(10秒到达窗口内)的多中继 RSSI 组成向量（按固定 relay 顺序）
// 同一上报可能被 2 个或 3 个中继收到 → 缺失中继为 null，维度可变
// 同一位置 RSSI 会有小幅波动但围绕稳定中心 → 同中继多次读数取中位数，抗偶发抖动
function _rssiVectorAround(events, relayList, ts) {
  const buckets = {}
  events.forEach(e => {
    if (e.rssi == null || !e.upDateDevice) return
    if (Math.abs(e.ts - ts) > REPORT_WINDOW_MS) return
    const idx = relayList.indexOf(e.upDateDevice)
    if (idx < 0) return
    if (!buckets[idx]) buckets[idx] = []
    buckets[idx].push(e.rssi)
  })
  const v = new Array(relayList.length).fill(null)
  Object.keys(buckets).forEach(k => { v[Number(k)] = _median(buckets[k]) })
  return v.every(x => x == null) ? null : v
}

function _vecRelayCount(v) {
  let n = 0
  ;(v || []).forEach(x => { if (x != null) n++ })
  return n
}

// 样本库抽样，控制体积
function _capSamples(samples) {
  if (samples.length <= MAX_SAMPLES_PER_DEV) return samples
  const step = samples.length / MAX_SAMPLES_PER_DEV
  const out = []
  for (let i = 0; i < MAX_SAMPLES_PER_DEV; i++) out.push(samples[Math.floor(i * step)])
  return out
}

// ============ 离线训练：全量跑一次，产出可存盘的模型 ============
function train(payload, days) {
  const rows = (payload && payload.rows) || []
  const obs = extractObservations(rows)
  const byDev = {}
  obs.gps.forEach(p => {
    if (!byDev[p.deviceId]) byDev[p.deviceId] = []
    byDev[p.deviceId].push(p)
  })
  const eventsByDev = {}
  const lastEvent = {}
  obs.events.forEach(ev => {
    if (!eventsByDev[ev.deviceId]) eventsByDev[ev.deviceId] = []
    eventsByDev[ev.deviceId].push(ev)
    if (!lastEvent[ev.deviceId] || ev.ts > lastEvent[ev.deviceId].ts) lastEvent[ev.deviceId] = ev
  })
  const relayList = Array.from(new Set(obs.events.map(e => e.upDateDevice).filter(Boolean))).sort()

  // 设备 → 收到过它的中继集合（数据不足时按同中继找参考设备）
  const relayLast = {}
  obs.events.forEach(ev => {
    if (!ev.upDateDevice) return
    if (!relayLast[ev.deviceId]) relayLast[ev.deviceId] = []
    if (relayLast[ev.deviceId].indexOf(ev.upDateDevice) < 0) relayLast[ev.deviceId].push(ev.upDateDevice)
  })

  const converged = {}
  Object.keys(byDev).forEach(id => { converged[id] = convergeDevice(byDev[id]) })
  const convIds = Object.keys(converged)

  // 按 10 秒窗口把每台设备的事件聚成「上报批次」：同一条上报经 2/3 个中继转发 → 一个批次
  const batchesByDev = {}
  Object.keys(eventsByDev).forEach(id => {
    const sorted = eventsByDev[id].slice().sort((a, b) => a.ts - b.ts)
    const batches = []
    sorted.forEach(ev => {
      const last = batches[batches.length - 1]
      if (last && (ev.ts - last.ts) <= REPORT_WINDOW_MS) {
        last.events.push(ev)
        if (ev.type === '1' || ev.type === '5') { last.lat = ev.lat; last.lng = ev.lng; last.hasCoord = ev.hasCoord || last.hasCoord }
        if (ev.type === '2') last.hasSync = true
        last.ts = Math.max(last.ts, ev.ts)
        return
      }
      batches.push({ ts: ev.ts, events: [ev],
        lat: ev.lat, lng: ev.lng, hasCoord: ev.hasCoord,
        hasSync: ev.type === '2' })
    })
    batchesByDev[id] = batches
  })

  // 建 RSSI 指纹样本库：GPS 准点所在批次的多中继 RSSI 向量（2/3 个中继都支持）
  const samples = {}
  // 每台设备最后一次上报的多中继向量，预存供在线 O(1) 推理
  const lastVec = {}
  convIds.forEach(id => {
    const batches = batchesByDev[id] || []
    const list = []
    batches.forEach(b => {
      const v = _rssiVectorAround(b.events, relayList, b.ts)
      if (!v) return
      if (b.hasCoord && b.lat != null && b.lng != null) {
        list.push({ v, lat: b.lat, lng: b.lng, relayN: _vecRelayCount(v) })
      }
    })
    if (list.length) samples[id] = _capSamples(list)
    const last = batches[batches.length - 1]
    if (last) lastVec[id] = _rssiVectorAround(last.events, relayList, last.ts)
  })

  // 空间分集自检：中继数≥3、样本≥30、且不同设备的最强中继不全相同 → 认为具备分集
  const dominant = {}
  let totalSamples = 0
  Object.keys(samples).forEach(id => {
    samples[id].forEach(s => {
      totalSamples++
      let bestIdx = -1, bestRssi = -Infinity
      s.v.forEach((r, i) => { if (r != null && r > bestRssi) { bestRssi = r; bestIdx = i } })
      if (bestIdx >= 0) dominant[relayList[bestIdx]] = true
    })
  })
  const diverse = relayList.length >= 2 && totalSamples >= 30 && Object.keys(dominant).length >= 2

  const model = {
    version: MODEL_VERSION,
    days: days,
    cacheKey: (payload ? (payload.fetchedAtMs || '') + '_' + (payload.count || 0) : ''),
    trainedAt: Date.now(),
    stats: {
      rows: rows.length,
      gpsCount: obs.gps.length,
      deviceCount: Object.keys(lastEvent).length,
      convDeviceCount: convIds.length,
      relayCount: relayList.length,
      sampleCount: totalSamples,
      diverse: diverse,
      mode: diverse ? '指纹融合(离线训练)' : 'GPS最密核收敛'
    },
    relayList: relayList,
    relayLast: relayLast,
    converged: converged,
    lastEvent: lastEvent,
    lastVec: lastVec,
    samples: samples,
    // 每台设备预先算好推理结果，进入页面纯查表
    inferences: {}
  }
  Object.keys(lastEvent).forEach(id => { model.inferences[id] = infer(model, id) })
  return model
}

// ============ 在线推理：O(1) 读模型，可选传入实时事件 ============
function infer(model, deviceId, overrideLast) {
  if (!model || !deviceId) return null
  if (!overrideLast && model.inferences && model.inferences[deviceId]) return model.inferences[deviceId]

  const conv = (model.converged || {})[deviceId]
  const last = overrideLast || (model.lastEvent || {})[deviceId]
  const tips = []
  let lat = conv ? conv.lat : null
  let lng = conv ? conv.lng : null
  let radius = conv ? conv.radius : 0
  let source = conv ? 'gps' : 'none'
  let enough = !!(conv && conv.innerCount >= 3)

  // 数据不足 → 参考同中继其它已收敛设备
  if (!enough) {
    const relays = (model.relayLast || {})[deviceId] || []
    const refPts = []
    Object.keys(model.converged || {}).forEach(otherId => {
      if (otherId === deviceId) return
      const c = model.converged[otherId]
      if (!c || c.innerCount < 3) return
      const otherRelays = (model.relayLast || {})[otherId] || []
      const shared = otherRelays.some(r => relays.indexOf(r) >= 0)
      if (shared || !relays.length) refPts.push(c)
    })
    if (refPts.length) {
      lat = refPts.reduce((a, p) => a + p.lat, 0) / refPts.length
      lng = refPts.reduce((a, p) => a + p.lng, 0) / refPts.length
      radius = 1500
      source = 'reference'
      tips.push('本设备 GPS 收敛数据不足，圆圈参考其它已收敛设备的大致位置，仅供粗略判断')
    } else {
      tips.push('缓存中缺少可用的 GPS 坐标与参考设备，无法给出位置范围')
    }
  }

  // 档位B：分集足够 + 该设备指纹样本够 + 最后一条是对时 → 用 RSSI 指纹加权 KNN 推理
  // 用预存的 lastVec（最后一次上报 10秒窗口内 2/3 个中继的 RSSI 向量），不再只取单条
  const isSyncLast = last && last.type === '2'
  const lib = (model.samples || {})[deviceId] || []
  const vec = (model.stats && model.stats.diverse && isSyncLast) ? (model.lastVec || {})[deviceId] : null
  const vecRelayN = _vecRelayCount(vec)
  if (vec && vecRelayN >= 2 && lib.length >= 5) {
    const scored = lib.map(s => {
      let ss = 0, n = 0
      for (let i = 0; i < vec.length; i++) {
        if (vec[i] == null || s.v[i] == null) continue
        const d = vec[i] - s.v[i]
        ss += d * d; n++
      }
      // 共同中继数少的样本权重降一档，避免 2 中继与 3 中继直接等比
      return { s, dist: n >= 2 ? Math.sqrt(ss / n) : 999, shared: n }
    }).sort((a, b) => a.dist - b.dist).slice(0, 5)
    if (scored.length && scored[0].dist < 12) {
      let sw = 0, slat = 0, slng = 0
      scored.forEach(x => {
        const w = 1 / (x.dist + 1)
        sw += w; slat += w * x.s.lat; slng += w * x.s.lng
      })
      lat = slat / sw; lng = slng / sw
      // 噪声地板：近邻匹配距离反映同位置 RSSI 固有波动；样本越多，收敛因子 →1，圆圈逐步收窄
      const noiseFloor = Math.max(30, _median(scored.map(x => x.dist)) * 15)
      const convergence = 1 + FP_CONV_K / Math.sqrt(lib.length)
      // 收到的中继越少，几何约束越弱 → 半径适当放大
      const relayPenalty = 1 + Math.max(0, 3 - vecRelayN) * 0.35
      radius = Math.min(CIRCLE_R_MAX, Math.max(CIRCLE_R_MIN,
        noiseFloor * convergence * relayPenalty))
      source = 'fingerprint'
      tips.push('多中继 RSSI 指纹融合估计（本次 ' + vecRelayN + ' 个中继、离线样本 ' + lib.length + ' 条），圆圈为大致范围')
    }
  } else if (isSyncLast && model.stats && model.stats.diverse && vecRelayN < 2) {
    tips.push('本次上报仅 ' + vecRelayN + ' 个中继收到，不足以做指纹定位，退回 GPS 收敛范围')
  }

  // 对时帧：按距上次有效 GPS 的时间扩展不确定性
  if (lat != null && isSyncLast && source !== 'fingerprint') {
    const elapsedH = conv ? Math.max(0, (last.ts - conv.lastGpsTs) / 3600000) : 0
    radius = Math.min(CIRCLE_R_MAX, radius + Math.min(TIME_DRIFT_CAP, elapsedH * TIME_DRIFT_PER_HOUR))
    if (elapsedH >= 12) tips.push('距上次有效 GPS 已 ' + Math.round(elapsedH) + ' 小时，圆圈已按时间扩展，确定性较低')
  } else if (last && last.type === '1' && !last.hasCoord) {
    tips.push('最后一条定位帧坐标无效(0,0)，已按收敛位置给出范围')
  }

  // 分集不足提示（中继共址时）
  if (model.stats && !model.stats.diverse && model.stats.relayCount >= 1) {
    tips.push('中继尚未分散固定或配对样本不足，暂按 GPS 收敛估计，未启用 RSSI 融合')
  }
  if (conv && conv.outlierCount > 0) {
    tips.push('已剔除 ' + conv.outlierCount + ' 个明显漂移/异常 GPS 坐标')
  }

  const gcj = lat != null ? wgs84ToGcj02(lng, lat) : null
  return {
    deviceId,
    lat, lng, radius: Math.round(radius),
    gcjLat: gcj ? gcj.lat : null,
    gcjLng: gcj ? gcj.lng : null,
    source, enough, isSyncLast,
    lastType: last ? last.type : '-',
    lastTs: last ? last.ts : 0,
    conv,
    sampleCount: lib.length,
    tips
  }
}

// ============ 模型持久化（复用 USER_DATA_PATH） ============
function modelPath(days) {
  return wx.env.USER_DATA_PATH + '/position_model_' + days + 'd.json'
}

// 命中模型需满足：版本一致 + cacheKey 一致（缓存没换过）
function modelFresh(model, payload) {
  if (!model || model.version !== MODEL_VERSION) return false
  const key = (payload ? (payload.fetchedAtMs || '') + '_' + (payload.count || 0) : '')
  return model.cacheKey === key && key !== '_0'
}

function saveModel(days, model, cb) {
  try {
    wx.getFileSystemManager().writeFile({
      filePath: modelPath(days),
      data: JSON.stringify(model),
      encoding: 'utf8',
      success: () => cb && cb(null, model),
      fail: (err) => cb && cb(err)
    })
  } catch (e) { cb && cb(e) }
}

function loadModel(days, payload, cb) {
  try {
    wx.getFileSystemManager().readFile({
      filePath: modelPath(days),
      encoding: 'utf8',
      success: (res) => {
        let model
        try { model = JSON.parse(res.data) } catch (e) { model = null }
        if (!modelFresh(model, payload)) { cb && cb(null, null); return }
        cb && cb(null, model)
      },
      fail: () => cb && cb(null, null)
    })
  } catch (e) { cb && cb(null, null) }
}

module.exports = {
  extractObservations,
  convergeDevice,
  train,
  infer,
  modelFresh,
  saveModel,
  loadModel
}
