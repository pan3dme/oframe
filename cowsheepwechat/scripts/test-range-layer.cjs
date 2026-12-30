// node scripts/test-range-layer.cjs — 合成农场和内存缓存，无网络请求。
const assert = require('node:assert/strict')
const core = require('../utils/position-converge.js')
const layer = require('../utils/range-layer.js')
const logs = require('../utils/analysis-cache.js')
const preview = require('../utils/range-preview.js')
const store = require('../utils/range-store.js')
const {wgs84ToGcj02} = require('../utils/coord-transform.js')
const now = Date.UTC(2026,11,26,12), start=now-86400000
const rows = []
for (let i=0; i<60; i++) {
  const point = i%2 ? '26.12000' : '26.14500'
  const lorastr = ['5','v3-7',point+',109.39001',80,12,'T09',i].join('|')
  const row={_ts:now-(61-i)*300000,lorastr,upDateDevice:'A',rssi:i%2 ? -70 : -109,snr:5}
  rows.push(row, {...row})
  if (i%2) rows.push({...row,upDateDevice:'B',rssi:-93})
}
rows.push({...rows[0],_ts:now-300000,lorastr:'5|v3-8|26.18000,109.39001|80|12|T09|7'})
rows.push({_ts:now,lorastr:'2|v3-9|123456|95|7',upDateDevice:'A',rssi:-70,snr:5})
const model = core.train({rows},7,{start,until:now})
let count=0
function test(name,run) { run(); count++; console.log('OK',name) }
test('每次上报只计一条，按全场合并，地图只转换一次坐标，待积累点单独标识',()=>{
  const before=JSON.stringify(model)
  const l=layer.build(model,now)
  assert.equal(l.sites.length,3)
  assert.equal(l.sites[0].n,30)
  assert.equal(l.sites[1].signals.B.r,-93)
  assert.equal(l.sites[2].ready,false)
  assert.equal(l.sites[0].longitude,wgs84ToGcj02(109.39001,26.145).lng)
  assert.equal(layer.shade(l.sites[0],0),'amber')
  assert.equal(layer.shade(l.sites[2],0),'cool')
  assert.equal(layer.render(l,3,'B').total,1)
  assert.equal(layer.shade(l.sites[0],3,'A'),'cool')
  assert.equal(layer.shade(l.sites[1],3,'A'),'green')
  assert.equal(JSON.stringify(model),before)
})
test('不使用超过 90 天、已掩蔽或持续移动的中继信号',()=>{
  assert.equal(layer.build(model,now+91*86400000).sites.length,0)
  const l=layer.build({...model,motion:{A:Infinity}},now)
  assert.deepEqual(l.relays,['B'])
  assert.equal(l.sites.length,1)
  assert.deepEqual(layer.build({...model,changes:[{name:'B',ts:now}]},now).relays,['A'])
})
test('同帧的移动中继被屏蔽后，仍按时间顺序核对固定中继的数据',()=>{
  const l=layer.build({...model,motion:{A:Infinity}},now)
  const q=layer.targets(l)
  assert.equal(q.length,30)
  assert.ok(q.every((p,i)=>!p.rx.A && p.rx.B && (!i || p.ts<q[i-1].ts)))
  while(l.done<q.length) layer.checkNext(l)
  assert.equal(l.sites[0].checked,30)
  assert.equal(model.samples.filter(p=>p.rx.A).length,61)
  const mixed=layer.targets(layer.build({...model,changes:[{name:'B',ts:now}]},now))
  assert.equal(mixed.length,61)
  assert.ok(mixed.every((p,i)=>!p.rx.B && p.rx.A && (!i || p.ts<mixed[i-1].ts)))
})
test('回测以实际采样位置归组，未匹配算未命中，命中率与首选点误差可不同',()=>{
  const l=layer.build(model,now)
  assert.equal(layer.shade(l.sites[0],1),'gray')
  const total=layer.targets(l).length
  assert.equal(total,61)
  while (l.done<total) layer.checkNext(l)
  assert.equal(l.sites[0].checked,30)
  assert.ok(l.sites[0].errors.length<30)
  assert.equal(layer.shade(l.sites[2],1),'gray')
  assert.equal(layer.shade(l.sites[0],2),'green')
  const sample={ready:true,checked:10,hits:9,errors:[10,20,30,40,200,201]}
  assert.equal(layer.shade(sample,1),'green')
  assert.equal(layer.shade(sample,2),'red')
  assert.equal(layer.shade({...sample,hits:5},1),'red')
  assert.equal(layer.shade({...sample,hits:8},1),'amber')
})
test('大量区域按视野合并显示，不虚构中心，缩放后可查看更多点',()=>{
  const sites=Array.from({length:1000},(_,i)=>({id:i,latitude:26+i*0.0001,longitude:109,n:i+1}))
  const all=layer.render({sites},0)
  assert.ok(all.markers.length<=100)
  assert.equal(all.total,1000)
  const close=layer.render({sites},0,'',{southwest:{latitude:25.99999,longitude:108.99},
    northeast:{latitude:26.00095,longitude:109.01}})
  assert.equal(close.markers[0].latitude,26)
  assert.ok(close.visible===10 && close.markers.length>1)
})
const storage={},files={},queue=new Map()
let wid='v3', template, modal, reads=0, timer=0, frame, toast
const app={globalData:{loginInfo:{username:'farm'}},getWechatId:()=>wid,isLoggedIn:()=>true,
  formatTime:()=> '2026/12/26 12:00:00'}
