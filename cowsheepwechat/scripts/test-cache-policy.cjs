// node scripts/test-cache-policy.cjs — 全程使用内存数据和模拟请求，不访问实际设备、云端或手机。
const assert = require('node:assert/strict')
const storage = {}, files = {}, requests = []
let owner = 'v3', page
const app = {globalData:{loginInfo:{username:'demo'}},getWechatId:()=>owner,
  formatTime:()=> '2026/12/30 16:00:00',isLoggedIn:()=>true}
global.getApp = () => app
global.Page = p => {page=p}
global.wx = {
  env:{USER_DATA_PATH:'mock'},
  getStorageSync:k=>structuredClone(storage[k]),
  setStorageSync:(k,v)=>{storage[k]=structuredClone(v)},
  removeStorageSync:k=>{delete storage[k]},
  request:r=>requests.push(r),
  onBLECharacteristicValueChange(){},
  getFileSystemManager:()=>({
    statSync(k){ if(!files[k]) throw Error('missing');return {size:files[k].length, lastModifiedTime:1} },
    writeFile(o){ files[o.filePath]=o.data; o.success() },
    readFile(o){ if(files[o.filePath])o.success({data:files[o.filePath]});else o.fail() }
  }),
  showToast(){},hideLoading(){},showLoading(){}
}
const c=require('../config/data-cache.js')
const ble=require('../utils/ble-manager.js')
const logs=require('../utils/analysis-cache.js')
const preview=require('../utils/range-preview.js')
const id='v3-13', via='v3-114', time='2026/12/30 14:00:00'
const ts=new Date(time).getTime()
function row(id,lorastr,when=time,relay=via){
  return {primaryKey:[{name:'deviceId',value:id}],attributes:[
    {columnName:'time',columnValue:when},{columnName:'lorastr',columnValue:lorastr},
    {columnName:'upDateDevice',columnValue:relay},{columnName:'visible',columnValue:true}]}
}
const point=row(id,'5|v3-13|26.15,109.34|80|1|')
const failed=row(id,'1|v3-13|0,0|79|1|','2026/12/30 14:01:00')
function respond(r,data,statusCode=200){
  r.success({statusCode,data:{status:statusCode===200?'success':'error',data}})
  if(r.complete)r.complete()
}
function reply(data,statusCode){respond(requests.shift(),data,statusCode)}
function load(method,rows){
  let result
  c[method]((value,ok)=>{assert.equal(ok,true);result=value},true)
  reply(rows)
  return result
}
storage.bt_lora_rx_cache=[
  {text:'[LORA RX] 5|v3-13|26.20,109.52|60|1 dev=v3-113',owner:'wid:v3',ts:ts-60000},
  {text:'[LORA RX] 5|v3-15|26.30,109.62|70|1 dev=v3-112',owner:'wid:v3',ts},
  {text:'[LORA RX] 2|v3-13|100|21|3 dev=v3-113',owner:'wid:v3',ts:ts+120000},
  {text:'[LORA RX] 8|v3-13|info|99 dev=v3-114',owner:'wid:v3',ts:ts+240000},
  {text:'[LORA RX] 2|v4-1|100|72|3 dev=v4-101',owner:'wid:v4',ts},
  {text:'[LORA RX] 5|v30-1|26.33,109.66|70|1 dev=v30-105',ts}
]
const tables=[
  ['getDeviceList',[point],'recordList'],['getDeviceGpsAll',[point],'gpsList'],
  ['getDeviceSyncAll',[row(id,'2|v3-13|123456|85|1')],'syncMap'],
  ['getDeviceConfigAll',[row(id,'6|v3-13|15,0M,3t,6|')],'configMap'],
  ['getRoadListFromCache',[{route_id:'r',roadinfo:'p'}],'roadList'],
  ['getPlaceListFromCache',[{place_id:'p',placename:'n'}],'placeList'],
  ['getLivestockList',[{primaryKey:[{name:'cowsheep_id',value:'a'}],attributes:[{columnName:'rename',columnValue:'羊'}]}],'livestockList']
]
for(const [method,rows,key] of tables){
  const result=load(method,rows)
  assert.equal(Object.keys(result[key]).length,1,method)
  let fallback,success
  c[method]((d,ok)=>{fallback=d;success=ok},true)
  reply([],502)
  assert.equal(success,false)
  assert.deepEqual(fallback,result)
  owner='v4'
  let got
  c[method](d=>{got=d})
  assert.equal(requests.length,1,method)
  reply([])
  assert.equal(Object.keys(got[key]).length,0,method)
  owner='v3'
  let restored
  c[method](d=>{restored=d})
  assert.deepEqual(restored,result)
  assert.equal(requests.length,0)
}
console.log('OK 农场隔离、合法空表与异常响应')
c.setHomeSelectedDevice(id)
c.setMapSelectedDevice(id)
let stale=0
c.getDeviceGpsAll(()=>stale++,true)
const late=requests.shift()
owner='v4'
assert.equal(c.getHomeSelectedDevice(),'')
assert.equal(c.getMapSelectedDevice(),'')
respond(late,[point])
assert.equal(stale,0)
assert.equal(c.getCachedDeviceGps(id),null)
c.setHomeSelectedDevice('v4-5')
owner='v3'
assert.equal(c.getHomeSelectedDevice(),id)
let finished=0
c.getDeviceGpsAll(()=>finished++,true)
c.getDeviceGpsAll(()=>finished++,true)
assert.equal(requests.length,1)
reply([failed])
assert.equal(finished,2)
assert.equal(c.getCachedDeviceGps(id).ts,ts)
const newer = {ts:ts+60000,rawTime:'2026/12/30 14:01:00',lorastr:'5|v3-13|26.25,109.14|60|1'}
assert.equal(c.setCachedDeviceGps(id,newer),true)
load('getDeviceGpsAll',[point])
assert.equal(c.getCachedDeviceGps(id).ts,newer.ts)
load('getDeviceGpsAll',[])
assert.equal(c.getCachedDeviceGps(id),null)
c.recoverGps([id])
assert.equal(requests.length,0)
load('getDeviceGpsAll',[failed])
c.recoverGps([id])
assert.equal(requests[0].data.action,'getDeviceLogbyId')
assert.equal(requests[0].data.info.type,1)
reply([failed,point])
assert.equal(c.getCachedDeviceGps(id).ts,ts)
assert.equal(c.getCachedDeviceGps(id).historical,true)
c.invalidateDeviceList()
assert.equal(c.getCachedDeviceGps(id).ts,ts)
console.log('OK 位置只向新更新，清空的行不补查，定位失败单独回查历史')
ble.init()
assert.equal(ble.getLoraRxLatestByDevice()[id].ts,ts+120000)
assert.equal(ble.getLoraRxLatestValidGps(id).upDateDevice,'v3-113')
assert.equal(ble.getLoraRxList().length,4)
require('../pages/map/map.js')
const map=page
map._cacheRev=c.cacheRevision()
map._deviceGpsList=[c.getCachedDeviceGps(id)]
map._deviceInfoMap={[id]:{visible:true},'v3-15':{visible:true}}
map._renderDeviceMarkers=map._applyAllMarkers=()=>{}
map._applyBleLatestGps(false)
assert.equal(map._deviceGpsList.length,2)
assert.equal(map._deviceGpsList.find(r=>r.deviceId===id).ts,ts)
assert.equal(c.getCachedDeviceGps('v3-15').upDateDevice,'v3-112')
require('../pages/device/device.js')
const merged=page._buildMergedList(c.getFarmDeviceCache(),c.peek('deviceSyncCache'),{},c.peek('deviceGpsCache'))
assert.equal(merged[0].battery,'21')
assert.equal(merged[0].lastReportTs,ts+120000)
owner='v4'
assert.equal(ble.getLoraRxList().length,1)
assert.equal(c.getCachedDeviceLastBattery(id),'')
ble.clearAllCache()
owner='v3'
assert.equal(ble.getLoraRxList().length,4)
console.log('OK 地图逐台合并、信号来源、最新电量与状态帧过滤')
const older=logs.flattenRow(point)
const recent=logs.flattenRow(row(id,'2|v3-13|100|21|3','2026/12/30 14:02:00'))
logs.saveCache(7,[older],e=>assert.ifError(e))
const token=preview.stamp(7,0,{},'')
logs.saveCache(1,[recent,older],e=>assert.ifError(e))
assert.notEqual(preview.stamp(7,0,{},''),token)
let view
logs.loadForRange(7,logs.parseWallTime(app.formatTime()),(err,data)=>{assert.ifError(err);view=data})
assert.equal(view.rows.length,2)
assert.equal(view.rows[0].lorastr,recent.lorastr)
assert.equal(JSON.parse(files[logs.cachePath(7)]).rows.length,1)
const fresh = {deviceId:id, upDateDevice:via,rawTime:'2026/12/30 15:40:00',
  lorastr:'2|v3-13|100|19|4',msgType:'2',rssi:-80,snr:4}
