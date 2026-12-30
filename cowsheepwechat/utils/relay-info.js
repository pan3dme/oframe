// Shared by relay DTU, Bluetooth and the device information card.
const timeWindow = require('./time-window-codec.js')
const items = [
  ['all', '全部信息', '按序返回 13 项'],
  ['info', '设备概况', '版本、频率、功率'],
  ['iccid', 'SIM 卡号', 'ICCID'],
  ['imsi', '用户识别码', 'IMSI'],
  ['state', '运行状态', '主控、射频、对时、运行时长'],
  ['rssi', '最近上行', 'RSSI、信噪比、收包间隔'],
  ['cfg', '工作配置', '上报周期、开机和接收时段'],
  ['cent', '农场中心', '经纬度'],
  ['txrx', 'LoRa 收发', '上行包、发送完成'],
  ['err', 'LoRa 异常', '校验异常、发射超时'],
  ['cache', '缓存与待发', '记录数、上限、单机指令'],
  ['batch', '批量任务', '指令和剩余时间'],
  ['dtu', 'DTU 状态', 'CSQ、排队和丢弃'],
  ['filt', '上报过滤', '仅上报设备名前缀匹配的帧（屏蔽其它前缀，中继自身始终上报）']
]
const options = items.map(([key, label, hint], i) => ({ key, label, hint, value: String(i) }))
const byKey = Object.create(null)
options.forEach(item => { byKey[item.key] = item })

function duration(s) {
  if (!/^\d+$/.test(s)) return '未知'
  const n = Number(s)
  if (n < 60) return n + ' 秒'
  if (n < 3600) return Math.floor(n / 60) + ' 分 ' + n % 60 + ' 秒'
  return Math.floor(n / 3600) + ' 小时 ' + Math.floor(n % 3600 / 60) + ' 分'
}

function parseFrame(text) {
  const f = String(text || '').trim().split(/[|｜]/).map(v => v.trim())
  const key = (f[2] || '').toLowerCase()
  if (f[0] !== '8' || !f[1] || !byKey[key] || key === 'all' || f.length < 4) return null
  const val = f[3]
  const a = val.split(',')
  const numeric = (values, count) => values.length === count && values.every(n => /^\d+$/.test(n))
  let detail = ''
  let version = ''
  let freq = ''
  let power = ''
  switch (key) {
    case 'info':
      version = f.find(t => /^V\d+(\.\d+)+([-_]\w+)?$/i.test(t)) || ''
      freq = (f.find(t => /^\d+hz$/i.test(t)) || '').replace(/hz$/i, ' MHz')
      power = (f.find(t => /^-?\d+(\.\d+)?dbm$/i.test(t)) || '').replace(/dbm$/i, ' dBm')
      detail = [version, freq, power].filter(Boolean).join(' · ')
      break
    case 'iccid':
    case 'imsi':
      detail = val ? '•••• ' + val.slice(-4) : '中继尚未取得'
      break
    case 'state':
      if (val && /^[01]$/.test(f[4]) && /^[01]$/.test(f[5]) && /^\d+$/.test(f[6])) {
        detail = [val, f[4] === '1' ? 'LoRa 已开' : 'LoRa 已关', f[5] === '1' ? '已对时' : '未对时', '运行 ' + duration(f[6])].join(' · ')
      }
      break
    case 'rssi':
      if (/^norx$/i.test(val)) detail = '开机后尚未收到有效上行'
      else if (/^-?\d+,-?\d+$/.test(val) && /^\d+$/.test(f[4])) {
        detail = a[0] + ' dBm · SNR ' + a[1] + ' dB · 距收包 ' + duration(f[4])
      }
      break
    case 'cfg':
      if (a.length >= 3 && /^\d+$/.test(a[0])) {
        detail = '周期 ' + a[0] + ' 分钟 · 开机 ' + timeWindow.formatTimeRange(a[1]) + ' · 接收 ' + timeWindow.formatTimeRange(a[2])
      }
      break
    case 'cent':
      if (/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(val)) detail = val === '0,0' ? '未设置' : val
      break
    case 'txrx':
      if (numeric(a, 2)) detail = '有效上行 ' + a[0] + ' · 发送完成 ' + a[1]
      break
    case 'err':
      if (numeric(a, 2)) detail = '校验异常 ' + a[0] + ' · 发射超时 ' + a[1]
      break
    case 'cache':
      if (numeric(a, 3)) detail = '已存 ' + a[0] + ' / ' + a[1] + ' 条 · 单机待发 ' + a[2] + ' 条'
      break
    case 'batch':
      if (val === 'off') detail = '无批量任务'
      else if (val === 'unsupported') detail = '此固件不支持批量指令'
      else if (val && /^\d+$/.test(f[4])) {
        const action = val === 'gwin' ? '旧版 GPS 窗口' : val.replace(',', '|')
        detail = action + ' · 回执时剩余 ' + duration(f[4])
      }
      break
    case 'dtu':
      if (a.length === 3 && /^(-1|99|[0-9]|[12][0-9]|3[01])$/.test(a[0]) && numeric(a.slice(1), 2)) {
        const csq = a[0] === '-1' ? '未获取' : a[0] === '99' ? '未知' : a[0]
        detail = 'CSQ ' + csq + ' · 排队 ' + a[1] + ' · 丢弃 ' + a[2]
      }
      break
    case 'filt':
      detail = val ? '仅上报 ' + val + ' 开头设备（屏蔽其它）' : '全部上报（未开启过滤）'
      break
  }
  if (!detail) return null
  return { deviceId: f[1], key, label: byKey[key].label, detail, version, freq, power }
}

