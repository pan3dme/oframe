// 范围页只读蓝牙业务缓存，不连接设备，也不改写下载日志。
const ble = require('./ble-manager.js')
const farm = require('./farm-scope.js')
const { parseWallTime } = require('./analysis-cache.js')

function parse(item, ctx, from, until, relays) {
  if (!item || !ctx || (item.owner && item.owner !== ctx.key)) return null
  const text = String(item.text || '')
  const prefix = ble.loraBizPrefix(text)
  if (!prefix) return null
  const body = text.slice(text.indexOf(prefix) + prefix.length).trim()
  const lorastr = body.replace(/\s+\w+=[^\s]+/g, '').trim()
  const parts = lorastr.split('|')
  const id = parts[1], type = parts[0]
  if (!id || !/^[1258]$/.test(type) || relays[id] || !farm.accepts(ctx, id)) return null
  if (type === '8' && parts[2] !== 'srch') return null
  // 旧版全局缓存没有账号。只接续能按终端号确认归属的记录，v3 不匹配 v30。
  if (!item.owner && (!/^v\d+$/i.test(ctx.wid) || !/^v\d+-/i.test(id))) return null
  const dev = /\sdev=([^\s|]+)/i.exec(body)
  if (!dev || dev[1] === id || dev[1] === '-' || dev[1].length > 64 || dev[1] in Object.prototype) return null
  // 同一个前缀既可能是实时数据也可能是积压补传。不能用手机收到数据的时间代替 t。
  if (!/\st=(?:\d{10}(?:\.\d+)?|\d{13})(?=\s|$)/i.test(body)) return null
  const time = ble.getLoraRxEffectiveRawTime(item)
  const ts = parseWallTime(time)
  if (!ts || ts < from || ts > until) return null
  // ESP32 cache_pop_frame 移除了原始 RSSI。RELAY 重组时补的是中继间信号。
  const forwarded = prefix === '[RELAY]'
  const r = !forwarded && /\srssi=(-?\d+(?:\.\d+)?)(?=\s|$)/i.exec(body)
  const s = !forwarded && /\ssnr=([+-]?\d+(?:\.\d+)?)(?=\s|$)/i.exec(body)
  return { time, _ts: ts, deviceId: id, msgType: type, lorastr, upDateDevice: dev[1],
    rssi: r ? r[1] : '', snr: s ? s[1] : '', forwarded }
}

function snapshot(now, days, start, relays) {
  const ctx = farm.context()
  const from = Math.max(start, now - days * 86400000)
  const rows = []
  let forwarded = 0
  if (ctx) {
    for (const item of ble.getLoraRxList()) {
      const row = parse(item, ctx, from, now + 120000, relays)
      if (!row) continue
      rows.push(row)
      if (row.forwarded) forwarded++
    }
  }
  // 结果摘要只留内容校验值。即使缓存已满、条数不变，替换记录也会失效。
  if (!rows.length) return { rows, forwarded, token: '' }
  const data = JSON.stringify(rows)
  let a = 0, b = 0
  for (let i = 0; i < data.length; i++) {
    a = (Math.imul(a, 31) + data.charCodeAt(i)) | 0
    b = (Math.imul(b, 131) + data.charCodeAt(i)) | 0
  }
  return { rows, forwarded, token: [days, rows.length, a, b].join('/') }
}

module.exports = { snapshot }
