// 只解析已下载的日志。时间沿用 analysis-cache 的本地墙钟毫秒，不混用 Unix 秒。
const { calcDistance, wgs84ToGcj02 } = require('./coord-transform.js')

const SECOND = 1000, MINUTE = 60000
const GROUP_MS = 3 * SECOND   // 固定首条锚点。历史正常到达差 0~2 秒，额外留一秒。
const NEAR_MS = 4 * MINUTE
const KEEP_SAMPLES = 6000
const dict = () => Object.create(null)
const ids = Object.keys
const distance = (a, b) => calcDistance(a.lat, a.lng, b.lat, b.lng)
const clamp = (x, lo, hi) => Math.max(lo, Math.min(x, hi))
function quantile(values, f) {
  const a = values.slice().sort((x, y) => x - y)
  if (!a.length) return 0
  const p = f * (a.length - 1)
  return a[Math.floor(p)] + (p - Math.floor(p)) * (a[Math.ceil(p)] - a[Math.floor(p)])
}
const median = a => quantile(a, 0.5)
function reading(x, lo, hi) {
  if (x == null || String(x).trim() === '') return null
  const n = Number(x)
  return isFinite(n) && n >= lo && n <= hi ? n : null
}
function validId(id) {
  return !!id && id !== '-' && id.length <= 64 && !/[\s|]/.test(id) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, id)
}

// 计数会回绕，重启时可重复，关闭调试时也可能缺失。因此以完整内容和短接收窗口共同判定。
function parseRow(row, from, until, relaySet) {
  const ts = Number(row._ts)
  if (!Number.isFinite(ts) || ts < from || ts > until) return null
  const raw = String(row.lorastr || '').trim().replace(/\|+$/, '')
  const parts = raw.split('|')
  const type = parts[0], id = parts[1]
  const relay = String(row.upDateDevice || '').trim()
  if (!/^[125]$/.test(type) || !validId(id) || id === relay || relaySet[id]) return null
  // cent 回显和中继自身心跳都不属于定位样本。固件成功/失败定位均有耗时或诊断段。
  if (type !== '2' && parts.length < 5) return null
  if (type === '2' && (!/^\d{1,13}$/.test(parts[2] || '') || parts.length < 4)) return null
  const frame = { ts, raw, id, type, relay: validId(relay) ? relay : '',
    r: reading(row.rssi, -150, -1), s: reading(row.snr, -40, 40) }
  if (type !== '2') {
    const coords = (parts[2] || '').split(',')
    // 未还原的整数中心偏移不可当作绝对经纬度。无坐标时仍保留无线接收信息。
    if (coords.length === 2 && coords.every(x => /^\d+\.\d+$/.test(x))) {
      const lat = Number(coords[0]), lng = Number(coords[1])
      if (lat >= 1 && lat <= 80 && lng >= 70 && lng <= 140) {
        frame.lat = lat
        frame.lng = lng
        const status = /^([APRTU])(\d\d)$/.exec(parts[5] || '')
        frame.tag = status ? status[1] : ''
        frame.stars = status ? +status[2] : null
      }
    }
  }
  return frame
}

function groupRows(rows, options = {}) {
  const from = Math.max(options.start || 0, Date.UTC(2020, 0, 1))
  const until = options.until || Date.now() + 14 * 3600000
  const relays = options.relaySet || dict()
  const frames = []
  for (const row of rows) {
    const f = parseRow(row, from, until, relays)
    if (f) frames.push(f)
  }
  frames.sort((a, b) => a.ts - b.ts || a.raw.localeCompare(b.raw) || a.relay.localeCompare(b.relay))
  const events = [], open = dict(), prior = dict()
  for (const f of frames) {
    let b = open[f.raw]
    if (!b || f.ts - b.ts > GROUP_MS) {
      const prev = prior[f.id]
      b = { id: f.id, type: f.type, ts: f.ts, end: f.ts, lat: f.lat, lng: f.lng,
        tag: f.tag, stars: f.stars, rx: dict(), ambiguous: false }
      // 相同对时内容短时重复可能是重启/重发，也可能是延迟补传，绝不拼成一个新指纹。
      if (open[f.raw] && f.ts - open[f.raw].ts <= 15000) {
        b.ambiguous = open[f.raw].ambiguous = true
      }
      if (prev && prev.ts === f.ts) b.ambiguous = prev.ambiguous = true
      prior[f.id] = open[f.raw] = b
      events.push(b)
    }
    b.end = Math.max(b.end, f.ts)
    if (!f.relay) continue
    const seen = b.rx[f.relay]
    if (seen && seen.r != null && f.r != null && seen.r !== f.r) b.ambiguous = true
    if (!seen || seen.r == null) b.rx[f.relay] = { r: f.r, s: f.s }
  }
  return events
}

