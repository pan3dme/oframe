// utils/ble-manager.js - 全局蓝牙管理单例
// 核心职责：连接管理、数据接收、本地缓存、上传队列、同步开关。
// 生命周期独立于页面：离开蓝牙页后连接保持，数据照常接收/缓存/上报。
// 页面通过 subscribe/getState 订阅状态，仅负责 UI 展示与操作入口。
const STORAGE_KEY = 'bt_cache_queue'
const STORAGE_KEY_LORA_RX = 'bt_lora_rx_cache'   // [LORA RX] 专用缓存（持久化，重启保留）
const LORA_RX_MAX = 1000                         // [LORA RX] 缓存上限
const STORAGE_KEY_SOUND = 'setting_ble_sound'
const STORAGE_KEY_LAST_DEVICE = 'bt_last_device'
const STORAGE_KEY_AUTO_UPLOAD = 'bt_auto_upload'
const STORAGE_KEY_WIFI_ALERT = 'setting_wifi_alert'
const dataCache = require('../config/data-cache.js')
const farm = require('./farm-scope.js')
const aliyunProvision = require('./aliyun-provision.js')
const wifiProvision = require('./wifi-provision.js')

// LoRa 业务数据行前缀：中心收到的 [LORA RX] 与中继转发的 [RELAY] 待遇完全一致。
// 统一识别，供声音/缓存/解析/下游复用。
const LORA_BIZ_PREFIXES = ['[LORA RX]', '[RELAY]']
function loraBizPrefix(text) {
  if (!text) return ''
  for (let i = 0; i < LORA_BIZ_PREFIXES.length; i++) {
    if (text.indexOf(LORA_BIZ_PREFIXES[i]) !== -1) return LORA_BIZ_PREFIXES[i]
  }
  return ''
}
function isLoraBizText(text) { return loraBizPrefix(text) !== '' }

const state = {
  connected: false,
  connectedDeviceName: '',
  writeDeviceInfo: null,
  isSyncing: false,
  syncOnConnectSent: false,   // 本次连接是否已发送过"连接后同步时间"消息（避免重复发）
  isCenterUploading: false,
  autoUpload: false,          // 自动上传开关（持久化，重启后恢复）
  cacheQueue: [],
  uploading: false,
  uploadedCount: 0,
  receivedList: [],          // 最近200条原始消息（最新在前，供接收列表/终端显示）
  loraRxList: [],            // 最近1000条 [LORA RX] 业务数据行 [{text, ts}]（最新在前，持久化保留）
  loraRxQueue: [],           // [LORA RX] 纯文本队列（与 loraRxList 同步，便于上传/处理）
  cmdDeviceRawList: [],      // 指令弹窗设备原始列表
  cmdDeviceList: [],         // 指令弹窗显示列表（含 RENAME）
  relayList: [],             // getallinfo 窗口结束回传的中继名列表（权威收尾，供选择 ONEBYONE 目标）
  relayListSeq: 0,           // 列表更新序号，页面据此判断是否为新一批（避免重复弹框）
  discoveredRelays: [],      // 雷达扫描累积去重中继表：[ALLINFO] 逐条点亮 + rlist 收尾合并
  discoveredRelaysSeq: 0,    // 累积表更新序号，页面据此逐条刷新雷达列表
  wifiStatus: null,          // 最近一条 [WIFI] 配网回报 { state, ssid, detail, seq, ts }
  wifiStatusSeq: 0           // 回报序号，页面据此判断是否为新反馈（避免重复弹框）
}

let _inited = false
const _subscribers = []

function getState() {
  return {
    connected: state.connected,
    connectedDeviceName: state.connectedDeviceName,
    writeDeviceInfo: state.writeDeviceInfo,
    isSyncing: state.isSyncing,
    isCenterUploading: state.isCenterUploading,
    autoUpload: state.autoUpload,
    cacheQueue: state.cacheQueue,
    cacheCount: state.cacheQueue.length,
    uploading: state.uploading,
    uploadedCount: state.uploadedCount,
    receivedList: state.receivedList,
    loraRxList: state.loraRxList,
    loraRxCount: state.loraRxQueue.length,
    cmdDeviceRawList: state.cmdDeviceRawList,
    cmdDeviceList: state.cmdDeviceList,
    relayList: state.relayList,
    relayListSeq: state.relayListSeq,
    discoveredRelays: state.discoveredRelays,
    discoveredRelaysSeq: state.discoveredRelaysSeq,
    wifiStatus: state.wifiStatus,
    wifiStatusSeq: state.wifiStatusSeq
  }
}

function emit() {
  const snapshot = getState()
  _subscribers.forEach(fn => {
    try { fn(snapshot) } catch (e) { console.error('蓝牙状态订阅回调异常:', e) }
  })
}

function subscribe(fn) {
  if (_subscribers.indexOf(fn) === -1) _subscribers.push(fn)
}

function unsubscribe(fn) {
  const i = _subscribers.indexOf(fn)
  if (i !== -1) _subscribers.splice(i, 1)
}

// ========== 本地缓存 ==========
function loadCache() {
  try {
    const saved = wx.getStorageSync(STORAGE_KEY)
    if (saved && Array.isArray(saved)) {
      state.cacheQueue = saved
    }
  } catch (e) {
    console.error('读取蓝牙缓存失败:', e)
  }
}

function saveCache() {
  try {
    wx.setStorageSync(STORAGE_KEY, state.cacheQueue)
  } catch (e) {
    console.error('保存蓝牙缓存失败:', e)
  }
}

// ========== [LORA RX] 专用缓存持久化（每条含 text + ts 接收时间） ==========
function loadLoraRxCache() {
  try {
    const saved = wx.getStorageSync(STORAGE_KEY_LORA_RX)
    if (saved && Array.isArray(saved)) {
      // 兼容旧格式（纯字符串数组）：统一转成 { text, ts }
      state.loraRxList = saved.map(it => {
        if (it && typeof it === 'object' && it.text !== undefined) {
          return { text: String(it.text), ts: it.ts || Date.now(), owner: it.owner || '' }
        }
        return { text: String(it), ts: Date.now() }
      }).slice(0, LORA_RX_MAX)
      state.loraRxQueue = state.loraRxList.map(it => it.text)
    }
  } catch (e) {
    console.error('读取 LORA RX 缓存失败:', e)
  }
}

function saveLoraRxCache() {
  try {
    wx.setStorageSync(STORAGE_KEY_LORA_RX, state.loraRxList)
  } catch (e) {
    console.error('保存 LORA RX 缓存失败:', e)
  }
}

// ========== 工具函数 ==========
// ArrayBuffer 转可读文本
function abToText(buffer) {
  if (!buffer) return ''
  try {
    const uint8 = new Uint8Array(buffer)
    let str = ''
    for (let i = 0; i < uint8.length; i++) {
      str += '%' + ('00' + uint8[i].toString(16)).slice(-2)
    }
    const text = decodeURIComponent(str)
    if (/[\x00-\x1F]/.test(text) && !/[\u4e00-\u9fa5a-zA-Z0-9]/.test(text)) {
      return 'HEX: ' + abToHex(buffer)
    }
    return text
  } catch (e) {
    return 'HEX: ' + abToHex(buffer)
  }
}

