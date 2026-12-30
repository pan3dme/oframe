// node scripts/test-relay-change.cjs
const assert = require('node:assert/strict')
const change = require('../utils/relay-change.js')
const core = require('../utils/position-converge.js')
const store = require('../utils/range-store.js')
const scope = require('../utils/farm-scope.js')
const day = 86400000, start = Date.UTC(2026,10,1)
const at = start + 10 * day
const train = (rows,options={})=>core.train({rows},7,{start,until:at+120*day,...options})
let count = 0
function test(name,fn) {fn();console.log('OK',name);count++}
function data({peers=false,single=false,onlyOne=false,scheduled=false,silent=false,offset=0}={}) {
  const rows=[]
  for(let zone=0;zone<2;zone++) {
    for(let i=0;i<12;i++) {
      const fresh = i>=7
      const changed = fresh && (!single || zone===0)
      const id = 'v3-'+(zone+1)
      const ts=(fresh ? at+(i-7)*360000 : at-day+i*360000)+zone*12000
      const type = scheduled ? '1' : '5'
      const raw=[type,id,((zone?26.20:26.10)+(fresh?offset:0)).toFixed(5)+',109.39001','90','14',scheduled?'A09':'T09',i].join('|')
      for(const k of ['A','B','C']) {
        if(silent && k==='A' && fresh) continue
        const delta=changed && (k==='A'||peers) && (!onlyOne || i===8) ? (zone?-24:24) : 0
        rows.push({ _ts:ts,lorastr:raw,upDateDevice:k,rssi:-90+(zone?5:-5)+delta+(i%3)-1,snr:5 })
      }
    }
  }
  return rows
}
test('两个地点有不同方向的稳定变化，自动识别出 A，未确认前保留原始样本',()=>{
  const m=train(data())
  assert.deepEqual(m.changes.map(x=>x.name),['A'])
  assert.equal(m.changes[0].ts,at)
  assert.equal(m.samples.filter(p=>p.rx.A).length,24)
  const r=core.infer(m,'v3-1')
  assert.ok(r.tips.some(s=>s.includes('暂时停用 A')))
  assert.deepEqual(train(data(),{dismissed:{A:at+day}}).changes,[])
})
test('单点、瞬时波动、全部同变、走到其他地点、断电和预搜漂移不报警',()=>{
  for(const o of [{single:true},{onlyOne:true},{peers:true},{silent:true},{offset:0.01},{scheduled:true}])
    assert.deepEqual(train(data(o)).changes,[],JSON.stringify(o))
})
test('确认变更后只排除 A 的旧 RSSI 和缺失证据，其他中继和历史地点继续参与',()=>{
  const sample=train(data()).samples
  const m=train(data(),{cuts:{A:at},previous:sample})
  assert.equal(m.samples.length,24)
  assert.equal(m.samples.filter(p=>p.rx.A).length,10)
  assert.equal(m.samples.filter(p=>p.rx.B).length,24)
  assert.equal(m.samples.filter(p=>p.rx.C).length,24)
  assert.equal(m.changes.length,0)
  const old={...sample[0],missing:['D','E']}
  const p=change.mask(old,{D:at,A:at})
  assert.deepEqual(p.missing,['E'])
  assert.equal(old.missing.length,2)
  assert.ok(sample[0].rx.A)
})
test('同一中继再次移动取最新时间，更换设备编号不会继承历史信号',()=>{
  const cuts=change.mergeCuts({A:at},{A:at+360000},{A:at-day})
  assert.equal(cuts.A,at+360000)
  const m=train(data(),{cuts})
  assert.equal(m.samples.filter(p=>p.rx.A).length,8)
  const rows=data()
  rows.push({lorastr:'2|new|12345|90|3',_ts:at+day,upDateDevice:'D',rssi:-77,snr:4})
  assert.equal(core.infer(train(rows),'new').source,'none')
})
test('超过90天的信号和未收到记录失效，旧备份重新导入也不能占权重',()=>{
  const rows=data()
  rows.push({lorastr:'2|new|12345|90|3',_ts:at+92*day,upDateDevice:'A',rssi:-77,snr:4})
  const m=train(rows,{previous:train(data()).samples})
  assert.equal(m.samples.length,0)
  assert.equal(core.infer(m,'new').source,'none')
  assert.equal(core.timeFactor(at,at+90*day),0)
})
test('只在后来的记录中出现变化，历史位置推算不得使用未来判断',()=>{
  const rows=data()
  rows.push({lorastr:'2|other|12345|90|3',_ts:at-60000,upDateDevice:'B',rssi:-96,snr:4})
  const r=core.infer(train(rows),'other')
  assert.ok(!r.tips.some(t=>t.includes('暂时停用')))
})
function roaming({single=false, all=false, isolated=false, drift=false, recover=0, scheduled=false, weak=false}={}) {
  const rows = []
  for (let z=0; z<2; z++) {
    for (let i=0; i<10+recover; i++) {
      const id = 'v3-' + (z+1)
      const stamp = at + (i*360+z*12)*1000
      const tag = scheduled ? 'A09' : (weak ? 'T04' : 'T09')
      const raw = [scheduled?'1':'5', id, (z?'26.20000':'26.10000')+',109.39001',90,12,tag,i].join('|')
      for (const k of isolated?['A']:['A','B']) {
        const moving = (k==='A' || all) && (!single || z===0) && i < 10
        const shift = drift ? 7*i : (i%2 ? 20 : -20)
        const rssi = moving ? (drift ? -136 : -90) + shift : (z?-110:-74) + i%3
        rows.push({_ts:stamp,lorastr:raw,upDateDevice:k,rssi,snr:5})
      }
    }
  }
  return rows
}
function query(rows, names=['A','B'], time=at+2*day) {
  const msg = '2|v3-90|123456|99|1'
  return rows.concat(names.map(k=>({_ts:time,lorastr:msg,upDateDevice:k,rssi:k==='A'?-110:-74,snr:4})))
}
test('持续移动或逐步漂移时屏蔽 A，B 单独匹配，原始库不变',()=>{
  for (const drift of [false,true]) {
    const rows=query(roaming({drift}))
    const m=train(rows)
    const before=JSON.stringify(m.samples)
    const r=core.infer(m,'v3-90')
    assert.deepEqual(r.heard,['B'])
    assert.equal(r.source,'fingerprint')
    assert.equal(r.areas[0].lat,26.1)
    assert.ok(!r.quiet.includes('A') && r.tips.some(t=>t.includes('可能正在移动')))
    assert.equal(JSON.stringify(m.samples),before)
    assert.equal(m.lastEvent['v3-90'].rx.A.r,-110)
    assert.equal(m.samples.length,20)
    m.lastEvent['v3-90'].missing=['A']
    delete m.lastEvent['v3-90'].rx.A
    assert.deepEqual(core.infer(m,'v3-90').missing,[])
  }
})
test('只有疑似移动中继时不画匹配圈，不影响当次可信 GPS',()=>{
  const rows=roaming({isolated:true})
  const m=train(query(rows,['A']))
  const r=core.infer(m,'v3-90')
  assert.equal(r.used,0)
  assert.equal(r.source,'none')
  assert.equal(r.areas.length,0)
  assert.equal(r.accepted,0)
  const gps=core.infer(m,'v3-1')
  assert.equal(gps.source,'gps')
  assert.equal(gps.used,0)
})
test('移动后短时停留不恢复，重新稳定后只用新段，旧样本仍能用于 B',()=>{
  const paused=train(query(roaming({recover:3})))
  assert.equal(paused.motion.A,Infinity)
  const m=train(query(roaming({recover:10})))
  assert.ok(Number.isFinite(m.motion.A) && m.motion.A>=at+10*360000)
  const r=core.infer(m,'v3-90')
  assert.equal(r.used,2)
  assert.ok(r.tips.some(t=>t.includes('恢复稳定')))
  const kept=change.filter(m.samples,m.motion,at+2*day)
  assert.equal(kept.length,40)
  assert.equal(kept.filter(p=>p.rx.B).length,40)
  assert.ok(kept.filter(p=>p.rx.A).length>=6)
  assert.ok(kept.filter(p=>p.rx.A).every(p=>p.ts>=at+10*360000))
})
test('单点、共同波动、星数不足、定时帧、单次搬迁均不当作持续移动',()=>{
  for (const rows of [roaming({single:true}),roaming({all:true}),roaming({scheduled:true}),roaming({weak:true}),data()]) {
    assert.deepEqual(Object.keys(train(rows).motion),[])
  }
})
test('中继移动判断不能使用以后才到的观测，已确认新起点优先',()=>{
  const rows=query(roaming(),['A','B'],at+3*360000+30000)
  const m=train(rows)
  assert.equal(m.motion.A,Infinity)
  assert.equal(core.infer(m,'v3-90').used,2)
  assert.deepEqual(Object.keys(train(rows,{cuts:{A:at+8*360000}}).motion),[])
  assert.deepEqual(Object.keys(train(rows,{dismissed:{A:at+9*360000}}).motion),[])
})
test('蓝牙与下载记录分批到达，历史指纹重载后仍隔离移动时段',()=>{
  const rows=roaming()
  const prior=train(rows.filter(p=>p.upDateDevice==='A'))
  const m=train(query(rows.filter(p=>p.upDateDevice==='B')),{previous:JSON.parse(JSON.stringify(prior.samples))})
  assert.deepEqual(core.infer(m,'v3-90').heard,['B'])
  const missed=train(query(rows,['A'],at+6*day))
  assert.equal(core.infer(missed,'v3-90').source,'none')
})
let wid='v3'
const storage={},files={}
const app={isLoggedIn:()=>true,getWechatId:()=>wid,globalData:{loginInfo:{username:'north'}},formatTime:()=> '2026/11/12 12:00:00'}
global.getApp=()=>app
const fs={ accessSync(p){if(!(p in files)) throw Error('missing')},
  writeFileSync(p,v){files[p]=v}, readFileSync(p){return files[p]} }
