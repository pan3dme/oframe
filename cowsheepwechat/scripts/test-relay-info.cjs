// Run with node scripts/test-relay-info.cjs. No network or Bluetooth access.
const assert = require('node:assert/strict')
const path = require('node:path')
const vm = require('node:vm')
const fs = require('node:fs')
const dir = path.resolve(__dirname, '..')
const codec = require(path.join(dir, 'utils/time-window-codec.js'))
const display = require(path.join(dir, 'utils/record-display.js'))
const requests = []
const responses = []
const app = { globalData: { api_device_Url: 'mock' }, formatTime: () => 'now', getWechatId: () => 'test' }
const wx = { request: req => requests.push(req), getStorageSync: () => 0,
  showToast() {}, showLoading() {}, hideLoading() {} }
global.wx = wx
global.getApp = () => app
const info = require(path.join(dir, 'utils/relay-info.js'))
const dev = 'v3-110'
const all = [
  'INFO|0T|433HZ|20dbm|V1.9|0', 'ICCID|12345678901234567890', 'IMSI|123456789012345',
  'state|ESP32-V4|1|1|3600', 'rssi|-73,8|65', 'cfg|30,0M,0M', 'cent|30.12345,109.12345',
  'txrx|12,5', 'err|1,2', 'cache|17,100,3', 'batch|gps,1|1755', 'dtu|0,3,7', 'filt|V3'
].map(s => '8|' + dev + '|' + s + '|')
function row(lorastr, time = '2026-12-24 21:05:00', id = dev) {
  return { primaryKey: [{ name: 'deviceId', value: id }],
    attributes: [{ columnName: 'lorastr', columnValue: lorastr }, { columnName: 'time', columnValue: time }] }
}
assert.equal(info.options.length, 14)
all.forEach((s,i) => assert.equal(info.parseFrame(s).key,info.options[i+1].key))
assert.match(info.parseFrame(all[0]).detail, /433 MHz/)
assert.match(info.parseFrame(all[10]).detail, /gps\|1.*29 分 15 秒/)
assert.match(info.parseFrame(all[11]).detail, /CSQ 0/)
assert.equal(info.parseFrame('8|a|dtu|-1,0,0|').detail.includes('未获取'),true)
assert.equal(info.parseFrame('8|a|dtu|99,1,1|').detail.includes('未知'),true)
assert.equal(info.parseFrame('8|a|filt|V3|').detail,'仅上报 V3 开头设备（屏蔽其它）')
assert.equal(info.parseFrame('8|a|filt||').detail,'全部上报（未开启过滤）')
assert.equal(info.parseFrame('8|a|rssi|noRX|').detail.includes('尚未收到'),true)
assert.equal(info.parseFrame('8|a|batch|off|0|').detail,'无批量任务')
assert.equal(info.parseFrame('8|a|batch|cfg,10,0M,0M,1|60|').detail.includes('cfg|10,0M,0M,1'),true)
assert.equal(info.parseFrame('8|a|txrx||25,16|1|'), null)
assert.equal(info.parseFrame('1|v3-110|0,0|'),null)
const old = row('8|v3-110|INFO|0T|915HZ|10dbm|V1.6|10|','2026-12-20 02:00:03')
const mixed = info.collect(dev, [{ INFO: old }, [null, {}, ...all.map(x=>row(x)), row(all[0],undefined,'other'),
  row('8|v3-9|batch|off|0|','2026-12-25 10:00:00')]])
assert.equal(mixed.rows.length,13)
assert.equal(mixed.rows[0].version,'V1.9')
assert(!JSON.stringify(mixed.rows).includes('123456789'))
assert.equal(info.collect(dev, [{ INFO: old }]).rows[0].version, 'V1.6')
const cache = { cacheType8FromRecords() {}, getType8Info() { return null } }
const ble = { loraBizPrefix: t=>['[LORA RX]','[RELAY]'].find(p=>t.startsWith(p)) || '',
  getState: () => ({ connected:true, connectedDeviceName:dev+'-433', writeDeviceInfo:{}, receivedList:responses }),
  send(msg, ok) { assert.equal(JSON.parse(msg).deviceId,dev+'-433'); ok() } }
