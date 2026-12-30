// node scripts/test-range-preview.cjs — 同一个小程序进程的重复打开、重启及失效场景。
const assert = require('node:assert/strict')
const core = require('../utils/position-converge.js')
const logs = require('../utils/analysis-cache.js')
const preview = require('../utils/range-preview.js')
const store = require('../utils/range-store.js')
const cloud = require('../utils/range-cloud.js')
const saved = {}, files = {}
const now = Date.UTC(2026,11,26,12)
let user = 'v3', reads = 0, trains = 0, estimates = 0, downloads = 0, count = 0
const app = {globalData:{loginInfo:{username:'test'}},isLoggedIn:()=>true,getWechatId:()=>user,
  formatTime:()=> '2026/12/26 12:00:00'}
global.getApp=()=>app
const fs = {
  statSync(k){if(!(k in files)) throw Error('missing');return {lastModifiedTime:1000,size:files[k].length}},
  accessSync(k){if(!(k in files))throw Error('missing')},
  writeFileSync(k,v){files[k]=v},readFileSync(k){this.accessSync(k);return files[k]},
  readFile(o){ if(!(o.filePath in files))return o.fail(Error('missing'));reads++;o.success({data:files[o.filePath]}) },
  writeFile(o){files[o.filePath]=o.data;if(o.success)o.success()},
  unlink(o){delete files[o.filePath];o.success()}
}
global.wx={env:{USER_DATA_PATH:'fake'},getStorageSync:k=>saved[k],setStorageSync(k,v){saved[k]=v},
  getFileSystemManager:()=>fs,downloadFile(){downloads++},createMapContext(){return {includePoints(){}}}}
const origTrain=core.train,origInfer=core.infer
core.train=(...args)=>{trains++;return origTrain(...args)}
core.infer=(...args)=>{estimates++;return origInfer(...args)}
let template
global.Page=p=>{template=p}
// 离线测试只模拟原生底图，卫星图块请求不能计入日志、蓝牙或 OSS 的读写。
wx.setStorageSync('setting_hd_map', false)
require('../pages/range-map/range-map.js')
const rows=[]
for(let i=0;i<10000;i++){
  const point=i%2?'26.12000':'26.14500'
  const raw=['5','v3-'+(i%17),point+',109.39001',82,12,'T09',i%999+1,''].join('|')
  for(const k of ['A','B','C'])rows.push({_ts:now-(10001-i)*60000,lorastr:raw,upDateDevice:k,rssi:i%2?-75:-100,snr:4})
}
rows[29999]={_ts:now,lorastr:'2|v3-7|12345|96|35',upDateDevice:'A',rssi:-75,snr:5}
const save = () => logs.saveCache(7,rows,err=>assert.ifError(err))
const open = (id='v3-7')=>{
  const p={...template,data:{...template.data}}
  p.setData=(v,cb)=>{Object.assign(p.data,v);if(cb)cb()}
  p._syncCloud=()=>{}
  p.onLoad({deviceId:id})
  return p
}
function check(name,fn){fn();count++;console.log('OK',name)}
let first
check('从设备详情进入，首开分析三万条，关闭高清地图时不下载卫星图块',()=>{
  save()
  first=open()
  assert.equal(first.data.selectedId,'v3-7')
  assert.equal(first.data.result.sourceText,'信号匹配')
  assert.equal(first.data.markers.length,1)
  assert.equal(downloads,0)
  console.log(first.data.timing)
  first.onUnload()
})
check('重复进入不读完整日志，不重复训练与推算，保持原结果',()=>{
  const p=open()
  assert.deepEqual([reads,trains,estimates],[1,1,1])
  assert.deepEqual(p.data.result,first.data.result)
  assert.deepEqual(p.data.circles,first.data.circles)
  assert.equal(p.data.cloudBadge,'测试中，未上传')
  console.log(p.data.timing)
})
check('高清地图开启时只请求卫星图块，不重新训练或下载日志',()=>{
  const before=[reads,trains,estimates], urls=[]
  const original=wx.downloadFile, context=wx.createMapContext
  wx.setStorageSync('setting_hd_map',true)
  wx.downloadFile=o=>{urls.push(o.url);o.fail()}
  wx.createMapContext=()=>({includePoints(){},addGroundOverlay(o){o.success()},removeGroundOverlay(){}})
  try {
    const p=open()
    assert.ok(urls.length>0 && urls.length<=25)
    assert.ok(urls.every(url=>/^https:\/\/p[0-3]\.map\.gtimg\.com\/sateTiles\//.test(url)))
    assert.deepEqual([reads,trains,estimates],before)
    p.onUnload()
  } finally {
    wx.setStorageSync('setting_hd_map',false)
    wx.downloadFile=original
    wx.createMapContext=context
  }
})
check('重启后读小摘要，切到未计算设备才按需分析',()=>{
  preview.forget()
  const p=open()
  assert.deepEqual([reads,trains,estimates],[1,1,1])
  assert.deepEqual(p.data.result,first.data.result)
  assert.ok(p._preview.disk)
  console.log('模拟重启',p.data.timing)
  p.onDeviceChange({detail:{value:p.data.deviceLabels.indexOf('v3-2')}})
  assert.equal(p.data.selectedId,'v3-2')
  assert.deepEqual([reads,trains,estimates],[2,2,2])
})
check('同秒同大小重新下载，结果随最新信号变化',()=>{
  rows[29999].rssi=-99
  save()
  const p=open()
  assert.notDeepEqual(p.data.circles,first.data.circles)
  assert.equal(trains,3)
})
check('部署、云端合并、忽略提示和移动中继后重新计算',()=>{
  const start=now-7*86400000
  store.setStart(start)
  const p=open()
  assert.equal(trains,4)
  open()
  assert.equal(trains,4)
  store.commit(start,p._model.samples)
  open()
  assert.equal(trains,5)
  store.dismiss(start,'A',now-50000)
  open()
  assert.equal(trains,6)
  store.markChange(start,'A',now-10000)
  open()
  assert.equal(trains,7)
})
check('切换农场不会复用另一农场的结果，源文件消失时不显示旧圈',()=>{
  user='v4'
  assert.equal(open().data.noCache,true)
  user='v3'
  delete files[logs.cachePath(7)]
  const p=open()
  assert.equal(p.data.noCache,true)
  assert.equal(p.data.result,null)
})
check('损坏或过期结果不能当成有效位置',()=>{
  save()
  open()
  preview.forget()
  const prev=Object.keys(files).find(k=>k.includes('range_view_'))
  files[prev]='{'
  const old=trains
  open()
  assert.equal(trains,old+1)
  preview.forget()
  files[prev]=JSON.stringify({...JSON.parse(files[prev]),fetchedAtMs:1})
  open()
  assert.equal(trains,old+2)
})
check('详情页没有缓存可直达数据分析，返回后自动重新检查',()=>{
  user='v8'
  const p=open('v8-1')
  let target=''
  wx.navigateTo=o=>{target=o.url}
  global.getCurrentPages=()=>[{route:'pages/index/index'},p]
  p.onGoDownload()
  assert.equal(target,'/pages/data-analysis/data-analysis')
  logs.saveCache(1,[{...rows[0],lorastr:'5|v8-1|26.12000,109.39001|82|12|T09|1|'}],err=>assert.ifError(err))
  p.onShow()
  assert.equal(p.data.selectedId,'v8-1')
  assert.equal(p.data.noCache,false)
})
console.log(count+' 项页面性能测试通过')