// ArrayBuffer 转 Hex
function abToHex(buffer) {
  if (!buffer) return ''
  const hexArr = Array.prototype.map.call(
    new Uint8Array(buffer),
    function (bit) { return ('00' + bit.toString(16)).slice(-2) }
  )
  return hexArr.join(' ')
}

// 文本转 ArrayBuffer（标准 UTF-8，避免全角括号等非 ASCII 字符被截成控制字节）
function textToAb(text) {
  if (!text) return new ArrayBuffer(0)
  const s = String(text)
  const bytes = []
  for (let i = 0; i < s.length; i++) {
    let code = s.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) {
        code = 0x10000 + ((code - 0xD800) << 10) + (next - 0xDC00)
        i++
      }
    }
    if (code < 0x80) {
      bytes.push(code)
    } else if (code < 0x800) {
      bytes.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F))
    } else if (code < 0x10000) {
      bytes.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F))
    } else {
      bytes.push(0xF0 | (code >> 18), 0x80 | ((code >> 12) & 0x3F),
        0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F))
    }
  }
  return new Uint8Array(bytes).buffer
}

// 播放蓝牙接收提示音（开关在设置页面控制）
function playBleSound() {
  try {
    const enabled = wx.getStorageSync(STORAGE_KEY_SOUND)
    if (enabled === false || enabled === 'false') return
  } catch (e) { /* 读取失败则播放（默认开启） */ }

  try {
    const sampleRate = 8000
    const freq = 1200                     // 清脆的中高频
    const duration = 0.28                 // 280ms
    const numSamples = Math.floor(sampleRate * duration)
    const dataLen = numSamples
    const fileLen = 44 + dataLen
    const buf = new ArrayBuffer(fileLen)
    const v = new DataView(buf)

    const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)) }
    ws(0, 'RIFF'); v.setUint32(4, fileLen - 8, true); ws(8, 'WAVE')
    ws(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true)
    v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true)
    v.setUint32(28, sampleRate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true)
    ws(36, 'data'); v.setUint32(40, dataLen, true)

    const attackSamples = Math.floor(sampleRate * 0.01)    // 10ms 快速起音
    for (let i = 0; i < numSamples; i++) {
      let env = Math.exp(-i / (sampleRate * 0.15))
      if (i < attackSamples) env *= i / attackSamples
      v.setUint8(44 + i, 128 + Math.floor(90 * env * Math.sin(2 * Math.PI * freq * i / sampleRate)))
    }

    const fs = wx.getFileSystemManager()
    const tmpPath = wx.env.USER_DATA_PATH + '/ble_chime.wav'
    fs.writeFile({
      filePath: tmpPath,
      data: buf,
      success: () => {
        const audio = wx.createInnerAudioContext()
        audio.src = tmpPath
        audio.volume = 0.7
        audio.play()
        audio.onEnded(() => audio.destroy())
        audio.onError(() => audio.destroy())
      },
      fail: () => {}
    })
  } catch (e) { /* 播放失败不阻塞 */ }
}

// 缓存最后连接设备信息到本地
function saveLastDevice(deviceId, deviceName) {
  try {
    wx.setStorageSync(STORAGE_KEY_LAST_DEVICE, { deviceId, deviceName, time: Date.now() })
  } catch (e) {
    console.warn('缓存蓝牙设备ID失败:', e)
  }
}

// ========== 连接管理 ==========
let activeSession = null
let appVisible = true
let pendingDisconnect = null

function showDisconnectNotice() {
  if (!appVisible || !pendingDisconnect) return
  const name = pendingDisconnect.name
  pendingDisconnect = null
  wx.showModal({
    title: '蓝牙连接已断开',
    content: name && name !== '已连接设备' ? '已与 ' + name + ' 断开连接。' : '与中继的蓝牙连接已断开。',
    showCancel: false,
    confirmText: '知道了'
  })
}

function connect(deviceId, deviceName, onSuccess, onFail) {
  const owner = farm.owner ? farm.owner() : ''
  wx.openBluetoothAdapter({
    success() {
      wx.createBLEConnection({
        deviceId,
        success() {
          pendingDisconnect = null
          activeSession = { deviceId, closing: false, owner }
          state.writeDeviceInfo = null
          state.connected = true
          state.connectedDeviceName = deviceName || '已连接设备'
          state.syncOnConnectSent = false   // 新连接：允许发送一次"连接后同步时间"
          saveLastDevice(deviceId, state.connectedDeviceName)
          setupSession(activeSession)
          // 自动上传开启时：重连后自动恢复上传模式
          if (state.autoUpload && !state.isCenterUploading) {
            startAutoUpload()
          }
          emit()
          if (onSuccess) onSuccess()
        },
        fail(err) {
          console.error('连接失败:', err)
          if (onFail) onFail(err)
        }
      })
    },
    fail(err) {
      console.error('蓝牙适配器启动失败:', err)
      if (onFail) onFail(err)
    }
  })
}

// 获取设备服务
function setupSession(session) {
  const { deviceId } = session
  wx.getBLEDeviceServices({
    deviceId,
    success(res) {
      if (session !== activeSession) return
      console.log('设备服务列表:', res.services)
      const services = (res.services || []).slice()
      // BlueZ 会先暴露 GAP(1800)/GATT(1801)，目标服务 FFE0 可能排在后面；
      // 优先选择含 ffe0 的自定义服务，避免只取 services[0] 导致找不到可写特征。
      services.sort(function (a, b) {
        const aScore = String(a.uuid || '').toLowerCase().indexOf('ffe0') >= 0 ? 0 : 1
        const bScore = String(b.uuid || '').toLowerCase().indexOf('ffe0') >= 0 ? 0 : 1
        return aScore - bScore
      })
      if (services.length > 0) {
        setupCharacteristics(session, services[0].uuid)
      }
    },
    fail(err) { console.error('获取服务失败:', err) }
  })
}

// 获取特征值、开启通知、记录可写特征值
function setupCharacteristics(session, serviceId) {
  const { deviceId } = session
  wx.getBLEDeviceCharacteristics({
    deviceId,
    serviceId,
    success(res) {
      if (session !== activeSession) return
      console.log('特征值列表:', res.characteristics)
      let writeChar = null
      for (let i = 0; i < res.characteristics.length; i++) {
        const char = res.characteristics[i]
        if (char.properties.notify || char.properties.indicate) {
          wx.notifyBLECharacteristicValueChange({
            deviceId,
            serviceId,
            characteristicId: char.uuid,
            state: true,
            success() { console.log('已启用数据通知:', char.uuid) }
          })
        }
        if (char.properties.write || char.properties.writeNoResponse) {
          if (!writeChar) writeChar = char
        }
      }
      if (writeChar) {
        state.writeDeviceInfo = {
          deviceId, serviceId, characteristicId: writeChar.uuid
        }
        console.log('可写入特征值:', writeChar.uuid)
        // 连接成功后默认发一条同步时间消息（特征值就绪后才可写，只发一次）
        if (!state.syncOnConnectSent) {
          state.syncOnConnectSent = true
          const syncText = JSON.stringify({ syncing: false, time: getApp().formatTime() })
          send(syncText, () => {
            console.log('连接后同步时间已发送:', syncText)
            sendConnectedProvision(session)
          }, (err) => {
            console.warn('连接后同步时间发送失败:', err)
            sendConnectedProvision(session)
          })
        } else {
          sendConnectedProvision(session)
        }
      }
      emit()
    },
    fail(err) { console.error('获取特征值失败:', err) }
  })
}

