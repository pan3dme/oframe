// 按账号和部署起点隔离。第一次正式部署之前仅在内存试算，不写入农场库。
// 两个轮换文件，保留上一份有效数据。写完并且成功切换索引后，才读取新文件。
const VERSION = 2
const { owner, context, filePart } = require('./farm-scope.js')
const { mergeCuts, filter } = require('./relay-change.js')
function cutKey(start) { return 'relayCut_' + owner() + '_' + start }
function cutoffs(start) {
  return owner() && start ? mergeCuts(wx.getStorageSync(cutKey(start)) || {}) : mergeCuts()
}
function markChange(start, name, ts) {
  if (!owner() || !start || start !== startTime() || ts < start) throw new Error('部署已变化')
  const next = mergeCuts(cutoffs(start), { [name]: ts })
  wx.setStorageSync(cutKey(start), next)
  wx.setStorageSync('rangeRevision_' + owner(), revision() + 1)
}
function dismissed(start) {
  return wx.getStorageSync('relayReview_' + owner() + '_' + start) || {}
}
function dismiss(start, name, at) {
  if (!owner() || start !== startTime()) return
  wx.setStorageSync('relayReview_' + owner() + '_' + start, { ...dismissed(start), [name]: at })
}
function storageKey() { return 'rangeDeployment_' + owner() }
function startTime() {
  if (!owner()) return 0
  let value = Number(wx.getStorageSync(storageKey()))
  // 只接续当前登录名与当前 wechatid 同时匹配的上版部署，保留原文件。
  if (!value) {
    const prior = Number(wx.getStorageSync('rangeDeployment_' + context().legacy))
    if (Number.isSafeInteger(prior) && prior > 0) { setStart(prior); value = prior }
  }
  return Number.isFinite(value) && value > 0 ? value : 0
}
function setStart(start) {
  if (!owner()) throw new Error('当前账号不可用')
  wx.setStorageSync(storageKey(), start)
}
function slotKey() { return 'rangeSlot_' + owner() }
function file(slot, key = owner()) {
  return wx.env.USER_DATA_PATH + '/farm_samples_v2_' + filePart(key) + '_' + slot + '.json'
}
function hasPrimary() {
  const slot = Number(wx.getStorageSync(slotKey())) === 1 ? 1 : 0
  try { wx.getFileSystemManager().accessSync(file(slot)); return true } catch (_) { return false }
}
function read(start) {
  if (!start || !owner()) return []
  const slot = Number(wx.getStorageSync(slotKey())) === 1 ? 1 : 0
  const fs = wx.getFileSystemManager()
  const prior = context().legacy
  const legacySlot = Number(wx.getStorageSync('rangeSlot_' + prior)) === 1 ? 1 : 0
  for (const [key,n] of [[owner(),slot],[owner(),1-slot],[prior,legacySlot],[prior,1-legacySlot]]) {
    const path = file(n,key)
    try { fs.accessSync(path) } catch (err) { continue }
    try {
      const saved = JSON.parse(fs.readFileSync(path, 'utf8'))
      if (saved.version === VERSION && saved.farm === key && saved.start === start && Array.isArray(saved.points)) {
        const cuts = mergeCuts(saved.cuts, cutoffs(start))
        const valid = Object.keys(cuts).length ? filter(saved.points, cuts, Math.max(start, ...saved.points.map(p=>p.ts))) : saved.points
        if (key === prior && valid.length) commit(start, valid, cuts)
        return valid
      }
    } catch (err) {
      if (n !== slot) throw err
      try { fs.accessSync(file(1 - slot)) } catch (_) { throw err }
    }
  }
  return []
}
function save(start, points) {
  if (!start || !owner() || start !== startTime() || !points.length) return
  commit(start, points)
}

// 从云端恢复时先落盘再切换起点，旧槽保留。读取失败时不能提交空模型。
function commit(start, points, incoming) {
  if (!owner() || !start || (!points.length && !Object.keys(incoming || {}).length)) throw new Error('不能保存空指纹')
  const cuts = mergeCuts(cutoffs(start), incoming)
  const slot = Number(wx.getStorageSync(slotKey())) === 1 ? 0 : 1
  wx.getFileSystemManager().writeFileSync(file(slot), JSON.stringify({ version: VERSION, farm: owner(), start, cuts, points }), 'utf8')
  if (Object.keys(cuts).length) wx.setStorageSync(cutKey(start), cuts)
  wx.setStorageSync(slotKey(), slot)
  if (startTime() !== start) setStart(start)
  wx.setStorageSync('rangeRevision_' + owner(), revision() + 1)
}
function revision() { return Number(wx.getStorageSync('rangeRevision_' + owner())) || 0 }
module.exports = { cutoffs, markChange, dismiss, dismissed, startTime, setStart, read, save, commit, revision, hasPrimary, owner }
