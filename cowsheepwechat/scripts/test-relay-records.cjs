// 本地模拟小程序页面、农场账号与请求回调，不读写线上数据库。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const records = require('../utils/relay-records.js')
const display = require('../utils/record-display.js')
const relay = 'v3-114', source = 'v3-5', ctx = {wid:'v3', key:'wid:v3'}
const filter = {wid:'v3',relay,type:0,includeSelf:false,sourceId:''}
const frame = (auto_id, deviceId = source, tag = 5) => ({
  auto_id:String(auto_id), deviceId, upDateDevice:relay, time:'2026-12-30 15:01:01',
  lorastr:[tag,deviceId,'31.21,103.52',99,1].join('|'), rssi:0, snr:0
})
const lines = [
  {text:'[RELAY] 5|v3-5|31.21,103.52|99|1 dev=v3-114 rssi=-71 snr=-1.5', ts:8, owner:ctx.key},
  {text:'[LORA RX] 2|v3-5|300|99|2 dev=v3-114 rssi=0 snr=0', ts:10},
  {text:'[LORA RX] 2|v30-5|300|99|2 dev=v3-114', ts:11},
  {text:'[LORA RX] 2|v3-5|300|99|2 dev=v3-114', owner:'wid:v30',ts:12},
  {text:'[LORA RX] 2|v3-5|300|99|2 dev=v3-1140',ts:13},
  {text:'[LORA RX] 2|v3-5|300|99|2',ts:14}
]
lines.push(lines[0])
const ble = {
  getLoraRxList:()=>lines, getCachedRecords:()=>[],
  loraBizPrefix:s=>s.includes('[RELAY]')?'[RELAY]':'[LORA RX]',
  getLoraRxEffectiveTs:r=>r.ts, getLoraRxEffectiveRawTime:r=>String(r.ts)
}
const bt = records.cached(ble,ctx,filter,{})
assert.equal(bt.length,2)
assert.equal(bt[0].time,'10')
assert.equal(bt[0].rssi,'0')
assert.equal(bt[1].snr,'-1.5')
assert.equal(bt[1].signalLabel,'中继间')
assert.equal(records.cached(ble,ctx,{...filter,type:1},{}).length,1)
assert.equal(records.isRelay({ProductKey:'-'}),false)
assert.equal(records.normalize(frame(1,relay),filter,{}),null)
assert.equal(records.normalize(frame(1,'v30-1'),filter,{}),null)
assert.equal(records.normalize({...frame(1),deviceId:'v3-6'},filter,{}),null)
assert.equal(records.normalize({...frame(1),upDateDevice:'v3-1140'},filter,{}),null)
assert.equal(records.normalize(frame(1),filter,{}).snr,'0')
for (const pair of ['0.0,0.0','-91.2,109.2','20.0,181.0','3,5','3.5x,4.2','']) {
  assert.equal(records.coordinates('1|v3-5|'+pair+'|99|1'),null)
}
assert.equal(records.coordinates('1|v3-5|30,102|88|','wechat').lng,102)
assert.equal(records.validList({data:[]}),true)
assert.equal(records.validList({data:{data:[]}}),true)
assert.equal(records.validList({data:{status:'error',data:[]}}),false)
assert.equal(records.validList({statusCode:502,data:[]}),false)
const devices = [{deviceId:relay, ProductKey:'test',rename:'山顶'}, {deviceId:source,rename:'羊5'}, {deviceId:'v30-5'}]
const cache = { getDeviceList:cb=>cb({recordList:devices}), getCachedDeviceSyncRecord:()=>null, cacheType8FromRecords(){} }
let level=1, current=ctx
const app = {globalData:{api_device_Url:'mock'},getUserLevel:()=>level,getWechatId:()=>current.wid,formatTime:()=>''}
const farm = {context:()=>current,same:c=>!!c && c.key===current.key}
let calls=[], nav=[], tips=[]
const storage={}
const wx = global.wx = {
  request(req){calls.push(req);return {abort(){req.fail()}}},
  navigateTo:({url})=>nav.push(url),showToast:t=>tips.push(t),hideLoading(){},showLoading(){},
  getStorageSync:k=>storage[k],setStorageSync(k,v){storage[k]=v}
}
function page(name='relay-records') {
  let p
  const file = path.join(__dirname,'../pages',name,name+'.js')
  const deps={'relay-records.js':records,'record-display.js':display,'farm-scope.js':farm,'data-cache.js':cache,'ble-manager.js':ble}
  vm.runInNewContext(fs.readFileSync(file,'utf8'),{
    Page:x=>{p=x},require:n=>deps[path.basename(n)]||{},wx,getApp:()=>app,console:{log(){},error(){}}
  })
  p.setData=(obj,cb)=>{Object.assign(p.data,obj);if(cb)cb()}
  p.options={} // 微信在页面实例上保留 options
  return p
}
const tap=id=>({currentTarget:{dataset:{id,index:0}}})
const tapIndex=index=>({currentTarget:{dataset:{index}}})
const change=value=>({detail:{value}})
const reply=(data,nextCursor='',req=calls.at(-1))=>req.success({statusCode:200,data:{status:'success',data,nextCursor,hasMore:!!nextCursor}})
const open=(deviceId=relay)=>{const p=page();p.onLoad({deviceId});return p}
level=2
assert.ok(open().data.blocked)
level=1
assert.ok(open('v30-114').data.blocked)
assert.ok(open(source).data.blocked)
assert.equal(calls.length,0)
const p=open()
assert.equal(calls[0].data.action,'getRelayLogs')
assert.equal(calls[0].data.info.includeSelf,false)
assert.equal(p.data.alias,'山顶')
assert.equal(p.data.choices.length,2)
reply([],'500:v3-6')
assert.ok(p.data.more)
p.loadMore()
assert.equal(calls.at(-1).data.info.cursor,'500:v3-6')
reply([frame(1),frame(2),frame(1),frame(1,'v3-6')],'300:v3-6')
assert.equal(p.data.shown,3)
assert.equal(p.data.devices,2)
// 与设备记录一致的整卡点击跳转：tag=1/5 使用 coordinates() 解析并跳同一个 location-map
assert.equal(records.normalize(frame(1),filter,{}).upDateDevice,relay)
const beforeNav=nav.length
p.onRecordTap(tap())
assert.equal(nav.length,beforeNav+1)
assert.equal(nav.at(-1),'/pages/location-map/location-map?lat=31.21&lng=103.52&deviceId=v3-5' +
  '&time=2026-12-30%2015%3A01%3A01&lorastr=5%7Cv3-5%7C31.21%2C103.52%7C99%7C1&upDateDevice=v3-114')