function load(name) {
  let page
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'pages', name, name + '.js'),'utf8'), {
    require: n=>n.includes('relay-info')?info:n.includes('record-display')?display:n.includes('codec')?codec:n.includes('ble-manager')?ble:cache,
    Page: options => { page=options }, wx, getApp:()=>app, console:{log(){},error(){}}
  })
  page.setData=(patch,cb)=>{Object.assign(page.data,patch); if (cb) cb()}
  return page
}
const relay=load('relay-dtu-cmd')
const radio=load('bluetooth')
relay.data.deviceList=[{ deviceId:dev, ProductKey:'mock', DeviceName:'test' }]
for (const page of [relay,radio]) {
  for(let i=0;i<14;i++){
    page.onQuickReadInfo()
    page.onSelectReadInfo({currentTarget:{dataset:{index:i}}})
    assert.deepEqual(JSON.parse(page.data.cmdText),{cmd:'info',value:String(i),time:0})
    if(page===relay) {
      relay.onSend()
      const req=requests.pop()
      assert.deepEqual(JSON.parse(req.data.msg),{cmd:'info',value:String(i),time:0,deviceId:dev})
      req.success({statusCode:200,data:{}})
      assert.match(relay.data.sendLog[1].text,/查询已提交/)
    }
  }
}
radio.data.connectedDeviceName=dev+'-433'
responses.push({ts:1234,text:JSON.stringify({params:{upDateDevice:dev, lorainfo:all[10]}})})
radio.onCmdSend()
assert.equal(radio.data.loraRxOnly,false)
assert.equal(radio.data.filteredList[0].typeLabel,'8')
assert.equal(radio.data.filteredList[0].loraValue,all[10])
for (const showConverted of [true,false]) {
  radio.data.showConverted=showConverted
  for (const frame of [...all,'8|v3-110|NEW||MixedCase|']) {
    for (const text of [frame, JSON.stringify({params:{upDateDevice:dev,lorainfo:frame}}),
        '[RELAY] '+frame+' dev=v3-110 t=5 rssi=-60 snr=8',
        '[LORA RX] '+frame+' dev=v3-110 t=5 rssi=-60 snr=8']) {
      const rec=radio._parseRecord({text})
      assert.equal(rec.typeLabel,'8')
      assert.equal(rec.loraValue,frame)
    }
  }
}
assert.equal(radio._parseRecord({text:'[LORA RX] 8|v3-8|cache|4,8,1| dev=v3-110 t=5'}).typeLabel,'8')
function reply() {
  assert.equal(requests.length,2)
  const [group,logs]=requests.splice(0)
  assert.equal(group.data.action,'getallinfo')
  assert.equal(logs.data.action,'getDeviceLogbyId')
  logs.success({statusCode:200,data:{data:all.map(x=>row(x))}})
  logs.complete()
  group.success({statusCode:200,data:{data:{INFO:old}}})
  group.complete()
}
relay.data.deviceList=[{deviceId:dev},{deviceId:'v3-111'}]
assert.equal(relay.onRefreshRelay, undefined)
const template = fs.readFileSync(path.join(dir, 'pages/relay-dtu-cmd/relay-dtu-cmd.wxml'), 'utf8')
assert.doesNotMatch(template, /刷新回执|onRefreshRelay/)
assert.match(template, /onReadSnapshot/)
relay.onDeviceChange({detail:{value:1}})
assert.equal(requests.length,0)
const index=load('index')
index.data.deviceInfo={deviceId:dev,ProductKey:'test'}
index.onGetVisionInfo()
reply()
assert.equal(index.data.visionInfo.rows.length,13)
index.onGetVisionInfo()
index.onCloseVisionInfo()
reply()
assert.equal(index.data.visionInfo,null)
index.data.deviceInfo={deviceId:'v3-7'}
index.onGetVisionInfo()
assert.equal(requests.length,1)
requests.pop().success({statusCode:200,data:{data:{info:row('8|v3-7|info|10T|433HZ|17dbm|V2.30|20|',undefined,'v3-7')}}})
assert.equal(index.data.visionInfo.version,'V2.30')
console.log('PASS: 13 fields, legacy replies, per-relay timestamps, SIM masking, BLE, stale responses and locator display')
