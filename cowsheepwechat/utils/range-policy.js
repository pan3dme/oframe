// 自动验证收敛后的中继排除策略，按账号和部署起点隔离。
// 简易模式只读取策略，不要求用户理解或手动确认中继是否移动。
const { owner } = require('./farm-scope.js')
const { mergeCuts } = require('./relay-change.js')

const VERSION = 1
const PREFIX = 'rangeAutoPolicy_v1_'

function key(start) {
  const id = owner()
  return id && start ? PREFIX + id + '_' + start : ''
}

function validPolicy(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.version !== VERSION) return false
  try {
    const cuts = mergeCuts(p.cuts || {})
    return Array.isArray(p.accepted) && p.window && Number.isFinite(p.window.end) &&
      !!p.final && !!p.baseline && Object.keys(cuts).length === Object.keys(p.cuts || {}).length
  } catch (_) {
    return false
  }
}

function read(start) {
  const k = key(start)
  if (!k) return null
  try {
    const p = wx.getStorageSync(k)
    return validPolicy(p) ? p : null
  } catch (_) {
    return null
  }
}

function bumpRevision() {
  const id = owner()
  if (!id) return
  const k = 'rangeRevision_' + id
  wx.setStorageSync(k, (Number(wx.getStorageSync(k)) || 0) + 1)
}

function save(start, policy) {
  const k = key(start)
  if (!k) throw new Error('当前账号或部署不可用')
  const next = Object.assign({}, policy, { version: VERSION, cuts: mergeCuts(policy.cuts || {}) })
  wx.setStorageSync(k, next)
  bumpRevision()
  return next
}

function clear(start) {
  const k = key(start)
  if (!k) return
  wx.removeStorageSync(k)
  bumpRevision()
}

// 简单模式在手动截止时间之上叠加自动收敛结果，取更晚的排除起点。
function effectiveCuts(start, manual) {
  const policy = read(start)
  return mergeCuts(manual || {}, policy ? policy.cuts : {})
}

function stamp(start) {
  const p = read(start)
  return p ? [p.updatedAt || 0, JSON.stringify(p.cuts || {})].join('|') : ''
}

module.exports = { read, save, clear, effectiveCuts, stamp, validPolicy }