const goodRow=p.data.rows[0]
p.data.rows[0]=Object.assign({},goodRow,{raw:'5|v3-5|0.0,0.0|99|1'})
p.onRecordTap(tap())
assert.equal(nav.length,beforeNav+1)
assert.equal(tips.at(-1).title,'该记录无有效坐标')
p.data.rows[0]=goodRow
const oldRow1=p.data.rows[1]
p.data.rows[1]=Object.assign({},oldRow1,{tag:'2',raw:'2|v3-5|1787230505|93|2'})
p.onRecordTap(tapIndex(1))
assert.equal(nav.length,beforeNav+1)
p.data.rows[1]=oldRow1
p.loadMore()
calls.at(-1).fail()
assert.equal(p.data.shown,3)
assert.ok(p.data.error)
p.retry()
assert.equal(calls.at(-1).data.info.cursor,'300:v3-6')
reply([frame(2),frame(3)])
assert.equal(p.data.shown,4)
p.onType(tap(2))
const old=calls.at(-1)
p.onType(tap(1))
reply([frame(4),frame(5,source,2)])
reply([frame(6,source,2)],'',old)
assert.equal(p.data.rows[0].tag,'5')
assert.equal(p.data.shown,1)
p.onSelf(change(true))
p.onDevice(change(p.data.choices.findIndex(x=>x.id===relay)))
assert.equal(calls.at(-1).data.info.sourceId,relay)
reply([frame(8,relay),frame(9)])
assert.equal(p.data.shown,1)
assert.ok(p.data.rows[0].self)
p.onSelf(change(false))
assert.equal(calls.at(-1).data.info.sourceId,'')
const late=calls.at(-1)
p.onChannel(tap('ble'))
reply([frame(10)],'',late)
assert.equal(p.data.rows[0].snr,'-1.5')
p.onChannel(tap('cloud'))
for(let i=0;i<4;i++){
  if(i)p.loadMore()
  reply(Array.from({length:20},(_,j)=>frame(20*i+j)),(400-20*i)+':v3-5')
}
assert.equal(p.data.shown,80)
assert.equal(p.data.chunks,2)
p.prevSection()
const anchor=p.data.anchor
p.nextSection()
assert.notEqual(p.data.anchor,anchor)
p.refresh()
current={wid:'v30',key:'wid:v30'}
reply([frame(8)])
assert.ok(p.data.blocked)
assert.equal(p.data.rows.length,0)
current=ctx
const home=page('index')
Object.assign(home.data,{selectedDeviceId:relay,deviceInfo:devices[0]})
home.onFeatureBtnTap(tap('forwarded'))
assert.match(nav.at(-1),/relay-records\?deviceId=v3-114/)
home.onFeatureBtnTap(tap('records'))
assert.match(nav.at(-1),/mode=records/)
const count=nav.length
home.data.deviceInfo=devices[1]
home.onFeatureBtnTap(tap('forwarded'))
assert.equal(nav.length,count)
const detail=page('device-detail')
Object.assign(detail.data,{deviceId:source,recordType:1})
const offline=detail._buildOfflineRecords()
assert.equal(offline[0].msgType,'5')
assert.equal(offline[0].snr,'-1.5')
for(const screen of [home,detail]){
  const rec=screen._parseRecords([{...frame(5,source,2),snr:null,rssi:null}])[0]
  assert.equal(rec.snr,'')
  assert.equal(rec.rssi,'')
}
// 设备记录与转发记录共用同一坐标判定，无效定位右下角提示「无有效坐标」
const parsed=detail._parseRecords([frame(1),{...frame(2),lorastr:'2|v3-5|1787230505|93|2'},
  {...frame(3),lorastr:'1|v3-5|0.0,0.0|82|60'}])
