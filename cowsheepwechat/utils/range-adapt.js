// 每次由该农场可用的历史 GPS 重新推导。只在内存使用，绝不把推测的坐标写回样本库。
const MIN = 60000
const GAP = 12 * MIN
const MIN_CHECK = 12
const valid = a => a.length > 0 && a.length <= 8
const keys = Object.keys
const dict = () => Object.create(null)
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const radio = p => ({ rx:p.rx, missing:p.missing, ambiguous:p.ambiguous })

// 同一设备密集跟踪时抽稀，限制单次回测量。只取有明确来源的及时定位。
function references(points, limit) {
  const last = dict(), out = []
  for (const p of points) {
    if (p.type !== '5' || !['P','T','R','U'].includes(p.tag) || !(p.stars >= 6) ||
        p.ambiguous || p.reused || p.lat == null || p.ts - (last[p.id] || 0) < 3 * MIN) continue
    out.push(p)
    last[p.id] = p.ts
  }
  if (out.length <= limit) return out
  return Array.from({length: limit}, (_, i) => out[Math.round(i * (out.length - 1) / (limit - 1))])
}

function radius(m, bands) {
  const floor = m.shared === 1 ? 150 : m.shared === 2 ? 90 : 55
  const test = bands[Math.min(3, m.shared)]
  return Math.ceil(Math.max(Math.ceil(floor / 2), m.extent + 15, test ? test.q90 : floor))
}

function calibrate(rows, api, at) {
  const errors = [[], [], [], []], bands = {}
  for (const { p, matches } of rows) {
    if (!valid(matches)) continue
    const m = matches[0]
    errors[Math.min(3, m.shared)].push({ d: api.distance(m, p), w: api.timeFactor(p.ts, at) })
  }
  errors.forEach((a, band) => {
    if (a.length >= MIN_CHECK) bands[band] = { count: a.length, q90: Math.ceil(api.weighted(a, 'd', 0.9)) }
  })
  return bands
}

// 用去掉一台中继前后的首选点误差衡量贡献。仅在已采过的地点学习，
// 避免把未覆盖的山谷当成某台中继的错误。单次极端误差的影响封顶。
function fit(rows, zones, api, at) {
  const totals = dict(), local = new Map()
  const cost = (matches, p) => valid(matches) ? Math.min(400, api.distance(matches[0], p)) : 450
  function add(table, name, delta, w, zone) {
    const t = table[name] || (table[name] = { n: 0, sum: 0, weight: 0, zones: new Set() })
    t.n++
    t.zones.add(zone)
    t.sum += delta * w
    t.weight += w
  }
  for (const {p, matches} of rows) {
    const names = keys(p.rx).filter(k => p.rx[k].r != null)
    if (names.length < 2) continue
    let site, nearest = 45
    for (const z of zones) {
      const d = api.distance(z, p)
      if (d < nearest) { site = z; nearest = d }
    }
    if (!site) continue
    if (!local.has(site)) local.set(site, dict())
    const base = cost(matches, p)
    for (const k of names) {
      if (!site.signals[k] || site.signals[k].n < 3) continue
      const without = api.match(radio(p), zones, null, k)
      const gain = clamp((cost(without, p) - base) / 100, -1, 1)
      const w = api.timeFactor(p.ts, at)
      add(totals, k, gain, w, site)
      add(local.get(site), k, gain, w, site)
    }
  }
  const factors = dict(), regions = []
  const factor = t => clamp(1 + t.sum / (t.weight + 5), 0.35, 1.5)
  for (const k of keys(totals)) {
    const t = totals[k]
    if (t.n >= 12 && t.zones.size >= 2 && Math.abs(factor(t) - 1) >= 0.05) factors[k] = factor(t)
  }
  for (const [site, table] of local) {
    const regional = dict()
    for (const k of keys(table)) {
      const t = table[k]
      if (t.n < 8 || totals[k].zones.size < 2) continue
      const f = 0.6 * factor(t) + 0.4 * (factors[k] || 1)
      if (Math.abs(f - (factors[k] || 1)) >= 0.05) regional[k] = f
    }
    if (keys(regional).length) regions.push({lat:site.lat, lng:site.lng, regional})
  }
  return { factors, regions }
}

// 先把区域权重关联到候选指纹，匹配时完全不需要待估设备的坐标。
function bind(policy, zones, distance) {
  if (!policy) return null
  const weights = new Map()
  for (const z of zones) {
    let region, best = 45
    for (const r of policy.regions) {
      const d = distance(z, r)
      if (d < best) { region = r; best = d }
    }
    weights.set(z, region ? Object.assign(dict(), policy.factors, region.regional) : policy.factors)
  }
  return weights
}

