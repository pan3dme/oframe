// No network or Bluetooth calls. Run with node scripts/test-dtu-routing.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const project = path.resolve(__dirname, '..')
const codec = require(path.join(project, 'utils/time-window-codec.js'))
const locatorBatch = require(path.join(project, 'utils/locator-batch.js'))
const relayInfo = require(path.join(project, 'utils/relay-info.js'))
const rows = [
  { deviceId: 'v3-108', ProductKey: 'mock1', DeviceName: 'one' },
  { deviceId: 'v3-10', rename: '牛一' },
  { deviceId: 'v3-109', ProductKey: 'mock2', DeviceName: 'two' },
  { deviceId: 'v3-11', ProductKey: '-' },
  { deviceId: 'v3-110', ProductKey: 'mock3' },
  { deviceId: 'v3-108', ProductKey: 'mock1', DeviceName: 'one' },
  { deviceId: '-' }, { deviceId: '' }
]
const change = value => ({ detail: { value } })
const choose = index => ({ currentTarget: { dataset: { index } } })
const duration = minutes => ({ currentTarget: { dataset: { minutes } } })
const packets = []
let ble = {}, sheet, modal, cacheReads = 0
const wx = {
  showToast() {}, showLoading() {}, hideLoading() {}, hideKeyboard() {},
  getStorageSync: () => 15, setStorageSync() {},
  showActionSheet(opts) { sheet = opts },
  showModal(opts) { modal = opts },
  request(opts) {
    assert.equal(opts.data.action, 'com')
    packets.push([opts.data.deviceName, JSON.parse(opts.data.msg)])
    opts.success({ statusCode: 200, data: { ok: true } })
  }
}
const manager = {
  init() {}, subscribe() {}, getState: () => ble,
  send(msg, ok) { packets.push(['BLE', JSON.parse(msg)]); ok() }
}
function load(name = 'dtu-cmd', selected = 'v3-11', records = rows) {
  const file = path.join(project, 'pages', name, name)
  const cache = {
    getDeviceList: cb => cb({ recordList: records }),
    getCachedDeviceConfig() { cacheReads++; return null },
    refreshDeviceConfigAll() {}
  }
  let p
  vm.runInNewContext(fs.readFileSync(file + '.js', 'utf8'), {
    Page: options => { p = options }, wx, clearTimeout, setTimeout, console: { log() {}, error() {} },
    getApp: () => ({ getWechatId: () => 'mock', globalData: { serverData: { data: { mapcenter: '30.12345,109.39087' } } } }),
    require: name => name.includes('relay-info') ? relayInfo : name.includes('locator-batch') ? locatorBatch : name.includes('ble-manager') ? manager : name.includes('codec') ? codec : cache
  })
  for (const [, handler] of fs.readFileSync(file + '.wxml', 'utf8').matchAll(/(?:bind|catch)(?:tap|input|change)="(\w+)"/g)) {
    assert.equal(typeof p[handler], 'function', handler)
  }
  p.setData = patch => Object.assign(p.data, patch)
  p.onLoad({ deviceId: selected })
  if (p.onShow) p.onShow()
  return p
}
function blocked(page) {
  modal = null
  page.onSend()
  assert.equal(modal, null)
  assert.equal(packets.length, 0)
}
const p = load()
const d = p.data
assert.equal(d.deviceList[d.deviceIndex].deviceId, 'v3-11')
assert.equal(d.batchMode, false)
assert.equal(d.relayDeviceList.length, 3)
assert.equal(d.deviceList.length, 3)
p.onQuickPre5()
sheet.success({ tapIndex: 0 })
p.onSend()
const single = { cmd: 'pre5', value: 1, time: 15, deviceId: 'v3-11' }
assert.deepEqual(packets.splice(0), [['one', single], ['two', single]])
p.onRelayChange(change('1'))
p.onSend()
assert.deepEqual(packets.splice(0), [['one', single]])
p.onDeviceChange(change('0'))
assert.equal(d.batchMode, true)
assert.deepEqual(JSON.parse(d.cmdText), { cmd: 'pre5', value: 1 })
p.onSend()
modal.success({ confirm: false })
assert.equal(packets.length, 0)
function sendBatch(value, gateways, stop = false, risk = false) {
  modal = null
  if (stop) p.onStopBatch()
  else p.onSend()
  assert(modal, d.cmdText)
  assert.equal(packets.length, 0)
  if (risk) assert.match(modal.title, /高风险/)
  modal.success({ confirm: true })
  assert.deepEqual(packets.splice(0), gateways.map(([name, id]) =>
    [name, { cmd: 'batch', value, time: stop ? 0 : d.batchMinutes, deviceId: id, ...(name === 'BLE' ? { fwd: d.bleForward ? 1 : 0 } : {}) }]))
}
const one = [['one', 'v3-108']]
const all = [...one, ['two', 'v3-109']]
sendBatch('pre5,1', one)
p.onBatchDuration(duration(60))
p.onBatchDuration(duration(15))
assert.equal(d.batchMinutes, 60)
p.onRelayChange(change('0'))
sendBatch('pre5,1', all)
p.onQuickPre5()
sheet.success({ tapIndex: 1 })
sendBatch('pre5,0', all)
p.onQuickPre5()
sheet.success({ tapIndex: 2 })
sendBatch('info,12', all)
p.onQuickConfig()
assert.equal(cacheReads, 0)
p.onConfigModalConfirm()
sendBatch('cfg,10,0M,' + codec.encodeTimeWindow(12, 24) + ',1', all)
p.onQuickFarmCenter()
sendBatch('cent,30.12345,109.39087', all)
p.onQuickLoraHz()
sendBatch('freq,433', all, false, true)
p.onQuickRelayReboot()
sendBatch('reset,0', all, false, true)
p.onCmdInput(change('{"cmd":"ren","value":"v3-12"}'))
sendBatch('ren,v3-12', all, false, true)
p.onSelectGpsReport(choose(0))
sendBatch('gps,0', all)
p.onQuickSearchTime()
sheet.success({ tapIndex: 1 })
sendBatch('srch,3', all)
p.onQuickExtendTime()
sheet.success({ tapIndex: 0 })
sendBatch('extm,0', all)
p.onQuickTxPower()
sheet.success({ tapIndex: 3 }) // Select 20 dBm on the locator action sheet.
sendBatch('pwr,20', all)
p.onQuickDebug()
sendBatch('dbg,0', all)
p.onQuickNormalMode()
sendBatch('mode,1', all)
p.onQuickDeviceCount()
sheet.success({ tapIndex: 0 })
sendBatch('dcnt,15', all)
p.onQuickSetTxLen()
sendBatch('txlen,24', all)
p.onCmdInput(change('{"cmd":"stat","value":0,"time":0}'))
sendBatch('stat,0', all)
for (const bad of ['not JSON', 'null', '{"cmd":"pre5"}', '{"cmd":"batch","value":"gps,0"}',
  '{"cmd":"pre5","value":2}', '{"cmd":"cfg","value":"30,ZZ,0M,6"}',
  '{"cmd":"x","value":"a|b"}', '{"cmd":"x","value":"123456789012345678901234"}']) {
  p.onCmdInput(change(bad))
  blocked(p)
}
sendBatch('off', all, true)
p.onRelayChange(change('2'))
sendBatch('off', [all[1]], true)
p.onQuickPre5()
sheet.success({ tapIndex: 0 })
p.onDeviceChange(change('1'))
assert.equal(d.batchMode, false)
assert.equal(JSON.parse(d.cmdText).time, 15)
p.onCmdTimeTap()
sheet.success({ tapIndex: 2 })
p.onSend()
assert.deepEqual(packets.splice(0), [['two', { ...single, deviceId: 'v3-10', time: 30 }]])
p.onQuickConfig()
assert.equal(cacheReads, 1)
p.onConfigModalCancel()
ble = { connected: true, connectedDeviceName: 'v3-108-915', writeDeviceInfo: { deviceId: 'local' } }
p._onBleUpdate()
assert.equal(d.bleForward,true)
p.onBleScope({currentTarget:{dataset:{fwd:'0'}}})
p.onSend()
assert.deepEqual(packets.splice(0), [['BLE', { ...single, deviceId: 'v3-10', time: 30, fwd: 0 }]])
p.onDeviceChange(change(0))
sendBatch('pre5,1', [['BLE', 'v3-108-915']])
sendBatch('off', [['BLE', 'v3-108-915']], true)
const scope = n => p.onBleScope({currentTarget:{dataset:{fwd:String(n)}}})
scope(1)
p._onBleUpdate()
assert.equal(d.bleForward,true)
sendBatch('pre5,1', [['BLE','v3-108-915']])
assert.match(modal.content,/同频/)
sendBatch('off', [['BLE','v3-108-915']],true)
p.onDeviceChange(change('1'))
p.onQuickFarmCenter()
p.onSend()
assert.deepEqual(packets.splice(0), [['BLE',{cmd:'cent',value:'30.12345,109.39087',time:30,deviceId:'v3-10',fwd:1}]])
p.onCmdInput(change('{"cmd":"x","value":"1234567890123456789012","time":30}'))
p.onSend()
assert.equal(packets.length,0)
assert.equal(modal.title,'指令过长')
scope(0)
p.onSend()
assert.equal(packets.shift()[1].fwd,0)
p.onCmdInput(change('{"cmd":"gps","value":0,"time":0,"fwd":1}'))
p.onSend()
assert.equal(packets.shift()[1].fwd,0)
scope(1)
p.onDeviceChange(change(0))
p.onQuickPre5()
sheet.success({tapIndex:0})
p.onSend()
scope(0)
modal.success({confirm:true})
assert.equal(packets.length,0)
scope(0)
ble.connectedDeviceName='v3-109-433'
p._onBleUpdate()
assert.equal(d.bleForward,true)
console.log('PASS: BLE scope, local override, alias, full batch + stop, long center, stale confirmation, reconnect')
p.onSend()
ble = {}
modal.success({ confirm: true })
assert.equal(packets.length, 0)
for (const records of [null, [], [rows[0]], [rows[1]], [{ deviceId: '' }]]) {
  const page = load('dtu-cmd', 'missing', records)
  page.onQuickTxPower()
  sheet.success({ tapIndex: 3 }) // Select 20 dBm on the locator action sheet.
  assert.equal(page.data.batchMode, false)
  blocked(page)
}
const missing = load('dtu-cmd', 'missing')
missing.onQuickTxPower()
sheet.success({ tapIndex: 3 }) // Select 20 dBm on the locator action sheet.
missing.onDeviceChange(change(''))
blocked(missing)
const relay = load('relay-dtu-cmd', 'v3-108')
assert(!relay.onCommandMode && !relay._confirmBatch)
relay.onQuickTxPower()
relay.onSend()
assert.deepEqual(packets.splice(0), [['one', { cmd: 'pwr', value: 20, time: 15, deviceId: 'v3-108' }]])
console.log('PASS: target selection, single/all DTU, BLE, batch timing, stop, shortcuts, relay-only page, no accidental broadcast')

