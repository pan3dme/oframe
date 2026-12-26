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
// 从相邻重复采样中找阶跃，至少 4 次基准、3 次新观测，前后均稳定，且有稳定的共同中继。
// 标签限定为及时的类型 5，避免提前定位的旧坐标或对时帧被误判成移动。
function detect(groups, at, dismissed = {}) {
  const evidence = Object.create(null)
  for (let z = 0; z < groups.length; z++) {
    const devices = Object.create(null)
    for (const p of groups[z]) {
      if (p.type !== '5' || !['P','R','U','T'].includes(p.tag) || !(p.stars >= 6) || p.reused || p.ambiguous) continue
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

module.exports = { MAX_AGE, mergeCuts, mask, filter, detect }