c.rememberReports(id,[fresh,{...fresh,upDateDevice:'v3-113',rssi:-90}])
require('../pages/range-map/range-map.js')
page._relaySet={}
page._start=0
page._ble=page._readBle()
const supplemented=page._withRecent(view.rows)
assert.equal(supplemented.filter(r=>r.lorastr===fresh.lorastr).length,2)
assert.equal(page._withRecent(supplemented).length,supplemented.length)
owner='v4'
assert.equal(c.recentReports().length,0)
owner='v3'
let offline
c.getDeviceGpsAll((d,ok)=>{offline={d,ok}},true)
requests.shift().fail({errMsg:'offline'})
assert.equal(offline.ok,false)
assert.equal(offline.d.gpsList.find(r=>r.deviceId===id).ts,ts)
delete app.globalData.deviceGpsCache
assert.equal(c.getCachedDeviceGps(id).ts,ts)
storage['rangeRevision_wid:v3']=22
c.getDeviceGpsAll(()=>stale++,true)
c.clearCache()
reply([point])
assert.equal(stale,0)
assert.equal(c.getCachedDeviceGps(id),null)
assert.equal(c.getCachedDeviceLastBattery(id),'')
assert.equal(c.recentReports().length,0)
assert.equal(ble.getLoraRxList().length,4)
assert.equal(storage['rangeRevision_wid:v3'],22)
assert.ok(files[logs.cachePath(7)])
owner='v4'
assert.equal(c.getHomeSelectedDevice(),'v4-5')
assert.equal(ble.getLoraRxList().length,0)
assert.equal(requests.length,0)
console.log('OK 跨天数日志合并、摘要失效、清理范围与迟到回调')
