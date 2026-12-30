// node scripts/test-range-cloud.cjs
// 使用模拟微信文件系统和内存 OSS。测试不加载项目的真实 OSS 配置，也不连接互联网。
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const vm = require('node:vm')
const hour = 3600000
const day = 24 * hour
let now = Date.UTC(2026,11,26)
const start = now - 30 * day
Date.now = () => now
const conf = { region: 'oss-test', bucket: 'mock', accessKeyId: 'mock', accessKeySecret: 'mock-secret' }
let values = {}, files = {}, objects = {}, owner = '农场A', signedIn = true
let temp = 0, reads = 0, writes = 0, offline = false, denied = false, failed = false, changeAfterRead = false
const read = k => { if (!(k in files)) throw Error('missing'); return files[k] }
const local = { accessSync: read, readFileSync: read, writeFileSync(k,v){ files[k] = v },
  statSync(k){ return {size: Buffer.byteLength(read(k))} }, unlinkSync(k){ delete files[k] } }
const sign = data => crypto.createHmac('sha1',conf.accessKeySecret).update(data).digest('base64')
let loginName = 'user-1'
global.getApp = () => ({getWechatId:()=>owner, isLoggedIn:()=>signedIn, globalData:{loginInfo:{username:loginName}}})
global.wx = {
  env:{ USER_DATA_PATH:'local' }, getFileSystemManager:()=>local,
  getStorageSync:k=>values[k], setStorageSync(k,v){values[k]=v},
  arrayBufferToBase64:b=>Buffer.from(b).toString('base64'),
  downloadFile(o) {
    reads++
    if(offline) return o.fail({errMsg:'offline'})
    const u=new URL(o.url), query=u.searchParams
    const k = u.pathname.slice(1)
    assert.equal(+query.get('Expires'),Math.floor(now/1000)+180)
    assert.equal(query.get('Signature'),sign('GET\n\n\n'+query.get('Expires')+'\n/mock/'+k))
    assert.equal(u.hostname,'mock.oss-test.aliyuncs.com')
    const path='temp'+temp++
    const part=!!o.header.Range
    files[path] = !(k in objects) ? '<Error><Code>NoSuchKey</Code></Error>' :
      part ? objects[k].slice(0,256) : objects[k]
    o.success({tempFilePath:path,statusCode:denied?403:!(k in objects)?404:part?206:200})
    if(changeAfterRead){ owner='switched';changeAfterRead=false }
  },
  uploadFile(o) {
    const f=o.formData
    const policy=JSON.parse(Buffer.from(f.policy,'base64').toString())
    assert.equal(f.signature,sign(f.policy))
    if(f.key.startsWith('device/')){
      assert.equal(f['x-oss-object-acl'],'public-read')
      return o.success({statusCode:200})
    }
    assert.ok(f.key.startsWith('range-backups/v1/'))
    assert.ok(!f.key.includes(owner))
    assert.equal(f['x-oss-object-acl'],'private')
    assert.ok(policy.conditions.some(x=>x.key===f.key))
    assert.ok(policy.conditions.some(x=>x['x-oss-object-acl']==='private'))
    if (failed) return o.success({statusCode:403})
    objects[f.key]=read(o.filePath)
    writes++
    o.success({statusCode:204})
  }
}
const name = require.resolve('../utils/oss-upload.js')
const mod={exports:{}}
vm.runInNewContext(fs.readFileSync(name,'utf8'),{module:mod,require:id=>{
  assert.equal(id,'../config/oss-config.js')
  return conf
},wx, Date})
require.cache[name]={id:name,filename:name,loaded:true,exports:mod.exports}
const store = require('../utils/range-store.js')
const sync = require('../utils/range-cloud.js')
const remote = require('../utils/range-oss.js')
const core = require('../utils/position-converge.js')
const sample = n => core.train({rows:[{
  _ts:start+n*hour,lorastr:'5|牛1|26.10001,109.20001|85|10|T08|'+n+'|',
  upDateDevice:'v3-101', rssi:-96, snr:5
}]},7,{start,until:now}).samples[0]
const add = n => store.save(start,store.read(start).concat(sample(n)))
const clearLocal = () => {files={};values={}}
const reset = () => {clearLocal();objects={};reads=0;writes=0;owner='农场A';signedIn=true}
let count=0
async function check(label,fn) {
  await fn()
  assert.ok(!Object.keys(files).some(k=>k.startsWith('temp')||k.includes('range_upload_')))
  console.log('OK',label)
  count++
}

