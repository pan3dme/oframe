// 仅在范围页有使用时同步。按账号限频，不创建后台定时器。
// 优先保存本地，云端的读取、合并、上传均不阻碍离线定位。
const store = require('./range-store.js')
const { mergeSamples } = require('./position-converge.js')
const change = require('./relay-change.js')
const farm = require('./farm-scope.js')
const DAY = 86400000
const RETRY = 3600000
const inflight = new Map()

function current() {
  const app = getApp()
  return app && typeof app.isLoggedIn === 'function' && app.isLoggedIn() ? store.owner() : ''
}
function metaKey(id) { return 'rangeCloud_v2_' + id }
function state(id) { return wx.getStorageSync(metaKey(id)) || {} }
function guard(id, start) {
  if (!id || id !== current() || store.startTime() !== start) throw new Error('账号或部署已变化，请重新打开页面')
}
function writeState(id, patch) {
  if (id === current()) wx.setStorageSync(metaKey(id), Object.assign({}, state(id), patch))
}
function summary(id) {
  const m = state(id)
  const start = store.startTime()
  const pending = !!start && (m.start !== start || m.revision !== store.revision() || !!m.pending)
  return { last: m.start === start ? m.last || 0 : 0, pending, message: m.error || '' }
}
// 只读最近确认的版本。仅见过备份记录不能证明本地新增已同步。
function status() {
  const id = current()
  if (!id) return { label: '未登录', warn: true }
  const m = state(id), start = store.startTime()
  const seen = m.seen && m.seen.start === start ? m.seen : null
  const last = seen && seen.time || 0
  const count = seen ? seen.count : 0
  let label = '待检查', warn = true
  if (m.conflictHead && m.conflictStart === start) label = '部署冲突'
  else if (!start) label = '测试中，未上传'
  else if (m.error && m.failedStart === start) label = '同步失败'
  else if (m.repair) label = '待恢复'
  else if (m.pending || (m.start === start && m.revision !== store.revision())) label = last ? '有更新待备份' : '待备份'
  else if (last && !count) label = '仅已存中继变更'
  else if (last && m.start === start && m.revision === store.revision()) {
    label = '已备份'
    warn = false
  } else if (m.start === start && m.checked) label = '尚无备份'
  return { label, last, count, warn, next: last && last + DAY, message: m.failedStart === start ? m.error : '' }
}

// 手动核验只下载当前农场最近一个版本并验证正文，不合并、不回写、不占备份间隔。
async function verify() {
  const id = current(), start = store.startTime()
  guard(id, start)
  const remote = require('./range-oss.js')
  const index = await remote.inspect(id)
  guard(id, start)
  if (index.damaged) throw new Error('云端有损坏的备份，请查看历史版本')
  const latest = index.records.find(r => r.start === start)
  if (!latest) return { other: !!index.records.length, count: 0, time: 0 }
  const incoming = await remote.fetchSnapshot(id, latest)
  guard(id, start)
  const points = store.read(start)
  const cuts = store.cutoffs(start)
  const matches = compareContent(points, incoming.points) && JSON.stringify(cuts) === JSON.stringify(incoming.cuts)
  return { count: incoming.points.length, time: latest.time, matches, checked: Date.now() }
}

function same(a, b) {
  return !!(a && b && a.hash === b.hash && a.time === b.time && a.start === b.start)
}
function saveResult(id, start, latest, pending, message, changed) {
  guard(id, start)
  const last = latest && latest.start === start ? latest.time : 0
  writeState(id, { start, checked: Date.now(), last, pending, revision: store.revision(), error: '',
    retryAt: 0, repair: false, conflictHead: null, seen: latest || null, lastUpload: latest ? latest.time : 0,
    allowHead: null })
  return { message, last, changed: !!changed, pending }
}
function compareContent(points, cloud) {
  return points.length === cloud.length && JSON.stringify(points) === JSON.stringify(cloud)
}

// 每台中继取已确认的最晚界线。回滚旧快照也不允许恢复被排除的信号。
function combine(start, local, incoming) {
  const cuts = change.mergeCuts(store.cutoffs(start), incoming.cuts)
  const all = local.concat(incoming.points)
  const at = all.reduce((ts, p) => Math.max(ts, p.ts), start)
  const points = mergeSamples(change.filter(incoming.points, cuts, at), change.filter(local, cuts, at), start)
  if (!points.length && !Object.keys(cuts).length) throw new Error('合并结果为空，保留原版本')
  return { cuts, points }
}

