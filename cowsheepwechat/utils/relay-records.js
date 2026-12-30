// 一条记录有两个身份：报文所属设备和收到它的中继。不要用当前蓝牙连接名补填历史来源。
function belongs(wid, id) {
  const name = String(wid || '').trim()
  const prefix = /^v\d+$/i.test(name) ? name + '-' : name
  return !!prefix && typeof id === 'string' && id.length > prefix.length && id.indexOf(prefix) === 0
}

function isRelay(item) {
  const pk = String((item && item.ProductKey) || '').trim()
  return pk !== '' && pk !== '-'
}

function matchesType(type, tag) {
  return !type || String(type) === String(tag) || (Number(type) === 1 && String(tag) === '5')
}

function coordinates(raw, via) {
  const parts = String(raw || '').split(/[|｜]/)
  if (parts[0] !== '1' && parts[0] !== '5') return null
  const p = (parts[2] || '').split(/[,，]/).map(s => s.trim())
  // 设备发来的纯整数可能是偏移量，只有手动选点才接受整数经纬度。
  const pattern = via === 'wechat' ? /^[+-]?\d+(?:\.\d+)?$/ : /^[+-]?\d+\.\d+$/
  if (p.length !== 2 || !p.every(s => pattern.test(s))) return null
  const lat = Number(p[0]), lng = Number(p[1])
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (!lat && !lng)) return null
  return { lat, lng }
}

function normalize(row, filter, names) {
  if (!row || row.auto_id == null || row.auto_id === '') return null
  const id = row.deviceId
  const raw = String(row.lorastr || '').trim()
  const fields = raw.split(/[|｜]/)
  const tag = fields[0]
  if (!belongs(filter.wid, id) || row.upDateDevice !== filter.relay ||
      (fields[1] && fields[1] !== id) || !matchesType(filter.type, tag) ||
      (!filter.includeSelf && id === filter.relay) || (filter.sourceId && filter.sourceId !== id)) return null
  const labels = { 1: '定位', 2: '对时', 3: '转发', 5: '跟踪', 6: '配置', 8: '状态' }
  const time = String(row.time || '').trim()
  const loc = coordinates(raw)
  const self = id === filter.relay
  const rssi = row.rssi == null ? '' : String(row.rssi)
  const snr = row.snr == null ? '' : String(row.snr)
  return {
    key: id + ':' + row.auto_id, id, alias: names[id] || '', raw, time, self,
    upDateDevice: filter.relay,
    tag, label: labels[tag] || ('类型 ' + tag),
    location: loc, noFix: !loc && (tag === '1' || tag === '5'),
    // RELAY 重组后附带的是中继间信号，不能解释成定位器到中继的信号。
    signalLabel: row.forwarded ? '中继间' : self ? '本机' : '',
    rssi: rssi, snr: snr
  }
}

function cached(ble, ctx, filter, names) {
  const out = []
  const seen = new Set()
  const list = ble.getLoraRxList() || []
  list.forEach((item, index) => {
    if (!item || (item.owner && item.owner !== ctx.key)) return
    const text = String(item.text || '')
    const prefix = ble.loraBizPrefix(text)
    if (!prefix) return
    const body = text.slice(text.indexOf(prefix) + prefix.length).trim()
    const via = /\sdev=([^\s|]+)/i.exec(body)
    if (!via || via[1] !== filter.relay) return
    if (!item.owner && !/^v\d+-?$/i.test(ctx.wid)) return
    const raw = body.replace(/\s+\w+=[^\s]+/g, '').trim()
    const rssi = /\srssi=([+-]?\d+(?:\.\d+)?)(?=\s|$)/i.exec(body)
    const snr = /\ssnr=([+-]?\d+(?:\.\d+)?)(?=\s|$)/i.exec(body)
    const ts = ble.getLoraRxEffectiveTs(item)
    const record = normalize({
      deviceId: raw.split(/[|｜]/)[1], upDateDevice: via[1],
      auto_id: 'b' + index, time: ble.getLoraRxEffectiveRawTime(item),
      lorastr: raw, forwarded: prefix === '[RELAY]',
      rssi: rssi ? rssi[1] : '', snr: snr ? snr[1] : ''
    }, filter, names)
    if (!record) return
    const key = JSON.stringify([prefix, raw, ts || index, record.rssi, record.snr])
    if (seen.has(key)) return
    seen.add(key)
    record.ts = ts || 0
    out.push(record)
  })
  return out.sort((a, b) => b.ts - a.ts)
}

function validList(res) {
  if (!res || (res.statusCode != null && res.statusCode !== 200)) return false
  const d = res.data
  return Array.isArray(d) || !!(d && !d.errorMessage && (d.status == null || d.status === 'success') && Array.isArray(d.data))
}

function writeOK(res, successTitle) {
  let d = res && res.data
  if (typeof d === 'string') { try { d = JSON.parse(d) } catch (_) { d = null } }
  const ok = res && (res.statusCode == null || res.statusCode === 200) && d && d.status === 'success'
  const warning = ok && /未更新|失败/.test(d.msg || '')
  wx.showToast({ title: ok && !warning ? successTitle : (d && d.msg || '保存未成功，请重试'),
    icon: ok && !warning ? 'success' : 'none', duration: 2000 })
  return !!ok
}

module.exports = { belongs, isRelay, matchesType, coordinates, normalize, cached, validList, writeOK }