global.getApp=()=>app
const fs={
  accessSync(k){if(!(k in files))throw Error('missing')},
  statSync(k){this.accessSync(k);return {size:files[k].length,lastModifiedTime:1}},
  readFileSync(k){this.accessSync(k);return files[k]},writeFileSync(k,v){files[k]=v},
  readFile(o){if(!(o.filePath in files))return o.fail(Error('missing'));reads++;o.success({data:files[o.filePath]})},
  writeFile(o){files[o.filePath]=o.data;if(o.success)o.success()}
}
global.wx={getStorageSync:k=>storage[k],setStorageSync(k,v){storage[k]=v},env:{USER_DATA_PATH:'fake'},
  getFileSystemManager:()=>fs,showModal(o){modal=o},showToast(o){toast=o},
  createMapContext(){return {includePoints(o){frame=o.points},getRegion(o){o.success({southwest:frame[0],northeast:frame[1]})}}}}
global.setTimeout=fn=>{queue.set(++timer,fn);return timer}
global.clearTimeout=id=>queue.delete(id)
function flush(){while(queue.size){const [k,fn]=queue.entries().next().value;queue.delete(k);fn()}}
global.Page=p=>{template=p}
// 离线测试只模拟原生底图，卫星图块请求不能计入日志、蓝牙或 OSS 的读写。
wx.setStorageSync('setting_hd_map', false)
require('../pages/range-map/range-map.js')
function open(){
  const p={...template,data:{...template.data}}
  p.setData=(v,cb)=>{Object.assign(p.data,v);if(cb)cb()}
  p._syncCloud=()=>{}
  p.onLoad({deviceId:'v3-9'})
  return p
}
const pick=value=>({detail:{value}})
test('默认无额外分析，切换四种图层、点位详情和返回设备不改动原有圈',()=>{
  logs.saveCache(7,rows,err=>assert.ifError(err))
  const p=open()
  assert.equal(p.data.layerOpen,false)
  assert.ok(!p._layer)
  const original=p.data.markers, circles=p.data.circles
  assert.ok(circles.length)
  p.onOpenLayer()
  assert.equal(p.data.layerOpen,true)
  assert.equal(p._layer.done,0)
  assert.equal(p.data.circles.length,0)
  assert.ok(p.data.markers.every(m=>m.id>=1000 && !m.callout))
  p.onMarkerTap({detail:{markerId:1001}})
  assert.match(modal.content,/B.*-93 dBm/)
  p.onLayerMode(pick(3))
  p.onLayerRelay(pick(1))
  assert.equal(p.data.markers.length,1)
  p.onLayerMode(pick(1))
  flush()
  assert.equal(p._layer.done,61)
  p.onLayerMode(pick(2))
  assert.equal(queue.size,0)
  p.onRegionChange({type:'end',causedBy:'drag'})
  p.onCloseLayer()
  assert.deepEqual(p.data.markers,original)
  assert.deepEqual(p.data.circles,circles)
  assert.equal(p.data.selectedId,'v3-9')
})
test('重启使用摘要，点开图层才读原日志，退出停止回测，切换农场清空图层',()=>{
  preview.forget()
  const prior=reads
  const p=open()
  assert.ok(p._preview.disk)
  assert.equal(reads,prior)
  p.onOpenLayer()
  assert.equal(reads,prior+1)
  p.onLayerMode(pick(1))
  p.onCloseLayer()
  flush()
  assert.equal(p._layer.done,0)
  p.onOpenLayer()
  assert.equal(reads,prior+1)
  p.onLayerMode(pick(2))
  wid='v30'
  p.onShow()
  flush()
  assert.equal(p._layer,null)
  assert.equal(p.data.layerOpen,false)
  assert.deepEqual(p.data.markers,[])
  assert.deepEqual(p.data.layerRelays,[])
  wid='v3'
})
test('无日志时可直接查看已恢复的本场指纹，空库提示，不新增云端写入',()=>{
  delete files[logs.cachePath(7)]
  store.setStart(start)
  const p=open()
  p.onOpenLayer()
  assert.equal(p.data.layerBusy,false)
  assert.match(toast.title,/同步蓝牙/)
  store.save(start,model.samples)
  const before=JSON.stringify(files)
  p.onOpenLayer()
  assert.equal(p._layer.sites.length,3)
  assert.equal(JSON.stringify(files),before)
})
console.log(count+' 项指纹图层测试通过')
