// node scripts/test-farm-scope.cjs — 本地模拟账号切换与异步回调
const assert = require('node:assert/strict')
const farm=require('../utils/farm-scope.js')
const store=require('../utils/range-store.js')
const cache=require('../utils/analysis-cache.js')
const devices=require('../config/data-cache.js')
const files={}, storage={}, requests=[]
let user, wid, signed
const gd={}
const app={globalData:gd, getWechatId:()=>wid, isLoggedIn:()=>signed,formatTime:()=> '2026/12/25 12:00:00'}
global.getApp=()=>app
const local={
  accessSync(key){ if(!files[key])throw Error('missing') },
  readFileSync(key){return files[key]},
  writeFileSync(key,value){files[key]=value},
  writeFile(o){files[o.filePath]=o.data;o.success()},
  readFile(o){if(o.filePath in files)o.success({data:files[o.filePath]});else o.fail(Error('not found'))},
  readdirSync(){return Object.keys(files).map(k=>k.slice(5))},
  unlink(o){delete files[o.filePath];o.success()}
}
global.wx={env:{USER_DATA_PATH:'fake'},getFileSystemManager:()=>local,
  getStorageSync:k=>storage[k],setStorageSync(k,v){storage[k]=v},removeStorageSync(k){delete storage[k]},
  request:o=>requests.push(o)}
