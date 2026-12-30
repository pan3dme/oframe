// node scripts/test-range-ble.cjs  在内存里模拟微信缓存、蓝牙通知和范围页。
const assert = require('node:assert/strict')
const store = require('../utils/range-store.js')
const logs = require('../utils/analysis-cache.js')
const ble = require('../utils/ble-manager.js')
const preview = require('../utils/range-preview.js')
const core = require('../utils/position-converge.js')
const { snapshot } = require('../utils/range-ble.js')
const now = Date.UTC(2026, 11, 26, 12)
const storage = { setting_ble_sound: false }, files = {}
let user = 'v3', notify, template, count = 0
const app = { globalData: { loginInfo: { username: 'test' } },
  isLoggedIn: () => true, getWechatId: () => user, formatTime: () => '2026/12/26 12:00:00' }
global.getApp = () => app
const fs = {
  accessSync(k) { if (!(k in files)) throw Error('missing') },
  statSync(k) { this.accessSync(k); return { size: files[k].length, lastModifiedTime: 1 } },
  readFileSync(k) { this.accessSync(k); return files[k] },
  writeFileSync(k,v) { files[k] = v },
  readFile(o) { if (!(o.filePath in files)) return o.fail(Error('missing')); o.success({data: files[o.filePath]}) },
  writeFile(o) { files[o.filePath] = o.data; if (o.success) o.success() }
}
global.wx = {
  env: { USER_DATA_PATH: 'fake' }, getFileSystemManager: () => fs,
  getStorageSync: k => storage[k], setStorageSync(k,v) { storage[k] = v },
  removeStorageSync(k) { delete storage[k] }, createMapContext: () => ({includePoints(){}}),
  onBLECharacteristicValueChange(fn) { notify = fn }, openBluetoothAdapter(o) { o.success() },
  createBLEConnection(o) { o.success() }, getBLEDeviceServices() {}
}
global.Page = p => { template = p }
// 离线测试只模拟原生底图，卫星图块请求不能计入日志、蓝牙或 OSS 的读写。
wx.setStorageSync('setting_hd_map', false)
require('../pages/range-map/range-map.js')
function open(days) {
  const p = { ...template, data: {...template.data} }
  p.setData = (v, cb) => { Object.assign(p.data, v); if (cb) cb() }
  p._syncCloud = () => {}
  p.onLoad({deviceId: 'v3-5', days})
  return p
}
function check(name, fn) { fn(); count++; console.log('OK', name) }
const raw = '5|v3-5|26.12000,109.39001|82|12|T09|6|'
const line = (t, dev = 'v3-110', r = -86, body = raw, prefix = '[LORA RX]') =>
  prefix + ' ' + body + ' dev=' + dev + ' t=' + t + ' rssi=' + r + ' snr=-1.5'
