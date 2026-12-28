const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const sent = []
let page, stored
const ble = {init(){},getState:()=>({writeDeviceInfo:{}}),send(text,ok){sent.push(JSON.parse(text));ok()}}
const wx = {getStorageSync:()=>stored,setStorageSync(k,v){stored=v},showToast(){},getSystemInfoSync:()=>({platform:'devtools'})}
const src=fs.readFileSync(path.join(__dirname,'../pages/bluetooth/bluetooth.js'),'utf8')
vm.runInNewContext(src,{Page:p=>{page=p},wx,console,require:s=>s.includes('ble-manager')?ble:{options:[]}})
page.setData=v=>Object.assign(page.data,v)
page._loadRenameMap=()=>{}
page._readShowConverted=()=>{}
page.data.connectedDeviceName='v3-113（433）'
for (const [mode,suffix] of [['all',''],['125','|125'],['2','|2']]) {
  page.onPullMode({currentTarget:{dataset:{mode}}})
  assert.equal(stored,mode)
  page.data.pullMode=''
  page.onLoad()
  assert.equal(page.data.pullMode,mode)
  page.onSelectRelay({currentTarget:{dataset:{name:'v3-108'}}})
  assert.equal(sent.at(-1).value,'v3-108|pull'+suffix)
  assert.equal(sent.at(-1).cmd,'raw')
}
console.log('PASS: three pull modes, saved preference, raw broadcast')
