// 仅比较同一定位器在同一 GPS 采样区域的重复测量。模型变化提示不是硬件位置证明。
const DAY = 86400000
const MAX_AGE = 90 * DAY
const validName = s => typeof s === 'string' && !!s && s !== '-' && s.length <= 64 &&
  !/[\s|]/.test(s) && !Object.prototype.hasOwnProperty.call(Object.prototype, s)

function mergeCuts(...sources) {
  const cuts = Object.create(null)
  for (const source of sources) {
    if (source == null) continue
    if (typeof source !== 'object' || Array.isArray(source)) throw new Error('中继记录格式异常')
    for (const name of Object.keys(source)) {
      const ts = source[name]
      if (!validName(name) || !Number.isSafeInteger(ts) || ts < Date.UTC(2020, 0, 1) ||
          ts > Date.now() + 15 * 3600000) throw new Error('中继变更记录无效')
      cuts[name] = Math.max(cuts[name] || 0, ts)
    }
  }
  return cuts
}

// 同一发送中其余中继的读数仍然有效。删除旧读数也删除对应的未接收证据。
// 返回副本，绝不修改缓存及原始观测，允许更正未确认的异常。
function mask(e, cuts) {
  const invalid = k => e.ts < (cuts[k] || 0)
  const names = Object.keys(e.rx)
  if (!names.some(invalid) && !e.missing.some(invalid)) return e
  const rx = Object.create(null)
  for (const k of names) if (!invalid(k)) rx[k] = e.rx[k]
  return { ...e, rx, missing: e.missing.filter(k => !invalid(k)) }
}
function filter(points, cuts, at) {
  const kept = []
  for (const p of points) {
    if (p.ts > at || at - p.ts >= MAX_AGE) continue
    const e = mask(p, cuts)
    if (Object.keys(e.rx).some(k => e.rx[k].r != null)) kept.push(e)
  }
  return kept
}

function middle(values) {
  values.sort((a, b) => a - b)
  const i = Math.floor(values.length / 2)
  return (values[i] + values[Math.floor((values.length - 1) / 2)]) / 2
}
function stat(list, k) {
  const r = list.map(p => p.rx[k] && p.rx[k].r).filter(n => Number.isFinite(n))
  if (r.length < 3) return null
  const center = middle(r)
  return { center, mad: middle(r.map(x => Math.abs(x - center))) }
}
function reliable(p) {
  return p.type === '5' && ['P','R','U','T'].includes(p.tag) && p.stars >= 6 && !p.reused && !p.ambiguous
}
// 从相邻重复采样中找阶跃，至少 4 次基准、3 次新观测，前后均稳定，且有稳定的共同中继。
// 标签限定为及时的类型 5，避免提前定位的旧坐标或对时帧被误判成移动。
function detect(groups, at, dismissed = {}) {
  const evidence = Object.create(null)
  for (let z = 0; z < groups.length; z++) {
    const devices = Object.create(null)
    for (const p of groups[z]) {
      if (!reliable(p)) continue
      const log = devices[p.id] || (devices[p.id] = [])
      if (!log.length || p.ts - log[log.length - 1].ts >= 60000) log.push(p)
    }
    // 提示至少需要两个地点和两台设备。只有一个采样地点时无需扫描窗口。
    if (groups.length < 2) return []
    for (const id of Object.keys(devices)) {
      const log = devices[id]
      const found = new Set()
      const tails = Object.create(null)
      const last = log.slice(-4)
      for (let i = log.length - 3; i >= 4 && log[i].ts >= at - MAX_AGE; i--) {
        const recent = log.slice(i, i + 4)
        if (recent[recent.length - 1].ts - recent[0].ts > 7 * DAY) continue
        if (recent[recent.length - 1].ts - recent[0].ts < 5 * 60000) continue
        const before = log.slice(Math.max(0, i - 7), i)
        const stable = [], shifts = []
        for (const k of Object.keys(log[i].rx)) {
          const prior = stat(before, k), after = stat(recent, k)
          if (!prior || !after || prior.mad > 6 || after.mad > 6) continue
          const delta = Math.abs(after.center - prior.center)
          if (delta <= 6) stable.push(k)
          if (found.has(k) || delta < Math.max(16, 3 * Math.max(prior.mad, after.mad)) ||
              log[i].ts <= (dismissed[k] || 0)) continue
          const consistent = (p, center) => p.rx[k] && p.rx[k].r != null && Math.abs(p.rx[k].r - center) <= 9
          if (!consistent(log[i], after.center) || !consistent(log[i-1], prior.center) ||
              before.filter(p => consistent(p, prior.center)).length < 4 ||
              recent.filter(p => consistent(p, after.center)).length < 3) continue
          // 只关注最后一次持续变化，短暂异常后信号恢复则不采用早期异常。
          if (!(k in tails)) tails[k] = stat(last, k)
          const tail = tails[k]
          if (tail && Math.abs(tail.center - after.center) > 9) continue
          shifts.push(k)
        }
        if (!stable.length) continue
        for (const k of shifts) {
          found.add(k)
          const votes = evidence[k] || (evidence[k] = [])
          votes.push({ id, z, ts: log[i].ts })
        }
      }
    }
  }
  const changes = []
  for (const name of Object.keys(evidence)) {
    const votes = evidence[name].sort((a,b) => b.ts - a.ts)
    const nearby = votes.filter(v => votes[0].ts - v.ts <= 2 * DAY)
    const zones = new Set(nearby.map(v => v.z)).size
    const devices = new Set(nearby.map(v => v.id)).size
    if (zones < 2 || devices < 2) continue
    changes.push({ name, ts: nearby[nearby.length-1].ts, zones, devices })
  }
  return changes.sort((a,b) => b.ts - a.ts)
}

