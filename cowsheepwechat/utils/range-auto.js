// 自动验证与收敛：用较新的历史数据做验证集，反复检查中继移动时间与整体排除方案，
// 选出在验证集上综合误差最小的指纹配置。只在完成并由页面确认后写入 range-policy。
const pc = require('./position-converge.js')
const change = require('./relay-change.js')

const DAY = 86400000
const MAX_TARGETS = 36
const MAX_SPLIT_TARGETS = 120
const MAX_ROUNDS = 6
const MIN_TRAIN = 12
const WINDOW_OPTIONS = [
  { label: '6 小时', ms: 6 * 3600000 },
  { label: '1 天', ms: DAY },
  { label: '2 天', ms: 2 * DAY },
  { label: '7 天', ms: 7 * DAY }
]
const TARGET_TAGS = { P: 1, R: 1, T: 1, U: 1 }
const MODE_LABEL = { detected: '检测到移动', motion: '波动后固定', unstable: '信号不稳定', disable: '整体排除' }
const pause = () => new Promise(resolve => setTimeout(resolve, 0))

function usable(e) {
  return Object.keys((e && e.rx) || {}).some(k => e.rx[k] && e.rx[k].r != null)
}
function isTarget(e) {
  return !!e && e.type === '5' && e.lat != null && e.lng != null &&
    !e.ambiguous && !e.reused && (e.stars == null || e.stars >= 6) &&
    TARGET_TAGS[e.tag] && usable(e)
}
function sampleEven(list, max) {
  if (list.length <= max) return list.slice()
  const out = []
  for (let i = 0; i < max; i++) out.push(list[Math.round(i * (list.length - 1) / (max - 1))])
  return out
}
function extractTargets(rows, previous, from, until, relaySet, cap) {
  const periodRows = rows.filter(row => {
    const ts = Number(row && row._ts)
    return ts >= from && ts <= until
  })
  const events = pc.groupRows(periodRows, { start: from, until, relaySet: relaySet || {} })
  const seen = Object.create(null)
  const out = []
  const add = e => {
    if (!isTarget(e)) return
    const key = e.id + '|' + e.ts
    if (seen[key]) return
    seen[key] = 1
    out.push({ id: e.id, type: '5', ts: e.ts, lat: e.lat, lng: e.lng, tag: e.tag,
      stars: e.stars, rx: e.rx, missing: e.missing || [], ambiguous: false, reused: false })
  }
  for (const e of events) add(e)
  for (const p of previous || []) {
    if (p && p.ts >= from && p.ts <= until) add(p)
  }
  out.sort((a, b) => a.ts - b.ts)
  return sampleEven(out, cap || MAX_TARGETS)
}
function buildModel(rows, previous, options, trainEnd, cuts) {
  const start = options.start || 0
  const prev = (previous || []).filter(p => p && p.ts < trainEnd && (!start || p.ts >= start))
  return pc.train({ rows }, options.days || 0, {
    start, cuts, dismissed: options.dismissed || {}, relaySet: options.relaySet || {},
    previous: prev, until: trainEnd
  })
}
function better(a, b) {
  if (!a || !b || !a.total || !b.total) return false
  if (a.matched < b.matched - 1) return false
  if (a.near150 < b.near150) return false
  const need = Math.max(1, b.cost * 0.01)
  if (a.cost > b.cost - need) return false
  if (a.near50 < b.near50 && a.cost > b.cost - 5) return false
  return true
}
function modeLabel(mode) {
  return MODE_LABEL[mode] || mode
}
function scoreBrief(s) {
  return { total: s.total, matched: s.matched, near50: s.near50, near150: s.near150, hits: s.hits,
    avg: s.avg, q50: s.q50, q90: s.q90, cost: s.cost, zones: s.zones, points: s.points }
}
function motionSummary(motion) {
  const out = {}
  for (const k of Object.keys(motion || {})) {
    out[k] = Number.isFinite(motion[k]) ? motion[k] : null
  }
  return out
}
function buildCandidates(full, manualCuts, disableTs, baseSamples) {
  const seenRelay = new Set()
  for (const p of baseSamples || []) for (const k of Object.keys(p.rx || {})) seenRelay.add(k)
  const changes = Object.create(null)
  for (const c of (full && full.changes) || []) if (c && c.name) changes[c.name] = c.ts
  const motion = (full && full.motion) || {}
  const out = []
  const relayNames = (full && full.relayList) || []
  for (const name of relayNames) {
    if (!seenRelay.has(name)) continue
    const manual = manualCuts[name] || 0
    const add = (ts, mode) => {
      if (!Number.isFinite(ts) || ts <= manual) return
      if (out.some(c => c.name === name && c.ts === ts)) return
      out.push({ name, ts, mode })
    }
    if (changes[name] != null) add(changes[name], 'detected')
    if (motion[name] === Infinity) add(disableTs, 'unstable')
    else if (Number.isFinite(motion[name])) add(motion[name], 'motion')
    add(disableTs, 'disable')
  }
  return out
}