// A dropped radio link and a manual disconnect must publish the same state.
function clearConnection() {
  activeSession = null
  state.connected = false
  state.connectedDeviceName = ''
  state.writeDeviceInfo = null
  state.isSyncing = false
  state.receivedList = []
  state.uploading = false
  state.uploadedCount = 0
  state.isCenterUploading = false
  // Preserve the offline LoRa records.
  emit()
}

function disconnect(onDone) {
  const session = activeSession
  // WeChat may deliver the disconnect event before the close callback.
  if (session) session.closing = true
  wx.closeBluetoothAdapter({
    success: () => {
      if (session === activeSession) clearConnection()
      if (onDone) onDone()
    },
    fail: () => {
      if (session && session === activeSession) session.closing = false
      if (onDone) onDone()
    }
  })
}

// ========== 数据接收 ==========
// 每条消息带接收时间戳，供页面显示行首时间（列表/终端两种模式共用）
function prependReceived(msg) {
  state.receivedList = [{ text: msg, ts: Date.now() }].concat(state.receivedList)
  if (state.receivedList.length > 200) state.receivedList = state.receivedList.slice(0, 200)
}

// ========== [LORA RX] 专用缓存（与接收列表独立，供其它用途） ==========
// 只收集 "[LORA RX] <管道串> rssi=<n> snr=<n>" 这类业务行，
// 一次 notify 可能含多行，按行拆分后逐行提取。
function collectLoraRx(msg) {
  if (!msg) return
  const lines = String(msg).split(/\r?\n/)
  const picked = []
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    if (isLoraBizText(t)) {
      // 连接跨越账号切换时仍归原农场。旧缓存不补写当前登录人。
      picked.push({ text: t, ts: Date.now(), owner: activeSession ? activeSession.owner : farm.owner() })
    }
  }
  if (!picked.length) return
  picked.reverse()  // 同批后出现的更新，置顶保持"最新在前"
  state.loraRxList = picked.concat(state.loraRxList)
  if (state.loraRxList.length > LORA_RX_MAX) state.loraRxList = state.loraRxList.slice(0, LORA_RX_MAX)
  // 保留一份仅 LORA RX 的纯文本队列，便于后续上传/其它使用
  state.loraRxQueue = state.loraRxList.map(it => it.text)
  // 持久化，App 重启后仍保留历史缓存
  saveLoraRxCache()
}

// 全局数据接收回调（init 时注册一次，页面销毁后依然生效）
function handleBleData(res) {
  const msg = abToText(res.value)
  // 提示音只在收到 LoRa 业务数据时响（[LORA RX] 与中继转发的 [RELAY] 同等待遇，兼容字面 [LORA TX]）。
  // tip 弹框 / getDeviceList 响应 / 调试日志等一律静音。
  if (isLoraBizText(msg) || msg.indexOf('[LORA TX]') !== -1) {
    playBleSound()
  }
  const rawHex = abToHex(res.value)
  console.log('═════════════════════════════════')
  console.log('[蓝牙] 原始长度:', res.value.byteLength, 'bytes')
  console.log('[蓝牙] 原始HEX:', rawHex)
  console.log('[蓝牙] 文本内容:', msg)

  // 尝试 JSON 解析，判断 cmd 类型
  let isTip = false
  let tipInfo = ''
  let isDeviceList = false
  let deviceListRaw = ''
  let isRelayList = false
  let relayListRaw = ''
  try {
    const obj = JSON.parse(msg)
    console.log('[蓝牙] JSON解析，cmd:', obj.cmd || '(无)', 'info:', obj.info || '(无)')
    if (obj.cmd === 'tip') {
      isTip = true
      tipInfo = obj.info || ''
    } else if (obj.cmd === 'dlist') {
      isDeviceList = true
      deviceListRaw = obj.info || ''
    } else if (obj.cmd === 'rlist') {
      isRelayList = true
      relayListRaw = obj.info || ''
    }
  } catch (e) { /* 非JSON，非管道 */ }

  // tip 消息：弹框提示，不缓存
  if (isTip) {
    console.log('[蓝牙] ⚠️ 收到tip消息，弹框提示，不缓存')
    wx.showModal({
      title: '设备提示',
      content: tipInfo,
      showCancel: false,
      confirmText: '知道了'
    })
    return
  }

  // getDeviceList 响应：更新指令弹窗的设备下拉列表
  if (isDeviceList) {
    console.log('[蓝牙] 收到 getDeviceList 响应:', deviceListRaw)
    let deviceList = []
    try {
      if (typeof deviceListRaw === 'string') {
        deviceList = JSON.parse(deviceListRaw)
      } else if (Array.isArray(deviceListRaw)) {
        deviceList = deviceListRaw
      }
    } catch (e) {
      console.warn('[蓝牙] getDeviceList info 解析失败:', e)
    }
    const rawList = deviceList.length > 0 ? deviceList : [state.connectedDeviceName || '未知设备']
    // 从云端设备缓存表取 RENAME，代替硬编码的 (RENAME) 后缀
    resolveDeviceDisplayNames(rawList, (displayList) => {
      state.cmdDeviceRawList = rawList
      state.cmdDeviceList = displayList
      emit()
    })
    return
  }

  // relaylist 响应：getallinfo 发现中继名(含信号强度)，交给页面弹列表让用户选择 ONEBYONE 目标。
  // info 新格式: [[name,rssi,snr],...]；兼容旧格式: ["name",...] 或 JSON 字符串。
  if (isRelayList) {
    console.log('[蓝牙] 收到 relaylist 响应:', relayListRaw)
    let rows = []
    try {
      if (Array.isArray(relayListRaw)) {
        rows = relayListRaw
      } else if (typeof relayListRaw === 'string') {
        rows = JSON.parse(relayListRaw)
      }
    } catch (e) {
      console.warn('[蓝牙] relaylist info 解析失败:', e)
    }
    if (Array.isArray(rows) && rows.length > 0) {
      // 统一成 {name, rssi, snr}；旧格式字符串项没有信号强度
      state.relayList = rows.map(r => {
        if (Array.isArray(r)) {
          return { name: String(r[0]), rssi: Number(r[1]), snr: Number(r[2]) }
        }
        return { name: String(r), rssi: null, snr: null }
      })
      // 窗口结束的权威收尾：合并进累积去重表（补回可能漏掉的 [ALLINFO] 行）
      state.relayList.forEach(r => upsertDiscoveredRelay(r.name, r.rssi, r.snr))
      state.relayListSeq++   // 序号递增，页面据此弹新框
      console.log('[蓝牙] relaylist 中继名:', state.relayList.map(x => x.name).join(', '))
    }
    emit()
    return
  }

  // 预判管道类型
  const firstPipe = msg.indexOf('|')
  if (firstPipe !== -1) {
    console.log('[蓝牙] 管道分隔，首段typeId:', msg.substring(0, firstPipe))
  }
  console.log('═════════════════════════════════')

  // 新版 ESP32 通过 BLE notify 直接推送原始文本（业务JSON帧 + 调试日志混在一起）。
  // 接收列表/终端：每条原始文本都进 receivedList，保持原有显示不变。
  prependReceived(msg)
  // 另存一份 [LORA RX] 专用缓存，供其它用途（列表/终端显示不受影响）
  collectLoraRx(msg)
  // 解析 ESP32 的 [WIFI] 配网回报，供蓝牙首页弹窗反馈
  collectWifiStatus(msg)
  // 解析 [ALLINFO] name|<dev> rssi=.. snr=.. 增量行，逐条点亮雷达中继表
  collectAllInfo(msg)
  emit()
}

