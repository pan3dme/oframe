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
  global.getApp = () => ({getWechatId: () => who, isLoggedIn:()=>true,globalData:{loginInfo:{username:who}}})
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
  global.getApp = () => ({getWechatId:()=> 'abc',isLoggedIn:()=>true,globalData:{loginInfo:{username:'test'}},formatTime:()=> '2026/11/2 00:00:00'})
  const original = cache.loadCache
  const data = library.concat(row(2500,sync('new',3),'A',-85),row(1,gps('old',placeA,1),'A',-85),row(61,sync('old',2),'B',-72))
  const calls = []
  cache.loadCache = (days, cb) => { calls.push(days); cb(null,{owner:store.owner(),rows:data,fetchedAt:'2026/11/2 00:00:00'}) }
  let page
  global.Page = p => { page = p }
  // 离线测试只模拟原生底图，卫星图块请求不能计入日志、蓝牙或 OSS 的读写。
  wx.setStorageSync('setting_hd_map', false)
  wx.createMapContext = () => ({includePoints(){}, removeGroundOverlay(){}})
  require('../pages/range-map/range-map.js')
  page.setData = (args,cb) => {Object.assign(page.data,args); if(cb)cb()}
  page._syncCloud = () => {}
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
  page._preferredDays=7;page._loadCache()
  assert.deepEqual(calls,[1,1,7])
  assert.equal(page._model.samples.length,14)
  const callbacks = {}
  cache.loadCache=(d,cb)=>{callbacks[d]=cb}
  page._preferredDays=2;page._loadCache()
  page._preferredDays=1;page._loadCache()
  callbacks[1](null,{owner:store.owner(),rows:data})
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

// 同一 GPS 在两个时刻发射；模拟后一次信号已对应另一个山头。
check('P 只贡献一次定位，A 不混入 P 的中继值，最后一次信号决定候选', () => {
  const p = gps('new',placeA,999,'P08')
  const a = gps('new',placeA,1,'A08','1')
  const m = model(library.concat(row(2500,p,'A',-85),row(2501,p,'B',-101),
    row(2680,a,'A',-115),row(2681,a,'B',-76)))
  const e = m.lastEvent.new, r = core.infer(m,'new')
  assert.equal(e.reused,true)
  assert.equal(e.fixReportTs,base+2500000)
  assert.equal(core.sampleWeight(e),0)
  assert.equal(m.samples.filter(x=>x.id==='new').length,1)
  assert.equal(m.samples.find(x=>x.id==='new').rx.A.r,-85)
  assert.equal(r.rx.A.r,-115)
  assert.equal(r.source,'fingerprint')
  assert.equal(r.areas[0].lat,+placeB)
  assert.equal(r.lastTs,base+2680000)
})
check('相同坐标不等于复用，检查星数、耗时、周期和时间差', () => {
  const p = row(0,gps('new',placeA,1,'P08'),'A',-80)
  const a = gps('new',placeA,2,'A08','1')
  for(const rows of [[row(240,a.replace('A08','A09'),'A',-75)],
    [row(240,a.replace('|11|','|15|'),'A',-75)], [row(800,a,'A',-75)],
    [row(100,sync('new',4),'A',-77),row(240,a,'A',-75)]]) {
    const m = model([p,...rows])
    assert.equal(m.samples.length,2)
    assert.ok(!m.lastEvent.new.reused)
  }
})
check('P 在另一天缓存且无匹配时，灰点时间不能冒充 A 的发送时间', () => {
  const one = model([row(0,gps('new',placeA,22,'P08'),'A',-81)])
  const m = model([row(220,gps('new',placeA,23,'A08','1'),'B',-70)],{start:base,previous:one.samples})
  const r = core.infer(m,'new')
  assert.equal(r.source,'reference')
  assert.equal(r.referenceTs,base)
  assert.equal(r.lastTs,base+220000)
  assert.equal(r.reportLabel,'定时复用 · 1')
})
check('srch 上限保守调权，晚到的配置、其他设备配置不能影响过去', () => {
  const raw = gps('new',placeA,2,'A08','1')
  const run = (config, n) => model([row(0,config,'A',-70),row(500, raw.replace('|11|','|' + n + '|'),'A',-80),
    row(600,'8|new|srch|600s|','B',-70)]).lastEvent.new
  const early = run('8|new|srch|240s|',11)
  const late = run('8|new|srch|4|',240)
  const unknown = run('8|other|srch|240s|',11)
  assert.equal(early.waitBound,233)
  assert.equal(late.waitBound,4)
  assert.equal(unknown.waitBound,undefined)
  assert.ok(core.sampleWeight(early)<core.sampleWeight(unknown))
  assert.ok(core.sampleWeight(unknown)<core.sampleWeight(late))
  assert.equal(core.infer(model([row(0,'8|new|srch|4|','A',-73),row(500,raw.replace('|11|','|240|'),'A',-80)]),'new').source,'gps')
  assert.equal(predict([row(500,raw,'A',-80)]).source,'scheduled')
})
check('四种类型 5 的长搜星耗时不等于坐标已陈旧，R 补报优先', () => {
  const failure = '1|new|0.0,0.0|65|80.25K|243|E|V2.30|3|'
  for(const tag of ['P08','T08','U08','R08']) {
    const m = model([row(0,failure,'A',-102),row(50,gps('new',placeB,4,tag).replace('|11|','|278|'),'B',-65)])
    assert.equal(m.samples.length,1)
    assert.equal(core.sampleWeight(m.samples[0]),1)
    assert.equal(core.infer(m,'new').source,'gps')
  }
})
check('海量定时样本不能覆盖少量可靠的 5 帧，强度、SNR 和坐标同时加权', () => {
  const rows = []
  for (let i=0;i<103;i++) {
    const fresh = i<3
    const raw = fresh ? gps('new',placeA,i) : gps('new','26.12024',i,'A08','1')
    rows.push(row(i*100,raw,'A',fresh?-78:-90,fresh?8:2))
  }
  const z = core.learn(model(rows).samples).zones[0]
  assert.equal(z.lat,+placeA)
  assert.equal(z.signals.A.r,-78)
  assert.equal(z.signals.A.s,8)
  assert.ok(z.support<=5.01)
})
check('只有类型 1 时仍可建库，但不把预搜坐标当回测真值', () => {
  const rows = sampleSet({A:-88,B:-100},{A:-110,B:-65},40).map(r=>({...r,
    lorastr:r.lorastr.replace(/^5/,'1').replace('T08','A08')}))
  const r = predict(rows.concat(row(8500,sync('new',5),'A',-88)))
  assert.equal(r.source,'fingerprint')
  assert.equal(r.areas[0].lat,+placeA)
  assert.equal(r.validation,null)
  assert.equal(r.type5,0)
})
check('无状态旧版、低星与错误类型标签区别处理', () => {
  const get = raw => model([row(0,raw,'A',-77)]).lastEvent.new
  const legacy = get('5|new|26.12000,109.39001|71|12|5|')
  const a = get('1|new|26.12000,109.39001|71|12|5|')
  assert.ok(core.sampleWeight(legacy)>core.sampleWeight(a))
  assert.equal(core.sampleWeight(get(gps('new',placeA,2,'P03'))),0)
  assert.equal(core.sampleWeight(get(gps('new',placeA,2,'T09','1'))),0)
})

