// Offline tests for the shared BLE manager, without a page subscription.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const dialogs = []
let change, hide, show, close, connections = 0
const wx = {
  onBLEConnectionStateChange(fn) { assert(!change); change = fn },
  onAppHide(fn) { assert(!hide); hide = fn },
  onAppShow(fn) { assert(!show); show = fn },
  onBLECharacteristicValueChange() {},
  getStorageSync() { return [] }, setStorageSync() {}, removeStorageSync() {},
  openBluetoothAdapter(o) { o.success() },
  createBLEConnection(o) { connections++; o.success() },
  getBLEDeviceServices() {},
  closeBluetoothAdapter(o) { close = o },
  showModal(o) { dialogs.push(o) }
}
const mod = { exports: {} }
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../utils/ble-manager.js'),'utf8'),
  { module: mod, wx, require: () => ({}), console })
const ble = mod.exports
const drop = (deviceId = 'A') => change({ deviceId, connected: false })
const connect = () => ble.connect('A', 'v3-110-433')
ble.init()
ble.init()
drop()
connect()
drop('B')
change({deviceId:'A',connected:true})
assert(ble.getState().connected && !dialogs.length)
drop()
drop()
assert(!ble.getState().connected)
assert.equal(dialogs.length,1)
assert.match(dialogs[0].content,/v3-110-433/)
assert.equal(dialogs[0].showCancel,false)
assert.equal(dialogs[0].confirmText,'知道了')
assert.equal(connections,1)
connect()
hide()
drop()
drop()
assert.equal(dialogs.length,1)
assert(!ble.getState().connected)
show()
show()
assert.equal(dialogs.length,2)
connect()
ble.disconnect()
drop()
close.success()
connect()
ble.disconnect()
close.success()
drop()
assert.equal(dialogs.length,2)
connect()
ble.disconnect()
close.fail()
drop()
assert.equal(dialogs.length,3)
connect()
hide()
drop()
connect()
show()
assert.equal(dialogs.length,3)
assert.equal(connections,7)
console.log('PASS: disconnect once, background, manual close in both orders, failed close, no reconnect')