async function run(id, start, manual) {
  const remote = require('./range-oss.js')
  const meta = state(id)
  const index = await remote.inspect(id)
  guard(id, start)
  const head = index.records[0]
  if (index.damaged) throw new Error('云端有异常版本，已暂停上传，请查看历史备份')
  if (!head && meta.seen) throw new Error('未找到原有云端版本，已暂停上传')
  let local = store.read(start)
  let changed = false
  // 首次升级且本农场尚无新目录时，从当前用户名 + wechatid 的旧快照接续。
  if (!head && !meta.legacyChecked) {
    const legacy = farm.context().legacy
    const prior = await remote.inspect(legacy)
    guard(id, start)
    const record = prior.records[0]
    if (record && (!start || start === record.start)) {
      const incoming = await remote.fetchSnapshot(legacy, record)
      guard(id, start)
      const merged = combine(record.start, store.read(record.start), incoming)
      store.commit(record.start, merged.points, merged.cuts)
      start = record.start
      local = merged.points
      changed = true
    }
    writeState(id, { legacyChecked: true })
  }
  // 新手机或本地已清理：先校验最新快照，成功落盘后再更新部署起点。
  if (!start) {
    if (!head) return saveResult(id, start, null, false, '共址测试不上传', false)
    const incoming = await remote.fetchSnapshot(id, head)
    guard(id, start)
    const { points, cuts } = combine(head.start, [], incoming)
    store.commit(head.start, points, cuts)
    return saveResult(id, head.start, head, false, '已从云端恢复 ' + points.length + ' 条指纹', true)
  }
  // 不同部署不能自动混合。仅在本机明确设置了新起点且云端仍是之前看到的版本时允许向前切换。
  if (head && head.start !== start &&
      !(meta.nextStart === start && (same(meta.allowHead, head) || (start > head.start && same(meta.seen, head))))) {
    const message = '部署起点不同，已暂停自动合并。可恢复云端或确认本机部署。'
    writeState(id, { conflictHead: head, conflictAt: Date.now(), conflictStart: start })
    return { conflict: true, message, head }
  }
  if (head && head.start === start) {
    // 即使本地版本号还在，清理工具也可能删掉数据文件。内容不同必须先合并。
    const unchanged = local.length && !manual && !meta.repair && same(meta.seen, head) &&
      meta.start === start && remote.pack(id, start, local, Date.now(), store.cutoffs(start)).meta.hash === head.hash
    if (unchanged) return saveResult(id, start, head, false, '指纹已备份，无新增', false)
    const cloud = await remote.fetchSnapshot(id, head)
    guard(id, start)
    local = store.read(start)
    const { points, cuts } = combine(start, local, cloud)
    if (!compareContent(points, local) || JSON.stringify(cuts) !== JSON.stringify(store.cutoffs(start))) {
      store.commit(start, points, cuts)
      local = points
      changed = true
    }
    if (compareContent(local, cloud.points) && JSON.stringify(cuts) === JSON.stringify(cloud.cuts)) {
      return saveResult(id, start, head, false, changed ? '已恢复并合并云端指纹' : '指纹已备份，无新增', changed)
    }
  }
  if (!local.length && !Object.keys(store.cutoffs(start)).length) return saveResult(id, start, head, false, '暂无有效指纹，未上传', false)
  const now = Date.now()
  const snap = remote.pack(id, start, local, now, store.cutoffs(start))
  if (head && head.start === start && head.hash === snap.meta.hash) {
    return saveResult(id, start, head, false, '指纹已备份，无新增', changed)
  }
  if (head && !manual && now - head.time < DAY) {
    return saveResult(id, start, head, true, '新增指纹已存本机，满 24 小时后再备份', changed)
  }
  if (head && head.time >= now) throw new Error('请核对本机时间，云端记录较新')
  // 再次检查目标版本，避免另一台手机上传后仍按过期索引覆盖。
  const version = store.revision()
  const next = await remote.inspect(id)
  guard(id, start)
  if (next.damaged || version !== store.revision() ||
      (next.records.length || head) && !same(head, next.records[0])) throw new Error('数据已更新，稍后重新合并')
  const slot = next.free >= 0 ? next.free : next.records[next.records.length - 1].slot
  await remote.upload(id, slot, snap)
  guard(id, start)
  const pending = version !== store.revision()
  return saveResult(id, start, Object.assign({ slot }, snap.meta), pending,
    pending ? '已上传，另有新增指纹待备份' : '已备份 ' + local.length + ' 条指纹', changed)
}

