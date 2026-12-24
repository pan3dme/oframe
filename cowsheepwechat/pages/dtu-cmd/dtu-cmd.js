// pages/dtu-cmd/dtu-cmd.js
// DTU发送指令页面：选择设备 → 输入/快捷指令 → HTTP发送到云函数
// 已连接蓝牙时：标题变"设备蓝牙指令"，中继固定为蓝牙设备，指令通过蓝牙发送
const bleManager = require('../../utils/ble-manager.js')
const dataCache = require('../../config/data-cache.js')
const timeWindowCodec = require('../../utils/time-window-codec.js')

// DTU 指令转发云函数地址
const FC_URL = 'https://gpsmoveinfo.cn/fc/sendtodtucmd'
// 指令缓存时间：小程序本地缓存，默认取上次选择
const CMD_TIME_STORAGE_KEY = 'dtu_cmd_time'

Page({
  data: {
    // 蓝牙状态（已连接时页面切换为"设备蓝牙指令"模式）
    bleConnected: false,
    bleDeviceName: '',
    navTitle: '设备DTU指令',
    // 目标设备列表
    deviceList: [],         // 完整设备记录 [{deviceId, ProductKey, DeviceName, rename}, ...]
    deviceDisplayList: [],  // 下拉显示用 ["deviceId (rename)", ...]
    deviceIndex: 0,

    // 中继转发设备列表（手动选择用哪个设备来转发）
    relayDisplayList: ['全量'],   // 下拉显示用 ["全量", "deviceId (rename)", ...]
    relayDeviceList: ['ALL'],     // 'ALL'=全量模式(默认,所有中继都下发)
    relayIndex: 0,                // 默认"全量"

    // 指令内容
    cmdText: '',
    cmdTime: '0',      // 随指令发送的 time 参数（默认0，发送时自动注入到JSON）
    quickSelected: 0,  // 当前选中快捷按钮
    sendmodeValue: 0,  // 上报模式当前值（0/1 循环切换）
    upgpsIndex: 0,     // 上报GPS：已改为弹出列表选择（0/10/15/30/45/59）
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
      '12 预搜早报开关 pre5'
    ],
    readinfoValues: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'],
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
    pre5Action: '', // 仅标识待发送的操作，设备状态以查询回执为准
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
    // 从缓存获取设备列表
    dataCache.getDeviceList((deviceData) => {
      if (deviceData && deviceData.recordList && deviceData.recordList.length > 0) {
        // 过滤出有有效 deviceId 的设备（显示所有设备）
        const validDevices = deviceData.recordList.filter(r =>
          r.deviceId && r.deviceId !== '-'
        )

        // 去重（同一 deviceId 只保留一条）
        const seen = new Set()
        const uniqueDevices = validDevices.filter(r => {
          if (seen.has(r.deviceId)) return false
          seen.add(r.deviceId)
          return true
        })

        if (uniqueDevices.length > 0) {
          // 生成显示列表：标注是否有 DTU 密钥
          const displayList = uniqueDevices.map(r => {
            const hasKey = r.ProductKey && r.DeviceName
            let label = r.rename && r.rename !== '-' && r.rename !== r.deviceId
              ? r.deviceId + ' (' + r.rename + ')'
              : r.deviceId
            if (!hasKey) label += ' [无密钥]'
            return label
          })

          // 如果传入了 deviceId，自动选中对应设备
          let selectedIndex = 0
          if (preselectDeviceId) {
            const foundIdx = uniqueDevices.findIndex(d => d.deviceId === preselectDeviceId)
            if (foundIdx >= 0) selectedIndex = foundIdx
          }

          // 构建中继转发设备列表：只列出有密钥的设备（全量模式也用这份作为目标中继）
          const keyDevices = uniqueDevices.filter(d => d.ProductKey && d.DeviceName)
          const relayDisplay = ['全量'].concat(keyDevices.map(d => {
            return d.rename && d.rename !== '-' && d.rename !== d.deviceId
              ? d.deviceId + ' (' + d.rename + ')'
              : d.deviceId
          }))
          const relayDevices = ['ALL'].concat(keyDevices)

          this.setData({
            deviceList: uniqueDevices,
            deviceDisplayList: displayList,
            deviceIndex: selectedIndex,
            relayDisplayList: relayDisplay,
            relayDeviceList: relayDevices
          })
        } else {
          this.setData({
            deviceDisplayList: ['暂无可用设备'],
            deviceIndex: 0
          })
        }
      } else {
        this.setData({
          deviceDisplayList: ['暂无可用设备'],
          deviceIndex: 0
        })
      }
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
    this.setData({
      bleConnected: s.connected,
      bleDeviceName: s.connectedDeviceName,
      navTitle: s.connected ? '设备蓝牙指令' : '设备DTU指令'
    })
  },

  // ========== 设备选择 ==========
  onDeviceChange(e) {
    this.setData({ deviceIndex: parseInt(e.detail.value) })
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

  // time 参数：中继指令缓存时间，0=永久，30/60 分钟；发送时自动注入到指令JSON
  onCmdTimeTap() {
    const options = [0, 15, 30, 60]
    wx.showActionSheet({
      itemList: ['0（永久）', '15 分钟', '30 分钟', '60 分钟'],
      success: (res) => {
        const n = options[res.tapIndex]
        if (n === undefined) return
        wx.setStorageSync(CMD_TIME_STORAGE_KEY, n)
        this.setData({ cmdTime: String(n) })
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
      cmdText: JSON.stringify({ cmd: 'gps', value: val, time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 5
    })
  },

  onQuickNormalMode() {
    const newVal = this.data.sendmodeValue === 0 ? 1 : 0
    this.setData({
      cmdText: JSON.stringify({ cmd: 'mode', value: newVal, time: Number(this.data.cmdTime) || 0 }),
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
      cmdText: JSON.stringify({ cmd: 'info', value: this.data.readinfoValues[idx], time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 21
    })
  },

  // 获取内容下拉切换：同时把选中的 value 填入指令框
  onReadInfoChange(e) {
    const idx = parseInt(e.detail.value) || 0
    this.setData({
      readinfoIndex: idx,
      cmdText: JSON.stringify({ cmd: 'info', value: this.data.readinfoValues[idx], time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 21
    })
  },

  // 设备重启：每点一次切换 value 0 → 1 → 0 循环（默认先发0；按钮上显示"下一次点击将发送的值"）
  onQuickRelayReboot() {
    const val = this.data.relayrebootValue
    this.setData({
      cmdText: JSON.stringify({ cmd: 'reset', value: val, time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 22,
      relayrebootValue: val === 0 ? 1 : 0
    })
  },

  onQuickTxPower() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'pwr', value: 20, time: Number(this.data.cmdTime) || 0 }), quickSelected: 16 })
  },
  // LoRa 频段：433↔915 切换（点击发当前值，再翻转到另一个，按钮显示下一次将发送的值）
  onQuickLoraHz() {
    const val = this.data.loraHzValue
    this.setData({
      cmdText: JSON.stringify({ cmd: 'freq', value: val, time: Number(this.data.cmdTime) || 0 }),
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
      cmdText: JSON.stringify({ cmd: 'txlen', value: vals[idx], time: Number(this.data.cmdTime) || 0 }),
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
          cmdText: JSON.stringify({ cmd: 'srch', value: val, time: Number(this.data.cmdTime) || 0 }),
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
          cmdText: JSON.stringify({ cmd: 'extm', value: val, time: Number(this.data.cmdTime) || 0 }),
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
          cmdText: JSON.stringify({ cmd, value, time: Number(this.data.cmdTime) || 0 }),
          quickSelected: 31,
          pre5Action: action,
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
      cmdText: JSON.stringify({ cmd: 'cent', value, time: Number(this.data.cmdTime) || 0 }),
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
          cmdText: JSON.stringify({ cmd: 'dcnt', value: String(val), time: Number(this.data.cmdTime) || 0 }),
          quickSelected: 24
        })
      }
    })
  },

  // debug：调试指令，每点一次 value 在 0↔1 间切换（按钮显示下一次将发送的值）
  onQuickDebug() {
    const val = this.data.debugValue
    this.setData({
      cmdText: JSON.stringify({ cmd: 'dbg', value: val, time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 27,
      debugValue: val === 0 ? 1 : 0
    })
  },

  onQuickConfig() {
    const device = this.data.deviceList[this.data.deviceIndex]
    if (!device) {
      wx.showToast({ title: '请先选择目标设备', icon: 'none' })
      return
    }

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
      if (!that.data.showConfigModal) return // 弹框已被关闭则忽略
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
      cmdText: JSON.stringify({ cmd: 'cfg', value, time: Number(this.data.cmdTime) || 0 }),
      showConfigModal: false
    })
    this.addLog('info', '已生成配置指令: ' + value)
  },

  // ========== 发送指令 ==========
  onSend() {
    const device = this.data.deviceList[this.data.deviceIndex]
    if (!device) {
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
      const cmdObj = JSON.parse(cmdText)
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

    // 蓝牙已连接：指令通过蓝牙发送（蓝牙网关转发到目标设备），不走 HTTP
    if (this.data.bleConnected) {
      this._sendViaBle(device.deviceId, cmdText)
      return
    }

    // 获取选择的中继转发设备：'ALL'=全量(默认), 其它=手动指定
    const relayDevice = this.data.relayDeviceList[this.data.relayIndex]

    // 全量模式（默认）：所有有密钥的中继各下发一条；KEY 直接取设备缓存里的 ProductKey/DeviceName
    if (relayDevice === 'ALL') {
      const allRelays = (this.data.deviceList || [])
        .filter(d => d.ProductKey && d.DeviceName)
        .map(d => ({ device: d, bestRssi: -999 }))
      if (allRelays.length === 0) {
        wx.showToast({ title: '没有可用的中继密钥', icon: 'none' })
        return
      }
      this.addLog('info', '全量模式：共 ' + allRelays.length + ' 台中继下发')
      this._sendToRelays(allRelays, device.deviceId, cmdText)
      return
    }

    // 手动指定了中继设备，直接用它的密钥发送
    if (relayDevice) {
      this.addLog('info', '中继: ' + relayDevice.deviceId)
      this._doSend(relayDevice, device.deviceId, cmdText)
      return
    }
  },


  // 蓝牙模式发送：目标设备ID注入消息，通过蓝牙特征值发给已连接的蓝牙网关
  _sendViaBle(targetDeviceId, cmdText) {
    // 尝试解析为 JSON，并注入目标设备 ID
    let msgObj
    try {
      msgObj = JSON.parse(cmdText)
    } catch (e) {
      // 非 JSON，作为纯文本发送
      msgObj = { text: cmdText }
    }
    msgObj.deviceId = targetDeviceId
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
      that.addLog('success', '蓝牙发送成功 → ' + targetDeviceId)
      wx.showToast({ title: '指令已发送 → ' + targetDeviceId, icon: 'success' })
    }, (err) => {
      console.error('[DTU指令] 蓝牙发送失败:', err)
      that.addLog('error', '蓝牙发送失败: ' + (err.errMsg || '写入失败'))
      wx.showToast({ title: '发送失败', icon: 'error' })
    })
  },

  // 实际执行发送：credDevice 提供密钥，targetDeviceId 注入到消息中
  _doSend(credDevice, targetDeviceId, cmdText) {
    // 尝试解析为 JSON，并注入目标设备 ID
    let msgObj
    try {
      msgObj = JSON.parse(cmdText)
    } catch (e) {
      // 非 JSON，作为纯文本发送
      msgObj = { text: cmdText }
    }
    // 注入目标设备 ID（而非凭据设备的 ID）
    msgObj.deviceId = targetDeviceId
    const finalMsg = JSON.stringify(msgObj)

    // 构造发送载荷
    const payload = {
      action: 'com',
      deviceName: credDevice.DeviceName,
      productKey: credDevice.ProductKey,
      msg: finalMsg,
      timestamp: Date.now(),
      info: { wechatid: getApp().getWechatId() }
    }

    this.addLog('info', '发送 → ' + targetDeviceId + ': ' + finalMsg)
    console.log('[DTU指令] 发送:', JSON.stringify(payload))

    wx.showLoading({ title: '发送中...' })

    const that = this
    wx.request({
      url: FC_URL,
      method: 'POST',
      data: payload,
      timeout: 10000,
      success: (res) => {
        wx.hideLoading()
        const data = res.data
        console.log('[DTU指令] 返回:', JSON.stringify(data))
        that.addLog('success', '返回: ' + JSON.stringify(data))
        wx.showToast({ title: '指令已发送 → ' + targetDeviceId, icon: 'success' })
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('[DTU指令] 失败:', err)
        that.addLog('error', '发送失败: ' + (err.errMsg || '网络错误'))
        wx.showToast({ title: '发送失败', icon: 'error' })
      }
    })
  },

  // 多中继发送（全量模式）：全部有密钥的中继各发一条，统一管理 loading 与结果提示
  _sendToRelays(relayList, targetDeviceId, cmdText) {
    const that = this
    const total = relayList.length
    let done = 0
    const failed = []

    wx.showLoading({ title: total > 1 ? total + '台中继发送中...' : '发送中...' })

    const finish = () => {
      if (done < total) return
      wx.hideLoading()
      if (failed.length === 0) {
        wx.showToast({ title: total > 1 ? '指令已通过' + total + '台中继发送' : '指令已发送', icon: 'success' })
      } else if (failed.length === total) {
        wx.showToast({ title: '发送失败', icon: 'error' })
      } else {
        wx.showToast({ title: (total - failed.length) + '台成功 ' + failed.length + '台失败', icon: 'none' })
      }
    }

    relayList.forEach((item) => {
      // 消息处理与载荷构造，与 _doSend 保持一致
      let msgObj
      try {
        msgObj = JSON.parse(cmdText)
      } catch (e) {
        msgObj = { text: cmdText }
      }
      msgObj.deviceId = targetDeviceId
      const finalMsg = JSON.stringify(msgObj)

      const payload = {
        action: 'com',
        deviceName: item.device.DeviceName,
        productKey: item.device.ProductKey,
        msg: finalMsg,
        timestamp: Date.now(),
        info: { wechatid: getApp().getWechatId() }
      }

      const rssiInfo = item.bestRssi > -999 ? ' RSSI:' + item.bestRssi : ''
      that.addLog('info', '经中继 ' + item.device.deviceId + rssiInfo + ' 发送 → ' + targetDeviceId + ': ' + finalMsg)
      console.log('[DTU指令] 经 ' + item.device.deviceId + ' 发送:', JSON.stringify(payload))

      wx.request({
        url: FC_URL,
        method: 'POST',
        data: payload,
        timeout: 10000,
        success: (res) => {
          done++
          console.log('[DTU指令] ' + item.device.deviceId + ' 返回:', JSON.stringify(res.data))
          that.addLog('success', item.device.deviceId + ' 返回: ' + JSON.stringify(res.data))
          finish()
        },
        fail: (err) => {
          done++
          console.error('[DTU指令] ' + item.device.deviceId + ' 发送失败:', err)
          failed.push(item.device.deviceId)
          that.addLog('error', item.device.deviceId + ' 发送失败: ' + (err.errMsg || '网络错误'))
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