// 时间均采用分析缓存的墙钟毫秒。回放两次不连续的 7 天下载。
const day = 86400000
const dec = d => Date.UTC(2026,11,d,12)
function dated(t, raw, rssi, name = 'A', snr = 5) {
  return { _ts: t, lorastr: raw, upDateDevice: name, rssi, snr }
}
const farm = (rows, previous = [], start = dec(3)) =>
  model(rows, { previous, start, until: dec(31) })
check('12 月 3～10 日训练，12 月 18～25 日追加，旧山谷仍可匹配', () => {
  const first = [], second = []
  for (let i=0;i<8;i++) {
    first.push(dated(dec(3+i),gps('cow',placeA,i),-78))
    second.push(dated(dec(18+i)-(i === 7 ? 60000 : 0),gps('sheep',placeB,i),-115))
  }
  second.push(dated(dec(25),sync('new',17),-78))
  const previous = JSON.parse(JSON.stringify(farm(first).samples))
  const m = farm(second,previous)
  const r = core.infer(m,'new')
  assert.equal(m.samples.length,16)
  assert.equal(r.historical,8)
  assert.equal(r.recent,8)
  assert.equal(r.oldest,dec(3))
  assert.equal(r.source,'fingerprint')
  assert.equal(r.areas[0].lat,+placeA)
  assert.ok(r.tips.some(t=>t.includes('15 天')))
  const again = farm(second,JSON.parse(JSON.stringify(m.samples)))
  assert.deepEqual(core.infer(again,'new'),r)
  assert.equal(again.samples.length,16)
  assert.deepEqual(core.infer(farm(second,previous,dec(17)),'new').historical,0)
})
check('时间系数按原始时间重算，未来为零，21 天保留 55%，90 天退出', () => {
  const t = dec(25)
  const weights = [0,7,15,21,22,42,90,365].map(n=>core.timeFactor(t-n*day,t))
  assert.equal(weights[0],1)
  assert.equal(weights[3],0.55)
  assert.equal(weights[6],0)
  assert.equal(weights[7],0)
  for(let i=1;i<weights.length-1;i++) assert.ok(weights[i]<weights[i-1])
  assert.equal(core.timeFactor(t+1,t),0)
  console.log('时间系数', weights.map(w=>(w*100).toFixed(1)).join(' / '))
})
check('重叠与倒序补录不改变权重，不按下载日期计算，旧报文不能读未来记录', () => {
  const old = [], future = []
  for(let i=0;i<6;i++) {
    old.push(dated(dec(4+i),gps('a',placeA,i),-64))
    future.push(dated(dec(19+i),gps('a',placeB,i+6),-78))
  }
  const query = dated(dec(10),sync('q',92),-78)
  const m = farm(old.concat(query),farm(future).samples)
  const before = JSON.stringify(m.samples)
  const r = core.infer(m,'q')
  assert.equal(r.accepted,6)
  assert.equal(r.oldest,dec(4))
  assert.equal(r.source,'none')
  assert.equal(JSON.stringify(m.samples),before)
  assert.equal(farm([...old,...future],m.samples).samples.length,12)
  assert.deepEqual(core.infer(farm(old.concat(query)),'q'),r)
})
check('同质量较新指纹优先，历史量大也不会压过多次独立近期定位', () => {
  const rows = []
  for (let i=0;i<180;i++) {
    rows.push(dated(dec(4)+i*60000,gps('cow',placeA,i),-81,'A',9))
  }
  for (let i=0;i<6;i++) {
    rows.push(dated(dec(19+i),gps('cow','26.12010',200+i),-93,'A',2))
  }
  const points = farm(rows).samples
  const {zones,accepted,historical} = core.learn(points,dec(25))
  assert.equal(historical,180)
  assert.equal(accepted,186)
  assert.equal(zones[0].lat,26.12010)
  assert.equal(zones[0].signals.A.r,-93)
  assert.equal(zones[0].signals.A.s,2)
  assert.equal(core.learn(points,dec(11)).zones[0].signals.A.r,-81)
  // 两周后没有再去该地，不能回跳到 180 条老记录的信号中心。
  assert.equal(core.learn(points,dec(25)+14*day).zones[0].signals.A.r,-93)
})
check('偶发一次新信号不能推翻旧区，多中继严重冲突的孤立点仍剔除', () => {
  const rows = []
  for(let i=0;i<10;i++) {
    for(const k of ['A','B']) rows.push(dated(dec(4)+i*60000,gps('x',placeA,i),-79,k))
  }
  for(const k of ['A','B']) rows.push(dated(dec(24),gps('x',placeA,22),-119,k))
  const z = core.learn(farm(rows).samples,dec(25))
  assert.equal(z.rejected,1)
  assert.equal(z.historical,10)
  assert.equal(z.zones[0].signals.B.r,-79)
})
check('超过 6000 条后按时间和区域留样，重复导入稳定且保留稀有区域', () => {
  const earlier=[],later=[]
  for (let i=0;i<4000;i++) {
    earlier.push(dated(dec(3)+i*60000,gps('old',placeA,i),-70))
    later.push(dated(dec(20)+i*60000,gps('active',placeA,i),-74))
  }
  for(let i=0;i<5;i++) earlier.push(dated(dec(8)+i*60000,gps('rare',placeB,i),-110))
  const m = farm(later, farm(earlier).samples)
  assert.equal(m.samples.length,6000)
  assert.equal(m.samples.filter(p=>p.id==='rare').length,5)
  assert.ok(m.samples.filter(p=>p.id==='old').length>1000)
  assert.equal(m.samples.filter(p=>p.id==='active').length,4000)
  assert.deepEqual(farm(later,m.samples).samples,m.samples)
})
check('历史样本跨过本地文件读写，账号与部署起点继续隔离', () => {
  const values={}, files={}
  let id='farm'
  global.getApp=()=>({getWechatId:()=>id,isLoggedIn:()=>true,globalData:{loginInfo:{username:id}}})
  const fs={accessSync(p){if(!files[p]) throw Error()},readFileSync:p=>files[p],writeFileSync(p,v){files[p]=v}}
  global.wx={getStorageSync:k=>values[k],setStorageSync(k,v){values[k]=v},env:{USER_DATA_PATH:'local'},getFileSystemManager:()=>fs}
  store.setStart(dec(3))
  const rows=[3,4,5,6].map(d=>dated(dec(d),gps('a',placeA,d),-70))
  store.save(dec(3),farm(rows).samples)
  const m=farm([dated(dec(25),sync('q',2),-70)],store.read(dec(3)))
  assert.equal(core.infer(m,'q').historical,4)
  assert.deepEqual(store.read(dec(18)),[])
  id='farm2'
  assert.deepEqual(store.read(dec(3)),[])
})
console.log(count + ' 项范围估计测试通过')