function sync(manual = false) {
  const id = current()
  if (!id) return Promise.resolve({ message: '登录后可同步指纹' })
  if (inflight.has(id)) return inflight.get(id).then(r => typeof r === 'number' ?
    { message: '已恢复云端指纹', changed: true } : r)
  const start = store.startTime()
  const m = state(id)
  const status = summary(id)
  const now = Date.now()
  const changedStart = m.start !== start
  if (!manual) {
    if (m.retryAt > now && m.failedStart === start && m.diagnosticVersion === 2) return Promise.resolve({ ...status, error: true })
    if (m.conflictHead && m.conflictStart === start && now - m.conflictAt < DAY) {
      return Promise.resolve({ conflict: true, head: m.conflictHead, message: '部署不同，请选择恢复云端或采用本机部署' })
    }
    const repair = start && m.last && (m.repair || !store.hasPrimary())
    if (!repair && m.lastUpload && now - m.lastUpload < DAY && start && !changedStart) {
      status.message = status.pending ? '有新增，满 24 小时后再备份' :
        status.last ? '指纹已备份' : '暂无有效指纹，未上传'
      return Promise.resolve(status)
    }
    if (!repair && !changedStart && !status.pending && now - m.checked < DAY) {
      status.message = status.last ? '指纹已备份' : start ? '等待有效指纹' : '共址测试不上传'
      return Promise.resolve(status)
    }
  }
  const rev = store.revision()
  const task = run(id, start, manual).catch(err => {
    const message = (err.message || '同步未完成') + '，本地数据保留'
    if (current() === id && store.startTime() === start) {
      writeState(id, { retryAt: Date.now() + RETRY, failedStart: start, diagnosticVersion: 2, error: message })
    }
    return { message, error: true, changed: current() === id && rev !== store.revision(), last: status.last }
  }).finally(() => inflight.delete(id))
  inflight.set(id, task)
  return task
}
function markDeployment(start, head) {
  const id = current()
  guard(id, start)
  const patch = { nextStart: start, retryAt: 0, checked: 0, pending: true,
    conflictHead: null, allowHead: head || null }
  writeState(id, patch)
}
async function history() {
  const id = current(), start = store.startTime()
  guard(id, start)
  const result = await require('./range-oss.js').inspect(id)
  guard(id, start)
  return result.records
}
async function restore(record) {
  const id = current(), start = store.startTime()
  guard(id, start)
  if (inflight.has(id)) throw new Error('同步中，请稍后再试')
  const job = (async () => {
    const remote = require('./range-oss.js')
    const incoming = await remote.fetchSnapshot(id, record)
    // 清理本地后直接选择老版本时也检查同一部署的最新移动记录。
    const latest = (await remote.inspect(id)).records.find(r => r.start === record.start)
    if (latest && latest.moved && !same(latest, record)) {
      const newer = await remote.fetchSnapshot(id, latest)
      incoming.cuts = change.mergeCuts(incoming.cuts, newer.cuts)
    }
    guard(id, start)
    const { points: merged, cuts } = combine(record.start, store.read(record.start), incoming)
    store.commit(record.start, merged, cuts)
    writeState(id, { start: record.start, seen: null, retryAt: 0, last: 0, error: '',
      nextStart: 0, conflictHead: null, allowHead: null, checked: 0, revision: store.revision(), pending: true })
    return merged.length
  })().finally(() => inflight.delete(id))
  inflight.set(id, job)
  return job
}

function markMissing(start) {
  const id = current()
  if (id && start && state(id).start === start && state(id).last) writeState(id, { repair: true })
}

async function probe() {
  const id = current(), start = store.startTime()
  guard(id, start)
  const via = await require('./range-oss.js').probe(id)
  guard(id, start)
  return via
}
module.exports = { probe, status, verify, sync, history, restore, markDeployment, markMissing, current }
