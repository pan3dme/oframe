// bluetooth.js - 蓝牙连接页（纯UI层）
// 连接/收数等核心逻辑在 utils/ble-manager.js 全局单例中，离开本页连接保持、数据照常接收；
// 本页只负责展示与操作入口：收到的每条原始文本逐条显示在下方（最新在上）。
const bleManager = require('../../utils/ble-manager.js')
const dataCache = require('../../config/data-cache')

Page({
  data: {
    bluetoothConnected: false,
    bluetoothScanning: false,
    isSyncing: false,
    connectedDeviceName: '',
    devices: [],
    // 显示模式：'list'=逐条列表（默认，最新在上）；'terminal'=黑底白字终端窗口（最新在下）
    displayMode: 'list',
    // 列表筛选：''=全部, 'gps'=定位/跟踪, 'time'=对时
    recordFilter: '',
    // 列表模式：结构化记录（最新在前）+ 筛选后显示
    recordList: [],
    filteredList: [],
    // 原始文本行（终端模式用，最早在前、最新在后）+ 自动滚动定位
    terminalLines: [],
    terminalScrollTo: '',
    // 终端模式：是否显示行首时间
    termShowTime: true,
    // 发送指令弹窗
    showCmdModal: false,
    cmdMode: '',
    cmdDeviceRawList: [],      // 设备原始名称列表（发送时使用）
    cmdDeviceList: [],         // 显示用设备列表（带 RENAME 后缀）
    cmdDeviceIndex: 0,
    cmdText: '',
    cmdQuickSelected: 0  // 当前选中的快捷按钮（value值），0=未选中
  },

  _scanTimer: null,       // 扫描超时定时器
  _lastCmdRaw: null,      // 上次指令设备列表引用（用于重置选中项）

  _deviceRenameMap: {},   // deviceId -> 云端别名（用于记录列表显示 设备(别名)）

  // ========== 页面生命周期 ==========
  onLoad() {
    // 初始化全局蓝牙管理（幂等，只注册一次数据接收回调）
    bleManager.init()
    // 加载云端设备别名表（deviceId -> rename），用于列表显示 设备(别名)
    this._loadRenameMap()
    // 显示模式默认列表（每次进入都从列表开始，不恢复上次终端模式）
    // 开发工具不支持蓝牙，跳过自动连接避免 timeout
    const sysInfo = wx.getSystemInfoSync()
    if (sysInfo.platform === 'devtools') {
      console.log('开发工具环境，跳过蓝牙自动连接')
      return
    }
    // 已全局连接（从其他页面返回）则直接展示，否则自动扫描
    if (!bleManager.getState().connected) {
      this.connectBluetooth()
    }
  },

  onShow() {
    // 订阅全局状态：每次状态变化（收到数据、连接变化）自动刷新
    if (!this._onBleUpdateBound) {
      this._onBleUpdateBound = this._onBleUpdate.bind(this)
    }
    bleManager.subscribe(this._onBleUpdateBound)
    // 每次进入页面默认回到列表模式
    if (this.data.displayMode !== 'list') this.setData({ displayMode: 'list' })
    this._syncFromManager()
  },

  onHide() {
    if (this._onBleUpdateBound) bleManager.unsubscribe(this._onBleUpdateBound)
  },

  onUnload() {
    // 注意：不再断开蓝牙，连接与数据接收由全局 manager 保持
    if (this._onBleUpdateBound) bleManager.unsubscribe(this._onBleUpdateBound)
    if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null }
    wx.stopBluetoothDevicesDiscovery({ complete: () => {} })
    if (this._onDeviceFound) {
      try { wx.offBluetoothDeviceFound(this._onDeviceFound) } catch (e) { /* ignore */ }
    }
  },

  // 全局状态变更回调（订阅触发）
  _onBleUpdate() {
    const s = bleManager.getState()
    // 指令设备列表变化时重置选中项
    if (s.cmdDeviceRawList !== this._lastCmdRaw) {
      this._lastCmdRaw = s.cmdDeviceRawList
      if (this.data.showCmdModal) this.setData({ cmdDeviceIndex: 0 })
    }
    this._syncFromManager()
  },

  // 将全局状态同步到页面 data
  _syncFromManager() {
    const s = bleManager.getState()
    // receivedList 由 manager 保证最新在前，每项为 { text, ts }
    const rows = (s.receivedList || []).map((item, i) => {
      const text = (item && item.text !== undefined)
        ? (typeof item.text === 'string' ? item.text : JSON.stringify(item.text))
        : (typeof item === 'string' ? item : JSON.stringify(item))
      const ts = (item && item.ts) ? item.ts : Date.now()
      return { _key: text + '_' + i, ts, text }
    })

    // 列表模式：结构化解析每条（最新在前）
    const recordList = rows.map((row, i) => this._parseRecord(row, i))
    const filteredList = this._applyFilter(recordList)

    // 终端模式：原始文本，最早在上、最新在下，并自动滚到最后一行
    const terminalLines = rows.slice().reverse().map((row, i) => ({
      _key: row._key + '_t',
      timeText: this._fmtTime(row.ts, false),
      text: row.text
    }))
    const lastLineId = 'line-' + (terminalLines.length - 1)

    this.setData({
      bluetoothConnected: s.connected,
      connectedDeviceName: s.connectedDeviceName,
      isSyncing: s.isSyncing,
      writeDeviceInfo: s.writeDeviceInfo,
      cmdDeviceRawList: s.cmdDeviceRawList,
      cmdDeviceList: s.cmdDeviceList,
      recordList,
      filteredList,
      terminalLines,
      terminalScrollTo: terminalLines.length ? lastLineId : ''
    })
  },

  // 从一条 BLE 原始文本解析出结构化记录（参考设备详情记录样式）
  // 支持两种输入：
  //   1) [DTU Q TX] {"version":...,"params":{"lorainfo":"2|v3-109|1796937355|99|138",...}}
  //   2) 纯 JSON 或纯管道串 "1|3-14|lat,lng|..."
  _parseRecord(row, idx) {
    const text = row.text || ''
    const ts = row.ts || Date.now()
    let params = null
    // 提取 { ... } JSON 片段（兼容 [DTU Q TX] 等日志前缀）
    const braceAt = text.indexOf('{')
    if (braceAt !== -1) {
      try {
        const obj = JSON.parse(text.substring(braceAt))
        if (obj && obj.params) params = obj.params
      } catch (e) { /* 非完整JSON */ }
    } else {
      try {
        const obj = JSON.parse(text)
        if (obj && obj.params) params = obj.params
      } catch (e) { /* 非JSON */ }
    }

    let lorainfo = params ? (params.lorainfo || params.info || '') : text
    let upDateDevice = params ? (params.upDateDevice || '') : ''
    let tm = params ? params.tm : 0
    const rssi = params && params.rssi !== undefined ? String(params.rssi) : ''
    const snr = params && params.snr !== undefined ? String(params.snr) : ''

    if (typeof lorainfo !== 'string') lorainfo = String(lorainfo)
    const seg = lorainfo.split('|')
    const typeId = seg[0] || ''
    const deviceId = seg[1] || upDateDevice || ''
    const dataSeg = seg[2] || ''

    // 类型映射：1/5=定位(蓝) 2=对时(橙) 其它=通用
    let typeLabel = '其它'
    let typeCls = 'rt-other'
    let filterKey = 'other'
    if (typeId === '1' || typeId === '5') {
      typeLabel = typeId === '1' ? '定位' : '跟踪'
      typeCls = 'rt-gps'
      filterKey = 'gps'
    } else if (typeId === '2') {
      typeLabel = '对时'
      typeCls = 'rt-time'
      filterKey = 'time'
    } else if (typeId === '6') {
      typeLabel = '设置'
      typeCls = 'rt-set'
    } else if (typeId === '8') {
      typeLabel = '信息'
      typeCls = 'rt-info'
    }

    // 时间：优先用 params.tm（Unix秒），否则用接收时刻
    let timeText = ''
    if (tm && Number(tm) > 0) {
      timeText = this._fmtUnixDate(Number(tm))
    } else {
      timeText = this._fmtTime(ts, true)
    }

    // 设备显示名：与云端记录一致，显示上传设备 upDateDevice（转发该条数据的 DTU），
    // 没有则回退 lorainfo 第2段。括号内为云端设备表的 rename 别名。
    const showDevice = upDateDevice || deviceId || '-'
    const alias = (this._deviceRenameMap && this._deviceRenameMap[showDevice]) || ''

    return {
      _key: row._key,
      filterKey,
      typeLabel,
      typeCls,
      typeId,
      timeText,
      device: showDevice,
      alias,
      deviceColor: this._deviceColor(showDevice),
      loraValue: lorainfo || text,
      valueColor: filterKey === 'gps' ? '#1565c0' : (filterKey === 'time' ? '#1565c0' : '#333'),
      rssi,
      snr,
      // 背景与云端记录一致：按上传设备名生成固定淡色（同设备同色）
      bgColor: this._devicePastel(showDevice)
    }
  },

  // 按当前筛选条件过滤记录
  _applyFilter(list) {
    const f = this.data.recordFilter
    if (!f) return list
    return list.filter(r => r.filterKey === f)
  },

  // 列表筛选按钮：全部 / 定位 / 对时
  onFilterRecord(e) {
    const f = e.currentTarget.dataset.filter || ''
    this.setData({ recordFilter: f }, () => {
      this.setData({ filteredList: this._applyFilter(this.data.recordList) })
    })
  },

  // 加载云端设备别名表（deviceId -> rename），用于记录列表显示 设备(别名)
  _loadRenameMap() {
    dataCache.getDeviceList((cacheData) => {
      const list = (cacheData && cacheData.recordList) ? cacheData.recordList : []
      const map = {}
      list.forEach(v => { if (v.deviceId) map[v.deviceId] = v.rename || '' })
      if (JSON.stringify(map) !== JSON.stringify(this._deviceRenameMap)) {
        this._deviceRenameMap = map
        // 别名变化后刷新已解析记录（重算 alias）
        if (this.data.recordList.length) this._syncFromManager()
      }
    }, false)
  },

  // 设备名稳定颜色
  _deviceColor(deviceName) {
    if (!deviceName || deviceName === '-') return '#999'
    // 与云端记录页完全一致的调色板与哈希，保证同一设备两页同色
    const vividColors = [
      '#E53935', '#1E88E5', '#43A047', '#FB8C00', '#8E24AA',
      '#00ACC1', '#F4511E', '#D81B60', '#5E35B1', '#039BE5',
      '#2E7D32', '#C0CA33',
    ]
    let idx = 0
    for (let i = 0; i < deviceName.length; i++) {
      idx = (idx * 31 + deviceName.charCodeAt(i)) % vividColors.length
    }
    return vividColors[idx]
  },

  // 按设备名生成稳定浅色背景：与云端记录、设备详情完全一致
  _devicePastel(deviceName) {
    if (!deviceName || deviceName === '-') return 'hsl(0, 0%, 95%)'
    let h = 0
    for (let i = 0; i < deviceName.length; i++) {
      h = (h * 31 + deviceName.charCodeAt(i)) % 360
    }
    const s = 35 + (h % 15)
    const l = 86 + (h % 10)
    return `hsl(${h}, ${s}%, ${l}%)`
  },

  // 毫秒时间戳 → HH:mm:ss（终端行首短标记）
  _fmtTime(ts, full) {
    const d = new Date(ts)
    const pad = (n) => String(n).padStart(2, '0')
    if (full) {
      return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) +
        ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
    }
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
  },

  // Unix 秒时间戳 → YYYY/MM/DD HH:mm:ss（本地）
  _fmtUnixDate(sec) {
    return this._fmtTime(sec * 1000, true)
  },

  // 切换显示模式：逐条列表 <-> 终端窗口（单按钮，点一下取反）
  onToggleDisplayMode() {
    const mode = this.data.displayMode === 'list' ? 'terminal' : 'list'
    this.setData({ displayMode: mode })
  },

  // 终端模式：切换是否显示行首时间
  onToggleTermTime() {
    this.setData({ termShowTime: !this.data.termShowTime })
  },

  // ========== 扫描与连接 ==========
  connectBluetooth() {
    const that = this
    // 如果已连接，先断开再重新扫描
    if (bleManager.getState().connected) {
      bleManager.disconnect()
    }
    // 初始化蓝牙适配器
    wx.openBluetoothAdapter({
      success() {
        that.startScanDevices()
      },
      fail(err) {
        console.log('蓝牙初始化失败（开发工具无蓝牙属正常情况）:', err.errCode)
        if (err.errCode === 10001) {
          wx.showModal({
            title: '提示',
            content: '请先打开手机蓝牙和位置权限',
            showCancel: false
          })
        }
      }
    })
  },

  // 开始扫描设备
  startScanDevices() {
    const that = this
    this.setData({
      bluetoothScanning: true,
      devices: []
    })

    // 监听发现设备
    this._onDeviceFound = function (res) {
      res.devices.forEach(function (device) {
        const deviceName = device.localName || device.name
        if (deviceName && deviceName.includes('牛羊GPS')) {
          const devices = that.data.devices
          if (!devices.some(d => d.deviceId === device.deviceId)) {
            devices.push({
              deviceId: device.deviceId,
              name: deviceName,
              RSSI: device.RSSI
            })
            that.setData({ devices })
          }
        }
      })
    }
    wx.onBluetoothDeviceFound(this._onDeviceFound)

    // 开始搜索
    wx.startBluetoothDevicesDiscovery({
      allowDuplicatesKey: false,
      success() {
        wx.showToast({ title: '正在扫描设备...', icon: 'none', duration: 1000 })
        that._scanTimer = setTimeout(() => { that.stopScanDevices() }, 10000)
      },
      fail() {
        that.setData({ bluetoothScanning: false })
        wx.showToast({ title: '扫描启动失败', icon: 'error' })
      }
    })
  },

  // 停止扫描
  stopScanDevices() {
    if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null }
    wx.stopBluetoothDevicesDiscovery({
      success: () => { this.setData({ bluetoothScanning: false }) }
    })
  },

  // 点击设备进行连接
  connectToDevice(e) {
    const that = this
    const { deviceid, devicename } = e.currentTarget.dataset

    this.stopScanDevices()
    wx.showLoading({ title: '连接中...' })

    bleManager.connect(deviceid, devicename, () => {
      wx.hideLoading()
      that._syncFromManager()
      wx.showToast({ title: '蓝牙已连接', icon: 'success' })
    }, (err) => {
      wx.hideLoading()
      console.error('连接失败:', err)
      wx.showToast({ title: '设备连接失败', icon: 'error' })
    })
  },

  // 从首页缓存设备ID直连（跳过扫描）
  _reconnectDevice(deviceId) {
    const that = this
    wx.showLoading({ title: '正在重连蓝牙...' })
    bleManager.connect(deviceId, '已连接设备', () => {
      wx.hideLoading()
      that._syncFromManager()
      wx.showToast({ title: '蓝牙已连接', icon: 'success' })
    }, (err) => {
      wx.hideLoading()
      console.error('缓存设备直连失败:', err)
      wx.showModal({
        title: '连接失败',
        content: '缓存设备无法连接，是否重新扫描？',
        success: (res) => {
          if (res.confirm) that.connectBluetooth()
        }
      })
    })
  },

  // 断开蓝牙（手动断开按钮）
  disconnectBluetooth() {
    bleManager.disconnect(() => {
      this._syncFromManager()
    })
  },

  // ========== 数据同步 ==========
  syncData() {
    bleManager.toggleSync((newState) => {
      wx.showToast({ title: newState ? '同步已开始' : '同步已停止', icon: 'success' })
    })
  },

  // ========== 发送指令弹窗 ==========
  openCmdModalDirectly() {
    this._openCmdModalWithPreset('', 'custom')
  },

  // 打开指令弹窗，以缓存中所有设备作为设备列表
  _openCmdModalWithPreset(presetText, mode) {
    const that = this
    dataCache.getDeviceList((cacheData) => {
      const recordList = (cacheData && cacheData.recordList) ? cacheData.recordList : []
      // 从缓存中提取所有设备 ID（去重）
      const idSet = new Set()
      recordList.forEach(r => {
        if (r.deviceId && r.deviceId !== '-') idSet.add(r.deviceId)
      })
      let rawList = Array.from(idSet)
      // 兜底：缓存为空时用当前连接设备
      if (rawList.length === 0) {
        rawList = [this.data.connectedDeviceName || '未知设备']
      }
      bleManager.resolveDeviceDisplayNames(rawList, (displayList) => {
        that.setData({
          showCmdModal: true,
          cmdDeviceRawList: rawList,
          cmdDeviceList: displayList,
          cmdDeviceIndex: 0,
          cmdText: presetText || '',
          cmdMode: mode || 'custom'
        })
      })
    }, false)
  },

  // 同步时间 — 只选设备，确定时以即时时间为准
  onPresetSyncTime() {
    this._openCmdModalWithPreset('', 'synctime')
  },

  // 改变频率预填
  onPresetSetFreq() {
    this._openCmdModalWithPreset(JSON.stringify({ cmd: 'setfreq', value: 5 }), 'custom')
  },

  // 重启设备预填
  onPresetReboot() {
    this._openCmdModalWithPreset(JSON.stringify({ cmd: 'reboot' }), 'custom')
  },

  closeCmdModal() {
    this.setData({ showCmdModal: false })
  },

  // 快捷填充：上报GPS
  onQuickReportGps() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'setfreq', value: 5, tm: 0 }), cmdQuickSelected: 5 })
  },
  // 快捷填充：30分钟上报
  onQuickReport30Min() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'setfreq', value: 6, tm: 30 }), cmdQuickSelected: 7 })
  },
  // 快捷填充：持续跟踪
  onQuickTrack() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'setfreq', value: 5, tm: 10 }), cmdQuickSelected: 10 })
  },

  onCmdDeviceChange(e) {
    this.setData({ cmdDeviceIndex: e.detail.value })
  },

  onCmdInput(e) {
    this.setData({ cmdText: e.detail.value, cmdQuickSelected: 0 })
  },

  onCmdSend() {
    const deviceId = this.data.cmdDeviceRawList[this.data.cmdDeviceIndex]
    let cmdText = this.data.cmdText.trim()

    // 同步时间模式：以点击确定时的即时时间为准
    if (this.data.cmdMode === 'synctime') {
      cmdText = JSON.stringify({ cmd: 'synctime', time: getApp().formatTime() })
    }

    if (!cmdText) {
      wx.showToast({ title: '请输入指令内容', icon: 'none' })
      return
    }
    // 尝试解析为JSON，解析失败则作为纯文本发送
    let sendText = cmdText
    try {
      const obj = JSON.parse(cmdText)
      // 确保包含deviceId
      obj.deviceId = deviceId
      sendText = JSON.stringify(obj)
    } catch (e) {
      // 非JSON，直接发送原始文本
    }

    if (!bleManager.getState().writeDeviceInfo) {
      wx.showToast({ title: '未找到可写入特征值', icon: 'error' })
      return
    }
    bleManager.send(sendText, () => {
      wx.showToast({ title: '指令已发送 → ' + deviceId, icon: 'success' })
      console.log('BLE指令已发送:', sendText)
      this.setData({ showCmdModal: false })
    }, (err) => {
      console.error('BLE指令发送失败:', err)
      wx.showToast({ title: '发送失败', icon: 'error' })
    })
  }
})
