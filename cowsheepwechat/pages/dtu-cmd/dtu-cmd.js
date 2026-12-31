// pages/dtu-cmd/dtu-cmd.js
// DTU发送指令页面：选择设备 → 输入/快捷指令 → HTTP发送到云函数
// 已连接蓝牙时：标题变"设备蓝牙指令"，中继固定为蓝牙设备，指令通过蓝牙发送
const bleManager = require('../../utils/ble-manager.js')
const dataCache = require('../../config/data-cache.js')
const timeWindowCodec = require('../../utils/time-window-codec.js')
const { buildLocatorBatch } = require('../../utils/locator-batch.js')

// DTU 指令转发云函数地址
const FC_URL = 'https://gpsmoveinfo.cn/fc/sendtodtucmd'
// 指令缓存时间：小程序本地缓存，默认取上次选择
const CMD_TIME_STORAGE_KEY = 'dtu_cmd_time'

const BATCH_LABEL = '全部定位器（批量下发）'

function hasKey(field) {
  return !!field && !!String(field).trim() && String(field).trim() !== '-'
}

function displayName(record) {
  const { deviceId, rename } = record
  return hasKey(rename) && rename !== deviceId ? deviceId + ' (' + rename + ')' : deviceId
}

// 与两种中继的 36 字节空口上限一致。只拆指令名，保留 cfg / cent 的全部参数。
function batchError(cmd, value) {
  if (!/^[a-zA-Z0-9_-]+$/.test(cmd) || cmd === 'batch') return '请填写定位器指令名，无需手动封装 batch'
  if (!/^[!-~]+$/.test(value) || value.includes('|')) return '参数不能为空或含空格、竖线及中文'
  if (cmd.length + 1 + value.length > 25) return '指令名、逗号和参数合计最多 25 字节'
  const ranges = {
    pre5: [0, 1], brief: [0, 1], dbg: [0, 1], pwr: [10, 20], srch: [2, 10],
    extm: [0, 10], gps: [0, 60], txlen: [24, 48], info: [0, 13],
    dcnt: [1, 60], mode: [0, 255], freq: [400, 960]
  }
  const range = ranges[cmd]
  if (Array.isArray(range) && (!/^(0|[1-9]\d*)$/.test(value) || +value < range[0] || +value > range[1])) {
    return cmd + ' 参数应为 ' + range[0] + '～' + range[1] + ' 的整数'
  }
  if (cmd === 'ren' && !/^[a-zA-Z0-9_-]{1,5}$/.test(value)) return '设备名应为 1～5 位字母、数字、横线或下划线'
  if (cmd === 'cfg') {
    const fields = value.split(',')
    if (!/^\d{1,2},[a-zA-Z0-9]{2},[a-zA-Z0-9]{2}(,([1-9]|10))?$/.test(value) ||
        +fields[0] < 1 || +fields[0] > 60 || !timeWindowCodec.decodeTimeWindow(fields[1]) ||
        !timeWindowCodec.decodeTimeWindow(fields[2])) return '请检查周期、时间代号和主周期'
  }
  if (cmd === 'cent') {
    const coords = value.split(',')
    if (coords.length !== 2 || !coords.every(v => /^-?\d+(\.\d{1,5})?$/.test(v)) ||
        Math.abs(+coords[0]) > 90 || Math.abs(+coords[1]) > 180) return '请输入有效经纬度，最多 5 位小数'
  }
  return ''
}