const send = (...lines) => notify({ value: ble.textToAb(lines.join('\r\n')) })
const ts = now / 1000 - 60
const read = () => snapshot(now, 7, 0, Object.create(null))
check('未连接时读取历史蓝牙缓存，过滤跨农场、时钟错误及缺少原始中继的记录', () => {
  storage.bt_lora_rx_cache = [line(ts), {text:line(ts), owner:'wid:v30'}, line(ts,'R',-80,raw.replace('v3-','v30-')),
    line(ts,'R',-80,raw.replace('v3-5','cow')), line(0), line(12), line(ts+600), line(ts-8*86400),
    line(ts).replace('dev=v3-110',''), line(ts).replace(/t=\d+/,''), line(ts,'v3-5')]
  const rows = read().rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0]._ts, ts * 1000)
  assert.equal(rows[0].lorastr, raw)
  assert.equal(rows[0].upDateDevice, 'v3-110')
  assert.equal(rows[0].time, '2026-12-26 11:59:00')
  assert.equal(rows[0].snr,'-1.5')
  assert.equal(open().data.result.lastTime, '2026/12/26 11:59:00')
  ble.init()
  assert.equal(read().rows.length, 1)
  ble.clearAllCache()
  assert.equal(open().data.noCache, true)
  ble.connect('A', 'v3-110-433')
})
check('缓存回放保留原始时间，转发末跳不能充当定位器信号', () => {
  send(line(ts, 'v3-111', -30, raw, '[RELAY]'))
  const p = open()
  assert.equal(p._model.lastEvent['v3-5'].rx['v3-111'].r, null)
  assert.equal(p._model.samples.length, 0)
  assert.equal(p.data.result.sourceText, '本次 GPS')
  assert.match(p.data.cacheInfo, /不使用中继间信号/)
  send(line(ts*1000, 'v3-111', -91), line(ts-2*86400,'v3-111',-99))
  p.onShow()
  assert.equal(p._model.samples.length, 2)
  assert.equal(p._model.lastEvent['v3-5'].rx['v3-111'].r, -91)
  assert.equal(open(1)._model.samples.length, 1)
})
check('蓝牙独立训练两个区域，依据最后一条对时信号估计，旧记录后补不抢最新位置', () => {
  ble.clearAllCache()
  const lines = []
  for (let i = 0; i < 20; i++) {
    const point = i%2 ? '26.14500' : '26.12000'
    lines.push(line(ts - 100*(i+1), 'v3-110', i%2 ? -115 : -75, raw.replace('26.12000', point)))
  }
  send(line(ts,'v3-110',-75,'2|v3-5|12345678|95|6|'), ...lines)
  const p = open()
  assert.equal(p.data.result.sourceText,'信号匹配')
  assert.equal(p._model.samples.length,20)
  assert.equal(p.data.result.lastTime,'2026/12/26 11:59:00')
  assert.match(p.data.cacheInfo,/蓝牙 21 条/)
  preview.forget()
  assert.match(open().data.timing,/复用结果/)
  ble.clearAllCache()
  p.onShow()
  assert.equal(p.data.noCache,true)
  assert.equal(p.data.result,null)
})
check('网上下载与蓝牙同帧同中继补全信号，保留其他中继，原下载缓存不变', () => {
  const row = logs.flattenRow({time:'2026/12/26 11:59:00',lorastr:raw.slice(0,-1),upDateDevice:'v3-110',rssi:-86})
  logs.saveCache(7, [row], err => assert.ifError(err))
  const before = files[logs.cachePath(7)]
  open()
  send(line(ts+2), line(ts+2), line(ts+3,'v3-112',-100))
  const p = open()
  assert.equal(p._model.stats.batches,1)
  assert.equal(p._model.stats.repeated,2)
  assert.equal(p._model.samples.length,1)
  assert.deepEqual(p._model.samples[0].rx['v3-110'], {r:-86,s:-1.5})
  assert.equal(p._model.samples[0].rx['v3-112'].r,-100)
  assert.equal(files[logs.cachePath(7)],before)
  assert.match(open().data.timing,/复用结果/)
})
check('蓝牙预搜早报与网上定时帧复用同一坐标时只训练一次', () => {
  ble.clearAllCache()
  send(line(ts-120, 'v3-110', -80, raw.replace('T09','P09')))
  const periodic = raw.replace('5|v3-', '1|v3-').replace('T09','A09')
  const p = core.train({rows: read().rows.concat({
    _ts: ts*1000, upDateDevice:'v3-112', lorastr:periodic, rssi:-100
  })},7, {until:now})
  assert.equal(p.samples.length,1)
  assert.equal(p.samples[0].tag,'P')
  assert.equal(p.lastEvent['v3-5'].reused,true)
  assert.equal(p.lastEvent['v3-5'].rx['v3-112'].r,-100)
})
check('同一中继信号冲突不训练，等长缓存替换不复用旧圈', () => {
  ble.clearAllCache()
  send(line(ts,'v3-110',-86))
  assert.equal(open()._model.samples.length,1)
  ble.clearAllCache()
  send(line(ts,'v3-110',-88))
  assert.equal(open()._model.samples.length,0)
})
check('按连接时账号隔离，非前缀设备重连前不会转入新农场', () => {
  user='v4'
  send(line(ts,'R',-78,raw.replace('v3-5','cow')))
  assert.equal(storage['bt_lora_rx_cache_wid:v3'][0].owner,'wid:v3')
  assert.equal(open().data.noCache,true)
  assert.equal(ble.getLoraRxList().some(r=>r.owner==='wid:v3'),false)
  ble.clearAllCache()
  user='v3'
  assert.equal(read().rows.length,2)
})
check('已移动中继的旧蓝牙信号不进入历史指纹，重复分析不会重复留样', () => {
  ble.clearAllCache()
  const start = now - 3600000
  store.setStart(start)
  store.markChange(start, 'v3-111', now-30000)
  send(line(ts,'v3-111',-90), line(ts,'v3-112',-100), line(ts-4000))
  open()
  const saved = store.read(start)
  assert.equal(saved.length,1)
  assert.deepEqual(Object.keys(saved[0].rx).sort(),['v3-110','v3-112'])
  send(line(ts,'v3-112',-100))
  open()
  assert.deepEqual(store.read(start),saved)
  const latest = core.train({rows:read().rows},7,{start,previous:saved,cuts:store.cutoffs(start),until:now})
  assert.equal(latest.samples.length,1)
})
console.log(count + ' 项蓝牙范围测试通过')