assert.equal(parsed.find(r=>r.lorastr.includes('31.21,103.52')).noFix,false)
assert.equal(parsed.find(r=>r.msgType==='2').noFix,false)
assert.equal(parsed.find(r=>r.lorastr.includes('0.0,0.0')).noFix,true)
assert.equal(detail._buildCacheRecordItem({lorastr:'5|v3-5|0.0,0.0|82|60',rssi:'-66',snr:3},0).noFix,true)
assert.equal(detail._buildCacheRecordItem({lorastr:'5|v3-5|26.52956,109.39065|82|559',rssi:'-66',snr:7},0).noFix,false)
const add=page('device')
add.data.addDeviceId=source
add.onAddConfirm()
calls.at(-1).success({statusCode:200,data:{status:'error',msg:'设备已存在'}})
assert.equal(tips.at(-1).icon,'none')
assert.equal(add.data.showAddModal,true)
home._doSubmitRelayGps(relay,'31.21,103.52')
calls.at(-1).success({statusCode:500,data:{status:'error'}})
assert.equal(tips.at(-1).icon,'none')
assert.ok(records.writeOK({data:{status:'success',msg:'日志已保存，部分快照未更新'}},'坐标已设置'))
assert.equal(tips.at(-1).icon,'none')
assert.ok(records.writeOK({data:'{"status":"success"}'},'已保存'))
assert.equal(tips.at(-1).icon,'success')
// 对时信息按全局「显示转换」开关换算，配色与设备记录页共用同一套算法
const syncRow = (id) => ({auto_id:String(id), deviceId:source, upDateDevice:relay,
  time:'2026-12-30 15:01:01', lorastr:'2|v3-5|1787230505|93|2', rssi:0, snr:0})
const conv = open()
storage['setting_show_converted'] = true
conv.onShow()
reply([syncRow(99)])
assert.equal(conv.data.rows[0].displayLorastr,'2|v3-5|2026-08-20 12:55:05|93|2')
assert.equal(conv.data.rows[0].bgColor,display.devicePastel(relay))
assert.equal(conv.data.rows[0].nameColor,display.deviceColor(source))
assert.equal(home._buildDisplayLorastr('2|v3-5|1787230505|93|2','2'),'2|v3-5|2026-08-20 12:55:05|93|2')
assert.equal(detail._buildDisplayLorastr('2|v3-5|1787230505|93|2','2'),'2|v3-5|2026-08-20 12:55:05|93|2')
storage['setting_show_converted'] = false
conv.onShow()
assert.equal(conv.data.rows[0].displayLorastr,'2|v3-5|1787230505|93|2')
console.log('转发记录、农场隔离、筛选与翻页、缓存、坐标、显示转换和保存反馈测试通过')
