// 统一记录列表的显示转换与配色：一处修改，设备记录 / 云端记录 / 转发记录 / 蓝牙列表全部同步生效。
const timeWindowCodec = require('./time-window-codec.js')

const CONVERTED_KEY = 'setting_show_converted'

// 读取全局「显示转换」开关（默认开启）
function showConverted() {
  try {
    const conv = wx.getStorageSync(CONVERTED_KEY)
    if (conv === '' || conv === undefined || conv === null) return true
    return conv === true || conv === 'true' || conv === 1 || conv === '1'
  } catch (e) {
    return true
  }
}

// 秒级时间戳（兼容 13 位毫秒 / 带小数秒）→ "YYYY-MM-DD HH:mm:ss"（UTC）；无法转换返回空串
function formatTsToDateTime(raw) {
  if (raw === undefined || raw === null || raw === '') return ''
  const s = String(raw).trim()
  let ms = NaN
  if (/^\d{10}$/.test(s)) ms = parseInt(s, 10) * 1000
  else if (/^\d{13}$/.test(s)) ms = parseInt(s, 10)
  else if (/^\d{10}\.\d+$/.test(s)) ms = Math.round(parseFloat(s) * 1000)
  if (isNaN(ms)) return ''
  const d = new Date(ms)
  if (isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) +
    ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds())
}

// TYPE=6 配置记录：第3段 "周期,开机时间代号,GPS工作时间代号[,主周期]" → 明文时间窗
function formatConfigLorastr(lorastr) {
  if (!lorastr || lorastr === '-') return lorastr
  const parts = String(lorastr).split('|')
  if (parts.length < 3 || !parts[2]) return lorastr
  const segs = parts[2].split(',')
  if (segs.length < 3) return lorastr
  const workTime = timeWindowCodec.formatTimeRange(segs[1])
  const gpsTime = timeWindowCodec.formatTimeRange(segs[2])
  const workDisplay = workTime === '-' ? segs[1] : workTime
  const gpsDisplay = gpsTime === '-' ? segs[2] : gpsTime
  let mainPeriodPart = ''
  if (segs.length >= 4 && /^\d{1,2}$/.test(segs[3])) mainPeriodPart = ',' + segs[3]
  parts[2] = segs[0] + ',' + workDisplay + ' ' + gpsDisplay + mainPeriodPart
  return parts.join('|')
}

// 对时(2)把第3段时间戳转成可读时间；配置(6)把代号转成明文时间窗；其余原样返回。
// showConv 省略时读全局开关，传 true/false 时以参数为准。
function buildDisplayLorastr(lorastr, msgType, showConv) {
  if (!lorastr || lorastr === '-') return lorastr
  const enabled = showConv === undefined ? showConverted() : !!showConv
  if (!enabled) return lorastr
  const type = String(msgType)
  if (type === '2') {
    const parts = String(lorastr).split('|')
    if (parts.length < 3 || !parts[2]) return lorastr
    const fmt = formatTsToDateTime(parts[2])
    if (!fmt) return lorastr
    parts[2] = fmt
    return parts.join('|')
  }
  if (type === '6') return formatConfigLorastr(lorastr)
  return lorastr
}

// 按设备名生成稳定的浅色背景色：同一设备始终同色，不同设备不同色
function devicePastel(deviceName) {
  if (!deviceName || deviceName === '-') return 'hsl(0, 0%, 95%)'
  let h = 0
  for (let i = 0; i < deviceName.length; i++) h = (h * 31 + deviceName.charCodeAt(i)) % 360
  const s = 35 + (h % 15)
  const l = 86 + (h % 10)
  return `hsl(${h}, ${s}%, ${l}%)`
}

// 按设备名生成稳定鲜艳文字色：同一设备始终同色，不同设备分配鲜艳颜色
function deviceColor(deviceName) {
  if (!deviceName || deviceName === '-') return '#999'
  const vividColors = ['#E53935', '#1E88E5', '#43A047', '#FB8C00', '#8E24AA', '#00ACC1',
    '#F4511E', '#D81B60', '#5E35B1', '#039BE5', '#2E7D32', '#C0CA33']
  let idx = 0
  for (let i = 0; i < deviceName.length; i++) idx = (idx * 31 + deviceName.charCodeAt(i)) % vividColors.length
  return vividColors[idx]
}

module.exports = {
  CONVERTED_KEY, showConverted, buildDisplayLorastr, formatConfigLorastr,
  formatTsToDateTime, devicePastel, deviceColor
}