function login(name,code=name==='西山'?'v4':'v3'){
  user=name;wid=code;signed=true
  gd.loginInfo={username:name,isLoggedIn:true}
  gd.serverData={data:{primaryKey:[{name:'username',value:name}]}}
}
function row(id,days=0) {
  const time='2026/12/'+(25-days)+' 11:59:00'
  return {deviceId:id,upDateDevice:'v3-101',lorastr:'5|'+id+'|26.10000,109.10000|85|12|T09|2|',rssi:-72,snr:5,time,_ts:cache.parseWallTime(time)}
}
let count=0
function check(msg,run){run();console.log('OK',msg); count++}
function load(d){let data;cache.loadCache(d,(err,p)=>{data=p});return data}
function save(d,rows){cache.saveCache(d,rows,(err)=>assert.ifError(err))}
function reply(o,data){o.success({statusCode:200,data:{status:'success',data}})}
const t=Date.UTC(2026,11,1)
check('不同 wechatid 下相同设备号独立保存和读回',()=>{
  login('东山')
  const a=cache.cachePath(7)
  save(7,[row('v3-1'),row('v3-1',4)])
  store.setStart(t)
  store.save(t,[{id:'v3-1',lat:26}])
  devices.setRangeSelectedDevice('v3-1')
  login('西山')
  assert.notEqual(cache.cachePath(7),a)
  assert.ok(!load(7))
  assert.equal(store.startTime(),0)
  assert.equal(store.read(t).length,0)
  assert.equal(devices.getRangeSelectedDevice(),'')
  store.setStart(t)
  store.save(t,[{id:'v3-1',lat:35}])
  save(7,[row('v3-7'),row('v3-7',4)])
  devices.setRangeSelectedDevice('v3-7')
  login('东山')
  assert.equal(load(7).rows[0].deviceId,'v3-1')
  assert.equal(store.read(t)[0].lat,26)
  assert.equal(devices.getRangeSelectedDevice(),'v3-1')
  login('西山')
  assert.equal(store.read(t)[0].lat,35)
  assert.equal(devices.getRangeSelectedDevice(),'v3-7')
})
check('同一 wechatid 的其他登录名接续同一农场',()=>{
  login('东山管理','v3')
  assert.equal(store.startTime(),t)
  assert.equal(store.read(t)[0].lat,26)
  assert.equal(load(7).rows[0].deviceId,'v3-1')
})
check('大缓存切分和清理只看当前农场',()=>{
  login('西山')
  cache.deriveCache(1,(err,p)=>{assert.ifError(err);assert.equal(p.rows.length,1)})
  assert.equal(load(1).rows[0].deviceId,'v3-7')
  const key=cache.cachePath(1)
  files[key]=JSON.stringify({...load(1),fetchedAtMs:1})
  login('东山')
  cache.cleanExpiredCaches()
  assert.ok(files[key])
  assert.ok(!load(1))
  cache.deriveCache(1,(err,p)=>assert.equal(p.rows[0].deviceId,'v3-1'))
  login('西山')
  cache.cleanExpiredCaches()
  assert.ok(!files[key])
})
check('未标注归属或归属不符的旧缓存不可训练',()=>{
  login('甲','v99')
  const p=cache.cachePath(7)
  files['fake/analysis_cache_7d.json']=JSON.stringify({owner:'v3',rows:[row('v3-5')],days:7,fetchedAtMs:Date.now()})
  assert.ok(!load(7))
  files[p]=files['fake/analysis_cache_7d.json']
  assert.ok(!load(7))
  files[p]=JSON.stringify({rows:[row('v3-5')],days:7,fetchedAtMs:Date.now()})
  assert.ok(!load(7))
  storage['rangeDeployment_v3']=t
  assert.equal(store.startTime(),0)
})
check('分页时换农场，迟到请求不写入另一农场',()=>{
  login('东山')
  let error
  cache.fetchAndCache(2,null,err=>{error=err})
  const first=requests.shift()
  assert.equal(first.data.info.wechatid,'v3')
  reply(first,Array.from({length:100},()=>row('v3-41')))
  const next=requests.shift()
  login('西山')
  reply(next,[row('v3-41')])
  assert.ok(error)
  assert.ok(!load(2))
  login('东山')
  assert.ok(!load(2))
})
check('拒绝 v3 和 v30 搜索前缀混淆，仍使用服务器协议字段',()=>{
  login('东山')
  cache.fetchAndCache(2,null,(err)=>assert.ifError(err))
  const req=requests.shift()
  assert.equal(req.data.info.wechatid,'v3')
  reply(req,[row('v3-20'),row('v30-9')])
  assert.deepEqual(load(2).rows.map(r=>r.deviceId),['v3-20'])
  login('东山','v5')
  assert.ok(!load(2))
})
check('设备别名和中继判定随账号切换，旧请求不会污染新账号',()=>{
  login('东山')
  devices.getDeviceList(()=>assert.fail('旧回调不能执行'),true)
  const a=requests.shift()
  login('西山')
  devices.getDeviceList(()=>{},true)
  const b=requests.shift()
  reply(b,[{deviceId:'v4-1',rename:'西山名称'}])
  reply(a,[{deviceId:'v3-1',rename:'东山名称',ProductKey:'relay'}])
  assert.equal(devices.getFarmDeviceCache().recordList[0].rename,'西山名称')
  login('东山')
  assert.equal(devices.getFarmDeviceCache(),null)
  devices.getDeviceList(()=>{})
  reply(requests.shift(),[{deviceId:'v3-1',rename:'东山名称'}])
  login('西山')
  assert.equal(devices.getFarmDeviceCache().recordList[0].rename,'西山名称')
})
check('同一页面重新显示时清除原农场地图、结果、提示和选中设备',()=>{
  login('东山')
  let page
  global.Page=p=>{page=p}
  // 离线测试只模拟原生底图，卫星图块请求不能计入日志、蓝牙或 OSS 的读写。
  wx.setStorageSync('setting_hd_map', false)
  wx.createMapContext = () => ({includePoints(){}, removeGroundOverlay(){}})
  require('../pages/range-map/range-map.js')
  page._makeIcons=cb=>cb()
  page._refreshOverlays=()=>{}
  page._syncCloud=()=>{}
  page.setData=(obj,cb)=>{Object.assign(page.data,obj);if(cb)cb()}
  page.onLoad({days:'7'})
  assert.equal(page.data.farmLabel,'东山')
  assert.equal(page.data.selectedId,'v3-1')
  assert.equal(page.data.markers.length,1)
  page.data.cloudLast='old'
  login('新农场','v5')
  page.onShow()
  assert.equal(page.data.markers.length,0)
  assert.equal(page.data.selectedId,'')
  assert.equal(page.data.cloudLast,'')
  assert.equal(page.data.result,null)
  assert.equal(page.data.farmLabel,'新农场')
  login('西山')
  page.onShow()
  assert.equal(page.data.selectedId,'v3-7')
  signed=false
  page.onShow()
  assert.equal(page.data.farmLabel,'')
  assert.equal(page.data.markers.length,0)
})
check('兼容匹配的旧缓存，旧用户名或农场不匹配时不自动导入',()=>{
  login('历史设备','v89')
  const ctx=farm.context()
  const old=cache.cachePath(7,ctx.legacy)
  files[old]=JSON.stringify({days:7,owner:ctx.legacy,fetchedAtMs:Date.now(),rows:[row('v89-38')]})
  assert.equal(load(7).owner,ctx.key)
  login('历史设备','v90')
  assert.ok(!load(7))
  login('另一个登录名','v89')
  assert.ok(!load(7))
})
check('未登录、身份不完整或登录主键不一致时拒绝读写',()=>{
  login('东山')
  signed=false
  assert.equal(store.owner(),'')
  assert.equal(store.startTime(),0)
  assert.throws(()=>store.setStart(t))
  assert.ok(!load(7))
  cache.fetchAndCache(7,null,err=>assert.ok(err))
  assert.equal(requests.length,0)
  signed=true
  gd.loginInfo.username='西山'
  assert.equal(farm.context(),null)
  login('东山','')
  assert.equal(store.owner(),'')
})
check('重新下载命中已缓存部分即停止，只合并新增记录',()=>{
  login('东山')
  const at=(id,time)=>{const r=row(id);r.time=time;r._ts=cache.parseWallTime(time);return r}
  save(1,[at('v3-10','2026/12/25 11:50:00'),at('v3-11','2026/12/25 11:49:00')])
  let result
  cache.fetchAndCache(1,null,(err,p)=>{assert.ifError(err);result=p})
  const req=requests.shift()
  assert.equal(req.data.info.wechatid,'v3')
  reply(req,[
    at('v3-12','2026/12/25 11:59:00'),
    at('v3-13','2026/12/25 11:58:00'),
    at('v3-10','2026/12/25 11:50:00'),
    at('v3-11','2026/12/25 11:49:00')
  ])
  assert.equal(requests.length,0,'命中已缓存记录后不再继续翻页')
  assert.equal(result.incremental,true)
  assert.deepEqual(result.rows.map(r=>r.deviceId),['v3-12','v3-13','v3-10','v3-11'])
  assert.equal(load(1).rows.length,4)
  // 强制全量下载仍可从头拉取并覆盖缓存
  cache.fetchAndCache(1,null,(err,p)=>{assert.ifError(err);result=p},{force:true})
  reply(requests.shift(),[at('v3-14','2026/12/25 11:57:00')])
  assert.equal(result.incremental,false)
  assert.deepEqual(result.rows.map(r=>r.deviceId),['v3-14'])
})
check('数据分析页重新下载显示增量更新提示',()=>{
  login('东山')
  let page
  global.Page=p=>{page=p}
  require('../pages/data-analysis/data-analysis.js')
  page.setData=obj=>Object.assign(page.data,obj)
  page.data.days=1
  page.onRefreshTap()
  const at=(id,time)=>{const r=row(id);r.time=time;r._ts=cache.parseWallTime(time);return r}
  reply(requests.shift(),[at('v3-15','2026/12/25 11:59:00'),at('v3-14','2026/12/25 11:57:00')])
  assert.equal(requests.length,0)
  assert.match(page.data.result.summary,/增量更新，命中已缓存部分即停止/)
})
console.log(count+' 项农场隔离测试通过')