// 累积去重写入雷达发现表；同一中继名只更新信号，seq 仅在新增或信号变化时递增。
function upsertDiscoveredRelay(name, rssi, snr) {
  if (!name) return false
  const list = state.discoveredRelays
  for (let i = 0; i < list.length; i++) {
    if (list[i].name === name) {
      if (list[i].rssi === rssi && list[i].snr === snr) return false
      list[i].rssi = rssi
      list[i].snr = snr
      list[i].ts = Date.now()
      state.discoveredRelaysSeq++
      return true
    }
  }
  list.push({ name: name, rssi: rssi, snr: snr, ts: Date.now() })
  state.discoveredRelaysSeq++
  return true
}

// 解析 "[ALLINFO] name|<dev> rssi=<int> snr=<int>" 逐条回报；
// 固件 centen_debug_printf 的 [ALLINFO] 行经 BLE force queue 强推，无视 syncing 门控。
// 一次 notify 可能含多行，逐行解析。忽略 "[ALLINFO] window closed..." 等其它行。
function collectAllInfo(msg) {
  if (!msg) return
  const lines = String(msg).split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    const m = t.match(/^\[ALLINFO\]\s*name\|([A-Za-z0-9_\-\.]+)\s+rssi=(-?\d+)\s+snr=(-?\d+)/)
    if (!m) continue
    upsertDiscoveredRelay(m[1], Number(m[2]), Number(m[3]))
  }
}

// 开始一轮全新雷达扫描时清零累积表（补扫/再扫一次不清零，保留已发现的中继）
function resetDiscoveredRelays() {
  if (state.discoveredRelays.length === 0) return
  state.discoveredRelays = []
  state.discoveredRelaysSeq++
  emit()
}

// 解析 "[WIFI] <state>|<ssid>|<detail>" 回报；一次 notify 可能含多行，取最新一条。
// 只有状态变化（连接中/已连接/失败/断开）才递增 seq，页面据此弹一次反馈框。
function collectWifiStatus(msg) {
  if (!msg) return
  const lines = String(msg).split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    const m = t.match(/^\[WIFI\]\s*(connecting|connected|failed|disconnected|idle)\|([^|]*)\|?(.*)$/)
    if (!m) continue
    const prev = state.wifiStatus
    const stateName = m[1], ssid = m[2] || '', detail = (m[3] || '').trim()
    // 同一状态重复回报（如周期重连中的 connecting）不重复弹窗，除非附带信息变化
    if (prev && prev.state === stateName && prev.ssid === ssid && prev.detail === detail) continue
    state.wifiStatus = { state: stateName, ssid: ssid, detail: detail, seq: ++state.wifiStatusSeq, ts: Date.now() }
  }
}

// ========== 自动上传（持久化开关，重启后恢复） ==========
// 开启/恢复上传模式：直接从缓存头部逐条取数据上传，
// 成功一条缓存减一条（进度直观）；不需要上传的直接跳过
function startAutoUpload() {
  state.isCenterUploading = true
  if (!state.uploading) {
    processGPSQueue()
  }
  emit()
}

// 持久化自动上传设置
function saveAutoUploadSetting(val) {
  try {
    wx.setStorageSync(STORAGE_KEY_AUTO_UPLOAD, val)
  } catch (e) {
    console.error('保存自动上传设置失败:', e)
  }
}

// ========== 上传数据中心（切换：上传 / 暂停，重启保留自动上传状态） ==========
// "上传数据"按钮与"自动上传"复选框联动：
// 开启上传 = 勾选自动上传并持久化；暂停上传 = 取消勾选并持久化
function toggleCenterUpload() {
  if (state.isCenterUploading) {
    // 正在上传 → 暂停（并退出自动上传模式，复选框取消勾选）
    state.isCenterUploading = false
    state.autoUpload = false
    saveAutoUploadSetting(false)
    emit()
    wx.showToast({ title: '已暂停上传', icon: 'none' })
    return
  }

  // 开始上传（同时勾选自动上传）
  state.autoUpload = true
  const cacheCount = state.cacheQueue.length
  startAutoUpload()
  saveAutoUploadSetting(true)

  if (cacheCount > 0) {
    wx.showToast({ title: '自动上传已开启，先上传 ' + cacheCount + ' 条缓存', icon: 'none' })
  } else {
    wx.showToast({ title: '自动上传已开启，等待接收数据...', icon: 'none' })
  }
}

// 自动上传复选框开关：勾选=开启自动上传（按钮同步），取消勾选=暂停上传
function toggleAutoUpload() {
  if (state.autoUpload) {
    // 取消勾选 → 退出自动上传模式（暂停上传）
    state.autoUpload = false
    state.isCenterUploading = false
    saveAutoUploadSetting(false)
    emit()
    wx.showToast({ title: '已暂停上传', icon: 'none' })
    return
  }

  // 勾选 → 开启自动上传（按钮同步为"暂停上传"）
  state.autoUpload = true
  const cacheCount = state.cacheQueue.length
  startAutoUpload()
  saveAutoUploadSetting(true)

  if (cacheCount > 0) {
    wx.showToast({ title: '自动上传已开启，先上传 ' + cacheCount + ' 条缓存', icon: 'none' })
  } else {
    wx.showToast({ title: '自动上传已开启，等待接收数据...', icon: 'none' })
  }
}

// 判断 insertlog 返回是否"正确"：无明确成功标志/返回异常一律视为未成功，
// 宁可下次再上传一次，也不丢失数据
function isInsertLogOk(res) {
  try {
    if (!res || !res.data) return false
    let d = res.data
    if (typeof d === 'string') {
      try { d = JSON.parse(d) } catch (e) { return false }
    }
    if (d === null || typeof d !== 'object') return false
    // 明确失败标志
    if (d.success === false || d.success === 'false') return false
    if (d.code !== undefined && d.code !== null && d.code !== '') {
      const c = String(d.code)
      if (c !== '200' && c !== '0' && c.toLowerCase() !== 'success') return false
    }
    if (d.status !== undefined && d.status !== null && d.status !== '') {
      const s = String(d.status).toLowerCase()
      if (s !== 'success' && s !== 'ok' && s !== '200' && s !== '0') return false
    }
    if (d.msg && /(失败|error|fail)/i.test(String(d.msg))) return false
    if (d.error !== undefined && d.error !== null && d.error !== '') return false
    // 空返回（无可识别字段）→ 视为未正确返回
    const okKeys = Object.keys(d).filter(k => /success|code|status|msg|data|result|error/i.test(k))
    if (okKeys.length === 0) return false
    return true
  } catch (e) {
    return false
  }
}