async function converge(options, onProgress, cancelled) {
  const report = info => {
    if (typeof onProgress !== 'function') return
    try { onProgress(info) } catch (_) {}
  }
  const checkCancel = () => {
    if (cancelled && cancelled()) {
      const err = new Error('已停止自动验证')
      err.cancelled = true
      throw err
    }
  }
  const rows = (options && options.rows) || []
  const previous = (options && options.previous) || []
  const start = (options && options.start) || 0
  const days = (options && options.days) || 0
  const relaySet = (options && options.relaySet) || {}
  const dismissed = (options && options.dismissed) || {}
  const manualCuts = change.mergeCuts((options && options.cuts) || {})
  const maxRowTs = rows.reduce((m, r) => Math.max(m, Number(r && r._ts) || 0), 0)
  const maxPrevTs = previous.reduce((m, p) => Math.max(m, Number(p && p.ts) || 0), 0)
  const latest = Math.max(maxRowTs, maxPrevTs)
  if (!latest) throw new Error('没有可用数据，请先同步蓝牙或下载最近 1/2/7 天日志')
  const end = Math.min((options && options.end) || latest, latest)
  if (end <= start) throw new Error('所选验证截止时间必须晚于部署起点')
  const requestedWindow = (options && options.windowMs) || DAY
  let requestedStart = Math.max(start, end - requestedWindow)
  if (!(end > requestedStart)) throw new Error('所选验证时间范围过短')

  report({ phase: 'prepare', text: '正在挑选验证样本…' })
  let split = 'holdout'
  let trainEnd = requestedStart
  let targets = extractTargets(rows, previous, requestedStart, end, relaySet, MAX_TARGETS)
  let base = buildModel(rows, previous, { ...options, days }, trainEnd, manualCuts)
  let baseScore = pc.validate(base, targets, { at: end, dismissed, adapt: false })
  if (targets.length < 4 || base.samples.length < MIN_TRAIN || baseScore.zones < 2) {
    checkCancel()
    report({ phase: 'prepare', text: '历史训练数据不足，自动改为时段内前后切分验证…' })
    const all = extractTargets(rows, previous, requestedStart, end, relaySet, MAX_SPLIT_TARGETS)
    if (all.length < 8) throw new Error('所选时段有效定位样本不足（至少需要 8 条 6 星类型 5 上报）')
    const holdout = Math.max(6, Math.floor(all.length * 0.3))
    const splitIdx = Math.max(1, all.length - holdout)
    trainEnd = all[splitIdx].ts
    if (!(end > trainEnd)) throw new Error('所选时段太短，无法切分训练与验证数据')
    split = 'rolling'
    targets = sampleEven(all.slice(splitIdx), MAX_TARGETS)
    base = buildModel(rows, previous, { ...options, days }, trainEnd, manualCuts)
    baseScore = pc.validate(base, targets, { at: end, dismissed, adapt: false })
    if (base.samples.length < 8 || baseScore.zones < 2 || !targets.length) {
      throw new Error('所选时段有效指纹不足，请扩大验证时间范围或先下载更长的历史日志')
    }
  }
  const valStart = split === 'rolling' ? trainEnd : requestedStart
  const effectiveWindow = end - valStart

  checkCancel()
  report({ phase: 'detect', text: '正在分析中继移动与信号漂移…' })
  const full = buildModel(rows, previous, { ...options, days }, end, manualCuts)
  const disableTs = end + 1000
  const candidates = buildCandidates(full, manualCuts, disableTs, base.samples)
  const maxSteps = 2 + MAX_ROUNDS * Math.max(1, candidates.length)
  let step = 1
  const tick = (phase, text) => {
    step++
    report({ phase, step: Math.min(step, maxSteps), total: maxSteps, text })
  }

  let bestScore = baseScore
  let bestModel = base
  let currentCuts = Object.assign(Object.create(null), manualCuts)
  let acceptedCuts = Object.create(null)
  const accepted = []
  let rounds = 0

  const modelWith = cuts => {
    const samples = change.filter(base.samples, cuts, end)
    return Object.assign({}, base, { cuts, samples })
  }

  for (let round = 0; round < MAX_ROUNDS; round++) {
    let pick = null
    for (const cand of candidates) {
      checkCancel()
      const active = currentCuts[cand.name] || 0
      if (cand.ts <= active) continue
      const cuts = Object.assign(Object.create(null), currentCuts, { [cand.name]: cand.ts })
      const score = pc.validate(modelWith(cuts), targets, { at: end, dismissed, adapt: false })
      tick('round', '第 ' + (round + 1) + ' 轮验证 ' + cand.name + ' · ' + modeLabel(cand.mode) +
        '（已验证 ' + step + ' 项）')
      if (better(score, bestScore) && (!pick || score.cost < pick.score.cost ||
          (score.cost === pick.score.cost && score.near50 > pick.score.near50))) {
        pick = { cand, cuts, score }
      }
      await pause()
    }
    if (!pick) break
    const before = scoreBrief(bestScore)
    const record = { name: pick.cand.name, ts: pick.cand.ts, mode: pick.cand.mode,
      before, after: scoreBrief(pick.score) }
    const old = accepted.findIndex(a => a.name === record.name)
    if (old >= 0) accepted.splice(old, 1)
    accepted.push(record)
    acceptedCuts[pick.cand.name] = Math.max(acceptedCuts[pick.cand.name] || 0, pick.cand.ts)
    currentCuts = change.mergeCuts(manualCuts, acceptedCuts)
    bestModel = modelWith(currentCuts)
    bestScore = pick.score
    rounds++
  }
  checkCancel()
  const policy = {
    updatedAt: Date.now(),
    window: {
      start: valStart, end, windowMs: effectiveWindow, requestedWindowMs: requestedWindow,
      split, trainEnd, targets: targets.length, trainSamples: bestModel.samples.length, days,
      rounds
    },
    baseline: scoreBrief(baseScore),
    final: scoreBrief(bestScore),
    cuts: acceptedCuts,
    accepted,
    changes: ((full && full.changes) || []).map(c => ({ name: c.name, ts: c.ts })),
    motion: motionSummary(full && full.motion),
    relayList: (full && full.relayList) || []
  }
  report({ phase: 'done', step: maxSteps, total: maxSteps,
    text: '自动收敛完成 · 保留 ' + accepted.length + ' 项中继调整' })
  return policy
}

// 查看指定时期的数据概况：只统计该时段内的记录，不改变部署库。
function analyzePeriod(options) {
  const start = options.start || 0
  const end = options.end || 0
  const from = options.from || start
  if (!end || from >= end) throw new Error('所选时期无效')
  const rows = (options.rows || []).filter(r => {
    const ts = Number(r && r._ts)
    return ts >= from && ts <= end
  })
  const previous = (options.previous || []).filter(p => p && p.ts >= from && p.ts <= end)
  const cuts = options.cuts || {}
  const model = pc.train({ rows }, options.days || 0, {
    start: from, cuts, dismissed: options.dismissed || {}, relaySet: options.relaySet || {},
    previous, until: end
  })
  let zones = 0, accepted = 0
  pc.visitSites(model, end, (z) => { if (z) { zones++; accepted += z.n || 0 } })
  return {
    from, end, stats: model.stats, samples: model.samples.length, zones, accepted,
    relayList: model.relayList, changes: model.changes || [],
    motion: motionSummary(model.motion), cuts: model.cuts || {}
  }
}

module.exports = { WINDOW_OPTIONS, MODE_LABEL, converge, analyzePeriod, modeLabel }