// The map uses the same 30-minute single-fix envelope and filters by work period.
const mapFile = path.join(project, 'pages/map/map')
let map
let mapRows = rows
let windows = {}
const mapCache = {
  getDeviceList: cb => cb({ recordList: mapRows }),
  getDeviceConfigAll: cb => cb({ configMap: windows })
}
vm.runInNewContext(fs.readFileSync(mapFile + '.js', 'utf8'), {
  Page: opts => { map = opts }, wx, console: { log() {}, error() {} },
  Date: class extends Date { constructor() { super(2026, 11, 24, 12, 30) } },
  getApp: () => ({ getWechatId: () => 'mock' }),
  require: name => name.includes('relay-info') ? relayInfo : name.includes('locator-batch') ? locatorBatch : name.includes('codec') ? codec : mapCache
})
assert.match(fs.readFileSync(mapFile + '.wxml', 'utf8'), /bindtap="onBatchGpsTap"/)
const gpsWindow = { cmd: 'batch', value: 'gps,0', time: 30 }
windows = { 'v3-109': { lorastr: '6|v3-109|30,00,0M|' } }
map.onBatchGpsTap()
assert.match(modal.content, /30 分钟/)
assert.match(modal.content, /替换/)
assert.match(modal.content, /工作时段内的 1 台/)
modal.success({ confirm: false })
assert.equal(packets.length, 0)
map.onBatchGpsTap()
modal.success({ confirm: true })
assert.deepEqual(packets.splice(0), [['one', { ...gpsWindow, deviceId: 'v3-108' }]])
windows = {}
map.onBatchGpsTap()
modal.success({ confirm: true })
const fromMap = packets.splice(0)
assert.deepEqual(fromMap, all.map(([name, id]) => [name, { ...gpsWindow, deviceId: id }]))
const compare = load()
compare.onDeviceChange(change(0))
compare.onSelectGpsReport(choose(0))
compare.onSend()
modal.success({ confirm: true })
assert.deepEqual(packets.splice(0), fromMap)
modal = null
windows = { 'v3-108': { lorastr: '6|v3-108|30,00,0M|' }, 'v3-109': { lorastr: '6|v3-109|30,00,0M|' } }
map.onBatchGpsTap()
assert.equal(modal, null)
mapRows = []
map.onBatchGpsTap()
assert.equal(modal, null)
assert.equal(packets.length, 0)
console.log('PASS: map and device GPS messages match, distinct relay IDs, work periods, no relay, dedup and cancel')