Page({
  data: {
    // 蓝牙状态（已连接时页面切换为"设备蓝牙指令"模式）
    bleConnected: false,
    bleForward: true, // 连接或换中继后默认全量中继，独立于 DTU 的选择。
    bleDeviceName: '',
    navTitle: '设备DTU指令',
    // 只有用户明确选择的批量选项才有 isBatch 标记，空列表和无效 ID 均不能触发。
    deviceList: [],
    deviceDisplayList: [],
    deviceIndex: 0,
    batchMode: false,
    batchMinutes: 30,
    relayDisplayList: ['全量中继'],
    relayDeviceList: ['ALL'],
    relayIndex: 0,

    // 指令内容
    cmdText: '',
    cmdTime: '0',      // 随指令发送的 time 参数（默认0，发送时自动注入到JSON）
    quickSelected: 0,  // 当前选中快捷按钮
    sendmodeValue: 0,  // 上报模式当前值（0/1 循环切换）
    gpsIndex: 0,     // 上报GPS：已改为弹出列表选择（0/10/15/30/45/59）
    readinfoIndex: 0,  // 获取信息下拉选中索引（0=连报1~11，12=单独查询预搜早报）
    // 获取内容下拉：标签与 value 一一对应
    readinfoLabels: [
      '0 全部信息(连报1-11)',
      '1 RTC漂移 drift',
      '2 收包质量 rssi',
      '3 农场中心 cent',
      '4 设备概况 info',
      '5 芯片UID uid',
      '6 配置参数 config',
      '7 搜星时间 srch',
      '8 收发统计 txrx',
      '9 错误统计 err',
      '10 续搜时长 extm',
      '11 当天搜星总长 daytm',
      '12 预搜早报开关 pre5',
      '13 简报开关 brief'
    ],
    readinfoValues: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13'],
    readInfoSheetShow: false, // 获取信息选择弹层（13项，actionSheet 上限6项故自定义）
    gpsReportSheetShow: false, // 上报GPS选择弹层（7项，超过 actionSheet 上限6项故自定义）
    gpsReportLabels: [
      '0 分钟（一个搜星周期）',
      '1 分钟（搜到一次正确）',
      '10 分钟',
      '15 分钟',
      '30 分钟',
      '45 分钟',
      '59 分钟'
    ],
    gpsReportValues: [0, 1, 10, 15, 30, 45, 59],
    gpsReportIndex: 0,
    searchtimeValue: 2, // 搜星时间：当前选中值（2/3/5/8/10 分钟，最小2最大10）
    extendtimeValue: 0, // 延长搜星时间：弹出选择（0/2/3/5/8/10 分钟），按钮显示当前值
    txPowerValue: 20,   // 发射功率：弹出选择（10/15/18/20/24 dbm），按钮显示当前值
    pre5Action: '', // 仅标识待发送的操作，设备状态以查询回执为准
    briefAction: '', // 仅标识待发送的简报操作，设备状态以查询回执为准
    relayrebootValue: 0, // 设备重启当前值（0/1 循环切换）
    debugValue: 0,     // debug：下一次点击将发送的 value（0↔1 切换）
    loraHzValue: 433,  // LoRa 频段：433↔915 切换（点击发当前值，再翻转）
    settxlenIndex: 0,  // 单帧字节上限：下一次点击将发送的档位索引（24/32/40/44/48 循环）
    settxlenValues: [24, 32, 40, 44, 48], // 常用空口上限档位，覆盖 24~48 范围

    // 发送日志
    sendLog: [],

    // ===== 配置下发弹框 =====
    showConfigModal: false,
    hourRange: (() => { const arr = []; for (let i = 0; i <= 24; i++) arr.push(i); return arr })(),      // 结束时间可选 0-24
    startHourRange: (() => { const arr = []; for (let i = 0; i <= 23; i++) arr.push(i); return arr })(),  // 开始时间可选 0-23
    configPeriodRange: [5, 10, 15, 30, 60], // 上报周期可选档位（分钟）
    configPeriodIndex: 1,        // 上报周期滚轮索引（默认10分钟）
    configWorkStart: 0,          // 开机时间开始（小时索引）
    configWorkEnd: 24,           // 开机时间结束（24=23:59）
    configGpsStart: 12,          // GPS工作时间开始
    configGpsEnd: 24,            // GPS工作时间结束（24=23:59）
    // 主周期可选（分钟 10-100，每档+10；对应参数 = 分钟/10 = 1-10）
    mainPeriodRange: (() => { const arr = []; for (let i = 1; i <= 10; i++) arr.push(i * 10); return arr })(),
    configMainPeriodIndex: 0        // 主周期选中索引（默认10分钟，参数1）
  },

  onLoad(options) {
    // 指令缓存时间默认取上次选择（本地缓存）
    const savedTime = wx.getStorageSync(CMD_TIME_STORAGE_KEY)
    if (savedTime !== '' && savedTime !== null && savedTime !== undefined) {
      this.setData({ cmdTime: String(savedTime) })
    }
    // 初始化全局蓝牙管理（幂等，只注册一次数据接收回调）
    bleManager.init()
    const preselectDeviceId = options.deviceId || ''
    dataCache.getDeviceList(deviceData => {
      const records = deviceData && Array.isArray(deviceData.recordList) ? deviceData.recordList : []
      const relays = new Map()
      const locators = new Map()
      records.forEach(record => {
        if (!record || !hasKey(record.deviceId)) return
        const id = record.deviceId
        if (hasKey(record.ProductKey)) {
          locators.delete(id)
          if (!relays.has(id) || hasKey(record.DeviceName)) relays.set(id, record)
        } else if (!relays.has(id) && !locators.has(id)) {
          locators.set(id, record)
        }
      })
      const targets = Array.from(locators.values()).map(d => ({ deviceId: d.deviceId, label: displayName(d) }))
      const gateways = Array.from(relays.values()).filter(d => hasKey(d.DeviceName))
      let index = preselectDeviceId ? targets.findIndex(d => d.deviceId === preselectDeviceId) : 0
      if (index < 0 || !targets.length) {
        targets.unshift({ label: locators.size || relays.size ? '请选择目标定位器' : '暂无可用设备' })
        index = 0
      }
      if (locators.size || relays.size) {
        targets.unshift({ deviceId: '', isBatch: true, label: BATCH_LABEL })
        index++
      }
      this.setData({
        deviceList: targets,
        deviceDisplayList: targets.map(d => d.label),
        deviceIndex: index,
        batchMode: false,
        relayDisplayList: ['全量中继（' + gateways.length + ' 台）'].concat(gateways.map(displayName)),
        relayDeviceList: ['ALL'].concat(gateways),
        relayIndex: 0
      })
    })
  },

  // ========== 蓝牙状态订阅 ==========
  onShow() {
    if (!this._onBleUpdateBound) {
      this._onBleUpdateBound = this._onBleUpdate.bind(this)
    }
    bleManager.subscribe(this._onBleUpdateBound)
    this._onBleUpdate() // 进入页面立即同步一次当前状态
  },

  onHide() {
    if (this._onBleUpdateBound) bleManager.unsubscribe(this._onBleUpdateBound)
  },

  onUnload() {
    if (this._onBleUpdateBound) bleManager.unsubscribe(this._onBleUpdateBound)
  },

  // 蓝牙状态变化：更新标题、中继固定显示
  _onBleUpdate() {
    const s = bleManager.getState()
    const id = s.writeDeviceInfo && s.writeDeviceInfo.deviceId
    const changed = !s.connected || this._bleId !== id || this.data.bleDeviceName !== s.connectedDeviceName
    this._bleId = id
    this.setData({
      bleForward: changed ? true : this.data.bleForward,
      bleConnected: s.connected,
      bleDeviceName: s.connectedDeviceName,
      navTitle: s.connected ? '设备蓝牙指令' : '设备DTU指令'
    })
  },

  onBleScope(e) {
    if (!this.data.bleConnected) return
    this.setData({ bleForward: String(e.currentTarget.dataset.fwd) === '1' })
  },

  // ========== 设备选择 ==========
  onDeviceChange(e) {
    const index = Number(e.detail.value)
    const target = this.data.deviceList[index]
    if (!target || !Number.isInteger(index) || String(e.detail.value) !== String(index)) return
    const batchMode = target.isBatch === true
    const patch = { deviceIndex: index, batchMode }
    if (batchMode !== this.data.batchMode) patch.cmdText = this._updateTime(batchMode, this.data.cmdTime)
    this.setData(patch)
  },

  // 中继转发设备选择（蓝牙模式下固定为蓝牙设备，不可选）
  onRelayChange(e) {
    if (this.data.bleConnected) return
    this.setData({ relayIndex: parseInt(e.detail.value) })
  },

  // ========== 指令输入 ==========
  onCmdInput(e) {
    this.setData({ cmdText: e.detail.value, quickSelected: 0 })
  },

  // 普通指令保留缓存时间。批量有效期仅写入发送时生成的外层 batch。
  _commandText(cmd, value) {
    const obj = { cmd, value }
    if (!this.data.batchMode) obj.time = Number(this.data.cmdTime) || 0
    return JSON.stringify(obj)
  },

  _updateTime(batchMode, time) {
    const text = this.data.cmdText
    if (!text) return text
    try {
      const obj = JSON.parse(text)
      if (!obj || !obj.cmd) return text
      if (batchMode) delete obj.time
      else obj.time = Number(time) || 0
      return JSON.stringify(obj)
    } catch (e) { return text }
  },

  onBatchDuration(e) {
    const minutes = Number(e.currentTarget.dataset.minutes)
    if (minutes === 30 || minutes === 60) this.setData({ batchMinutes: minutes })
  },

  onCmdTimeTap() {
    if (this.data.batchMode) return
    const options = [0, 15, 30, 60]
    wx.showActionSheet({
      itemList: ['0（永久）', '15 分钟', '30 分钟', '60 分钟'],
      success: (res) => {
        const n = options[res.tapIndex]
        if (n === undefined) return
        wx.setStorageSync(CMD_TIME_STORAGE_KEY, n)
        this.setData({ cmdTime: String(n), cmdText: this._updateTime(false, n) })
      }
    })
  },

  // ========== 快捷按钮 ==========
  // 上报GPS：打开自定义弹层（7项，wx.showActionSheet 上限6项）
  onQuickReportGps() {
    this.setData({ gpsReportSheetShow: true })
  },
  // 关闭上报GPS弹层
  onCloseGpsReportSheet() {
    this.setData({ gpsReportSheetShow: false })
  },
  // 选中上报GPS时长：填入 gps 指令并关闭弹层
  onSelectGpsReport(e) {
    const idx = Number(e.currentTarget.dataset.index) || 0
    const val = this.data.gpsReportValues[idx]
    this.setData({
      gpsReportSheetShow: false,
      gpsReportIndex: idx,
      cmdText: this._commandText('gps', val),
      quickSelected: 5
    })
  },

  onQuickNormalMode() {
    const newVal = this.data.sendmodeValue === 0 ? 1 : 0
    this.setData({
      cmdText: this._commandText('mode', newVal),
      quickSelected: 12,
      sendmodeValue: newVal
    })
  },

  // 获取信息：点击弹出选择列表（0~12 共13项），选中后填入指令
  onQuickReadInfo() {
    this.setData({ readInfoSheetShow: true })
  },
  // 关闭获取信息弹层
  onCloseReadInfoSheet() {
    this.setData({ readInfoSheetShow: false })
  },
  // 选中获取信息项：填入 readinfo 指令并关闭弹层
  onSelectReadInfo(e) {
    const idx = Number(e.currentTarget.dataset.index) || 0
    this.setData({
      readInfoSheetShow: false,
      readinfoIndex: idx,
      cmdText: this._commandText('info', this.data.readinfoValues[idx]),
      quickSelected: 21
    })
  },

  // 获取内容下拉切换：同时把选中的 value 填入指令框
  onReadInfoChange(e) {
    const idx = parseInt(e.detail.value) || 0
    this.setData({
      readinfoIndex: idx,
      cmdText: this._commandText('info', this.data.readinfoValues[idx]),
      quickSelected: 21
    })
  },

  // 设备重启：每点一次切换 value 0 → 1 → 0 循环（默认先发0；按钮上显示"下一次点击将发送的值"）
  onQuickRelayReboot() {
    const val = this.data.relayrebootValue
    this.setData({
      cmdText: this._commandText('reset', val),
      quickSelected: 22,
      relayrebootValue: val === 0 ? 1 : 0
    })
  },

  // 发射功率：弹出 10/15/18/20/24 dbm
  onQuickTxPower() {
    const options = [10, 15, 18, 20, 24]
    wx.showActionSheet({
      itemList: options.map(v => v + ' dbm'),
      success: (res) => {
        const val = options[res.tapIndex]
        if (val === undefined) return
        this.setData({
          cmdText: this._commandText('pwr', val),
          quickSelected: 16,
          txPowerValue: val
        })
      }
    })
  },
  // LoRa 频段：433↔915 切换（点击发当前值，再翻转到另一个，按钮显示下一次将发送的值）
  onQuickLoraHz() {
    const val = this.data.loraHzValue
    this.setData({
      cmdText: this._commandText('freq', val),
      quickSelected: 28,
      loraHzValue: val === 433 ? 915 : 433
    })
  },
  // 单帧字节上限 settxlen：每点一次发当前档位，再翻到下一档（24→32→40→44→48→24）
  // 按钮显示"下一次点击将发送的值"
  onQuickSetTxLen() {
    const vals = this.data.settxlenValues
    const idx = this.data.settxlenIndex % vals.length
    this.setData({
      cmdText: this._commandText('txlen', vals[idx]),
      quickSelected: 30,
      settxlenIndex: idx + 1
    })
  },
  // 搜星时间：弹出 2/3/5/8/10 分钟（最小2，最大10）
  onQuickSearchTime() {
    const options = [2, 3, 5, 8, 10]
    wx.showActionSheet({
      itemList: ['2 分钟', '3 分钟', '5 分钟', '8 分钟', '10 分钟'],
      success: (res) => {
        const val = options[res.tapIndex]
        if (val === undefined) return
        this.setData({
          cmdText: this._commandText('srch', val),
          quickSelected: 23,
          searchtimeValue: val
        })
      }
    })
  },
  // 延长搜星时间：弹出 0/2/3/5/8/10 分钟（0=关闭）
  onQuickExtendTime() {
    const options = [0, 2, 3, 5, 8, 10]
    wx.showActionSheet({
      itemList: ['0（关闭）', '2 分钟', '3 分钟', '5 分钟', '8 分钟', '10 分钟'],
      success: (res) => {
        const val = options[res.tapIndex]
        if (val === undefined) return
        this.setData({
          cmdText: this._commandText('extm', val),
          quickSelected: 29,
          extendtimeValue: val
        })
      }
    })
  },

  // V2.30 起支持。与其他快捷指令一样，选择后由用户确认发送。
  onQuickPre5() {
    wx.showActionSheet({
      itemList: ['开启预搜早报', '关闭预搜早报', '查询早报开关'],
      success: ({ tapIndex }) => {
        const action = ['开', '关', '查'][tapIndex]
        if (!action) return
        const query = tapIndex === 2
        const cmd = query ? 'info' : 'pre5'
        const value = query ? '12' : (tapIndex === 0 ? 1 : 0)
        this.setData({
          cmdText: this._commandText(cmd, value),
          quickSelected: 31,
          pre5Action: action,
          readinfoIndex: query ? this.data.readinfoValues.indexOf(value) : this.data.readinfoIndex
        })
      }
    })
  },

  // 简报开关：1=压缩上报(当天秒+中继相对偏移)，0=全量上报(完整时间戳+绝对5位小数坐标)
  onQuickBrief() {
    wx.showActionSheet({
      itemList: ['开启简报（压缩）', '关闭简报（全量）', '查询简报开关'],
      success: ({ tapIndex }) => {
        const action = ['开', '关', '查'][tapIndex]
        if (!action) return
        const query = tapIndex === 2
        const cmd = query ? 'info' : 'brief'
        const value = query ? '13' : (tapIndex === 0 ? 1 : 0)
        this.setData({
          cmdText: this._commandText(cmd, value),
          quickSelected: 32,
          briefAction: action,
          readinfoIndex: query ? this.data.readinfoValues.indexOf(value) : this.data.readinfoIndex
        })
      }
    })
  },

  // 快捷指令：设置农场中心位置 — 从登录信息中读取 mapcenter
  // 指令格式：{"cmd":"cent","value":"lat,lng"}，lat/lng 保留 5 位小数（逗号分隔）
  onQuickFarmCenter() {
    // 读取登录时服务器返回的 mapcenter（与 settings.js _readMapCenter 一致）
    let serverData = null
    try {
      serverData = getApp().globalData.serverData || wx.getStorageSync('login_server_data')
    } catch (e) { /* ignore */ }
    let center = ''
    if (serverData && serverData.data) {
      const attrs = serverData.data.attributes
      if (Array.isArray(attrs)) {
        const item = attrs.find(a => a && a.columnName === 'mapcenter')
        if (item && item.columnValue) center = String(item.columnValue)
      }
      if (!center && serverData.data.mapcenter) {
        center = String(serverData.data.mapcenter)
      }
    }
    if (!center || center === '-') {
      wx.showToast({ title: '未获取到农场坐标', icon: 'none' })
      return
    }
    // 解析 lat/lng（兼容 "lat,lng" / "lat|lng" / "lat，lng" 等分隔符）
    const parts = String(center).split(/[｜|,，]\s*/)
    if (parts.length < 2) {
      wx.showToast({ title: '坐标格式有误', icon: 'none' })
      return
    }
    const lat = parseFloat(parts[0])
    const lng = parseFloat(parts[1])
    if (isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) {
      wx.showToast({ title: '坐标格式有误', icon: 'none' })
      return
    }
    // 保留 5 位小数，英文逗号分隔（与示例格式 "26.52958,109.39087" 一致）
    const value = lat.toFixed(5) + ',' + lng.toFixed(5)
    this.setData({
      cmdText: this._commandText('cent', value),
      quickSelected: 20
    })
    this.addLog('info', '已生成农场中心指令: ' + value)
  },

  // 设备数量：弹出 15/30/60 台（用于对时分段）
  onQuickDeviceCount() {
    const options = [15, 30, 60]
    wx.showActionSheet({
      itemList: ['15 台', '30 台', '60 台'],
      success: (res) => {
        const val = options[res.tapIndex]
        if (val === undefined) return
        this.setData({
          cmdText: this._commandText('dcnt', String(val)),
          quickSelected: 24
        })
      }
    })
  },

  // debug：调试指令，每点一次 value 在 0↔1 间切换（按钮显示下一次将发送的值）
  onQuickDebug() {
    const val = this.data.debugValue
    this.setData({
      cmdText: this._commandText('dbg', val),
      quickSelected: 27,
      debugValue: val === 0 ? 1 : 0
    })
  },

  onQuickConfig() {
    if (this.data.batchMode) {
      this.setData({ quickSelected: 18 })
      this._openConfigModal(null)
      return
    }
    const device = this.data.deviceList[this.data.deviceIndex]
    if (!device || !device.deviceId) {
      wx.showToast({ title: '请先选择目标设备', icon: 'none' })
      return
    }

    const targetIndex = this.data.deviceIndex
    this.setData({ quickSelected: 18 })
    // 打开配置下发弹框：优先用缓存中的设备配置预填（一般与网络一致，避免闪动），无缓存时用默认值
    const cached = dataCache.getCachedDeviceConfig(device.deviceId)
    const cachedDefaults = cached && cached.lorastr ? this._parseLoraConfigToModal(cached.lorastr) : null
    this._openConfigModal(cachedDefaults)
    if (cachedDefaults) {
      this.addLog('info', '已用缓存配置预填弹框: ' + cached.lorastr)
    }

    // 异步刷新设备配置表缓存（forceRefresh=true）：更新全局缓存并按当前设备重新预填弹框
    // 走 dataCache 而非直接 wx.request，请求自动去重并写入 app.globalData.deviceConfigCache，其他页面（设备列表等）也会复用
    const that = this
    dataCache.refreshDeviceConfigAll((configData) => {
      if (!that.data.showConfigModal || that.data.batchMode ||
          that.data.deviceIndex !== targetIndex) return
      const configMap = (configData && configData.configMap) || {}
      const cfg = configMap[device.deviceId]
      const configLorastr = (cfg && cfg.lorastr) || ''
      if (configLorastr) {
        const defaults = that._parseLoraConfigToModal(configLorastr)
        if (defaults) {
          that._openConfigModal(defaults)
          that.addLog('info', '已加载设备配置预填弹框: ' + configLorastr)
        }
      }
    })
  },

  // 打开配置下发弹框，defaults 为空时使用默认值 10,0-24,12-24,主周期1(10分钟)
  _openConfigModal(defaults) {
    // iOS：弹框会盖住页面但不会自动收起输入框键盘，先主动收一次，
    // 否则点弹框内 picker 时键盘会跟着弹出来挡住界面
    try { wx.hideKeyboard({}) } catch (e) { /* 无键盘时忽略 */ }
    const d = defaults || {}
    // 上报周期转为滚轮索引：精确匹配档位，匹配不到（旧配置如20分钟）取最接近的档位
    const p = parseInt(d.configPeriod !== undefined ? d.configPeriod : '10', 10)
    const range = this.data.configPeriodRange
    let pIdx = range.indexOf(isNaN(p) ? 10 : p)
    if (pIdx < 0) {
      pIdx = 0
      let best = Infinity
      range.forEach((v, i) => {
        const diff = Math.abs(v - (isNaN(p) ? 10 : p))
        if (diff < best) { best = diff; pIdx = i }
      })
    }
    this.setData({
      showConfigModal: true,
      configPeriodIndex: pIdx,
      configWorkStart: d.configWorkStart !== undefined ? d.configWorkStart : 0,
      configWorkEnd: d.configWorkEnd !== undefined ? d.configWorkEnd : 24,
      configGpsStart: d.configGpsStart !== undefined ? d.configGpsStart : 12,
      configGpsEnd: d.configGpsEnd !== undefined ? d.configGpsEnd : 24,
      configMainPeriodIndex: d.configMainPeriod !== undefined
        ? Math.max(0, Math.min(9, d.configMainPeriod - 1))
        : 0
    })
  },

  // 解析设备配置 lorastr 第3段: 上报周期,开机时间,GPS工作时间,主周期 → 弹框默认值
  // 兼容两位代号（新格式）与 start-duration（旧格式）；无法解析返回 null
  _parseLoraConfigToModal(lorastr) {
    const parts = String(lorastr || '').split('|')
    if (parts.length < 3 || !parts[2]) return null
    const segs = parts[2].split(',')
    if (segs.length < 3) return null

    const period = parseInt(segs[0], 10)
    const workWin = timeWindowCodec.parseTimeWindow(segs[1])
    const gpsWin = timeWindowCodec.parseTimeWindow(segs[2])
    if (!workWin || !gpsWin) return null

    // 主周期（参数 1-10 = 10-100分钟），第4段可选，缺失默认参数1（10分钟）
    let mainPeriod = 1
    if (segs.length >= 4) {
      const mp = parseInt(segs[3], 10)
      if (!isNaN(mp) && mp >= 1 && mp <= 10) mainPeriod = mp
    }

    // end=23 代表 23:59，弹框结束时间回填为 24（对应"当天最后一刻"）
    return {
      configPeriod: String(isNaN(period) || period < 5 ? 10 : (period > 60 ? 60 : period)),
      configWorkStart: workWin.start,
      configWorkEnd: workWin.end === 23 ? 24 : workWin.end,
      configGpsStart: gpsWin.start,
      configGpsEnd: gpsWin.end === 23 ? 24 : gpsWin.end,
      configMainPeriod: mainPeriod
    }
  },

  // ===== 配置下发弹框交互 =====
  // 上报周期用滚轮选择（不用键盘，iOS 上键盘会干扰后续 picker 操作）
  onConfigPeriodChange(e) {
    this.setData({ configPeriodIndex: parseInt(e.detail.value, 10) })
  },

  onConfigWorkStartChange(e) {
    this.setData({ configWorkStart: parseInt(e.detail.value, 10) })
  },

  onConfigWorkEndChange(e) {
    this.setData({ configWorkEnd: parseInt(e.detail.value, 10) })
  },

  onConfigGpsStartChange(e) {
    this.setData({ configGpsStart: parseInt(e.detail.value, 10) })
  },

  onConfigGpsEndChange(e) {
    this.setData({ configGpsEnd: parseInt(e.detail.value, 10) })
  },

  onConfigMainPeriodChange(e) {
    this.setData({ configMainPeriodIndex: parseInt(e.detail.value, 10) })
  },

  onConfigModalCancel() {
    this.setData({ showConfigModal: false })
  },

  // 弹框内任意点按都收一次键盘（iOS 残留键盘会盖住 picker 滚轮）
  onConfigModalTap() {
    try { wx.hideKeyboard({}) } catch (e) { /* ignore */ }
  },

  // 确定：时间窗口编码为两位代号，生成指令内容并填入 cmdText
  onConfigModalConfirm() {
    // 滚轮选择的周期恒定在 5-60 之间，无需再校验
    const period = this.data.configPeriodRange[this.data.configPeriodIndex]

    const workCode = timeWindowCodec.encodeTimeWindow(this.data.configWorkStart, this.data.configWorkEnd)
    if (!workCode) {
      wx.showToast({ title: '开机时间需为当天整点且持续≥1小时', icon: 'none' })
      return
    }
    const gpsCode = timeWindowCodec.encodeTimeWindow(this.data.configGpsStart, this.data.configGpsEnd)
    if (!gpsCode) {
      wx.showToast({ title: 'GPS工作时间需为当天整点且持续≥1小时', icon: 'none' })
      return
    }

    // 主周期（参数 1-10 = 10-100分钟），追加到 value 末尾
    const mainPeriod = this.data.configMainPeriodIndex + 1

    // 结构: 周期,开机代号,GPS代号,主周期 （如 10,0K,0L,1）
    const value = period + ',' + workCode + ',' + gpsCode + ',' + mainPeriod

    this.setData({
      cmdText: this._commandText('cfg', value),
      showConfigModal: false
    })
    this.addLog('info', '已生成配置指令: ' + value)
  },

  // ========== 发送指令 ==========
  onSend() {
    if (this.data.batchMode) return this._confirmBatch(false)
    const device = this.data.deviceList[this.data.deviceIndex]
    if (!device || !device.deviceId || device.isBatch) {
      wx.showToast({ title: '请选择目标设备', icon: 'none' })
      return
    }

    let cmdText = this.data.cmdText.trim()
    if (!cmdText) {
      wx.showToast({ title: '请输入指令内容', icon: 'none' })
      return
    }

    // 校验 tm 字段不能超过 60
    try {
      let cmdObj = JSON.parse(cmdText)
      if (!cmdObj || typeof cmdObj !== 'object' || Array.isArray(cmdObj)) {
        cmdObj = { text: cmdText }
      }
      if (cmdObj && cmdObj.cmd === 'batch') {
        wx.showToast({ title: '请先选择全部定位器', icon: 'none' })
        return
      }
      if (cmdObj.tm !== undefined && Number(cmdObj.tm) > 60) {
        cmdObj.tm = 60
        cmdText = JSON.stringify(cmdObj)
        this.addLog('info', 'tm超限，已自动调整为60')
        wx.showToast({ title: 'tm不能超过60，已自动调整', icon: 'none', duration: 2000 })
      }
      // 指令JSON里没有 time 字段时才注入默认值（快捷按钮已带time；手动改过以手改的为准）
      if (cmdObj.time === undefined) {
        const tNum = Number(this.data.cmdTime)
        cmdObj.time = isNaN(tNum) ? 0 : tNum
        cmdText = JSON.stringify(cmdObj)
      }
    } catch (e) {
      // 非JSON或解析失败，跳过校验
    }

    const route = this._getRoute()
    if (route) this._dispatch(route, device.deviceId, cmdText)
  },

  // 路由与指令目标分开。蓝牙只走已连接的网关，不回退到全量中继。
  _getRoute() {
    if (this.data.bleConnected) {
      const state = bleManager.getState()
      if (!state.connected || !state.writeDeviceInfo) {
        wx.showToast({ title: '请重新连接蓝牙中继', icon: 'none' })
        return null
      }
      return { ble: true, name: state.connectedDeviceName, id: state.writeDeviceInfo.deviceId, forward: this.data.bleForward }
    }
    const selected = this.data.relayDeviceList[this.data.relayIndex]
    const relays = selected === 'ALL' ? this.data.relayDeviceList.slice(1) : [selected]
    if (!relays.length || relays.some(d => !d || !d.deviceId || !hasKey(d.ProductKey) || !hasKey(d.DeviceName))) {
      wx.showToast({ title: '没有可用的中继密钥', icon: 'none' })
      return null
    }
    return { relays }
  },

  _dispatch(route, targetDeviceId, cmdText, batch = false) {
    if (route.ble) {
      const state = bleManager.getState()
      if (!state.connected || !state.writeDeviceInfo || state.connectedDeviceName !== route.name ||
          state.writeDeviceInfo.deviceId !== route.id || route.forward !== this.data.bleForward) {
        wx.showToast({ title: '蓝牙连接已变化，请重新确认', icon: 'none' })
        return
      }
      this._sendViaBle(batch ? route.name : targetDeviceId, cmdText, route.forward, batch)
    } else {
      this._sendToRelays(route.relays, targetDeviceId, cmdText, batch)
    }
  },

  onStopBatch() {
    if (this.data.batchMode) this._confirmBatch(true)
  },

  _confirmBatch(stop) {
    const { deviceList, deviceIndex, batchMode, batchMinutes, cmdText } = this.data
    if (!batchMode || !deviceList[deviceIndex] || deviceList[deviceIndex].isBatch !== true) return
    const route = this._getRoute()
    if (!route) return
    if (route.ble && !/^[a-zA-Z0-9_-]+$/.test(route.name || '')) {
      wx.showToast({ title: '无法识别蓝牙中继名称', icon: 'none' })
      return
    }
    const scope = route.ble ? (route.forward
      ? '蓝牙中继 ' + route.name + ' 及能直接收到广播的同频中继'
      : '当前蓝牙中继 ' + route.name) :
      (route.relays.length === 1 ? '中继 ' + route.relays[0].deviceId : '全部 ' + route.relays.length + ' 台中继')
    let batch = { cmd: 'batch', value: 'off', time: 0 }
    let risk = ''
    let content = '将停止' + scope + '的批量下发。已生效的设置不会撤销，单机指令不受影响。'
    if (!stop) {
      let entry
      try { entry = JSON.parse(cmdText) } catch (e) { entry = null }
      if (!entry || typeof entry.cmd !== 'string' || !['string', 'number'].includes(typeof entry.value)) {
        wx.showToast({ title: '请选择快捷指令或输入含 cmd、value 的 JSON', icon: 'none' })
        return
      }
      if (entry.deviceId) {
        wx.showToast({ title: '批量下发请移除单机 deviceId', icon: 'none' })
        return
      }
      const cmd = entry.cmd
      const param = String(entry.value)
      const error = batchError(cmd, param)
      if (error || (batchMinutes !== 30 && batchMinutes !== 60)) {
        wx.showToast({ title: error || '请选择 30 或 60 分钟', icon: 'none' })
        return
      }
      batch = buildLocatorBatch(cmd, param, batchMinutes)
      if (cmd === 'freq') risk = '改频后定位器可能与中继失联。'
      if (cmd === 'ren') risk = '批量改名会使多台定位器同名。'
      if (cmd === 'reset') risk = '定位器在有效期内可能反复重启。'
      content = scope + '将在 ' + batchMinutes + ' 分钟内向上报的全部定位器重复下发 ' +
        cmd + '|' + param + '，覆盖原批量指令。' + risk
    }
    const msg = JSON.stringify(batch)
    wx.showModal({
      title: stop ? '停止批量下发？' : risk ? '高风险批量操作' : '确认批量下发？',
      content,
      confirmText: stop ? '停止' : '下发',
      confirmColor: risk || stop ? '#c0392b' : '#07a855',
      success: res => {
        if (res.confirm) this._dispatch(route, '', msg, true)
      }
    })
  },

  // 蓝牙模式发送：目标设备ID注入消息，通过蓝牙特征值发给已连接的蓝牙网关
  _sendViaBle(targetDeviceId, cmdText, forward, batch) {
    let msgObj
    try { msgObj = JSON.parse(cmdText) } catch (e) { msgObj = null }
    if (!msgObj || typeof msgObj.cmd !== 'string' || !/^[A-Za-z0-9_-]+$/.test(msgObj.cmd) ||
        !/^[A-Za-z0-9_-]+$/.test(targetDeviceId) ||
        (msgObj.value !== undefined && !['number', 'string'].includes(typeof msgObj.value))) {
      wx.showToast({ title: '请输入有效的定位器 JSON 指令', icon: 'none' })
      return
    }
    // 仅以界面选择的设备及范围为准。不把 fwd 或外层封装带到 DTU。
    const { cmd } = msgObj
    const value = msgObj.value === undefined ? '' : String(msgObj.value)
    const minutes = Number(msgObj.time)
    if (!/^[ -~]*$/.test(value) || value.includes('|') ||
        !Number.isInteger(minutes) || minutes < 0 || minutes > 120 ||
        !/^\d+$/.test(String(msgObj.time))) {
      wx.showToast({ title: '请检查参数或有效时间', icon: 'none' })
      return
    }
    if (!batch) {
      // One NUL and two CRC bytes leave 33 ASCII bytes. Minutes 0–60
      // can use a single-character code when the normal suffix cannot fit.
      const down = '9|' + targetDeviceId + '|' + cmd + '|' + value
      const suffix = minutes <= 60 ? 1 : String(minutes).length
      const airSize = down.length + 3 + (forward ? 1 + suffix : 0)
      if (airSize > 36 || cmd.length >= 24 || value.length >= 32) {
        wx.showModal({
          title: '指令过长',
          content: (airSize > 36 ? '最短空口长度为 ' + airSize + ' 字节，上限 36 字节。' : '指令名或参数超出中继缓存长度。') +
            (forward && down.length <= 33 && cmd.length < 24 ? '可改选“仅当前中继”。' : '请缩短指令。'),
          showCancel: false
        })
        return
      }
    }
    msgObj = { cmd, value: msgObj.value, time: minutes, deviceId: targetDeviceId, fwd: forward ? 1 : 0 }
    const finalMsg = JSON.stringify(msgObj)

    this.addLog('info', '蓝牙发送 → ' + targetDeviceId + ': ' + finalMsg)
    console.log('[DTU指令] 蓝牙发送:', finalMsg)

    if (!bleManager.getState().writeDeviceInfo) {
      this.addLog('error', '未找到可写入特征值')
      wx.showToast({ title: '未找到可写入特征值', icon: 'error' })
      return
    }

    const that = this
    bleManager.send(finalMsg, () => {
      that.addLog('success', '蓝牙已写入 → ' + targetDeviceId + (forward ? '，已请求单跳广播，未逐台确认' : '，仅当前中继'))
      wx.showToast({ title: '已写入蓝牙中继', icon: 'success' })
    }, (err) => {
      console.error('[DTU指令] 蓝牙发送失败:', err)
      that.addLog('error', '蓝牙发送失败: ' + (err.errMsg || '写入失败'))
      wx.showToast({ title: '发送失败', icon: 'error' })
    })
  },

  // 单机指令使用定位器名。批量设置和停止逐台注入该中继自己的名称。
  _sendToRelays(relayList, targetDeviceId, cmdText, batch) {
    const that = this
    const total = relayList.length
    let done = 0
    const failed = []

    wx.showLoading({ title: total > 1 ? total + '台中继发送中...' : '发送中...' })

    const finish = () => {
      if (done < total) return
      wx.hideLoading()
      if (failed.length === 0) {
        wx.showToast({ title: total > 1 ? '已提交至' + total + '台中继' : '指令已提交', icon: 'success' })
      } else if (failed.length === total) {
        wx.showToast({ title: '发送失败', icon: 'error' })
      } else {
        wx.showToast({ title: (total - failed.length) + '台成功 ' + failed.length + '台失败', icon: 'none' })
      }
    }

    relayList.forEach(device => {
      const destination = batch ? device.deviceId : targetDeviceId
      let msgObj
      try {
        msgObj = JSON.parse(cmdText)
      } catch (e) {
        msgObj = { text: cmdText }
      }
      msgObj.deviceId = destination
      const finalMsg = JSON.stringify(msgObj)

      const payload = {
        action: 'com',
        deviceName: device.DeviceName,
        productKey: device.ProductKey,
        msg: finalMsg,
        timestamp: Date.now(),
        info: { wechatid: getApp().getWechatId() }
      }

      that.addLog('info', '经中继 ' + device.deviceId + ' 发送 → ' + destination + ' ' + finalMsg)

      wx.request({
        url: FC_URL,
        method: 'POST',
        data: payload,
        timeout: 10000,
        success: (res) => {
          done++
          if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
            failed.push(device.deviceId)
            that.addLog('error', device.deviceId + ' 返回 HTTP ' + res.statusCode)
            finish()
            return
          }
          that.addLog('success', device.deviceId + ' 返回: ' + JSON.stringify(res.data))
          finish()
        },
        fail: (err) => {
          done++
          console.error('[DTU指令] ' + device.deviceId + ' 发送失败:', err)
          failed.push(device.deviceId)
          that.addLog('error', device.deviceId + ' 发送失败: ' + (err.errMsg || '网络错误'))
          finish()
        }
      })
    })
  },

  // ========== 日志 ==========
  addLog(type, text) {
    const now = new Date()
    const time = String(now.getHours()).padStart(2, '0') + ':' +
      String(now.getMinutes()).padStart(2, '0') + ':' +
      String(now.getSeconds()).padStart(2, '0')
    const log = { type, text, time }
    const sendLog = [log].concat(this.data.sendLog).slice(0, 50)
    this.setData({ sendLog })
  }
})
