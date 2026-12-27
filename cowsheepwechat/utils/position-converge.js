// 下载日志和蓝牙缓存均使用 analysis-cache 的本地墙钟毫秒，不混用 Unix 秒。
const { calcDistance, wgs84ToGcj02 } = require('./coord-transform.js')

const relayChange = require('./relay-change.js')
const adapt = require('./range-adapt.js')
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
        if (status && (type === '1') !== (status[1] === 'A')) frame.invalidSource = true
        frame.searchSec = /^\d{1,4}$/.test(parts[4]) ? Number(parts[4]) : null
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
  const compare = (a, b) => a === b ? 0 : (a < b ? -1 : 1)
  frames.sort((a, b) => a.ts - b.ts || compare(a.raw, b.raw) || compare(a.relay, b.relay))
  const events = [], open = dict(), prior = dict()
  for (const f of frames) {
    let b = open[f.raw]
    if (!b || f.ts - b.ts > GROUP_MS) {
      const prev = prior[f.id]
      b = { id: f.id, type: f.type, ts: f.ts, end: f.ts, lat: f.lat, lng: f.lng,
        tag: f.tag, stars: f.stars, searchSec: f.searchSec, rx: dict(), ambiguous: !!f.invalidSource }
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
    else if (seen && options.stats) options.stats.repeated++
    if (!seen || (seen.r == null && f.r != null)) b.rx[f.relay] = { r: f.r, s: f.s }
    else if (seen.s == null && seen.r === f.r && f.s != null) seen.s = f.s
  }
  applySearchLimits(rows, events, from)
  return events
}

// 类型 5 的搜星耗时属于获取坐标之前；不能把它当作坐标年龄。
// 类型 1 的时间是发送时间。收到过 srch 配置时，仅估计可能等待的上界。
// 搜星窗口可因快速启动、时隙不足而缩短。不假定所有设备都用默认 4 分钟。
function applySearchLimits(rows, events, start) {
  const limits = []
  for (const row of rows) {
    const ts = Number(row._ts)
    if (!(ts >= start)) continue
    const m = /^8\|([^|]+)\|srch\|(\d+)(s?)\s*(?:\||$)/i.exec(String(row.lorastr || ''))
    if (!m) continue
    const seconds = Number(m[2]) * (m[3] ? 1 : 60)
    if (seconds >= 120 && seconds <= 600 && seconds % 60 === 0) limits.push({ ts, id: m[1], seconds })
  }
  limits.sort((a, b) => a.ts - b.ts)
  const latest = dict()
  let i = 0
  for (const e of events) {
    while (i < limits.length && limits[i].ts < e.ts) {
      const limit = limits[i++]
      latest[limit.id] = limit
    }
    const info = latest[e.id]
    if (e.type === '1' && info && e.tag === 'A' && e.searchSec > 0 &&
        e.searchSec <= info.seconds + 5 && e.ts - info.ts > (info.seconds + 4) * SECOND) {
      e.limitSec = info.seconds
      e.waitBound = Math.max(0, info.seconds + 4 - e.searchSec)
    }
  }
}

// P 是预搜获得坐标后立即发出的类型 5，A 可复用其坐标，但两次发射的 RSSI 分开。
// 只配同一设备紧接的下一轮定时上报。依固件允许的 2~10 分钟上限留出时钟余量。
// 上一版库没有 searchSec，缺字段时仍可用来源、时间、坐标和星数配对。
function linkFixes(events) {
  const early = dict()
  for (const e of events) {
    if (e.type === '5' && e.tag === 'P' && !e.ambiguous && e.lat != null) {
      early[e.id] = e
      continue
    }
    if (e.type !== '1' && e.type !== '2') continue
    const p = early[e.id]
    if (!p) continue
    delete early[e.id]
    const dt = e.ts - p.ts
    if (e.type !== '1' || e.tag !== 'A' || dt < 50 * SECOND || dt > 11 * MINUTE ||
        e.lat !== p.lat || e.lng !== p.lng || e.stars !== p.stars ||
        (e.searchSec != null && p.searchSec != null && e.searchSec !== p.searchSec)) continue
    e.reused = true
    e.fixReportTs = p.ts
  }
}

function isPrompt(e) {
  return e.type === '5' && ['P', 'T', 'U', 'R'].includes(e.tag)
}

// 相对样本权重，不代表概率。旧协议类型 5 缺少来源标识，保留中等权重。
// 时间上界只能降低训练信任度，不能反推位置、速度或实际拿到坐标的时刻。
function sampleWeight(e) {
  if (!canTrain(e)) return 0
  const stars = e.stars == null ? 0.85 : (e.stars < 6 ? 0.7 : 1)
  if (isPrompt(e)) return stars
  if (e.type === '5') return 0.8 * stars
  if (e.waitBound != null) return stars * (0.18 + 0.62 / (1 + e.waitBound / 60))
  return stars * (e.tag === 'A' ? 0.4 : 0.32)
}

