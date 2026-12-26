// 仅在打开图层后构建。标记是采样区域中心，大小不代表物理半径，不插值未采样地带。
const core = require('./position-converge.js')
const { references } = require('./range-adapt.js')
const { wgs84ToGcj02 } = require('./coord-transform.js')
const modes = ['采样热度', '范围可靠性', '定位偏差', '中继信号']
const colors = { cool:'#45bfff', green:'#15c486', amber:'#ffb232', red:'#ff5c52', gray:'#a3aebc' }
const legends = [
  [['cool','1–4 条'], ['green','5–19 条'], ['amber','20 条以上']],
  [['green','≥90%'], ['amber','70–89%'], ['red','低于70%'], ['gray','不足']],
  [['green','≤50 米'], ['amber','51–150 米'], ['red','超150米'], ['gray','不足']],
  [['green','≥−80'], ['amber','−100 至 −81'], ['cool','低于−100']]
].map(list => list.map(([key,label]) => ({color:colors[key], label})))
const CHECK_MIN = 6
const MAX_VISIBLE = 100

function build(model, now) {
  const sites = [], relays = new Set(), byPoint = new Map()
  core.visitSites(model, now, (zone, samples) => {
    const recent = samples[samples.length - 1]
    const center = zone || recent
    const pos = wgs84ToGcj02(center.lng, center.lat)
    const signals = Object.create(null)
    for (const p of samples) {
      for (const k of Object.keys(p.rx)) {
        if (!Number.isFinite(p.rx[k].r)) continue
        relays.add(k)
        if (!signals[k]) signals[k] = []
        signals[k].push(p.rx[k].r)
      }
    }
    for (const k of Object.keys(signals)) {
      const values = signals[k].sort((a,b)=>a-b)
      const mid = values.length >> 1
      const median = (values[mid] + values[(values.length - 1) >> 1]) / 2
      signals[k] = { n:values.length, r:Math.round(median) }
    }
    const site = { id:1000 + sites.length, latitude:pos.lat, longitude:pos.lng, ready:!!zone,
      n:samples.length, latest:recent.ts, signals, checked:0, hits:0, errors:[] }
    sites.push(site)
    for (const p of samples) byPoint.set(p, site)
  })
  return { sites, relays:Array.from(relays).sort(), byPoint, done:0, model }
}

// 按真实 GPS 所在的区域累积回测，预估失败也计入分母。只在用户选择回测图时执行。
function targets(layer) {
  if (!layer.queue) {
    // 同一帧只有部分中继被隔离时，visitSites 返回保留其他信号的副本。
    // 直接按这些副本回测，避免按原对象身份查找时整帧丢失。区域遍历后恢复时间顺序。
    const points = Array.from(layer.byPoint.keys()).sort((a,b) => a.ts - b.ts)
    layer.queue = references(points, 120).reverse()
  }
  return layer.queue
}
function checkNext(layer) {
  const p = targets(layer)[layer.done]
  if (!p) return
  const site = layer.byPoint.get(p)
  const r = core.evaluate(layer.model, p)
  if (r.used) {
    site.checked++
    if (r.anyHit) site.hits++
    if (r.error != null) site.errors.push(r.error)
  }
  layer.done++
}
function deviation(site) {
  const a = site.errors.slice().sort((x,y)=>x-y)
  return a.length ? Math.round(a[Math.ceil(0.9 * a.length)-1]) : null
}
function shade(site, mode, relay) {
  if (mode === 0) return site.n >= 20 ? 'amber' : site.n >= 5 ? 'green' : 'cool'
  if (mode === 3) {
    const signal = site.signals[relay]
    return !signal ? '' : signal.r >= -80 ? 'green' : signal.r >= -100 ? 'amber' : 'cool'
  }
  if (!site.ready) return 'gray'
  if (mode === 1) {
    if (site.checked < CHECK_MIN) return 'gray'
    const rate = site.hits / site.checked
    return rate >= 0.9 ? 'green' : rate >= 0.7 ? 'amber' : 'red'
  }
  if (site.errors.length < CHECK_MIN) return 'gray'
  const d = deviation(site)
  return d <= 50 ? 'green' : d <= 150 ? 'amber' : 'red'
}
function bounds(sites) {
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity
  for (const s of sites) {
    left = Math.min(left,s.longitude)
    right = Math.max(right,s.longitude)
    bottom = Math.min(bottom,s.latitude)
    top = Math.max(top,s.latitude)
  }
  return { southwest:{latitude:bottom-0.0007, longitude:left-0.0007},
    northeast:{latitude:top+0.0007, longitude:right+0.0007} }
}
// 每个屏幕小格只显示一个实测点。用户放大或拖动后重新筛选，不制造虚构的平均坐标。
function render(layer, mode, relay, region) {
  const sites = layer.sites.filter(s => mode !== 3 || s.signals[relay])
  if (!sites.length) return { markers:[], total:0, visible:0 }
  const box = region || bounds(sites)
  const sw = box.southwest, ne = box.northeast
  const cells = new Map()
  let visible = 0
  for (const site of sites) {
    const x = (site.longitude-sw.longitude)/(ne.longitude-sw.longitude)
    const y = (site.latitude-sw.latitude)/(ne.latitude-sw.latitude)
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) continue
    visible++
    const key = Math.min(9,Math.floor(x*10)) + 10*Math.min(9,Math.floor(y*10))
    const color = shade(site,mode,relay)
    const rank = (color === 'gray' ? 0 : 10000) + (mode===3 ? site.signals[relay].n : site.n)
    const old = cells.get(key)
    if (!old || old.rank < rank) cells.set(key,{site,color,rank})
  }
  const markers = []
  for (const {site, color} of cells.values()) {
    const size = mode === 0 ? (site.n >= 20 ? 39 : site.n >= 5 ? 32 : 26) : 29
    markers.push({ id:site.id, latitude:site.latitude, longitude:site.longitude,
      width:size, height:size, anchor:{x:0.5,y:0.5}, iconPath:'/images/range-layer-'+color+'.png' })
    if (markers.length >= MAX_VISIBLE) break
  }
  return { markers, visible, total:sites.length, box }
}
function details(s, relay, fmt) {
  const keys = Object.keys(s.signals).sort((a,b)=>s.signals[b].n-s.signals[a].n)
  if (relay && keys.includes(relay)) keys.unshift(keys.splice(keys.indexOf(relay),1)[0])
  const lines = [(s.ready ? '已形成指纹' : '样本待积累') + ' · ' + s.n + ' 条采样 · ' + keys.length + ' 台中继',
    '最近采样 ' + fmt(s.latest)]
  if (s.checked) lines.push('任一圈命中 ' + s.hits + '/' + s.checked +
    (s.errors.length ? ' · 已匹配 ' + s.errors.length + ' 次' : ' · 未匹配'))
  if (s.errors.length >= CHECK_MIN) lines.push('首选点90分位偏差 ' + deviation(s) + ' 米')
  lines.push('实测 RSSI 中位数')
  for (const k of keys.slice(0,5)) lines.push(k + '　' + s.signals[k].r + ' dBm · ' + s.signals[k].n + ' 条')
  if (keys.length > 5) lines.push('另有 ' + (keys.length-5) + ' 台，可切换中继查看')
  return lines.join('\n')
}
module.exports = { modes, legends, build, targets, checkNext, render, details, shade, CHECK_MIN }