function unpack(row) {
  const data = Object.assign({}, row)
  if (Array.isArray(row.primaryKey)) row.primaryKey.forEach(x => { if (x) data[x.name] = x.value })
  if (Array.isArray(row.attributes)) row.attributes.forEach(x => { if (x) data[x.columnName] = x.columnValue })
  return data
}

// getallinfo groups and recent log rows can overlap. Keep only the newest
// valid reply per key from the selected relay, never a forwarded locator.
function collect(deviceId, responses) {
  const latest = Object.create(null)
  const raw = []
  for (const data of responses) {
    if (!data || typeof data !== 'object') continue
    const rows = Array.isArray(data) ? data : data.lorastr || data.lorainfo || data.attributes
      ? [data] : Object.keys(data).map(k => data[k])
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const r = unpack(row)
      const id = r.deviceId || r.deviceid
      if (id && id !== deviceId) continue
      const frame = parseFrame(r.lorastr || r.lorainfo)
      if (!frame || frame.deviceId !== deviceId) continue
      if (frame.key === 'info') raw.push(row)
      const when = String(r.time || r.rawTime || '')
      const stamp = /^\d{10}(\d{3})?$/.test(when) ? Number(when) * (when.length === 10 ? 1000 : 1)
        : Date.parse(when) || Date.parse(when.replace(/-/g, '/')) || 0
      const seq = Number(r.auto_id) || 0
      const old = latest[frame.key]
      if (old && (old.stamp > stamp || (old.stamp === stamp && old.seq >= seq))) continue
      latest[frame.key] = Object.assign(frame, { when, stamp, seq })
    }
  }
  const rows = ['info', 'state', 'batch', 'cache', 'rssi', 'txrx', 'err', 'dtu', 'cfg', 'cent', 'iccid', 'imsi', 'filt']
    .map(key => latest[key]).filter(Boolean)
  return { deviceId, rows, raw }
}

// The grouped endpoint can omit newer tags. Supplement it with the latest
// mixed records only on explicit refresh. Either source may be unavailable.
function load(deviceId, done) {
  const app = getApp()
  const responses = []
  let left = 2
  const info = { deviceId, wechatid: app.getWechatId() }
  function request(data) {
    wx.request({
      url: app.globalData.api_device_Url, method: 'POST', data, timeout: 9000,
      success(res) {
        if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) return
        if (res.data && !res.data.errorMessage) responses.push(res.data.data || res.data)
      },
      complete() {
        if (--left === 0) done(responses.length ? collect(deviceId, responses) : null)
      }
    })
  }
  request({ action: 'getallinfo', info })
  request({ action: 'getDeviceLogbyId', info: Object.assign({ limit: 50, type: 0, offset: 0 }, info), time: app.formatTime() })
}

module.exports = { options, parseFrame, collect, load }