function reportLabel(e) {
  if (e.type === '2') return '对时 · 2'
  if (e.lat == null) return '无有效坐标 · ' + e.type
  if (e.type === '1') return e.reused ? '定时复用 · 1' : '定时定位 · 1'
  const name = { P: '预搜早报', R: '续搜补报', U: '主动定位', T: '连续跟踪' }[e.tag]
  return (name || '定位') + ' · 5'
}

// 活跃只从真实转发推断。静默、计划休眠、断网、仅有中继心跳均不当作漏收。
// 原因无法从单条云记录确定。需要另一定位器前后都有转发，或此前有两台不同设备。
function annotate(events) {
  const history = dict(), last = dict(), known = new Set()
  for (const e of events) {
    last[e.id] = e
    for (const k of ids(e.rx)) known.add(k)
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
    delete e.laterEvidence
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
          if (log[j].id !== e.id) {
            // 事后才证实活跃的中继只供页面说明，不参与当时的预测或学习。
            if (!e.laterEvidence) e.laterEvidence = []
            e.laterEvidence.push(name)
            break
          }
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
  const all = previous.concat(events).filter(e => e.ts >= start && (e.lat != null || e.type === '1' || e.type === '2'))
    .sort((a, b) => a.ts - b.ts)
  const recent = dict(), list = []
  for (const e of all) {
    // 对时或搜星失败也结束该轮预搜，不能跨过它们将相同坐标配到下一轮。
    if (e.lat == null) { list.push(e); continue }
    const key = [e.id, e.type, e.lat, e.lng].join('|')
    const old = recent[key]
    if (old && e.ts - old.ts <= GROUP_MS) {
      for (const k of ids(e.rx)) {
        if (!old.rx[k] || old.rx[k].r == null) old.rx[k] = e.rx[k]
        else if (e.rx[k].r != null && e.rx[k].r !== old.rx[k].r) old.ambiguous = true
        else if (old.rx[k].s == null && e.rx[k].r === old.rx[k].r && e.rx[k].s != null) {
          old.rx[k] = { r: old.rx[k].r, s: e.rx[k].s }
        }
      }
      // 旧本地库缺失的时序字段可由新下载的重叠记录补齐。
      for (const field of ['searchSec', 'limitSec', 'waitBound', 'fixReportTs']) {
        if (e[field] != null) old[field] = e[field]
      }
      old.ambiguous = old.ambiguous || e.ambiguous
      if (e.reused) old.reused = true
      old.missing = Array.from(new Set(old.missing.concat(e.missing))).filter(k => !old.rx[k])
      continue
    }
    const copy = Object.assign({}, e, { rx: Object.assign(dict(), e.rx) })
    delete copy.laterEvidence
    recent[key] = copy
    list.push(copy)
  }
  // 1 天与 7 天缓存可能恰好在 P / A 之间切开，跨缓存再核对一次。
  linkFixes(list)
  const newestTs = all.length ? all[all.length - 1].ts : 0
  const good = list.filter(p => canTrain(p) && newestTs - p.ts < relayChange.MAX_AGE)
  if (good.length <= KEEP_SAMPLES) return good
  // 以样本库中最新的定位为基准，按区域轮流取样。每区每四次给较早的周一次机会。
  // 先保不同周、再保一周内不同日期，缓解同一地点持续跟踪对少见地点的挤占。
  const newest = good[good.length - 1].ts
  const bins = dict()
  for (const e of good) {
    const k = Math.floor(e.lat * 2000) + ',' + Math.floor(e.lng * 2000)
    if (!bins[k]) bins[k] = { weeks: dict(), size: 0, latest: 0 }
    const bin = bins[k]
    const week = Math.max(0, Math.ceil((newest - e.ts) / WEEK) - 1)
    if (!bin.weeks[week]) bin.weeks[week] = []
    bin.weeks[week].push(e)
    bin.size++
    bin.latest = e.ts
  }

  function rankWeek(group) {
    const days = dict()
    for (const e of group) {
      const day = Math.floor(e.ts / DAY)
      if (!days[day]) days[day] = { prompt: [], periodic: [] }
      days[day][e.type === '5' ? 'prompt' : 'periodic'].push(e)
    }
    const ranked = []
    let dates = ids(days).map(Number).sort((a, b) => b - a)
    for (let round = 0; dates.length; round++) {
      for (const date of dates) {
        const { prompt, periodic } = days[date]
        const take5 = prompt.length && (round % 4 !== 3 || !periodic.length)
        ranked.push((take5 ? prompt : periodic).pop())
      }
      dates = dates.filter(d => days[d].prompt.length + days[d].periodic.length)
    }
    return ranked.reverse()
  }

  for (const k of ids(bins)) {
    const bin = bins[k]
    const now = rankWeek(bin.weeks[0] || [])
    const past = []
    let weeks = ids(bin.weeks).map(Number).filter(w => w > 0).sort((a, b) => a - b)
    for (const week of weeks) bin.weeks[week] = rankWeek(bin.weeks[week])
    while (weeks.length) {
      for (const week of weeks) past.push(bin.weeks[week].pop())
      weeks = weeks.filter(w => bin.weeks[w].length)
    }
    past.reverse()
    const order = []
    while (now.length || past.length) {
      const takeRecent = now.length && (order.length % 4 !== 3 || !past.length)
      order.push((takeRecent ? now : past).pop())
    }
    bin.items = order.reverse()
  }
  let keys = ids(bins).sort((a, b) => Math.min(3, bins[b].size) - Math.min(3, bins[a].size) ||
    bins[b].latest - bins[a].latest || a.localeCompare(b))
  const kept = []
  while (kept.length < KEEP_SAMPLES && keys.length) {
    for (const k of keys) {
      kept.push(bins[k].items.pop())
      if (kept.length >= KEEP_SAMPLES) break
    }
    keys = keys.filter(k => bins[k].items.length)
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

// 只保存原始指纹，时间因子按待估的那次上报重新计算。重复打开页面不会重复衰减。
// 21 天衰减一半的部分占 90%，第 60～90 天再逐步降为零。
const DAY = 86400000, WEEK = 7 * DAY
const HALF_DAYS = 21, BASE_SHARE = 0.1
function timeFactor(ts, at) {
  if (ts > at || at - ts >= relayChange.MAX_AGE) return 0
  const fade = Math.min(1, (relayChange.MAX_AGE - (at - ts)) / (30 * DAY))
  return fade * (BASE_SHARE + (1 - BASE_SHARE) * Math.pow(0.5, (at - ts) / (DAY * HALF_DAYS)))
}

// 相同地点短时间内的大量历史记录不能淹没稳定的新观测。
// 同区内以最近一次可信观测为锚，避免一周没有新记录时旧分布突然重新占优。
// 该窗口至少 5 次独立可靠观测才限制更早样本的总量。
// 只采到定时帧的区域也允许更新，但不能靠定时帧覆盖历史上可靠的类型 5。
function capHistory(entries) {
  // 用满足独立观测门槛的最新一周。单条离群的新观测不能撤掉原有保护。
  if (entries.length < 5) return
  const hasPrompt = entries.some(a => a.primary)
  const eligible = entries.filter(a => a.primary || !hasPrompt)
  if (eligible.length < 5 || eligible[eligible.length - 1].ts - eligible[0].ts <= WEEK) return
  const recentObs = new Map()
  let from = null, left = 0
  // 按时间推进七天窗口，以最后一个足够密集的窗口为锚。
  for (const a of eligible) {
    const boundary = a.ts - WEEK
    while (eligible[left].ts < boundary) {
      const key = eligible[left++].obs
      const count = recentObs.get(key) - 1
      if (count) recentObs.set(key, count)
      else recentObs.delete(key)
    }
    recentObs.set(a.obs, (recentObs.get(a.obs) || 0) + 1)
    if (recentObs.size >= 5) from = boundary
  }
  if (from == null) return
  let recent = 0, older = 0
  for (const a of entries) {
    if (a.ts < from) older += a.w
    else if (a.primary || !hasPrompt) recent += a.w
  }
  if (older <= 0) return
  const factor = Math.min(1, (2 * recent) / (3 * older))
  for (const a of entries) if (a.ts < from) a.w *= factor
}

// 少数高质量 5 帧不应被同一位置大量定时帧淹没。按本区域、每台中继分别计算。
// 高质量样本至少有 3 次独立观测后，其他来源总权重上限为其 2/3。
// 对从未收到过该地 5 帧的中继，依旧可以从 1 帧学习。
function balance(entries) {
  capHistory(entries)
  let primary = 0, rest = 0
  const independent = new Set()
  for (const a of entries) {
    if (a.primary) {
      primary += a.w
      independent.add(a.obs)
    } else rest += a.w
  }
  if (independent.size >= 3 && rest > 0) {
    const factor = Math.min(1, 2 * primary / (3 * rest))
    for (const a of entries) if (!a.primary) a.w *= factor
  }
  return entries
}

function weighted(points, key, q = 0.5) {
  if (!points.length) return 0
  const sorted = points.slice().sort((a, b) => a[key] - b[key])
  const target = q * sorted.reduce((s, a) => s + a.w, 0)
  let sum = 0
  for (let i = 0; i < sorted.length; i++) {
    sum += sorted[i].w
    if (Math.abs(sum - target) < 1e-9 && i + 1 < sorted.length) {
      return (sorted[i][key] + sorted[i + 1][key]) / 2
    }
    if (sum >= target) return sorted[i][key]
  }
  return sorted[sorted.length - 1][key]
}

function evidence(e, at) {
  return { w: sampleWeight(e) * timeFactor(e.ts, at), ts: e.ts, primary: isPrompt(e) && e.stars >= 6,
    obs: e.id + '/' + Math.floor(e.ts / MINUTE) }
}

function profile(points, at) {
  const byRelay = dict()
  for (const e of points) {
    const ev = evidence(e, at)
    for (const k of ids(e.rx).concat(e.missing)) {
      if (!byRelay[k]) byRelay[k] = []
      const rx = e.rx[k]
      byRelay[k].push({ ...ev, seen: !!rx, r: rx && rx.r, s: rx && rx.s })
    }
  }
  const signals = dict()
  for (const k of ids(byRelay)) {
    const entries = byRelay[k]
    // 接收率用所有有证据的尝试，强度和噪声仅依赖有效读数，分别限制权重。
    const valid = balance(entries.filter(a => a.r != null).map(a => ({ ...a })))
    const snr = balance(entries.filter(a => a.s != null && a.r != null).map(a => ({ ...a })))
    const r = weighted(valid, 'r')
    for (const a of valid) a.dev = Math.abs(a.r - r)
    let seen = 0, trials = 0
    for (const a of balance(entries)) {
      trials += a.w
      if (a.seen) seen += a.w
    }
    signals[k] = {
      n: valid.length, support: valid.reduce((s, a) => s + a.w, 0),
      r, s: snr.length >= 3 ? weighted(snr, 's') : null,
      spread: clamp(weighted(valid, 'dev') * 1.4826, 5, 18),
      trials, rate: (seen + 1) / (trials + 2)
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

function learn(points, at, onSite) {
  if (at == null) at = points.reduce((t, p) => Math.max(t, p.ts), 0)
  const zones = []
  let accepted = 0, rejected = 0, type5 = 0, historical = 0, oldest = null
  for (const group of clusters(points.filter(p => p.ts <= at && at - p.ts < relayChange.MAX_AGE).sort((a, b) => a.ts - b.ts))) {
    if (group.length < 3) {
      if (onSite) onSite(null, group)
      continue
    }
    const baseline = profile(group, at)
    const good = group.filter(p => !conflict(p, baseline))
    rejected += group.length - good.length
    if (good.length < 3) {
      if (onSite && good.length) onSite(null, good)
      continue
    }
    // 大量失配的 A 帧不能把独立的 5 帧所在区域整体删掉。
    if (good.length < group.length * 0.6 && good.filter(p => isPrompt(p) && p.stars >= 6).length < 3) continue
    const coords = balance(good.map(p => ({ ...evidence(p, at), lat: p.lat, lng: p.lng })))
    if (new Set(coords.map(c => c.obs)).size < 3) {
      if (onSite) onSite(null, good)
      continue
    }
    const z = { lat: weighted(coords, 'lat'), lng: weighted(coords, 'lng'),
      signals: profile(good, at), n: good.length, support: coords.reduce((s, c) => s + c.w, 0) }
    for (const c of coords) c.d = distance(c, z)
    z.spread = weighted(coords, 'd', 0.9)
    if (!ids(z.signals).some(k => z.signals[k].n >= 2)) {
      if (onSite) onSite(null, good)
      continue
    }
    z.latest = 0
    for (const p of good) {
      if (p.ts < at - WEEK) historical++
      if (oldest == null || p.ts < oldest) oldest = p.ts
      z.latest = Math.max(z.latest, p.ts)
    }
    z.ageDays = Math.floor((at - z.latest) / DAY)
    if (onSite) onSite(z, good)
    zones.push(z)
    accepted += good.length
    type5 += good.filter(p => p.type === '5').length
  }
  return { zones, accepted, rejected, type5, historical, oldest, pending: points.length - accepted - rejected }
}

// 绝对强度、去掉整体偏差后的相对强弱、SNR 和收到/未收到模式共同打分。
// 未见转发且缺少独立活跃证据的中继完全跳过，绝不填入一个虚构的低 RSSI。
function scoreZone(e, z, observed, factors) {
  let weight = 0, abs = 0, sum = 0, loss = 0, shared = 0
  for (const k of observed) {
    const f = factors && factors[k] || 1
    const a = z.signals[k], x = e.rx[k]
    if (!a || a.n < 2) {
      loss += f * (a && a.trials >= 5 ? 2 * (1 - a.rate) : 0.75)
      continue
    }
    const d = x.r - a.r
    const w = f * Math.min(1, a.support / 5) / (a.spread * a.spread)
    weight += w
    abs += w * d * d
    sum += w * d
    shared++
    if (x.s != null && a.s != null) loss += f * 0.18 * Math.min(4, Math.abs(x.s - a.s) / 5)
    if (a.trials >= 5) loss += f * 0.6 * (1 - a.rate)
  }
  if (!shared || shared * 2 < observed.length) return null
  const rms = Math.sqrt(abs / weight)
  const relative = Math.sqrt(Math.max(0, abs / weight - Math.pow(sum / weight, 2)))
  const mismatch = shared === 1 ? rms : 0.45 * rms + 0.55 * relative
  if (mismatch > 19 || rms > 29) return null
  let missingLoss = 0
  for (const k of e.missing) {
    const a = z.signals[k]
    if (a && a.trials >= 5) missingLoss += (factors && factors[k] || 1) * a.rate * a.rate
  }
  const score = mismatch / 7 + loss / observed.length + Math.min(1.8, missingLoss) +
    (1 - shared / observed.length) + 0.35 / Math.sqrt(z.support)
  return { z, score, shared }
}

function match(e, zones, weights, omit) {
  // 新装或刚移动的中继还没有可比指纹时，不让它压低其他稳定中继的匹配分。
  const observed = usable(e).filter(k => k !== omit && zones.some(z => z.signals[k] && z.signals[k].n >= 2))
  if (!observed.length || zones.length < 2 || e.ambiguous) return []
  const ranked = []
  for (const z of zones) {
    const m = scoreZone(e, z, observed, weights && weights.get(z))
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
      areas.push({ lat: m.z.lat, lng: m.z.lng, extent: m.z.spread, n: m.z.n, shared: m.shared, ageDays: m.z.ageDays })
      if (areas.length > 8) break
    }
  }
  return areas
}

// 时间留出回测：较早样本建库，后段隐藏坐标，仅用信号估计。分开统计单/双/多中继。
// 前后留出 12 分钟，防止 P 与 A 共用同一次定位。此结果仅供估计尺度，不标称命中概率。
function calibrate(points, at) {
  const result = {}
  if (points.length < 30) return result
  if (at == null) at = points[points.length - 1].ts
  const split = Math.floor(points.length * 0.72)
  const cutoff = points[split].ts
  const zones = learn(points.filter(e => e.ts < cutoff - 12 * MINUTE), cutoff).zones
  if (zones.length < 2) return result
  // 只用晚段有来源标识且星数充足的及时定位做误差对照，避免陈旧坐标校准圆圈。
  const rows = adapt.references(points.slice(split), 120).map(p => ({
    p, matches:match({rx:p.rx, missing:p.missing, ambiguous:p.ambiguous}, zones)
  }))
  return adapt.calibrate(rows, feedbackApi, at)
}

const feedbackApi = { learn, match, distance, timeFactor, weighted }

// 每积累一批样本时重算，页内回放相邻上报可复用同一份权重。
// 缓存属于单个模型，不跨账号、日志或部署。移动隔离变化时必须重新验证。
const feedbackCache = new WeakMap()
function feedback(model, points, temporary) {
  if (!model.start) return { active:false, status:'trial' }
  const n = Math.floor(points.length / 24) * 24
  if (n < 72) return { active:false, status:'collect', eligible:points.length }
  const key = JSON.stringify([n, points[0].ts, points[n-1].ts,
    ids(temporary).sort().map(k => [k, temporary[k]])])
  const last = feedbackCache.get(model)
  if (last && last.key === key) return last.value
  const value = adapt.optimize(points.slice(0,n), points[n-1].ts, feedbackApi)
  feedbackCache.set(model, {key, value})
  return value
}

function feedbackText(a) {
  if (a.active) return '已采用自适应权重 · 独立验证 ' + a.checks + ' 条 · 命中 ' + a.beforeHits + ' → ' + a.afterHits + ' 条'
  if (a.status === 'trial') return '共址测试，暂用基础权重'
  if (a.status === 'collect') return '正在积累独立定位样本，暂用基础权重'
  if (a.status === 'rejected') return '新权重未通过独立验证，保留基础权重'
  return '暂无足够证据调整中继权重，保留基础权重'
}

function assessRelays(samples, at, dismissed) {
  const groups = clusters(samples)
  const motion = relayChange.motionCuts(groups, dismissed)
  const changes = relayChange.detect(groups, at, dismissed)
    .filter(c => !motion[c.name] || c.ts > motion[c.name])
  return { motion, changes }
}

// 地图使用全场最近一批记录，不受当前选中的定位器或其最后一次上报时间限制。
function visitSites(model, now, onSite) {
  const at = Math.max(now, model.samples.length ? model.samples[model.samples.length-1].ts : 0)
  const temporary = Object.assign(dict(), model.cuts, model.motion)
  for (const c of model.changes) temporary[c.name] = c.ts
  const samples = relayChange.filter(model.samples, temporary, at)
  return learn(samples, at, onSite)
}

function train(payload, days, options) {
  options = options || {}
  const start = options.start || 0
  const rows = payload.rows || []
  const stats = { repeated: 0 }
  const events = groupRows(rows, { ...options, stats })
  const previous = start ? (options.previous || []).filter(p => p.ts >= start) : []
  // 缓存边界可能落在 P 与 A 之间。先把历史的 P 帧与本次缓存合起来判别。
  const priorP = previous.filter(p => p.type === '5' && p.tag === 'P')
  linkFixes(priorP.length ? priorP.concat(events).sort((a, b) => a.ts - b.ts) : events)
  const { last, names } = annotate(events)
  const cuts = relayChange.mergeCuts(options.cuts)
  const dismissed = options.dismissed || {}
  // 已确认移位的读数在抽样之前屏蔽，避免旧样本挤掉新样本。
  const merged = mergeSamples(previous.map(p => relayChange.mask(p, cuts)),
    events.map(e => relayChange.mask(e, cuts)), start)
  const asOf = Math.max(events.length ? events[events.length - 1].ts : 0, merged.length ? merged[merged.length - 1].ts : 0)
  const samples = relayChange.filter(merged, cuts, asOf)
  const { changes, motion } = assessRelays(samples, asOf, dismissed)
  const relayList = new Set(names)
  for (const p of merged) for (const k of Object.keys(p.rx)) relayList.add(k)
  for (const k of Object.keys(cuts)) relayList.add(k)
  const lastGps = dict()
  const lastUsable = dict()
  const lastLocated = dict()
  for (const e of events) {
    if (!e.ambiguous && usable(e).length > 0) lastUsable[e.id] = e
    if (e.lat != null && !e.ambiguous) lastLocated[e.id] = e
    if (e.lat != null && !e.ambiguous && !e.reused && (e.stars == null || e.stars >= 4)) lastGps[e.id] = e
  }
  return { days, start, lastEvent: last, lastUsable, lastLocated, lastGps, relayList: Array.from(relayList).sort(), samples, cuts, dismissed, changes, motion,
    events: options.includeEvents ? events : undefined,
    stats: { rows: rows.length, repeated: stats.repeated, ble: payload.bleCount || 0,
      forwarded: payload.forwarded || 0, batches: events.length, gpsCount: events.filter(e => e.lat != null).length,
      relayCount: names.length, sampleCount: samples.length } }
}

function area(lat, lng, radius) {
  const g = wgs84ToGcj02(lng, lat)
  return { lat, lng, gcjLat: g.lat, gcjLng: g.lng, radius: Math.ceil(radius) }
}

function infer(model, deviceId) {
  const latest = model.lastEvent[deviceId]
  let raw = model.lastUsable && model.lastUsable[deviceId]
  if (!raw && model.lastLocated) raw = model.lastLocated[deviceId]
  if (!raw) raw = latest
  if (!raw) return null
  const out = estimate(model, raw, false)
  if (latest && latest !== raw) {
    const gap = Math.max(0, Math.round((latest.ts - raw.ts) / SECOND))
    const ago = gap < 60 ? gap + ' 秒' : Math.round(gap / 60) + ' 分钟'
    out.tips.unshift('最新一条上报（' + reportLabel(latest) + '）没有可用信号或坐标，已改用 ' + ago + '前最近一条可用上报。')
  }
  return out
}

// 与地图使用同一条推理路径。评估时抹掉本次定位，且不允许回退到历史坐标。
function evaluate(model, event) {
  const r = estimate(model, { ...event, lat:undefined, lng:undefined }, true)
  const errors = r.areas.map(a => distance(event, a))
  const hit = errors.findIndex((d,i) => d <= r.areas[i].radius)
  return { ...r, error:errors.length ? errors[0] : null, firstHit:hit === 0, anyHit:hit >= 0 }
}

function estimate(model, raw, evaluating) {
  const deviceId = raw.id
  const history = model.samples.filter(p => p.ts < raw.ts - GROUP_MS && raw.ts - p.ts < relayChange.MAX_AGE)
  // 只看待估上报之前的定位；疑似移动时临时隔离旧值，不从持久库永久删除。
  // 全部样本早于本次上报时，训练阶段已完成相同的中继变化检查。
  const { changes, motion = {} } = history.length === model.samples.length ? model :
    assessRelays(history, raw.ts, model.dismissed)
  const temporary = Object.assign(dict(), motion)
  for (const c of changes) temporary[c.name] = c.ts
  const blocked = ids(motion).filter(k => motion[k] === Infinity)
  const recovered = ids(motion).filter(k => Number.isFinite(motion[k]))
  const e = relayChange.mask(relayChange.mask(raw, model.cuts), temporary)
  const points = ids(temporary).length ? relayChange.filter(history, temporary, e.ts) : history
  const { zones, accepted, rejected, pending, type5, historical, oldest } = learn(points, e.ts)
  const heard = ids(e.rx).sort()
  const allRelays = new Set(model.relayList)
  for (const z of zones) for (const k of ids(z.signals)) allRelays.add(k)
  const missing = e.missing.concat((e.laterEvidence || []).filter(k =>
    e.ts >= (model.cuts[k] || 0) && e.ts >= (temporary[k] || 0)))
  const quiet = Array.from(allRelays).filter(k => motion[k] !== Infinity && !e.rx[k] && missing.indexOf(k) < 0)
  const tips = [], areas = []
  const out = { deviceId, lastTs: e.ts, lastType: e.type, source: 'none',
    historical, oldest, recent: accepted - historical,
    reportLabel: reportLabel(e), type5, hasGps: e.lat != null, heard, rx: e.rx, missing, quiet, tips, areas,
    accepted, rejected, pending, zoneCount: zones.length, used: usable(e).length }
  if (changes.length) tips.push('信号分布有变化，已暂时停用 ' + changes.map(c=>c.name).join('、') + ' 较早的信号。')
  if (blocked.length) tips.push(blocked.join('、') + ' 在多个地点信号持续波动，可能正在移动。已排除其信号，稳定后自动恢复。')
  if (recovered.length) tips.push(recovered.join('、') + ' 信号已恢复稳定，只采用稳定后的记录。')
  if (!model.start) tips.push('共址测试数据仅供检查，移开中继后请设置部署起点。')
  if (e.ambiguous) tips.push('帧内容重复或接收值冲突，无法可靠拆分此次发送。')
  if (e.stars != null && e.stars < 4) tips.push('参与定位卫星不足 4 颗，本条不加入样本库。')
  if (e.reused) {
    tips.push('本帧复用了约 ' + Math.round((e.ts - e.fixReportTs) / SECOND) + ' 秒前的早报坐标，只用本次信号估计范围。')
  } else if (e.type === '1' && e.lat != null) {
    tips.push(e.waitBound != null
      ? '根据先前搜星配置，取到坐标后可能等待约 0～' + e.waitBound + ' 秒。实际等待取决于时隙。'
      : '定时帧可能使用预搜坐标，缺少实际取点时间，降低训练权重。')
  }
  if (e.type !== '2' && e.lat == null) tips.push('本次未取得有效坐标，保留无线接收信息。')
  const gpsConflict = e.lat != null && zones.some(z => distance(z, e) < ZONE_M && conflict(e, z.signals))
  if (gpsConflict) tips.push('本次 GPS 与该地历史信号差异明显，需核实。')
  const validFix = e.lat != null && !e.ambiguous && !gpsConflict && !e.reused && (e.stars == null || e.stars >= 4)
  // 定时定位有可能已存放数分钟。未确认接近发送时间的，优先用最后这次无线观测。
  if (validFix && (e.type === '5' || (e.waitBound != null && e.waitBound <= 15))) {
    out.source = 'gps'
    areas.push(area(e.lat, e.lng, 0))
    tips.push('显示本次报文的 GPS 坐标。')
    return out
  }
  let adjustment = feedback(model, points, temporary)
  let matches = match(e, zones, adapt.bind(adjustment.policy, zones, distance))
  if (adjustment.active && (!matches.length || matches.length > 8 ||
      !adjustment.verified.includes(Math.min(3, matches[0].shared)))) {
    adjustment = { active:false, status:'baseline' }
    matches = match(e, zones)
  }
  out.adaptation = feedbackText(adjustment)
  out.adapted = adjustment.active
  tips.push(out.adaptation)
  if (matches.length && matches.length <= 8) {
    out.source = 'fingerprint'
    out.shared = matches[0].shared
    const band = Math.min(3, matches[0].shared)
    const bands = adjustment.bands || calibrate(points, e.ts)
    const test = bands[band]
    out.validation = test || null
    for (const m of matches) {
      areas.push(area(m.lat, m.lng, adapt.radius(m, bands)))
    }
    if (matches[0].ageDays >= 7) tips.push('首选区域最近的有效样本距本次上报 ' +
      matches[0].ageDays + ' 天，保留历史参考，建议补采该区域。')
    if (band === 1) tips.push('仅一个可比中继，多个地点可能有相似信号，可信度较低。')
    if (areas.length > 1) tips.push('存在多个相似地点，橙色为首选，蓝色为其他候选。')
    tips.push(test ? '类型 5 留出回测 ' + test.count + ' 次匹配，首选中心误差加权第 90 百分位为 ' + test.q90 + ' 米。' :
      '尚无足够独立回测，半径仅供参考。')
  } else {
    tips.push(e.ambiguous ? '未用冲突帧定位。' : !out.used ? '无有效中继信号。' : zones.length < 2 ?
      '至少需要两个可区分的采样区域，每区需多次独立定位。' : matches.length > 8 ?
        '相似地点过多，暂时无法缩小范围。' : '本次信号未找到可靠匹配。')
    if (evaluating) return out
    const lastFix = model.lastGps[deviceId]
    const ref = lastFix && e.ts - lastFix.ts < relayChange.MAX_AGE ? lastFix : null
    if (e.reused && !e.ambiguous && e.fixReportTs && e.stars >= 4) {
      out.referenceTs = e.fixReportTs
      areas.push(area(e.lat, e.lng, 0))
      out.source = 'reference'
      tips.push('灰点为提前定位时的坐标，气泡显示早报时间。')
    } else if (validFix && e.type === '1') {
      out.source = 'scheduled'
      areas.push(area(e.lat, e.lng, 0))
      tips.push('灰点为定时报文携带的坐标，气泡时间是上报时间。')
    } else if (ref && ref.ts < e.ts) {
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

// 批量验证一个模型在带 GPS 真值的目标上报上的指纹表现。
// 只使用模型样本建库，目标只提供无线信号和用于算误差的坐标，不参与建库。
function validate(model, targets, options) {
  options = options || {}
  const list = (targets || []).filter(t => t && t.type === '5' && t.lat != null && t.lng != null &&
    !t.ambiguous).sort((a, b) => a.ts - b.ts)
  const at = options.at || (list.length ? list[list.length - 1].ts :
    (model.samples.length ? model.samples[model.samples.length - 1].ts : 0))
  const { changes, motion } = assessRelays(model.samples, at, options.dismissed || {})
  const temporary = Object.assign(dict(), model.cuts || {}, motion)
  for (const c of changes) temporary[c.name] = Math.max(temporary[c.name] || 0, c.ts)
  const points = relayChange.filter(model.samples, temporary, at)
  const result = { total: list.length, matched: 0, unmatched: list.length, near50: 0, near150: 0,
    hits: 0, avg: null, q50: null, q90: null, cost: 300, zones: 0, points: points.length }
  if (!list.length) return result
  const { zones } = learn(points, at)
  result.zones = zones.length
  if (zones.length < 2) return result
  const adjustment = options.adapt === false ? { active: false, bands: {} } :
    feedback(Object.assign({}, model, { samples: points }), points, temporary)
  const weights = adjustment.active ? adapt.bind(adjustment.policy, zones, distance) : null
  const bands = adjustment.bands || {}
  const errors = []
  let cost = 0
  for (const t of list) {
    const e = { id: t.id, rx: t.rx || dict(), missing: t.missing || [], ambiguous: !!t.ambiguous }
    let matches = match(e, zones, weights)
    if (adjustment.active && (!matches.length || matches.length > 8 || !adjustment.verified ||
        !adjustment.verified.includes(Math.min(3, matches[0].shared)))) {
      matches = match(e, zones)
    }
    if (!matches.length || matches.length > 8) { cost += 300; continue }
    const err = distance(t, matches[0])
    result.matched++
    errors.push(err)
    if (err <= 50) result.near50++
    if (err <= 150) result.near150++
    if (err <= adapt.radius(matches[0], bands)) result.hits++
    cost += Math.min(300, err)
  }
  result.unmatched = result.total - result.matched
  result.cost = cost / result.total
  if (errors.length) {
    errors.sort((a, b) => a - b)
    result.avg = errors.reduce((s, x) => s + x, 0) / errors.length
    result.q50 = quantile(errors, 0.5)
    result.q90 = quantile(errors, 0.9)
  }
  return result
}

module.exports = { timeFactor, sampleWeight, train, infer, evaluate, validate, visitSites, groupRows, annotate, learn, match, mergeSamples, calibrate }