// 在同一地点只比较同一个定位器。反复大幅跳变或连续漂移才计票，
// 单次遮挡以及搬到新位置后的一次阶跃由原来的检测逻辑处理。
const MINUTE = 60000
function span(rows, name) {
  const values = rows.map(p => p.rx[name].r)
  return Math.max(...values) - Math.min(...values)
}
function unstable(rows, name) {
  const width = span(rows, name)
  if (width < 22) return false
  // 需要同时收到的另一台中继作参照。全部同变时不能归因到某一台。
  const peers = new Set()
  for (const p of rows) {
    for (const k of Object.keys(p.rx)) if (k !== name && Number.isFinite(p.rx[k].r)) peers.add(k)
  }
  let anchored = false
  for (const k of peers) {
    const paired = rows.filter(p => p.rx[k] && Number.isFinite(p.rx[k].r))
    if (paired.length >= 5 && span(paired, k) <= 10 && span(paired, name) >= 22) {
      anchored = true
      break
    }
  }
  if (peers.size && !anchored) return false
  // 仅一台能比较时，用更严格的波幅和次数，不能因为其他中继关机就判断移位。
  if (!anchored && width < 34) return false
  let jumps = 0, steps = 0
  const drift = rows[rows.length-1].rx[name].r - rows[0].rx[name].r
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i].rx[name].r - rows[i-1].rx[name].r
    if (Math.abs(d) >= (anchored ? 10 : 14)) jumps++
    if (d * Math.sign(drift) >= 4) steps++
  }
  return jumps >= (anchored ? 3 : 4) || (steps >= 4 && Math.abs(drift) >= (anchored ? 28 : 38))
}

// 返回临时截止时间。Infinity 表示仍不稳定，连当前的接收和漏收都不参与匹配。
// 每次只用待估时刻之前的样本重算，不向本地或云端写入推测的变更时间。
function motionCuts(groups, dismissed = {}) {
  const cuts = Object.create(null)
  if (groups.length < 2) return cuts
  const tracks = Object.create(null)
  for (let z = 0; z < groups.length; z++) {
    for (const p of groups[z]) {
      if (!reliable(p)) continue
      for (const name of Object.keys(p.rx)) {
        if (!Number.isFinite(p.rx[name].r) || p.ts <= (dismissed[name] || 0)) continue
        const bySite = tracks[name] || (tracks[name] = new Map())
        const key = z + '/' + p.id
        if (!bySite.has(key)) bySite.set(key, { z, id: p.id, log: [] })
        const log = bySite.get(key).log
        if (!log.length || p.ts - log[log.length - 1].ts >= MINUTE) log.push(p)
      }
    }
  }
  for (const name of Object.keys(tracks)) {
    const votes = []
    for (const {z, id, log} of tracks[name].values()) {
      for (let i = 5; i < log.length; i++) {
        const w = log.slice(i-5, i+1)
        const ts = log[i].ts
        if (ts - w[0].ts > 2 * DAY || !unstable(w, name)) continue
        votes.push({ z, id, ts })
      }
    }
    if (votes.length < 2) continue
    votes.sort((a,b) => a.ts - b.ts)
    // 最近两天内至少两处地点、两台定位器相互印证。后续仍有跳变时延长隔离。
    let until = 0
    const zones = new Map(), devices = new Map()
    for (const v of votes) {
      zones.set(v.z, v.ts)
      devices.set(v.id, v.ts)
      const supported = (map, key) => {
        for (const [k, t] of map) if (k !== key && v.ts - t <= 2 * DAY) return true
        return false
      }
      if ((until && v.ts - until <= 2 * DAY) ||
          (supported(zones, v.z) && supported(devices, v.id))) until = v.ts
    }
    if (!until) continue
    // 重新固定后从稳定段开始使用。不能靠时间过去或中继关机自动解禁。
    const stableZones = new Set(), stableIds = new Set()
    let first = 0
    for (const {z, id, log} of tracks[name].values()) {
      const tail = log.slice(-5)
      if (tail.length < 5 || tail[0].ts <= until || span(tail, name) > 10) continue
      // 检查整个稳定段，防止缓慢漂移被连续的短窗口误判成稳定。
      let i = log.length - 5
      const values = tail.map(p => p.rx[name].r)
      let low = Math.min(...values), high = Math.max(...values)
      while (i > 0 && log[i-1].ts > until) {
        const value = log[i-1].rx[name].r
        low = Math.min(low, value)
        high = Math.max(high, value)
        if (high - low > 10) break
        i--
      }
      if (tail[4].ts - log[i].ts < 10 * MINUTE) continue
      stableZones.add(z)
      stableIds.add(id)
      first = Math.max(first, log[i].ts)
    }
    cuts[name] = stableZones.size >= 2 && stableIds.size >= 2 ? first : Infinity
  }
  return cuts
}

module.exports = { MAX_AGE, mergeCuts, mask, filter, detect, motionCuts }