global.wx={env:{USER_DATA_PATH:'fake'},getStorageSync:k=>storage[k],setStorageSync(k,v){storage[k]=v},
  getFileSystemManager:()=>fs,showModal(o){o.success({confirm:true})}}
test('上版同名同 wechatid 的本机指纹可接续；不同农场不读旧资料',()=>{
  const key=scope.context().legacy
  const samples=train(data()).samples
  storage['rangeDeployment_'+key]=start
  files['fake/farm_samples_v2_'+scope.filePart(key)+'_0.json']=JSON.stringify({version:2,farm:key,start,points:samples})
  assert.equal(store.startTime(),start)
  assert.equal(store.read(start).length,24)
  app.globalData.loginInfo.username='co-worker'
  assert.equal(store.startTime(),start)
  assert.equal(store.read(start).length,24)
  wid='v4'
  assert.equal(store.startTime(),0)
  assert.equal(store.read(start).length,0)
  wid='v3'
})
test('页面提示、按台确认、更换登录名保留设置，切换农场后不串用',()=>{
  const cache=require('../utils/analysis-cache.js')
  cache.loadCache=(days,cb)=>cb(null,{owner:store.owner(),rows:data()})
  let p
  global.Page=page=>{p=page}
  // 离线测试只模拟原生底图，卫星图块请求不能计入日志、蓝牙或 OSS 的读写。
  wx.setStorageSync('setting_hd_map', false)
  wx.createMapContext = () => ({includePoints(){}, removeGroundOverlay(){}})
  require('../pages/range-map/range-map.js')
  p.setData=(v,cb)=>{Object.assign(p.data,v);if(cb)cb()}
  p._makeIcons=cb=>cb()
  p._refreshOverlays=()=>{}
  p._syncCloud=()=>{}
  p.onLoad({days:'7'})
  assert.match(p.data.autoInfo, /A 检测到移动，2026\/11\/11 00:00 前已排除/)
  assert.equal(p._suggestion.name, 'A')
  p.onMoveEdit({currentTarget:{dataset:{suggest:'1'}}})
  assert.equal(p.data.editDate,'2026-11-11')
  p.onMoveSave()
  assert.equal(store.cutoffs(start).A,at)
  assert.doesNotMatch(p.data.autoInfo, /A 检测到移动/)
  assert.equal(p._suggestion, null)
  assert.equal(p._model.samples.filter(x=>x.rx.A).length,10)
  app.globalData.loginInfo.username='north'
  assert.equal(store.cutoffs(start).A,at)
  wid='v4'
  assert.equal(store.cutoffs(start).A,undefined)
})
console.log(count+' 项中继变化测试通过')