// 活跃只从真实转发推断。静默、计划休眠、断网、仅有中继心跳均不当作漏收。
// 原因无法从单条云记录确定。需要另一定位器前后都有转发，或此前有两台不同设备。
function annotate(events) {
  const history = dict(), early = dict(), last = dict(), known = new Set()
  for (const e of events) {
    last[e.id] = e
    for (const k of ids(e.rx)) known.add(k)
    const p = early[e.id]
    if (e.tag === 'P') early[e.id] = e
    if (e.tag === 'A' && p && e.ts - p.ts <= 11 * MINUTE && p.lat === e.lat && p.lng === e.lng) {
      e.reused = true
    }
    if (!e.ambiguous) {
      for (const name of ids(e.rx)) {
        if (e.rx[name].r == null) continue
        if (!history[name]) history[name] = []
        history[name].push(e)
      }
    }
  }
  const names = Array.from(known).sort()
  const cursor = dict()
  for (const e of events) {
    e.missing = []
    for (const name of names) {
      if (e.rx[name] || !history[name]) continue
      const log = history[name]
      let i = cursor[name] || 0
      while (i < log.length && log[i].ts <= e.ts) i++
      cursor[name] = i
      let before = '', supported = false
      for (let j = i - 1; j >= 0 && log[j].ts >= e.ts - NEAR_MS; j--) {
        if (log[j].id === e.id) continue
        if (before && before !== log[j].id) { supported = true; break }
        before = log[j].id
      }
      if (!before) continue
      if (!supported) {
        for (let j = i; j < log.length && log[j].ts <= e.ts + NEAR_MS; j++) {
          if (log[j].id !== e.id) { supported = true; break }
        }
      }
      if (supported) e.missing.push(name)
    }
  }
  return { last, names }
}

function usable(e) {
  return ids(e.rx).filter(k => e.rx[k].r != null)
}
function canTrain(e) {
  return e.lat != null && !e.reused && !e.ambiguous &&
    (e.stars == null || e.stars >= 4) && usable(e).length > 0
}

// 重叠下载按设备、时间、类型和坐标合并。分区轮流保留，避免高频地点挤走稀有地点。
function mergeSamples(previous, events, start) {
  const all = previous.concat(events).filter(e => e.ts >= start && e.lat != null)
    .sort((a, b) => a.ts - b.ts)
  const recent = dict(), list = []
  for (const e of all) {
    const key = [e.id, e.type, e.lat, e.lng].join('|')
    const old = recent[key]
    if (old && e.ts - old.ts <= GROUP_MS) {
      for (const k of ids(e.rx)) {
        if (!old.rx[k] || old.rx[k].r == null) old.rx[k] = e.rx[k]
        else if (e.rx[k].r != null && e.rx[k].r !== old.rx[k].r) old.ambiguous = true
      }
      old.ambiguous = old.ambiguous || e.ambiguous
      old.reused = old.reused || e.reused
      old.missing = Array.from(new Set(old.missing.concat(e.missing))).filter(k => !old.rx[k])
      continue
    }
    const copy = Object.assign({}, e, { rx: Object.assign(dict(), e.rx) })
    recent[key] = copy
    list.push(copy)
  }
  // 1 天与 7 天缓存可能恰好在 P / A 之间切开，跨缓存再核对一次。
  const pById = dict()
  for (const e of list) {
    if (e.tag === 'P') pById[e.id] = e
    const p = pById[e.id]
    if (e.tag === 'A' && p && e.ts - p.ts <= 11 * MINUTE && p.lat === e.lat && p.lng === e.lng) e.reused = true
  }
  const good = list.filter(canTrain)
  if (good.length <= KEEP_SAMPLES) return good
  const bins = dict()
  for (const e of good) {
    const k = Math.floor(e.lat * 2000) + ',' + Math.floor(e.lng * 2000)
    if (!bins[k]) bins[k] = []
    bins[k].push(e)
  }
  let keys = ids(bins).sort((a, b) => bins[b].length - bins[a].length)
  const kept = []
  while (kept.length < KEEP_SAMPLES && keys.length) {
    for (const k of keys) {
      kept.push(bins[k].pop())
      if (kept.length >= KEEP_SAMPLES) break
    }
    keys = keys.filter(k => bins[k].length)
  }
  return kept.sort((a, b) => a.ts - b.ts)
}