async function main(){
  await check('图片继续公开，备份目录限制及真实签名格式',async()=>{
    assert.equal(await mod.exports.uploadToOSS('photo','device/photo.jpg','device/'),
      'https://mock.oss-test.aliyuncs.com/device/photo.jpg')
    assert.throws(()=>mod.exports.rangeReadUrl('device/not-backup'))
    assert.throws(()=>mod.exports.uploadRangeFile('f','device/not-backup'))
    const body='s'.repeat(1048576)
    assert.equal(mod.exports.rangeDigest(body),crypto.createHash('sha1').update(body).digest('hex'))
  })
  await check('未登录不访问，共址或空库不上传',async()=>{
    signedIn=false
    await sync.sync()
    assert.equal(reads,0)
    signedIn=true
    await sync.sync()
    const r=reads
    await sync.sync()
    assert.equal(reads,r)
    store.setStart(start)
    await sync.sync()
    assert.equal(writes,0)
  })
  await check('第一批立即备份，并发操作只上传一份',async()=>{
    add(1)
    const results=await Promise.all([sync.sync(),sync.sync(),sync.sync()])
    assert.equal(results[0].last,now,JSON.stringify(results))
    assert.equal(writes,1)
    assert.equal((await sync.history()).length,1)
  })
  await check('满 24 小时才自动上传；无变动、重复打开不上传',async()=>{
    const r=reads
    add(2)
    now+=day-1
    assert.ok((await sync.sync()).pending)
    assert.equal(reads,r)
    assert.equal(writes,1)
    now++
    await sync.sync()
    assert.equal(writes,2)
    now+=day
    await sync.sync()
    await sync.sync(true)
    assert.equal(writes,2)
  })
  await check('清理手机后恢复部署与全部指纹，不回传空库',async()=>{
    clearLocal()
    const r=await sync.sync()
    assert.ok(r.changed)
    assert.equal(store.startTime(),start)
    assert.equal(store.read(start).length,2)
    assert.equal(writes,2)
  })
  await check('离线本地保留，失败一小时内不重试',async()=>{
    now+=day
    add(3)
    offline=true
    const r=await sync.sync()
    assert.equal(r.error,true)
    offline=false
    const rr=reads
    now+=hour-1
    await sync.sync()
    assert.equal(reads,rr)
    assert.equal(store.read(start).length,3)
    now++
    await sync.sync()
    assert.equal(writes,3)
  })
  await check('只有明确确认的手动备份才跳过 24 小时，最多保留四份',async()=>{
    for(let i=4;i<=7;i++){
      add(i); now+=10000
      await sync.sync()
      assert.equal(writes,i-1)
      await sync.sync(true)
      assert.equal(writes,i)
    }
    const h=await sync.history()
    assert.deepEqual(h.map(x=>x.count),[7,6,5,4])
    assert.equal(Object.keys(objects).length,4)
    await sync.restore(h[3])
    assert.equal(store.read(start).length,7)
  })
  await check('读权限不足或上传失败保留本地文件和所有云版本',async()=>{
    add(8);now+=day
    const data=JSON.stringify(objects)
    denied=true
    assert.equal((await sync.sync()).error,true)
    denied=false;failed=true
    assert.equal((await sync.sync(true)).error,true)
    failed=false
    assert.equal(store.read(start).length,8)
    assert.equal(JSON.stringify(objects),data)
  })
  await check('跨账号和同步中途切换账号均不写回',async()=>{
    owner='other'
    await sync.sync()
    assert.equal(store.startTime(),0)
    assert.equal(writes,7)
    owner='农场A';changeAfterRead=true
    await sync.sync(true)
    assert.equal(store.startTime(),0)
    assert.equal(writes,7)
    owner='农场A'
  })
  await check('同一部署两台手机合并并去重，服从云端最后备份时间',async()=>{
    reset()
    store.setStart(start)
    add(1);add(2)
    await sync.sync()
    clearLocal()
    store.setStart(start)
    add(2);add(3)
    const r=await sync.sync()
    assert.equal(r.pending,true)
    assert.equal(writes,1)
    assert.equal(store.read(start).length,3)
    now+=day
    await sync.sync()
    assert.equal(writes,2)
    clearLocal()
    await sync.sync()
    assert.equal(store.read(start).length,3)
  })
  await check('其他部署不混入；可选版本恢复起点',async()=>{
    const h=await sync.history()
    clearLocal()
    store.setStart(start+hour)
    store.save(start+hour,[sample(12)])
    now+=day
    assert.ok((await sync.sync()).conflict)
    assert.equal(writes,2)
    await sync.restore(h[0])
    assert.equal(store.startTime(),start)
    assert.equal(store.read(start).length,3)
  })
  await check('损坏快照拒绝恢复，保留本地，可选上一版',async()=>{
    const h=await sync.history()
    const k=Object.keys(objects).find(k=>k.endsWith('/'+h[0].slot+'.jsonl'))
    objects[k]=objects[k].replace('26.10001','27.10001')
    await assert.rejects(sync.restore(h[0]))
    assert.equal(store.read(start)[0].lat,26.10001)
    clearLocal()
    const r=await sync.sync()
    assert.equal(r.error,true)
    await sync.restore(h[1])
    assert.equal(store.read(start).length,2)
  })
  await check('6000 条完整回读，临时文件清理，拒绝早于部署起点的数据',async()=>{
    reset()
    const p=sample(1)
    const points=Array.from({length:6000},(_,i)=>({...p,ts:p.ts+i*10000,end:p.ts+i*10000}))
    assert.throws(()=>remote.pack(owner,start+day,points,now))
    store.setStart(start)
    store.save(start,points)
    const r=await sync.sync()
    assert.equal(r.last,now)
    clearLocal()
    await sync.sync()
    assert.equal(store.read(start).length,6000)
  })
  await check('只清理文件、保留设置，当天自动恢复且不重复上传',async()=>{
    reset()
    store.setStart(start)
    add(1);add(2)
    await sync.sync()
    files={}
    now+=1000
    const restored=await sync.sync()
    assert.equal(restored.changed,true)
    assert.equal(store.read(start).length,2)
    assert.equal(writes,1)
    files={}
    sync.markMissing(start)
    add(3)
    assert.ok((await sync.sync()).pending)
    assert.equal(store.read(start).length,3)
    assert.equal(writes,1)
  })
  await check('换部署时保留旧版本，不同部署的坐标不会合并',async()=>{
    reset()
    store.setStart(start);add(1);await sync.sync()
    const next=start+day
    store.setStart(next)
    sync.markDeployment(next)
    store.save(next,[sample(40)])
    assert.ok((await sync.sync()).pending)
    assert.equal(writes,1)
    now+=day
    await sync.sync()
    const history=await sync.history()
    assert.equal(history.length,2)
    assert.equal(history[0].start,next)
    assert.equal(history[0].count,1)
    assert.equal(history[1].start,start)
    clearLocal()
    await sync.sync()
    assert.equal(store.startTime(),next)
    assert.equal(store.read(next).length,1)
  })
  await check('同一 wechatid 共用云库，不同农场隔离',async()=>{
    reset()
    loginName='north'
    store.setStart(start);add(1)
    await sync.sync()
    const north=(await sync.history())[0]
    loginName='south'
    assert.equal(store.startTime(),start)
    assert.equal((await sync.history()).length,1)
    add(2);await sync.sync()
    assert.equal(writes,1)
    owner='农场B'
    assert.equal(store.startTime(),0)
    assert.equal((await sync.history()).length,0)
    await assert.rejects(sync.restore(north))
    store.setStart(start);add(2)
    await sync.sync()
    assert.equal(writes,2)
    clearLocal()
    await sync.sync()
    assert.equal(store.read(start)[0].ts,sample(2).ts)
    owner='农场A'
    await sync.sync()
    assert.equal(store.read(start)[0].ts,sample(1).ts)
  })
  await check('移动界线随备份恢复，回读老版本不重新引入旧中继',async()=>{
    reset()
    store.setStart(start); add(1);add(4)
    await sync.sync()
    const old=(await sync.history())[0]
    store.markChange(start,'v3-101',start+3*hour)
    now+=day
    await sync.sync()
    clearLocal()
    await sync.sync()
    assert.equal(store.cutoffs(start)['v3-101'],start+3*hour)
    assert.equal(store.read(start).length,1)
    await sync.restore(old)
    assert.equal(store.read(start).length,1)
    store.markChange(start,'v3-101',start+5*hour)
    now+=day
    await sync.sync()
    clearLocal()
    await sync.sync()
    assert.equal(store.read(start).length,0)
    assert.equal(store.cutoffs(start)['v3-101'],start+5*hour)
  })
  await check('同一登录身份可接续旧版 OSS 指纹并备份到农场目录',async()=>{
    reset()
    const ctx=require('../utils/farm-scope.js').context()
    const snap=remote.pack(ctx.legacy,start,[sample(2)],now-2*day)
    await remote.upload(ctx.legacy,0,snap)
    const r=await sync.sync()
    assert.ok(r.changed)
    assert.equal(store.read(start).length,1)
    assert.equal((await sync.history()).length,1)
    assert.equal(writes,2)
  })
  await check('云状态区分试用、未备份、已备份、待同步和失败，核验不写入',async()=>{
    reset()
    assert.equal(sync.status().label,'测试中，未上传')
    store.setStart(start)
    add(1)
    assert.ok(!sync.status().last)
    await sync.sync()
    assert.equal(sync.status().label,'已备份')
    assert.equal(sync.status().count,1)
    const v=await sync.verify()
    assert.equal(v.matches,true)
    assert.equal(v.count,1)
    assert.equal(v.time,now)
    add(2)
    const r=await sync.sync()
    assert.ok(r.pending)
    assert.equal(sync.status().label,'有更新待备份')
    assert.equal(sync.status().next,now+day)
    assert.equal((await sync.verify()).matches,false)
    assert.equal(writes,1)
    offline=true
    await sync.sync(true)
    assert.equal(sync.status().label,'同步失败')
    assert.equal(sync.status().last,now)
    await assert.rejects(sync.verify())
    offline=false
    assert.equal(writes,1)
    const k=Object.keys(objects)[0]
    objects[k]=objects[k].replace('26.10001','27.10001')
    await assert.rejects(sync.verify())
  })
  await check('共址测试读失败不误报上传失败，提示可定位且无签名泄露',async()=>{
    reset()
    const get=wx.downloadFile
    wx.downloadFile=o=>o.fail({errMsg:'downloadFile:fail url not in domain list '+o.url})
    const r=await sync.sync()
    assert.equal(writes,0)
    assert.ok(r.error)
    assert.equal(sync.status().label,'测试中，未上传')
    assert.match(r.message,/downloadFile.*mock\.oss-test\.aliyuncs\.com/)
    assert.doesNotMatch(r.message,/Signature|Expires|mock-secret|OSSAccessKeyId/)
    wx.downloadFile=get
  })
  await check('手动读写只发测试标记，私有上传失败和读回失败分别显示',async()=>{
    reset()
    const snapshot=remote.pack(sync.current(),start,[sample(1)],now-day)
    await remote.upload(sync.current(),0,snapshot)
    const formal=Object.keys(objects)[0]
    const before=objects[formal]
    const method=await sync.probe()
    assert.equal(method,'downloadFile')
    assert.equal((await sync.history()).length,1)
    const probe=Object.keys(objects).find(k=>k!==formal)
    assert.equal(Object.keys(objects).length,2)
    assert.deepEqual(Object.keys(JSON.parse(objects[probe])).sort(),['check','time'])
    failed=true
    await assert.rejects(sync.probe(),/私有上传失败.*403/)
    failed=false;denied=true
    await assert.rejects(sync.probe(),/私有上传成功，读回失败.*403/)
    denied=false
    assert.equal(objects[formal],before)
    assert.equal(store.startTime(),0)
    assert.equal(Object.keys(files).length,0)
  })
  await check('404 未确认对象不存在、403 签名错误和超时均不覆盖原备份',async()=>{
    reset()
    store.setStart(start);add(1)
    const get=wx.downloadFile
    wx.downloadFile=o=>o.success({statusCode:404,data:'<Code>NoSuchBucket</Code>'})
    assert.match((await sync.sync(true)).message,/存储空间不存在/)
    wx.downloadFile=o=>o.success({statusCode:403,data:'<Code>SignatureDoesNotMatch</Code>'})
    assert.match((await sync.sync(true)).message,/签名校验失败/)
    wx.downloadFile=o=>o.fail({errMsg:'downloadFile:fail timeout'})
    assert.match((await sync.sync(true)).message,/超时/)
    assert.equal(writes,0)
    wx.downloadFile=get
  })
  await check('downloadFile 域名未配置但 request 允许时，备份并读回成功',async()=>{
    reset()
    const get=wx.downloadFile
    let req=0
    wx.downloadFile=o=>o.fail({errMsg:'downloadFile:fail url not in domain list'})
    wx.request=o=>{
      req++
      const path=new URL(o.url).pathname.slice(1)
      const s=objects[path]
      if(!s) return o.success({statusCode:404,data:'<Code>NoSuchKey</Code>'})
      o.success({statusCode:o.header.Range?206:200,data:o.header.Range?s.slice(0,256):s})
    }
    store.setStart(start);add(5)
    assert.equal((await sync.sync()).last,now)
    assert.ok((await sync.verify()).matches)
    assert.equal(writes,1)
    assert.ok(req>0)
    wx.request=o=>o.fail({errMsg:'request:fail url not in domain list'})
    await assert.rejects(sync.verify(),/downloadFile 和 request/)
    wx.downloadFile=get
    assert.ok((await sync.verify()).matches)
    delete wx.request
  })
  await check('无下载缓存也可恢复；页面同步与版本选择不触发额外写入',async()=>{
    reset()
    store.setStart(start);add(2);await sync.sync()
    clearLocal()
    const cache=require('../utils/analysis-cache.js')
    const saved=cache.loadCache
    cache.loadCache=(d,cb)=>cb(null,null)
    const app=getApp()
    app.formatTime=()=> '2026/12/26 00:00:00'
    app.globalData={loginInfo:{username:loginName}}
    global.getApp=()=>app
    let page
    global.Page=p=>{page=p}
    // 离线测试只模拟原生底图，卫星图块请求不能计入日志、蓝牙或 OSS 的读写。
    wx.setStorageSync('setting_hd_map', false)
    wx.createMapContext = () => ({includePoints(){}, removeGroundOverlay(){}})
    require('../pages/range-map/range-map.js')
    page.setData=(patch,cb)=>{Object.assign(page.data,patch);if(cb)cb()}
    page._makeIcons=cb=>cb()
    page.onLoad({days:'7'})
    await new Promise(done=>setImmediate(done))
    assert.equal(page._start,start)
    assert.equal(page.data.noCache,true)
    assert.ok(page.data.cloudText.includes('恢复'))
    assert.equal(page.data.cloudBusy,false)
    assert.equal(writes,1)
    assert.equal(page.data.cloudCount,1)
    wx.showModal=o=>o.success({confirm:false})
    page.onCloudTest()
    assert.equal(writes,1)
    await page.onVerifyCloud()
    assert.ok(page.data.verifyText.includes('与本机一致'))
    assert.equal(writes,1)
    let choices
    wx.showActionSheet=o=>{choices=o.itemList}
    await page.onHistory()
    assert.equal(choices.length,1)
    assert.equal(writes,1)
    cache.loadCache=saved
  })
  console.log(count+' 项云端备份测试通过')
}
main().catch(e=>{ console.error(e);process.exitCode=1 })
