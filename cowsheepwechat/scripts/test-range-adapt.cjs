// node scripts/test-range-adapt.cjs — 全部使用合成数据，不读写真实农场文件。
const assert = require('node:assert/strict')
const core = require('../utils/position-converge.js')
const adapt = require('../utils/range-adapt.js')
const start = Date.UTC(2026,11,25,1)
const until = start+86400000
const train = (rows,extra={})=>core.train({rows},7,{start,until,includeEvents:true,...extra})
let count=0
function test(name,run){run(); console.log('OK',name);count++}
function fixture({n=120,shift=22,reverse=false,stars=9,clean=false}={}) {
  const rows=[]
  for(let i=0;i<=n;i++) {
    const z=i%2, flip=!clean && i>=n*0.55
    const point=z?'26.14500':'26.12000'
    const gps=['5','v3-5',point+',109.39001',82,11,'T0'+stars,i].join('|')
    const lorastr=i===n?'2|v3-9|12345|84|3':gps
    const wrongA=reverse && i>=n*.75
    const data={A:-76-(wrongA?1-z:z)*18, B:-76-(flip&&!wrongA?1-z:z)*shift}
    for(const k of ['A','B']) rows.push({_ts:start+i*300000,lorastr,upDateDevice:k,rssi:data[k],snr:3})
  }
  return rows
}
const rows=fixture()
test('存在持续误导的中继，后段独立核对通过后首选点回到正确地点',()=>{
  const m=train(rows)
  const prior=JSON.stringify(m.samples)
  const r=core.infer(m,'v3-9')
  assert.ok(r.adapted)
  assert.match(r.adaptation,/独立验证 30 条/)
  assert.equal(r.areas[0].lat,26.12)
  assert.equal(core.infer(train(rows,{start:0}),'v3-9').areas[0].lat,26.145)
  assert.equal(JSON.stringify(m.samples),prior)
  assert.deepEqual(core.infer(m,'v3-9'),r)
})
test('只靠测试阶段的数据猜对，较晚的独立记录推翻它时退回原模型',()=>{
  const r=core.infer(train(fixture({reverse:true})),'v3-9')
  assert.equal(r.adapted,false)
  assert.match(r.adaptation,/未通过/)
})
test('数据过少、低星数、共址、单一地点及重复记录不能推动调权',()=>{
  for(const m of [train(fixture({n:36})),train(fixture({stars:5})),train(rows,{start:0}),
    train(rows.map(r=>({...r,lorastr:r.lorastr.replace('26.14500','26.12000')}))),
    train(Array(8).fill(fixture({n:36})).flat())]) assert.ok(!core.infer(m,'v3-9').adapted)
  const m=train(rows)
  assert.equal(adapt.references(m.samples.map((p,i)=>({...p,ts:start+i*1000})),360).length,1)
})
test('单台未通过分组回测时不用双台权重，移位后旧权重失效',()=>{
  const single=rows.slice(0,-1)
  assert.equal(core.infer(train(single),'v3-9').adapted,false)
  assert.equal(core.infer(train(rows,{cuts:{B:start+110*300000}}),'v3-9').adapted,false)
})
test('拒绝少答难题、放大圈、增加远距离误差和丢失首选命中',()=>{
  const a={matched:30,any:27,first:26,size:500,loss:80,q90:72}
  assert.ok(adapt.improves(a,{...a,loss:70}))
  for(const changes of [{matched:29},{first:25},{any:26},{size:501},{q90:73}])
    assert.ok(!adapt.improves(a,{...a,loss:50,...changes}))
})
test('相同指纹库重载、重复导入、跨天接续，权重推导一致且没有二次加权',()=>{
  const m=train(rows)
  const previous=JSON.parse(JSON.stringify(m.samples))
  for(const part of [rows.slice(-2),rows]) {
    const r=core.infer(train(part,{previous}),'v3-9')
    assert.ok(r.adapted)
    assert.deepEqual(r.areas,core.infer(m,'v3-9').areas)
  }
})
test('核对页和信号估计同圈同半径，隐藏的 GPS 只影响评分，不能回退历史点',()=>{
  const m=train(rows)
  const e={...m.lastEvent['v3-9'],type:'5',lat:26.145,lng:109.39001,stars:9,tag:'T'}
  const r=core.evaluate(m,e)
  assert.deepEqual(r.areas,core.infer(m,'v3-9').areas)
  assert.equal(r.firstHit,false)
  assert.equal(r.anyHit,true)
  assert.ok(r.error>1000)
  const moved=core.evaluate(m,{...e,lat:26.12})
  assert.deepEqual(r.areas,moved.areas)
  assert.equal(moved.firstHit,true)
  const unknown=core.evaluate(m,{...e,id:'v3-5',rx:{unknown:{r:-50,s:1}}})
  assert.equal(unknown.error,null)
  assert.equal(unknown.anyHit,false)
  assert.equal(unknown.areas.length,0)
})
test('历史核对不受后续指纹和后续中继活动影响',()=>{
  const m=train(rows)
  const target = m.events[60]
  const before=core.evaluate(m,target)
  const reduced=train(rows.filter(r=>r._ts<=target.ts))
  const after=core.evaluate(reduced,reduced.events[60])
  assert.deepEqual(before.areas,after.areas)
  assert.equal(before.adaptation,after.adaptation)
  const late=core.groupRows([
    {_ts:start,lorastr:'2|other|1|2',upDateDevice:'B',rssi:-80},
    {_ts:start+6000,lorastr:'2|cow|2|2',upDateDevice:'A',rssi:-70},
    {_ts:start+12000,lorastr:'2|other|3|2',upDateDevice:'B',rssi:-80}
  ])
  core.annotate(late)
  assert.deepEqual(late[1].missing,[])
})
let page, wid='v3'
const storage = {bt_lora_rx_cache: rows.slice(0,24).map(r=>({
  text:'[LORA RX] '+r.lorastr+' dev='+r.upDateDevice+' t='+r._ts/1000+' rssi='+r.rssi+' snr=3',owner:'wid:v3'
}))}
const app={isLoggedIn:()=>true,getWechatId:()=>wid,globalData:{loginInfo:{username:'farm'}},formatTime:()=> '2026/12/26 01:00:00'}
global.getApp=()=>app
global.wx={getStorageSync:k=>storage[k],setStorageSync(k,v){storage[k]=v},env:{USER_DATA_PATH:'fake'}}
global.Page=p=>{page=p}
require('../pages/location-eval/location-eval.js')
page.setData=(v,cb)=>{Object.assign(page.data,v);if(cb)cb()}
const logs=require('../utils/analysis-cache.js')
const queue=[]
global.setTimeout=fn=>queue.push(fn)
function flush(){while(queue.length)queue.shift()()}
test('评估页支持纯蓝牙、混合去重，按所有上报计算覆盖率，排序不改变分母',()=>{
  logs.loadCache=(_,cb)=>cb(Error('offline'))
  page.onLoad()
  flush()
  assert.equal(page.data.summary.total,12)
  assert.ok(page.data.summary.unmatched>0)
  assert.match(page.data.cacheInfo,/蓝牙 24 条/)
  const s=page.data.summary
  assert.equal(s.anyRate,Math.round(100*s.any/s.total))
  page.onToggleUnmatched()
  page.onSort()
  assert.equal(page.data.rows.length,s.matched)
  assert.equal(page.data.summary.total,12)
  logs.loadCache=(_,cb)=>cb(null,{owner:'wid:v3',rows})
  page.onLoad()
  queue.shift()()
  assert.ok(page.data.loading && page.data.summary.total<100)
  assert.match(page.data.progress,/部分结果/)
  assert.ok(page.data.rows.some(r=>r.ts===start+119*300000))
  flush()
  assert.equal(page.data.summary.total,100)
  assert.equal(page.data.summary.totalTargets,120)
  assert.match(page.data.cacheInfo,/合并重复 24/)
  page.onDeviceChange({detail:{value:0}})
  assert.equal(queue.length,0)
  assert.equal(page.data.summary.total,100)
})
test('评估中切换农场取消旧任务，不显示其他农场核对结果',()=>{
  page.onLoad()
  wid='v4'
  page.onShow()
  flush()
  assert.equal(page.data.summary,null)
  assert.equal(page.data.noCache,true)
  assert.deepEqual(page.data.rows,[])
})
console.log(count+' 项自适应验证测试通过')