// 使用实际地理距离归并相邻 GPS，网格只做索引，跨网格边界也能聚合。
// 距离仅用于坐标与坐标之间的比较，不用信号强度换算距离。
const ZONE_M = 45
function clusters(samples) {
  if (!samples.length) return []
  const xScale = 111320 * Math.cos(samples[0].lat * Math.PI / 180)
  const bins = dict(), groups = []
  for (const e of samples) {
    const x = Math.floor(e.lng * xScale / ZONE_M), y = Math.floor(e.lat * 111320 / ZONE_M)
    let best = null, limit = ZONE_M
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = bins[(x + dx) + ',' + (y + dy)]
        if (!bucket) continue
        for (const group of bucket) {
          const d = distance(e, group[0])
          if (d <= limit) { best = group; limit = d }
        }
      }
    }
    if (!best) {
      const key = x + ',' + y
      if (!bins[key]) bins[key] = []
      best = []
      bins[key].push(best)
      groups.push(best)
    }
    best.push(e)
  }
  return groups
}

function profile(points) {
  const byRelay = dict()
  function entry(k) {
    if (!byRelay[k]) byRelay[k] = { r: [], s: [], seen: 0, misses: 0 }
    return byRelay[k]
  }
  for (const e of points) {
    for (const k of ids(e.rx)) {
      const a = entry(k), v = e.rx[k]
      a.seen++
      if (v.r != null) a.r.push(v.r)
      if (v.s != null) a.s.push(v.s)
    }
    for (const k of e.missing) entry(k).misses++
  }
  const signals = dict()
  for (const k of ids(byRelay)) {
    const a = byRelay[k], r = median(a.r)
    signals[k] = {
      n: a.r.length, r, s: a.s.length >= 3 ? median(a.s) : null,
      spread: clamp(median(a.r.map(v => Math.abs(v - r))) * 1.4826, 5, 18),
      trials: a.seen + a.misses, rate: (a.seen + 1) / (a.seen + a.misses + 2)
    }
  }
  return signals
}

// 只在同一个地理区域内检查多中继一致性。单次孤立位置待积累，不判定为漂移。
function conflict(e, signals) {
  const deviations = []
  for (const k of usable(e)) {
    const a = signals[k]
    if (a && a.n >= 5) deviations.push(Math.abs(e.rx[k].r - a.r) / a.spread)
  }
  return deviations.length >= 2 && median(deviations) > 3.2
}

function learn(points) {
  const zones = []
  let accepted = 0, rejected = 0
  for (const group of clusters(points)) {
    if (group.length < 3) continue
    // 有足够同期定位时优先用它们校验可能滞后的 A 帧。
    const fresh = group.filter(p => p.tag && p.tag !== 'A')
    const baseline = profile(fresh.length >= 5 ? fresh : group)
    const good = group.filter(p => !conflict(p, baseline))
    rejected += group.length - good.length
    if (good.length < 3 || good.length < group.length * 0.6) continue
    // 同设备一次短时重复上报不构成独立观测。
    if (new Set(good.map(p => p.id + '/' + Math.floor(p.ts / MINUTE))).size < 3) continue
    const z = { lat: median(good.map(p => p.lat)), lng: median(good.map(p => p.lng)),
      signals: profile(good), n: good.length }
    const current = good.filter(p => p.tag && p.tag !== 'A')
    if (current.length >= 5) {
      const preferred = profile(current)
      for (const k of ids(preferred)) {
        if (preferred[k].n >= 5) {
          z.signals[k].r = preferred[k].r
          z.signals[k].spread = preferred[k].spread
          z.signals[k].s = preferred[k].s
        }
      }
    }
    z.spread = quantile(good.map(p => distance(p, z)), 0.9)
    if (!ids(z.signals).some(k => z.signals[k].n >= 2)) continue
    zones.push(z)
    accepted += good.length
  }
  return { zones, accepted, rejected, pending: points.length - accepted - rejected }
}