// 上传未成功：数据放回缓存（持久化，重启不丢），2秒后重试
function retryUploadLater(gpsDataStr) {
  // 同一数据避免重复进缓存
  if (state.cacheQueue.indexOf(gpsDataStr) === -1) {
    state.cacheQueue = [gpsDataStr].concat(state.cacheQueue)
  }
  saveCache()
  emit()
  // 保持 uploading=true 阻止处理后续数据，2秒后重试（自动上传开启时）
  setTimeout(() => {
    state.uploading = false
    if (state.isCenterUploading) {
      processGPSQueue()
    }
  }, 2000)
}

// 处理上传队列：从缓存头部逐条取数据
// 上传成功 → 缓存减一条；不需要上传 → 直接跳过（缓存减一条）；失败 → 放回缓存头部重试
function processGPSQueue() {
  if (state.uploading) return
  const queue = state.cacheQueue
  if (queue.length === 0) {
    // 缓存已空，等待新数据（上传模式下不自动停止）
    return
  }

  state.uploading = true
  const gpsDataStr = queue.shift()
  // 注意：取出后先不持久化，上传成功/跳过时才 saveCache。
  // 若中途被杀，storage 中仍保留该条，重启后重新上传（宁可重复也不丢）

  let gpsData
  try {
    gpsData = JSON.parse(gpsDataStr)
  } catch (e) {
    console.warn('GPS数据JSON解析失败，跳过:', gpsDataStr, e)
    saveCache()
    state.uploading = false
    emit()
    processGPSQueue()
    return
  }

  const infoStr = gpsData.info
  if (!infoStr) {
    console.warn('GPS数据缺少info字段，跳过:', gpsDataStr)
    saveCache()
    state.uploading = false
    emit()
    processGPSQueue()
    return
  }
  const parts = infoStr.split('|')
  const msgType = parts[0]

  if (msgType == 1 || msgType == 2 || msgType == 3 || msgType == 6) {
    const deviceId = parts[1]
    const lorastr = infoStr
    const logTime = getApp().formatTime()
    const postData = {
      time: logTime,
      action: 'insertlog',
      info: {
        deviceId: deviceId,
        lorastr: lorastr,
        upDateDevice: gpsData.upDateDevice,
        time: gpsData.time,
        rssi: String(gpsData.rssi),
        snr: String(gpsData.snr),
        wechatid: getApp().getWechatId()
      }
    }
    console.log('上传设备记录, 设备编号:', deviceId, 'lora数据:', lorastr, '缓存剩余:', queue.length)
    const API_URL = getApp().globalData.api_device_Url
    wx.request({
      url: API_URL,
      method: 'POST',
      data: postData,
      success: (res) => {
        if (isInsertLogOk(res)) {
          console.log('GPS记录上传成功:', res.data)
          saveCache() // 成功：缓存已减一条，持久化
          state.uploading = false
          state.uploadedCount++
          emit()
          processGPSQueue()
        } else {
          // 返回异常：视为未成功，保留到缓存下次重传（宁可重复也不丢）
          console.warn('GPS记录返回异常，保留到缓存下次重传:', res && res.data)
          retryUploadLater(gpsDataStr)
        }
      },
      fail: (err) => {
        console.error('GPS记录上传失败，保留到缓存等待重试:', err)
        retryUploadLater(gpsDataStr)
      }
    })
  } else {
    // 不需要上传的数据：跳过（已从缓存移除），继续处理下一条
    console.log('无需上传的数据，跳过:', gpsDataStr)
    saveCache()
    state.uploading = false
    emit()
    processGPSQueue()
  }
}

// ========== 同步开关 ==========
function toggleSync(onToggle) {
  if (!state.connected) {
    wx.showToast({ title: '请先连接设备', icon: 'none' })
    return
  }
  const info = state.writeDeviceInfo
  if (!info) {
    wx.showToast({ title: '未找到可写入特征值', icon: 'error' })
    return
  }

  const isSyncing = state.isSyncing
  const sendText = JSON.stringify({ syncing: !isSyncing, time: getApp().formatTime() })

  send(sendText, () => {
    state.isSyncing = !isSyncing
    emit()
    if (onToggle) onToggle(state.isSyncing)
  }, () => {
    wx.showToast({ title: '发送失败', icon: 'error' })
  })
}

// ========== 写入特征值 ==========
function send(text, onSuccess, onFail) {
  const info = state.writeDeviceInfo
  if (!info) {
    if (onFail) onFail(new Error('未找到可写入特征值'))
    return
  }
  wx.writeBLECharacteristicValue({
    deviceId: info.deviceId,
    serviceId: info.serviceId,
    characteristicId: info.characteristicId,
    value: textToAb(text),
    success: () => { if (onSuccess) onSuccess() },
    fail: (err) => {
      console.error('BLE写入失败:', err)
      if (onFail) onFail(err)
    }
  })
}

// ========== WiFi 配置蓝牙下发 ==========
// 蓝牙连接后自动下发配置：全局自动开关打开时，设备专属配置优先于全局配置。
function sendConnectedWifiConfig(session, done) {
  const finish = typeof done === 'function' ? done : function () {}
  if (!session || session !== activeSession || !state.writeDeviceInfo) {
    finish()
    return
  }
  const cfg = wifiProvision.resolveConfigForConnected(state.connectedDeviceName)
  if (!cfg) {
    finish()
    return
  }
  const cmd = wifiProvision.buildWifiCommand(cfg.ssid, cfg.pass, state.connectedDeviceName, { auto: true })
  send(cmd, () => {
    console.log('[WIFI] 自动同步已下发:', cfg.source === 'device' ? '设备专属' : '全局', cfg.ssid)
    finish()
  }, (err) => {
    console.warn('[WIFI] 自动同步下发失败:', cfg.ssid, err)
    finish()
  })
}

function sendConnectedProvision(session) {
  sendConnectedWifiConfig(session, () => {
    sendConnectedAliyunTriple(session)
    sendConnectedWifiAlert(session)
  })
}

// ========== WiFi 断连提醒开关（下发到中继，控制是否经蓝牙弹窗提醒） ==========
function getWifiAlert() {
  try {
    const v = wx.getStorageSync(STORAGE_KEY_WIFI_ALERT)
    if (v === '' || v === undefined || v === null) return true
    return v === true || v === 'true'
  } catch (e) { return true }
}

function saveWifiAlert(val) {
  try { wx.setStorageSync(STORAGE_KEY_WIFI_ALERT, val) } catch (e) { /* ignore */ }
}

function sendConnectedWifiAlert(session) {
  if (!session || session !== activeSession || !state.writeDeviceInfo) return
  const cmd = JSON.stringify({ cmd: 'walert', value: getWifiAlert() ? 1 : 0 })
  send(cmd, () => {
    console.log('[WIFI] 提醒开关已下发:', getWifiAlert() ? '开启' : '关闭')
  }, (err) => {
    console.warn('[WIFI] 提醒开关下发失败:', err)
  })
}