function measure(rows, bands, api, at, oldBands) {
  const errors = []
  let matched = 0, first = 0, any = 0, size = 0, loss = 0
  for (const {p, matches, baseline} of rows) {
    const w = api.timeFactor(p.ts, at)
    if (!valid(matches)) { loss += 500 * w; continue }
    matched++
    const d = api.distance(matches[0], p)
    errors.push({d, w})
    loss += Math.min(500, d) * w
    let hit = false
    for (const m of matches) {
      const r = radius(m, baseline ? oldBands : bands)
      size += r * r // 各圆面积之和除以 π，重叠部分也计入，防止靠堆叠候选圈通过。
      if (api.distance(m, p) <= r) {
        if (m === matches[0]) first++
        hit = true
      }
    }
    if (hit) any++
  }
  return { matched, first, any, size, loss, q90: errors.length ? api.weighted(errors, 'd', 0.9) : Infinity }
}

function improves(a, b) {
  if (a.matched < MIN_CHECK || b.matched < a.matched || b.first < a.first || b.any < a.any ||
      b.q90 > a.q90 || b.size > a.size) return false
  return (a.loss > 0 && b.loss <= 0.95 * a.loss) ||
    (b.loss <= a.loss && (b.first > a.first || b.any > a.any || b.size < 0.95 * a.size))
}

// 早期建库，中段学习和估计半径，后段验证。后段 GPS 不参与拟合或定半径。
function optimize(points, at, api) {
  const refs = references(points, 360)
  const result = { active: false, status: 'collect', eligible: refs.length, checks: 0 }
  if (refs.length < 72) return result
  const middle = refs[Math.floor(refs.length * 0.50)].ts
  const end = refs[Math.floor(refs.length * 0.75)].ts
  const tune = refs.filter(p => p.ts >= middle && p.ts < end - GAP)
  const check = refs.filter(p => p.ts >= end)
  if (tune.length < 16 || check.length < 16 || check[check.length-1].ts - end < 60 * MIN) return result
  const zones = api.learn(points.filter(p => p.ts < middle - GAP), middle).zones
  if (zones.length < 2) return result
  // 只把接收信息交给匹配器，GPS 留给误差计算。
  const predict = (set, library, weights) => set.map(p => ({ p, matches: api.match(radio(p), library, weights) }))
  const standard = predict(tune, zones, null)
  const candidate = fit(standard, zones, api, end)
  result.status = 'baseline'
  if (!keys(candidate.factors).length && !candidate.regions.length) return result
  const weights = bind(candidate, zones, api.distance)
  const oldBands = calibrate(standard, api, end)
  const newBands = calibrate(predict(tune, zones, weights), api, end)
  // 验证时用第一条验证记录之前的完整指纹库，防止新采样改变区域后仍按旧库打分。
  const updated = api.learn(points.filter(p => p.ts < end - GAP), end).zones
  const control = predict(check, updated, null)
  const proposed = predict(check, updated, bind(candidate, updated, api.distance))
  const before = measure(control, oldBands, api, at)
  const after = measure(proposed, newBands, api, at)
  result.checks = check.length
  result.status = 'rejected'
  if (!improves(before, after)) return result
  // 不可用其他样本补偿放弃原本可匹配的难例。分单台、两台、三台及以上验证。
  if (control.some((r,i) => valid(r.matches) && !valid(proposed[i].matches))) return result
  const verified = []
  for (const band of [1,2,3]) {
    const selected = proposed.filter(r => valid(r.matches) && Math.min(3, r.matches[0].shared) === band)
    const original = control.filter((r,i) => valid(proposed[i].matches) && Math.min(3, proposed[i].matches[0].shared) === band)
    if (selected.length >= MIN_CHECK &&
        improves(measure(original, oldBands, api, at), measure(selected, newBands, api, at))) verified.push(band)
    else delete newBands[band]
  }
  if (!verified.length) return result
  const sites = new Set()
  const finalRows = proposed.map((r,i) => valid(r.matches) && verified.includes(Math.min(3, r.matches[0].shared))
    ? r : { ...control[i], baseline:true })
  const finalScore = measure(finalRows, newBands, api, at, oldBands)
  if (!improves(before, finalScore)) return result
  for (const {p, matches} of proposed) {
    if (!valid(matches) || !verified.includes(Math.min(3, matches[0].shared))) continue
    const z = updated.find(z => api.distance(z, p) <= 45)
    if (z) sites.add(z)
  }
  if (sites.size < 2) return result
  return { ...result, status:'accepted', active:true, policy:candidate, bands:newBands, verified,
    beforeHits:before.any, afterHits:finalScore.any }
}

module.exports = { optimize, radius, bind, references, calibrate, improves }