// 绝对强度、去掉整体偏差后的相对强弱、SNR 和收到/未收到模式共同打分。
// 未见转发且缺少独立活跃证据的中继完全跳过，绝不填入一个虚构的低 RSSI。
function scoreZone(e, z, observed) {
  let weight = 0, abs = 0, sum = 0, loss = 0, shared = 0
  for (const k of observed) {
    const a = z.signals[k], x = e.rx[k]
    if (!a || a.n < 2) {
      loss += a && a.trials >= 5 ? 2 * (1 - a.rate) : 0.75
      continue
    }
    const d = x.r - a.r
    const w = Math.min(1, a.n / 5) / (a.spread * a.spread)
    weight += w
    abs += w * d * d
    sum += w * d
    shared++
    if (x.s != null && a.s != null) loss += 0.18 * Math.min(4, Math.abs(x.s - a.s) / 5)
    if (a.trials >= 5) loss += 0.6 * (1 - a.rate)
  }
  if (!shared || shared * 2 < observed.length) return null
  const rms = Math.sqrt(abs / weight)
  const relative = Math.sqrt(Math.max(0, abs / weight - Math.pow(sum / weight, 2)))
  const mismatch = shared === 1 ? rms : 0.45 * rms + 0.55 * relative
  if (mismatch > 19 || rms > 29) return null
  let missingLoss = 0
  for (const k of e.missing) {
    const a = z.signals[k]
    if (a && a.trials >= 5) missingLoss += a.rate * a.rate
  }
  const score = mismatch / 7 + loss / observed.length + Math.min(1.8, missingLoss) +
    (1 - shared / observed.length) + 0.35 / Math.sqrt(z.n)
  return { z, score, shared }
}

function match(e, zones) {
  const observed = usable(e)
  if (!observed.length || zones.length < 2 || e.ambiguous) return []
  const ranked = []
  for (const z of zones) {
    const m = scoreZone(e, z, observed)
    if (m) ranked.push(m)
  }
  ranked.sort((a, b) => a.score - b.score)
  if (!ranked.length || ranked[0].score > 3.1) return []
  const best = ranked[0]
  const areas = []
  for (const m of ranked) {
    if (m.score > best.score + (best.shared === 1 ? 0.85 : 0.6)) break
    // 保留最匹配的真实区域中心，远距同指纹不取平均，近邻合并时扩至覆盖其离散度。
    const near = areas.find(a => distance(a, m.z) < 95)
    if (near) {
      near.extent = Math.max(near.extent, distance(near, m.z) + m.z.spread)
      near.n += m.z.n
    } else {
      areas.push({ lat: m.z.lat, lng: m.z.lng, extent: m.z.spread, n: m.z.n, shared: m.shared })
      if (areas.length > 8) break
    }
  }
  return areas
}

// 时间留出回测：较早样本建库，后段隐藏坐标，仅用信号估计。分开统计单/双/多中继。
// 前后留出 12 分钟，防止 P 与 A 共用同一次定位。此结果仅供估计尺度，不标称命中概率。
function calibrate(points) {
  const result = {}
  if (points.length < 30) return result
  const split = Math.floor(points.length * 0.72)
  const cutoff = points[split].ts
  const zones = learn(points.filter(e => e.ts < cutoff - 12 * MINUTE)).zones
  if (zones.length < 2) return result
  const tests = Math.min(120, points.length - split)
  const errors = [[], [], [], []]
  for (let j = 0; j < tests; j++) {
    const i = split + Math.floor(j * (points.length - split) / tests)
    const p = points[i]
    const matches = match(p, zones)
    if (!matches.length || matches.length > 8) continue
    const d = distance(matches[0], p)
    errors[Math.min(3, matches[0].shared)].push(d)
  }
  errors.forEach((a, i) => {
    if (a.length >= 12) result[i] = { count: a.length, q90: Math.ceil(quantile(a, 0.9)) }
  })
  return result
}

function train(payload, days, options) {
  options = options || {}
  const start = options.start || 0
  const rows = payload.rows || []
  const events = groupRows(rows, options)
  const { last, names } = annotate(events)
  const samples = mergeSamples(start ? (options.previous || []) : [], events, start)
  if (start && options.previous && options.previous.length) {
    const priorEarly = dict()
    for (const p of options.previous) {
      const e = last[p.id]
      if (p.ts >= start && p.tag === 'P' && e && e.tag === 'A' && p.ts < e.ts && e.ts - p.ts <= 11 * MINUTE &&
          p.lat === e.lat && p.lng === e.lng) priorEarly[e.id] = true
    }
    for (const id of ids(priorEarly)) last[id].reused = true
  }
  const lastGps = dict()
  for (const e of events) {
    if (e.lat != null && !e.ambiguous && !e.reused && (e.stars == null || e.stars >= 4)) lastGps[e.id] = e
  }
  return { days, start, lastEvent: last, lastGps, relayList: names, samples,
    stats: { rows: rows.length, batches: events.length, gpsCount: events.filter(e => e.lat != null).length,
      relayCount: names.length, sampleCount: samples.length } }
}