// 设置页切换开关时立即下发到当前连接的中继
function sendWifiAlert(val, onSuccess, onFail) {
  saveWifiAlert(val)
  if (!state.writeDeviceInfo) {
    if (onSuccess) onSuccess(false)
    return
  }
  const cmd = JSON.stringify({ cmd: 'walert', value: val ? 1 : 0 })
  send(cmd, () => {
    console.log('[WIFI] 提醒开关已下发:', val ? '开启' : '关闭')
    if (onSuccess) onSuccess(true)
  }, (err) => {
    console.warn('[WIFI] 提醒开关下发失败:', err)
    if (onFail) onFail(err)
  })
}

// 页面手动配网：下发成功后缓存为当前中继专属配置，后续自动同步优先使用。
function sendWifiConfig(ssid, pass, onSuccess, onFail) {
  const v = wifiProvision.validateWifiCredentials(ssid, pass)
  if (!v.ok) {
    if (onFail) onFail(new Error(v.msg))
    return
  }
  if (!state.writeDeviceInfo) {
    if (onFail) onFail(new Error('未找到可写入特征值'))
    return
  }
  const connectedName = state.connectedDeviceName
  const cmd = wifiProvision.buildWifiCommand(v.ssid, v.pass, connectedName)
  send(cmd, () => {
    const saved = wifiProvision.saveDeviceOverride(connectedName, v.ssid, v.pass)
    if (saved) console.log('[WIFI] 已缓存为当前中继专属配置:', wifiProvision.relayStorageKey(connectedName), v.ssid)
    if (onSuccess) onSuccess(saved)
  }, (err) => {
    console.warn('[WIFI] 手动配网下发失败:', v.ssid, err)
    if (onFail) onFail(err)
  })
}

// ========== 阿里云三元组蓝牙下发 ==========
// 连接中继后按 BLE 设备名从设备表缓存找对应三元组，直接写 BLE 给中继本地保存。
function sendConnectedAliyunTriple(session) {
  if (!session || session !== activeSession || !state.writeDeviceInfo) return
  const connectedName = state.connectedDeviceName
  aliyunProvision.findTripleForConnected(connectedName, (rec) => {
    if (session !== activeSession || !state.writeDeviceInfo) return
    if (!rec) {
      console.log('[ALIYUN] 未找到该中继的三元组:', connectedName)
      return
    }
    const cmd = aliyunProvision.buildCommand(rec)
    if (!cmd) return
    send(cmd, () => {
      console.log('[ALIYUN] 三元组已下发:', rec.DeviceName)
    }, (err) => {
      console.warn('[ALIYUN] 三元组下发失败:', err)
    })
  })
}

// 供页面/工具主动重发当前连接中继的三元组。
function sendAliyunTriple(onSuccess, onFail) {
  if (!state.writeDeviceInfo) {
    if (onFail) onFail(new Error('未找到可写入特征值'))
    return
  }
  aliyunProvision.findTripleForConnected(state.connectedDeviceName, (rec) => {
    if (!rec) {
      if (onFail) onFail(new Error('未找到该中继的三元组'))
      return
    }
    const cmd = aliyunProvision.buildCommand(rec)
    if (!cmd) {
      if (onFail) onFail(new Error('三元组不完整'))
      return
    }
    send(cmd, () => {
      console.log('[ALIYUN] 三元组已下发:', rec.DeviceName)
      if (onSuccess) onSuccess(rec)
    }, (err) => {
      console.warn('[ALIYUN] 三元组下发失败:', err)
      if (onFail) onFail(err)
    })
  })
}

// ========== 指令弹窗设备列表（云端 RENAME） ==========
function resolveDeviceDisplayNames(rawList, callback) {
  // 优先用内存缓存，没有则拉取
  dataCache.getDeviceList((cacheData) => {
    const recordList = (cacheData && cacheData.recordList) ? cacheData.recordList : []
    // 构建 deviceId → rename 映射
    const renameMap = {}
    recordList.forEach(r => {
      if (r.deviceId && r.rename) {
        renameMap[r.deviceId] = r.rename
      }
    })
    // 生成显示列表
    const displayList = rawList.map(name => {
      const rename = renameMap[name]
      if (rename && rename !== '-' && rename !== name) {
        return name + ' (' + rename + ')'
      }
      return name
    })
    console.log('[蓝牙] 设备显示列表（含云端RENAME）:', displayList)
    callback(displayList)
  }, false) // false = 不强制刷新，优先用缓存
}

// ========== 缓存管理 ==========
function clearCache() {
  state.cacheQueue = []
  saveCache()
  emit()
}

// ========== 供外部读取：缓存中"每台设备最新一条记录的时间" ==========
// 用途：设备列表倒计时。缓存里的数据是设备刚通过蓝牙上报、但尚未上传到服务器的，
// 服务器对时表里查不到，若只看服务器表会误判为"久未上报"。
// 因此把缓存里对应设备最新一条记录的时间也算作一次"上报时间"。
// 返回 { deviceId: { ts(毫秒), rawTime, type } }；无可用数据时返回 {}
// 取 [LORA RX] 缓存（最新在前），返回 [{ text, ts }]
function getLoraRxList() {
  if (!_inited && !state.loraRxList.length) loadLoraRxCache()
  return state.loraRxList.slice()
}

// 取 [LORA RX] 纯文本队列（最新在前）
function getLoraRxQueue() {
  return state.loraRxQueue.slice()
}

// 取 [LORA RX] 行里的设备/中继时间 t=（秒或毫秒）；没有返回 0。
// 固件把本地墙面时间编码成“伪 UTC”秒（UTC getter 才还原正确墙面时间）。
function _loraRxRawTMs(item) {
  const text = (item && item.text !== undefined)
    ? item.text
    : (typeof item === 'string' ? item : '')
  const mt = String(text).match(/\bt=(-?\d+(?:\.\d+)?)/i)
  if (!mt) return 0
  const n = Number(mt[1])
  if (isNaN(n) || n <= 0) return 0
  const ms = String(Math.abs(n)).length >= 12 ? n : n * 1000
  return (isFinite(ms) && ms > 0) ? Math.round(ms) : 0
}

// 统一取 [LORA RX] 的“有效上报时间”真实 epoch ms（供排序/倒计时/离线判断）：
// 优先设备 t=（把伪 UTC 的墙面时间按本地时区还原），没有时回退接收时刻 item.ts。
function getLoraRxEffectiveTs(item) {
  const tMs = _loraRxRawTMs(item)
  if (tMs) {
    const d = new Date(tMs)
    if (!isNaN(d.getTime())) {
      const localMs = new Date(
        d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(),
        d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()
      ).getTime()
      if (!isNaN(localMs)) return localMs
    }
    return tMs
  }
  return (item && item.ts) ? Number(item.ts) : 0
}

