// node scripts/test-range.cjs — 只使用模拟的小程序缓存，不联网。
const assert = require('node:assert/strict')
const core = require('../utils/position-converge.js')
const cache = require('../utils/analysis-cache.js')
const store = require('../utils/range-store.js')
let count = 0
function check(name, run) {
  run()
  count++
  console.log('OK', name)
}
const base = Date.UTC(2026, 10, 1)
function row(seconds, raw, name, rssi, snr = 5) {
  return { lorastr: raw, _ts: base + seconds * 1000, upDateDevice: name, rssi, snr }
}
function sync(id, seq) { return '2|' + id + '|' + (1793491200 + seq) + '|76|' + seq + '|' }
function gps(id, point, seq, tag = 'T08', t = '5') {
  return [t, id, point + ',109.39001', 82, 11, tag, seq, ''].join('|')
}
const placeA = '26.12000', placeB = '26.14500'
function sampleSet(a, b, n = 10) {
  const rows = []
  for (let i = 0; i < n * 2; i++) {
    const signals = i % 2 ? b : a
    const point = i % 2 ? placeB : placeA
    for (const k of Object.keys(signals)) rows.push(row(i * 100, gps('cow' + i % 3, point, i), k, signals[k]))
  }
  return rows
}
const library = sampleSet({ A: -85, B: -101, C: -110 }, { A: -115, B: -76, C: -69 })
const model = (rows, opts) => core.train({ rows }, 7, opts)
const predict = (rows, id = 'new') => core.infer(model(rows), id)
check('5 台转发、同中继重复入库、无效中继名', () => {
  const raw = gps('cow', placeA, 1)
  const rows = ['A', 'B', 'C', 'D', 'E', 'E', '-'].map((r, i) => row(i % 3, raw, r, -82))
  const m = model(rows)
  assert.equal(m.samples.length, 1)
  assert.equal(m.stats.relayCount, 5)
  assert.equal(m.stats.gpsCount, 1)
  assert.equal(core.infer(m, 'cow').accepted, 0)
})
check('固定窗口不滚动，同秒不同计数和类型不能混合，缺计数也能识别', () => {
  const raw = '2|cow|124|98|'
  const m = model([row(0, raw, 'A', -78), row(2, raw, 'B', -81), row(4, raw, 'C', -75),
    row(5, sync('cow', 3), 'C', -80), row(5, sync('cow', 4), 'A', -83),
    row(6, gps('cow', placeA, 3), 'A', -66)])
  assert.equal(m.stats.batches, 5)
  assert.equal(m.lastEvent.cow.type, '5')
})
check('相同帧跨数小时重新上报，补传旧记录不抢占最新帧', () => {
  const raw = sync('new', 1)
  const r = predict([row(600, raw, 'B', -75), row(0, raw, 'A', -78)])
  assert.deepEqual(r.heard, ['B'])
})
check('不采集中继心跳、中心坐标回显、异常时间、无效 RSSI', () => {
  const m = model([row(0, sync('A', 1), 'A', 17), row(1, '1|cow|26.12,109.39|17|', 'B', -90),
    row(2, gps('cow',placeA,2),'A',99), row(3, gps('cow2',placeA,1),'A',-203),
    row(4, gps('cow3',placeA,3),'A',-50), row(2000000000, sync('cow', 2), 'A', -80)])
  assert.equal(m.stats.batches, 3)
  assert.equal(m.samples.length, 1)
})
check('预搜 P 和定时 A 共用一次定位，低星数不训练', () => {
  const m = model([row(0, gps('cow', placeA, 2, 'P08'), 'A', -85),
    row(180, gps('cow', placeA, 3, 'A08', '1'), 'A', -88),
    row(280, gps('cow', placeB, 4, 'T03'), 'A', -82)])
  assert.equal(m.samples.length, 1)
})
check('单中继、全新定位器、其他中继无活动证据', () => {
  const r = predict(library.concat(row(2500, sync('new', 9), 'A', -85)))
  assert.equal(r.source, 'fingerprint')
  assert.equal(r.areas[0].lat, +placeA)
  assert.deepEqual(r.missing, [])
  assert.deepEqual(r.quiet, ['B', 'C'])
})
check('搜星失败仍使用最新多中继指纹，从其他设备学习，不依赖旧位置', () => {
  const fail = '1|new|0.0,0.0|65|80.25K|250|N|V2.30|3|'
  const r = predict(library.concat(row(2000,gps('new',placeA,1),'A',-80),
    row(2500, fail, 'B', -76), row(2502, fail, 'A', -115)))
  assert.equal(r.source, 'fingerprint')
  assert.equal(r.areas[0].lat, +placeB)
  assert.equal(r.used, 2)
})
check('单台收到，其他设备证明另一台活跃，沉默中继不作负证据', () => {
  const r = predict(library.concat(row(2499, sync('other',2),'B',-77),
    row(2500,sync('new',9),'A',-85),row(2508,sync('other',3),'B',-75)))
  assert.deepEqual(r.missing,['B'])
  assert.deepEqual(r.quiet,['C'])
})
check('相似山头保留两个地点，不在中间造点', () => {
  const points = sampleSet({ A: -92, B: -80 }, { A: -92, B: -80 })
  const r = predict(points.concat(row(2500, sync('new', 9), 'A', -92)))
  assert.deepEqual(r.areas.map(z => z.lat).sort(), [+placeA, +placeB])
})
check('GPS 与当地多中继严重不符的样本不进指纹统计', () => {
  const m = model(library.concat(row(2200,gps('cow',placeA,9),'A',-125),
    row(2200,gps('cow',placeA,9),'B',-51)))
  const z = core.learn(m.samples)
  assert.equal(z.rejected, 1)
  assert.equal(z.accepted, 20)
})
check('真实新坐标优先，历史最密集处不能覆盖最新GPS', () => {
  const r = predict(library.concat(row(2500,gps('new','26.16100',9),'A',-85)))
  assert.equal(r.source,'gps')
  assert.equal(r.areas[0].lat,26.161)
})
check('无匹配时仅返回历史参考点，不制造小圈', () => {
  const r = predict([row(0,gps('new',placeA,2),'A',-83),row(500,sync('new',3),'B',-100)])
  assert.equal(r.source,'reference')
  assert.equal(r.areas[0].radius,0)
  assert.equal(r.referenceTs,base)
})
check('重叠缓存幂等、部署起点隔离、旧缓存不读取未来样本', () => {
  const p = model(library).samples
  const m = model(library, { start: base, previous: p })
  assert.equal(m.samples.length, 20)
  assert.equal(model(library,{ start: base+1e6, previous: p }).samples.length,10)
  assert.equal(model([],{ previous: p }).samples.length,0)
  const earlier = model([row(0,sync('new',5),'A',-85)], { start:base, previous:p })
  assert.equal(core.infer(earlier,'new').source,'none')
})
check('留出样本匹配统计，区分单中继和多中继', () => {
  const l = sampleSet({A:-89,B:-60},{A:-65,B:-94},60)
  const r = predict(l.concat(row(15000,sync('new',2),'A',-89),row(15002,sync('new',2),'B',-60)))
  assert.ok(r.validation.count >= 12)
  assert.equal(r.validation.q90, 0)
})
check('本地样本库账号隔离，写入失败仍可读上一版', () => {
  const values = {}, files = {}
  let who = 'a'
  global.getApp = () => ({getWechatId: () => who})
  const fs = { accessSync(p){ if (!files[p]) throw Error() }, readFileSync: p => files[p],
    writeFileSync(p,v){ files[p] = v } }
  global.wx = {getStorageSync:k=>values[k], setStorageSync(k,v){values[k] = v},
    env:{ USER_DATA_PATH:'fake' }, getFileSystemManager:()=>fs}
  store.setStart(base)
  store.save(base, model(library).samples)
  fs.writeFileSync = () => { throw Error('no space') }
  assert.throws(()=>store.save(base, [1]))
  assert.equal(store.read(base).length,20)
  assert.deepEqual(store.read(base+1000),[])
  who = 'b'
  assert.deepEqual(store.read(base),[])
  assert.equal(store.startTime(),0)
})
check('实际缓存字段类型解析', () => {
  const r = cache.flattenRow({time:'2026/11/1 00:00:00',lorastr:sync('new',1),rssi:'-85',snr:'0',upDateDevice:'A'})
  assert.equal(r._ts,base)
  assert.equal(predict([r]).rx.A.s,0)
})
check('未知中继不计漏收，确认附近有活动时才影响排序', () => {
  const rows = sampleSet({ A:-80, B:-95 }, { A:-80 }, 10)
  const twin = predict(rows.concat(row(2500,sync('new',4),'A',-80)))
  assert.equal(twin.areas.length,2)
  const r = predict(rows.concat(row(2490,sync('cowx',2),'B',-67),row(2498,sync('cowy',2),'B',-95),
    row(2500,sync('new',4),'A',-80)))
  assert.equal(r.areas[0].lat,+placeB)
  assert.deepEqual(r.missing,['B'])
})
check('同一中继的冲突记录隔离，不重复加权', () => {
  const raw = gps('new',placeA,42)
  const m = model([row(0,raw,'A',-50),row(1,raw,'A',-80)])
  assert.equal(m.samples.length,0)
  assert.equal(core.infer(m,'new').source,'suspect')
})
check('近处弱信号和远处强信号不使用距离公式', () => {
  const l = sampleSet({ A:-116, B:-82 }, { A:-58, B:-101 })
  const r = predict(l.concat(row(2700,sync('new',3),'A',-58),row(2700,sync('new',3),'B',-101)))
  assert.equal(r.areas[0].lat,+placeB)
})
check('三万行模拟缓存，限制持久化样本量，验证重复训练', () => {
  const rows = []
  for(let i=0;i<10000;i++){
    const p = i % 2 ? placeA : placeB
    const raw = gps('cow' + (i%17), p, i%999)
    for(const k of ['A','B','C']) rows.push(row(60*i,raw,k,p===placeA?-75:-100))
  }
  console.time('30000 rows')
  const m = model(rows.reverse(), {start:base})
  const r = core.infer(m,'cow3')
  console.timeEnd('30000 rows')
  assert.equal(m.stats.batches,10000)
  assert.equal(m.samples.length,6000)
  assert.equal(r.zoneCount,2)
  assert.deepEqual(core.mergeSamples(m.samples,[],base),m.samples)
})
check('页面读取选中天数、切换设备、时间与灰点区分、重设部署起点', () => {
  const values = {}, files = {}
  const fs = { accessSync(p){ if (!files[p]) throw Error() },readFileSync:p=>files[p],writeFileSync(p,v){files[p]=v} }
  global.wx = {
    env:{USER_DATA_PATH:'fake'},getStorageSync:k=>values[k],setStorageSync(k,v){values[k]=v},
    getFileSystemManager:()=>fs,showModal({success}){success({confirm:true})}
  }
  global.getApp = () => ({getWechatId:()=> 'abc',globalData:{},formatTime:()=> '2026/11/2 00:00:00'})
  const original = cache.loadCache
  const data = library.concat(row(2500,sync('new',3),'A',-85),row(1,gps('old',placeA,1),'A',-85),row(61,sync('old',2),'B',-72))
  const calls = []
  cache.loadCache = (days, cb) => { calls.push(days); cb(null,{rows:data,fetchedAt:'2026/11/2 00:00:00'}) }
  let page
  global.Page = p => { page = p }
  require('../pages/range-map/range-map.js')
  page.setData = (args,cb) => {Object.assign(page.data,args); if(cb)cb()}
  page._makeIcons = cb => cb()
  page._refreshOverlays = () => {}
  page.onLoad({days:'1',deviceId:'new'})
  assert.equal(page.data.result.sourceText,'信号匹配')
  assert.equal(page.data.circles.length,1)
  assert.equal(page.data.result.lastTime,'2026/11/01 00:41:40')
  assert.equal(Object.keys(files).length,0)
  page.onDeviceChange({detail:{value:page.data.deviceLabels.indexOf('old')}})
  assert.equal(page.data.result.sourceText,'仅历史点')
  assert.ok(page.data.markers[0].callout.content.includes('00:00:01'))
  assert.ok(page.data.result.lastTime.includes('00:01:01'))
  page.onCalloutTap({detail:{markerId:1}})
  assert.equal(page.data.markers[0].callout.display,'BYCLICK')
  page.onEditDeployment()
  page.onDate({detail:{value:'2026-11-01'}})
  page.onTime({detail:{value:'00:10'}})
  page.onSetStart()
  assert.equal(page._model.samples.length,14)
  assert.equal(Object.keys(files).length,1)
  page.onDayTap({currentTarget:{dataset:{days:7}}})
  assert.deepEqual(calls,[1,1,7])
  assert.equal(page._model.samples.length,14)
  const callbacks = {}
  cache.loadCache=(d,cb)=>{callbacks[d]=cb}
  page.onDayTap({currentTarget:{dataset:{days:2}}})
  page.onDayTap({currentTarget:{dataset:{days:1}}})
  callbacks[1](null,{rows:data})
  callbacks[2](null,null)
  assert.equal(page._model.days,1)
  assert.equal(page.data.noCache,false)
  cache.loadCache = original
})
check('预搜提前帧和定时帧分两次下载也不重复训练', () => {
  const m = model([row(45, gps('new',placeA,4,'P08'), 'A',-88)])
  const split = model([row(240,gps('new',placeA,5,'A08','1'),'A',-91)], {start:base,previous:m.samples})
  assert.equal(split.samples.length,1)
  assert.ok(split.lastEvent.new.reused)
  assert.notEqual(core.infer(split,'new').source,'gps')
})
check('重新下载失败不覆盖缓存，入口沿用天数，缓存时间保留', () => {
  const writes = []
  const fs = {writeFile(o){writes.push(JSON.parse(o.data));o.success()}}
  let page, url = ''
  global.Page = p => { page = p }
  global.wx = { env:{USER_DATA_PATH:'fake'},getFileSystemManager:()=>fs, navigateTo(o){url=o.url},
    request(o){o.success({statusCode:503,data:{}})} }
  require('../pages/data-analysis/data-analysis.js')
  page.setData = (patch,cb) => {Object.assign(page.data,patch);if(cb)cb()}
  page.data.days = 2
  page.onRefreshTap()
  assert.ok(page.data.errorMsg)
  assert.equal(writes.length,0)
  page.onExtraTap({currentTarget:{dataset:{id:3}}})
  assert.ok(url.endsWith('days=2'))
  cache.saveCache(1, [], null, {fetchedAt:'2026/11/1 09:00:00',fetchedAtMs:123})
  assert.equal(writes[0].fetchedAtMs,123)
})
console.log(count + ' 项范围估计测试通过')