function area(lat, lng, radius) {
  const g = wgs84ToGcj02(lng, lat)
  return { lat, lng, gcjLat: g.lat, gcjLng: g.lng, radius: Math.ceil(radius) }
}

function infer(model, deviceId) {
  const e = model.lastEvent[deviceId]
  if (!e) return null
  // 历史库可能比当前选择的缓存更新，任何未来样本都不能反向参与本次定位。
  const points = model.samples.filter(p => p.ts < e.ts - GROUP_MS)
  const { zones, accepted, rejected, pending } = learn(points)
  const heard = ids(e.rx).sort()
  const allRelays = new Set(model.relayList)
  for (const z of zones) for (const k of ids(z.signals)) allRelays.add(k)
  const quiet = Array.from(allRelays).filter(k => !e.rx[k] && e.missing.indexOf(k) < 0)
  const tips = [], areas = []
  const out = { deviceId, lastTs: e.ts, lastType: e.type, source: 'none',
    hasGps: e.lat != null, heard, rx: e.rx, missing: e.missing, quiet, tips, areas,
    accepted, rejected, pending, zoneCount: zones.length, used: usable(e).length }
  if (!model.start) tips.push('共址测试数据仅供检查，移开中继后请设置部署起点。')
  if (e.ambiguous) tips.push('帧内容重复或接收值冲突，无法可靠拆分此次发送。')
  if (e.stars != null && e.stars < 4) tips.push('参与定位卫星不足 4 颗，本条不加入样本库。')
  if (e.reused) tips.push('定时帧复用提前定位坐标，已排除重复样本。')
  if (e.type !== '2' && e.lat == null) tips.push('本次未取得有效坐标，保留无线接收信息。')
  const gpsConflict = e.lat != null && zones.some(z => distance(z, e) < ZONE_M && conflict(e, z.signals))
  if (gpsConflict) tips.push('本次 GPS 与该地历史信号差异明显，需核实。')
  if (e.lat != null && !e.ambiguous && !gpsConflict && !e.reused && (e.stars == null || e.stars >= 4)) {
    out.source = 'gps'
    areas.push(area(e.lat, e.lng, 0))
    tips.push(e.tag === 'A' ? '定时定位可能使用预搜坐标，标记表示报文坐标。' : '本次报文带有 GPS 坐标，直接标点。')
    return out
  }
  const matches = match(e, zones)
  if (matches.length && matches.length <= 8) {
    out.source = 'fingerprint'
    const band = Math.min(3, matches[0].shared)
    const test = calibrate(points)[band]
    out.validation = test || null
    for (const m of matches) {
      const floor = m.shared === 1 ? 150 : (m.shared === 2 ? 90 : 55)
      const empirical = test && Math.min(3, m.shared) === band ? test.q90 : floor
      areas.push(area(m.lat, m.lng, Math.max(Math.ceil(floor / 2), m.extent + 15, empirical)))
    }
    if (band === 1) tips.push('仅一个可比中继，多个地点可能有相似信号，可信度较低。')
    if (areas.length > 1) tips.push('存在多个相似地点，橙色为首选，蓝色为其他候选。')
    tips.push(test ? '历史留出回测 ' + test.count + ' 次匹配，首选中心误差第 90 百分位为 ' + test.q90 + ' 米。' :
      '尚无足够独立回测，半径仅供参考。')
  } else {
    tips.push(e.ambiguous ? '未用冲突帧定位。' : !out.used ? '无有效中继信号。' : zones.length < 2 ?
      '至少需要两个可区分的采样区域，每区需多次独立定位。' : matches.length > 8 ?
        '相似地点过多，暂时无法缩小范围。' : '本次信号未找到可靠匹配。')
    const ref = model.lastGps[deviceId]
    if (ref && ref.ts < e.ts) {
      out.referenceTs = ref.ts
      areas.push(area(ref.lat, ref.lng, 0))
      out.source = 'reference'
      tips.push('灰点仅为历史 GPS，不能代表本次位置。')
    } else if (e.lat != null) {
      out.source = 'suspect'
      areas.push(area(e.lat, e.lng, 0))
      tips.push('灰点为本次待核实坐标。')
    }
  }
  return out
}

module.exports = { train, infer, groupRows, annotate, learn, match, mergeSamples, calibrate }