function _fmtLocalTime(ms) {
  if (!ms || !isFinite(ms)) return ''
  const d = new Date(ms)
  if (isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

function _fmtUtcWallTime(ms) {
  if (!ms || !isFinite(ms)) return ''
  const d = new Date(ms)
  if (isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
}

// 与蓝牙接收列表完全一致的显示时间串：有 t= 用伪 UTC 墙面时间（YYYY-MM-DD HH:mm:ss），
// 没有 t= 用接收时刻的本地时间（YYYY/MM/DD HH:mm:ss）。设备记录里的蓝牙行统一用这个串。
function getLoraRxEffectiveRawTime(item) {
  const tMs = _loraRxRawTMs(item)
  if (tMs) {
    const s = _fmtUtcWallTime(tMs)
    if (s) return s
  }
  const recv = (item && item.ts) ? Number(item.ts) : 0
  return recv ? _fmtLocalTime(recv) : ''
}

// 解析单条 [LORA RX] 行 → { deviceId, type, lorastr, ts, rawTime, battery }
//   格式："[LORA RX] 2|v3-5|1797033601|99|1 dev=v3-5 t=1797033601 rssi=-78 snr=8"
//   ts 用有效上报时间（优先 t=，否则接收时刻 item.ts），第2段是目标设备，第4段是电量：
//   对时(2) / 定位(1) / 跟踪(5) 都直接取第4段，空段视为无电量
function _parseLoraRxLine(item) {
  if (!item) return null
  const text = (item && item.text !== undefined)
    ? item.text
    : (typeof item === 'string' ? item : '')
  const prefix = loraBizPrefix(text)
  if (!prefix) return null
  let body = String(text).substring(text.indexOf(prefix) + prefix.length).trim()
  // 去尾部 key=value（rssi/snr 及新版 dev/t 等）
  body = body.replace(/\s+\w+=[^\s]+/g, '').trim()
  const parts = body.split('|')
  if (parts.length < 2) return null
  const type = (parts[0] || '').trim()
  const deviceId = (parts[1] || '').trim()
  if (!deviceId) return null
  const ts = getLoraRxEffectiveTs(item)
  let battery = ''
  if (type === '2' && parts.length >= 4) {
    const b = parseInt(parts[3], 10)
    if (!isNaN(b) && b >= 0 && b <= 100) battery = String(b)
  } else if (type === '1' || type === '5') {
    const raw = (parts[3] || '').trim()
    const n = Number(raw)
    if (raw && isFinite(n)) {
      if (raw.indexOf('.') >= 0) {
        if (n >= 0 && n <= 1) battery = String(n)
      } else if (n >= 0 && n <= 100) {
        battery = String(n)
      }
    }
  }
  // 定位(1)/跟踪(5)记录：第3段 "lat,lng" → lat/lng，需通过有效性校验（范围 + 非0,0）
  let lat = null, lng = null
  if ((type === '1' || type === '5') && parts.length >= 3) {
    const coord = String(parts[2]).split(/[,，]\s*/)
    if (coord.length >= 2) {
      const la = parseFloat(coord[0])
      const ln = parseFloat(coord[1])
      if (!isNaN(la) && !isNaN(ln) && la >= -90 && la <= 90 && ln >= -180 && ln <= 180 && !(la === 0 && ln === 0)) {
        lat = la; lng = ln
      }
    }
  }
  return { deviceId, type, lorastr: body, ts, rawTime: getLoraRxEffectiveRawTime(item), battery, lat, lng }
}

// 每台设备最新一条 [LORA RX] 记录的时间（供设备列表状态判断用）。
// 返回 { deviceId: { ts(毫秒), rawTime, type, lorastr } }，与 getLatestRecordByDevice 同形。
// 未 init 时惰性从本地缓存读出，保证打开小程序不进蓝牙页也有数据。
function getLoraRxLatestByDevice() {
  try { if (!state.loraRxList.length) loadLoraRxCache() } catch (e) { /* ignore */ }
  const map = {}
  const list = state.loraRxList || []
  for (let i = 0; i < list.length; i++) {
    const rec = _parseLoraRxLine(list[i])
    if (!rec || !rec.ts) continue
    const prev = map[rec.deviceId]
    if (!prev || rec.ts > prev.ts) {
      map[rec.deviceId] = { ts: rec.ts, rawTime: rec.rawTime, type: rec.type, lorastr: rec.lorastr }
    }
  }
  return map
}

// [LORA RX] 缓存里「最新一条定位正确」的记录（type=1/5 且坐标有效非0,0）。
// @param {string} [deviceId] - 传入时只取该设备的记录；不传则取所有设备最新一条
// 返回结构与 dataCache.getCachedDeviceGps 对齐：
//   { deviceId, type, lorastr, rawTime, upDateDevice, lat, lng, ts } 或 null
// 供地图中心/当前数据显示最新定位、首页实时定位与蓝牙缓存对比用。
function getLoraRxLatestValidGps(deviceId) {
  try { if (!state.loraRxList.length) loadLoraRxCache() } catch (e) { /* ignore */ }
  const list = state.loraRxList || []
  const owner = farm.owner()
  let best = null
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (owner && item.owner && item.owner !== owner) continue
    const rec = _parseLoraRxLine(item)
    if (!rec || (rec.type !== '1' && rec.type !== '5')) continue
    if (deviceId && rec.deviceId !== deviceId) continue
    if (rec.lat === null || rec.lng === null) continue
    if (!best || rec.ts > best.ts) {
      best = {
        deviceId: rec.deviceId,
        type: rec.type,
        lorastr: rec.lorastr,
        rawTime: rec.rawTime,
        upDateDevice: state.connectedDeviceName || rec.deviceId,
        lat: rec.lat,
        lng: rec.lng,
        ts: rec.ts
      }
    }
  }
  return best
}

// 每台设备最新一条「对时(2)/定位(1)/跟踪(5)」的电量（供设备列表电量兜底用）
// 返回 { deviceId: '99' }
function getLoraRxBatteryByDevice() {
  try { if (!state.loraRxList.length) loadLoraRxCache() } catch (e) { /* ignore */ }
  const map = {}
  const bestTs = {}
  const list = state.loraRxList || []
  for (let i = 0; i < list.length; i++) {
    const rec = _parseLoraRxLine(list[i])
    if (!rec || !rec.battery) continue
    if (!bestTs[rec.deviceId] || rec.ts > bestTs[rec.deviceId]) {
      bestTs[rec.deviceId] = rec.ts
      map[rec.deviceId] = rec.battery
    }
  }
  return map
}

// 每台设备最新一条 [LORA RX] 6 号配置记录（6|deviceId|configStr|...）
// 返回 { deviceId: { deviceId, lorastr, ts(毫秒), rawTime } }；只取第3段含逗号的真配置帧
function getLoraRxLatestConfigByDevice() {
  try { if (!state.loraRxList.length) loadLoraRxCache() } catch (e) { /* ignore */ }
  const map = {}
  const list = state.loraRxList || []
  for (let i = 0; i < list.length; i++) {
    const rec = _parseLoraRxLine(list[i])
    if (!rec || rec.type !== '6') continue
    const parts = String(rec.lorastr || '').split('|')
    if (!(parts.length >= 3 && String(parts[2] || '').indexOf(',') >= 0)) continue
    const prev = map[rec.deviceId]
    if (!prev || rec.ts > prev.ts) {
      map[rec.deviceId] = {
        deviceId: rec.deviceId,
        lorastr: rec.lorastr,
        ts: rec.ts,
        rawTime: rec.rawTime
      }
    }
  }
  return map
}

// 清空 [LORA RX] 专用缓存（不影响接收列表 receivedList）
function clearLoraRx() {
  state.loraRxList = []
  state.loraRxQueue = []
  saveLoraRxCache()
  emit()
}

// 清空所有蓝牙缓存：接收列表 + [LORA RX] 专用缓存（持久化）+ 上传队列
function clearAllCache() {
  state.receivedList = []
  state.loraRxList = []
  state.loraRxQueue = []
  state.cacheQueue = []
  saveLoraRxCache()
  saveCache()
  emit()
}

function getLatestRecordByDevice() {
  // 未 init 时缓存尚未从本地读出，这里补读一次（幂等，不影响全局状态）
  if (!_inited) loadCache()
  const map = {}
  const queue = state.cacheQueue
  if (!queue || !queue.length) return map
  for (let i = 0; i < queue.length; i++) {
    const rec = _parseCacheRecordTime(queue[i])
    if (!rec || !rec.deviceId) continue
    const prev = map[rec.deviceId]
    if (!prev || rec.ts > prev.ts) map[rec.deviceId] = rec
  }
  return map
}

// 解析单条蓝牙缓存记录 → { deviceId, ts, rawTime, type }；无法解析出有效时间时返回 null
// 缓存条目为 handleBleData 存入的字符串：
//   1) JSON：{"info":"1|v4-10|...","time":"2026/8/10 23:13:33","upDateDevice":"v4-27","rssi":..,"snr":..}
//      - 设备ID 取 info 管道格式第2段（与服务器 deviceId 列一致）
//      - info 缺失时兜底用 upDateDevice（上报/中继设备）
//   2) 非 JSON（原始管道文本）：通常不含可靠时间，忽略
function _parseCacheRecordTime(raw) {
  if (raw === undefined || raw === null) return null
  let obj
  try {
    obj = JSON.parse(String(raw))
  } catch (e) {
    return null
  }
  if (!obj || typeof obj !== 'object') return null

  const infoText = obj.info ? String(obj.info) : ''
  let deviceId = obj.deviceId || obj.deviceid || ''
  let type = ''
  if (infoText) {
    const seg = infoText.split('|')
    if (seg.length >= 2 && seg[1]) deviceId = seg[1]
    type = seg[0] || ''
  }
  if (!deviceId && obj.upDateDevice) deviceId = obj.upDateDevice
  if (!deviceId || deviceId === '-') return null

  const rawTime = obj.time || ''
  if (!rawTime || rawTime === '-') return null
  const ts = new Date(rawTime).getTime()
  if (isNaN(ts)) return null

  // lorastr 一并返回：设备列表判断"定位记录坐标是否有效(0,0)"时需要原始数据
  return { deviceId, ts, rawTime, type, lorastr: infoText }
}

// ========== 供外部读取：本地蓝牙缓存记录（按设备过滤） ==========
// 用途：设备记录页断网时，把"已通过蓝牙收到、但尚未上传服务器"的记录与
// 设备GPS表/对时记录合并展示（按时间排序）。
// 只读取本地缓存，不触发连接/上传等任何副作用；未 init 时先从本地存储补读一次。
// @param {string} [deviceId] - 设备ID；不传则返回全部设备的缓存记录
// @returns {Array<{deviceId:string,lorastr:string,msgType:string,rawTime:string,upDateDevice:string,rssi:string,snr:string}>}
function getCachedRecords(deviceId) {
  if (!_inited) loadCache()
  const out = []
  const queue = state.cacheQueue || []
  for (let i = 0; i < queue.length; i++) {
    const rec = _parseCacheEntry(queue[i])
    if (!rec) continue
    if (deviceId && rec.deviceId !== deviceId) continue
    out.push(rec)
  }
  return out
}

// 解析单条蓝牙缓存记录为完整对象（含 info/时间/信号等）；无法解析出设备或数据时返回 null
// 缓存条目为 handleBleData 存入的字符串：
//   1) JSON：{"info":"1|v4-10|lat,lng|...","time":"2026/8/10 23:13:33","upDateDevice":"v4-27","rssi":..,"snr":..}
//      - 设备ID 取 info 管道格式第2段（与服务器 deviceId 列一致）
//      - info 缺失时兜底用 upDateDevice（上报/中继设备）
//   2) 非 JSON（原始管道文本）：无结构化字段，忽略
function _parseCacheEntry(raw) {
  if (raw === undefined || raw === null) return null
  let obj
  try {
    obj = JSON.parse(String(raw))
  } catch (e) {
    return null
  }
  if (!obj || typeof obj !== 'object') return null

  const infoText = obj.info ? String(obj.info) : ''
  if (!infoText || infoText === '-') return null
  const seg = infoText.split('|')
  let deviceId = obj.deviceId || obj.deviceid || ''
  if (seg.length >= 2 && seg[1]) deviceId = seg[1]
  if (!deviceId) deviceId = obj.upDateDevice || ''
  if (!deviceId || deviceId === '-') return null

  return {
    deviceId,
    lorastr: infoText,
    msgType: seg[0] || '-',
    rawTime: obj.time || '',
    upDateDevice: obj.upDateDevice || '',
    rssi: (obj.rssi !== undefined && obj.rssi !== null) ? String(obj.rssi) : '',
    snr: (obj.snr !== undefined && obj.snr !== null) ? String(obj.snr) : ''
  }
}

// ========== 初始化（只执行一次） ==========
function init() {
  if (_inited) return
  _inited = true
  // 新版不再缓存/上传：清掉历史遗留的本地缓存，避免旧数据继续在设备列表/详情页显示
  state.cacheQueue = []
  try { wx.removeStorageSync(STORAGE_KEY) } catch (e) { /* ignore */ }
  // [LORA RX] 专用缓存独立持久化，恢复历史（不受上面清理影响）
  loadLoraRxCache()
  state.autoUpload = false
  state.isCenterUploading = false
  // 全局注册数据接收回调：页面销毁后依然生效，连接保持期间持续收数
  // Listen once for the whole mini program, independent of page navigation.
  if (typeof wx.onAppHide === 'function' && typeof wx.onAppShow === 'function') {
    wx.onAppHide(() => { appVisible = false })
    wx.onAppShow(() => {
      appVisible = true
      showDisconnectNotice()
    })
  }
  if (typeof wx.onBLEConnectionStateChange === 'function') {
    wx.onBLEConnectionStateChange(({ deviceId, connected }) => {
      if (connected !== false || !activeSession || deviceId !== activeSession.deviceId) return
      if (!activeSession.closing) pendingDisconnect = { name: state.connectedDeviceName }
      clearConnection()
      showDisconnectNotice()
    })
  }
  wx.onBLECharacteristicValueChange(function (res) {
    handleBleData(res)
  })
}

module.exports = {
  init,
  getState,
  subscribe,
  unsubscribe,
  connect,
  disconnect,
  send,
  sendWifiConfig,
  sendWifiAlert,
  getWifiAlert,
  resetDiscoveredRelays,
  sendAliyunTriple,
  toggleSync,
  toggleCenterUpload,
  toggleAutoUpload,
  processGPSQueue,
  clearCache,
  getLatestRecordByDevice,
  getCachedRecords,
  getLoraRxList,
  getLoraRxQueue,
  getLoraRxLatestByDevice,
  getLoraRxLatestValidGps,
  getLoraRxBatteryByDevice,
  getLoraRxLatestConfigByDevice,
  getLoraRxEffectiveTs,
  getLoraRxEffectiveRawTime,
  clearLoraRx,
  clearAllCache,
  resolveDeviceDisplayNames,
  loraBizPrefix,
  isLoraBizText,
  textToAb
}
