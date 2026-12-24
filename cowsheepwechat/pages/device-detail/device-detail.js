// device-detail.js - 设备详情
const API_URL = getApp().globalData.api_device_Url
const API_COWSHEEP_URL = getApp().globalData.api_cowsheep_Url
const dataCache = require('../../config/data-cache.js')
const bleManager = require('../../utils/ble-manager.js')
const batterySwap = require('../../config/battery-swap.js')
const reportIntervalCheck = require('../../config/report-interval.js')
const { compressImage } = require('../../utils/image-compress.js')
const { uploadToOSS } = require('../../utils/oss-upload.js')
const timeWindowCodec = require('../../utils/time-window-codec.js')

// DTU 指令转发云函数地址
const FC_URL = 'https://gpsmoveinfo.cn/fc/sendtodtucmd'

Page({
  data: {
    deviceId: '',
    deviceInfo: null,
  recordServerError: '',  // 服务器异常提示（如502/进程崩溃），空串=正常
  type8Info: null,   // 固件版本（type=8 记录缓存，有才显示在别名后）
    // 页面标题（从数据列表进入为“设备记录”，完整管理为“设备详情”）
    navTitle: '设备详情',
    // 是否隐藏设备信息头部（数据列表模式只展示记录）
    hideDeviceInfo: false,
    // 列出数据（表格展示）
    showRecordTable: false,
    recordList: [],
    recordLimit: 10,
    recordOffset: 0,
    // 记录类型筛选：0=全部(所有) 1=定位 2=对时，下拉刷新与加载更多均按此类型请求
    recordType: 0,
    hasMore: true,
    isLoadingMore: false,
    isRefreshing: false,
    // 编辑设备弹窗
    showEditModal: false,
    editOldDeviceKey: '',
    editDeviceCode: '',
    editRename: '',
    editProductKey: '',
    editDeviceName: '',
    editDeviceSecret: '',
    editPicurl: '',
    editPicFilePath: '',
    editVisible: false,
    // 是否展开中继配置输入框（ProductKey/DeviceName/DeviceSecret）：
    // 设备已有 ProductKey 时默认展开；否则隐藏，点击"设为中继"后才展开
    showRelayFields: false,
    // 连接牛羊弹窗
    showBindModal: false,
    bindDeviceId: '',
    bindNameIndex: 0,
    livestockNames: [],
    // 管理员模式
    isAdmin: false,
    // 设备配置（getDeviceConfigById，按 deviceId 查询单条）
    deviceConfig: null,
    // 是否显示转换（设置页开关控制，默认开启）：开启后对时记录(TYPE=2)显示换算日期时间，关闭显示原始LORA数据
    showConverted: true,
    // 上报周期与数据记录实际间隔不符时为 true，在"上报周期"后显示红色间隔时间
    reportIntervalAbnormal: false,
    // 异常时显示的实际上报间隔（如 "3.0分钟"）
    reportActualInterval: ''
  },

  // 按设备名生成稳定的浅色背景色：同一设备始终同色，不同设备不同色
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

  // 按 upDateDevice 生成稳定文字颜色：同一设备始终同色，不同设备分配鲜艳颜色
  _deviceColor(deviceName) {
    if (!deviceName || deviceName === '-') return '#999'
    // 预定义 12 个鲜艳且对比度高的颜色，确保浅色背景上清晰可见
    const vividColors = [
      '#E53935', // 鲜红
      '#1E88E5', // 亮蓝
      '#43A047', // 鲜绿
      '#FB8C00', // 橙色
      '#8E24AA', // 紫色
      '#00ACC1', // 青色
      '#F4511E', // 深橙
      '#D81B60', // 玫红
      '#5E35B1', // 深紫
      '#039BE5', // 天蓝
      '#2E7D32', // 深绿
      '#C0CA33', // 黄绿
    ]
    let idx = 0
    for (let i = 0; i < deviceName.length; i++) {
      idx = (idx * 31 + deviceName.charCodeAt(i)) % vividColors.length
    }
    return vividColors[idx]
  },

  // 读取本地设置（管理员、LORA显示转换）
  _readSettings() {
    let isAdmin = false
    // 默认开启"显示转换"；仅当用户在设置页明确关闭过（存储值为 false）时才关闭
    let showConverted = true
    try {
      const adminVal = wx.getStorageSync('setting_is_admin')
      isAdmin = !!(getApp().globalData.isAdmin || adminVal)
    } catch (e) { /* ignore */ }
    try {
      const conv = wx.getStorageSync('setting_show_converted')
      if (conv !== '' && conv !== undefined && conv !== null) {
        showConverted = conv === true || conv === 'true' || conv === 1 || conv === '1'
      }
    } catch (e) { /* ignore */ }
    this.setData({ isAdmin, showConverted })
    // 开关变化后刷新已加载记录的显示文本（如从设置页返回时）
    this._refreshDisplayLorastr()
  },

  // 根据当前"显示转换"开关刷新已加载记录的显示文本
  // 默认：显示原始LORA数据；开启：对时记录(TYPE=2)显示换算时间、配置记录(TYPE=6)显示时间窗，其余类型仍显示原始数据
  _refreshDisplayLorastr() {
    const records = this.data.recordList || []
    if (!records.length) return
    const showConv = this.data.showConverted
    let changed = false
    const updated = records.map(item => {
      const dl = (showConv && (item.msgType === '2' || item.msgType === '6'))
        ? this._buildDisplayLorastr(item.lorastr, item.msgType)
        : item.lorastr
      if (dl !== item.displayLorastr) changed = true
      return Object.assign({}, item, { displayLorastr: dl })
    })
    if (changed) {
      this.setData({ recordList: updated })
    }
  },

  onLoad(options) {
    const deviceId = options.deviceId || ''
    const mode = options.mode || ''
    // 读取管理员设置与LORA显示设置
    this._readSettings()
    this.setData({
      deviceId,
      navTitle: mode === 'records' ? '设备记录' : '设备详情',
      hideDeviceInfo: mode === 'records'
    })
    this._swapTime = ''
    if (deviceId) {
      // 首屏先用蓝牙缓存秒显该设备历史（网络返回后再与网络记录合并去重）
      const bleCacheList = this._mergeBleRxCache([])
      if (bleCacheList.length) {
        this.setData({ recordList: bleCacheList, showRecordTable: true })
      }
      this.loadDeviceInfo(deviceId)
      this.loadDeviceConfig(deviceId)
      this.loadSwapTime(deviceId)
    }
  },

  loadDeviceInfo(deviceId) {
    let deviceItem = null
    const merge = () => {
      if (!deviceItem) {
        wx.showToast({ title: '未找到设备', icon: 'none' })
        setTimeout(() => wx.navigateBack(), 1500)
        return
      }

      // 注意：不使用对象展开 {...deviceItem}，展开会被增强编译转成 require('@babel/runtime/helpers/objectSpread2')
      // → 其内部 require('./defineProperty') 在小程序运行时会找不到该模块导致页面崩溃，改用 Object.assign 等价实现
      const enriched = Object.assign({}, deviceItem)

      // 保存设备表原始时间作为"上次充电时间"
      const devDate = deviceItem.date && deviceItem.date !== '-' ? deviceItem.date : ''
      const devTime = deviceItem.time_part && deviceItem.time_part !== '-' ? deviceItem.time_part : ''
      enriched.chargeTime = devDate || devTime ? (devDate + ' ' + devTime).trim() : ''

      this._loadBindName(enriched)
    }

    dataCache.getDeviceList((deviceData) => {
      if (deviceData && deviceData.recordList) {
        deviceItem = deviceData.recordList.find(v => v.deviceId === deviceId) || null
        // 缓存全部设备 id -> 别名映射，用于记录列表显示上传设备别名
        const renameMap = {}
        deviceData.recordList.forEach(v => {
          if (v.deviceId) renameMap[v.deviceId] = v.rename || ''
        })
        this._deviceRenameMap = renameMap
      }
      merge()
    })
  },

  // 版本号展示（type=8 缓存，每台设备一条，有缓存才显示在别名后）
  _refreshType8Info(deviceId) {
    const info = dataCache.getType8Info(deviceId)
    // 无缓存时清空显示：切换设备后不能残留上一台设备的版本号
    this.setData({ type8Info: info ? { version: info.version || '' } : null })
  },

  _loadBindName(item) {
    const swapTime = this._swapTime || ''
    const swapTimeRel = this._swapTimeTs ? batterySwap.formatRelativeTime(this._swapTimeTs) : ''
    if (!item.link_cowsheep_id) {
      this.setData({ deviceInfo: Object.assign({}, item, { bindName: '', swapTime, swapTimeRel, inPowerOn: true }) })
      this._updateDormant()
      this.loadTodayRecords(0)
      return
    }
    dataCache.getLivestockList((livestockData) => {
      let bindName = ''
      const list = (livestockData && livestockData.livestockList) ? livestockData.livestockList : []
      const found = list.find(v => v.cowsheepId === item.link_cowsheep_id)
      if (found) bindName = found.name
      this.setData({ deviceInfo: Object.assign({}, item, { bindName, swapTime, swapTimeRel, inPowerOn: true }) })
      this._updateDormant()
      this.loadTodayRecords(0)
    })
  },

  // 分析并缓存最近换电时间（对时记录电量跳升检测）
  loadSwapTime(deviceId) {
    const that = this
    const apply = (swap) => {
      const timeStr = swap ? (swap.timeStr || '') : ''
      const ts = swap && swap.time ? swap.time : (timeStr ? new Date(timeStr).getTime() : 0)
      // 换电时间早于 2025 年的记录视为历史脏数据，忽略不展示
      if (ts && ts < batterySwap.MIN_VALID_SWAP_TIME) {
        that._swapTime = ''
        that._swapTimeTs = 0
        if (that.data.deviceInfo) {
          that.setData({ 'deviceInfo.swapTime': '', 'deviceInfo.swapTimeRel': '' })
        }
        return
      }
      that._swapTime = timeStr
      that._swapTimeTs = ts
      const rel = batterySwap.formatRelativeTime(ts)
      if (that.data.deviceInfo) {
        that.setData({ 'deviceInfo.swapTime': timeStr, 'deviceInfo.swapTimeRel': rel })
      }
    }
    // 缓存中的结果同步返回，可先展示
    const cached = batterySwap.getLastSwap(deviceId, (latest) => {
      apply(latest)
    })
    apply(cached)
  },

  // ========== 上报周期校验（配置周期 vs 数据记录实际间隔） ==========
  // 配置周期和记录都就绪后执行一次：只统计 TYPE=1/TYPE=2 记录，
  // 10秒内视为同一时间（多中继重复上报），取最近两个时间点间隔与配置周期比较，
  // 偏差超过周期一半 → 在"上报周期"后显示红色实际间隔
  // 仅当当前处于开机时间（非休眠）时校验：休眠期间设备不上报，间隔无意义
  _maybeCheckReportInterval() {
    if (this._intervalChecked) return
    const info = this.data.deviceInfo
    if (!info || !info.reportInterval || info.reportInterval === '-') return
    if (!this.data.recordList || !this.data.recordList.length) return
    // 开机时间内判断：休眠中不做校验（配置缺失时 _isDormantNow 返回 false，视为开机时间）
    const configLorastr = (this.data.deviceConfig && this.data.deviceConfig.lorastr) || ''
    if (this._isDormantNow(configLorastr, info.rawTime || '')) return
    this._intervalChecked = true
    this._runReportIntervalCheck(this.data.recordList)
  },

  _runReportIntervalCheck(records) {
    const info = this.data.deviceInfo
    const periodMin = info.reportInterval
    let result = reportIntervalCheck.analyzeReportInterval(records, periodMin)
    if (result) {
      this._applyReportIntervalResult(result)
      return
    }
    // 当前列表数据不足，拉取一批记录再分析（不进入列表展示）
    const deviceId = this.data.deviceId
    if (!deviceId) return
    const that = this
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        action: 'getDeviceLogbyId',
        info: { limit: 50, deviceId: deviceId, offset: 0, wechatid: getApp().getWechatId() },
        time: getApp().formatTime()
      },
      timeout: 8000,
      success: (res) => {
        const moreRecords = that._parseRecords(res.data)
        const result2 = reportIntervalCheck.analyzeReportInterval(moreRecords, periodMin)
        that._applyReportIntervalResult(result2)
      },
      fail: (err) => {
        console.error('[上报周期校验] 补充拉取失败:', err)
      }
    })
  },

  _applyReportIntervalResult(result) {
    if (!result) return
    const periodMin = result.periodMs / 60000
    const actualMin = result.actualMin
    console.log('[上报周期校验] ' + (result.abnormal ? '异常' : '正常') +
      ': 配置周期' + periodMin + '分钟, 记录最近间隔' + actualMin.toFixed(1) + '分钟')
    if (result.abnormal) {
      this.setData({
        reportIntervalAbnormal: true,
        reportActualInterval: this._formatInterval(actualMin)
      })
    }
  },

  // 间隔时间格式化：不足1分钟显示秒，否则显示分钟（保留1位小数）
  _formatInterval(min) {
    if (min < 1) return Math.round(min * 60) + '秒'
    const v = Math.round(min * 10) / 10
    return (Number.isInteger(v) ? String(v) : v.toFixed(1)) + '分钟'
  },

  // 页面重新展示时刷新相对时间（如返回前台），并重新读取设置
  onShow() {
    this._readSettings()
    // 每次展示都刷新版本号显示（缓存可能在此期间被其它页面更新）
    if (this.data.deviceId) this._refreshType8Info(this.data.deviceId)
    // 从地图选点页返回：读取选中的坐标（中继设置坐标），确认后 insertlog 提交服务器
    const pickedGps = getApp().globalData._placePickedGps
    if (pickedGps) {
      getApp().globalData._placePickedGps = null
      this._confirmRelayGps(pickedGps)
    }
    // 回到页面时刷新"是否在开机时间"并启动窗口边界自动刷新
    this._refreshInPowerOn()
    this._startWindowTimer()
    if (!this._swapTimeTs) return
    const rel = batterySwap.formatRelativeTime(this._swapTimeTs)
    if (this.data.deviceInfo) {
      this.setData({ 'deviceInfo.swapTimeRel': rel })
    }
  },

  onHide() {
    this._stopWindowTimer()
  },

  onUnload() {
    this._stopWindowTimer()
  },

  // 根据已加载的 deviceConfig 和 deviceInfo 重新计算 isDormant / inPowerOn
  _updateDormant() {
    const deviceConfig = this.data.deviceConfig
    const deviceInfo = this.data.deviceInfo
    if (deviceConfig && deviceInfo) {
      const configLorastr = deviceConfig.lorastr || ''
      const rawTime = deviceInfo.rawTime || ''
      const isDormant = this._isDormantNow(configLorastr, rawTime)
      const inPowerOn = this._isInPowerOnNow(configLorastr)
      this.setData({ 'deviceInfo.isDormant': isDormant, 'deviceInfo.inPowerOn': inPowerOn })
    }
  },

  // 应用设备配置 lorastr：解析上报周期/开机时间/GPS工作时间并更新显示
  // （缓存预显示与网络返回后共用同一套解析逻辑）
  _applyConfigFromLorastr(configLorastr) {
    // 解析配置：格式 6|v4-16|30,0M,38|1.0|4.2|18
    // 第3段(按|分)再按,分: 上报周期,开机时间,GPS工作时间（两位代号，兼容旧格式 8-6）
    // 第4段可选: 主周期（参数 1-10 = 10-100分钟，每1个单位=10分钟）
    let reportInterval = '-'
    let mainPeriod = 0
    let powerOnTime = '-'
    let gpsReportTime = '-'
    let recvTime = '-'
    if (configLorastr) {
      const parts = configLorastr.split('|')
      if (parts.length >= 3 && parts[2]) {
        const configParts = parts[2].split(',')
        if (configParts.length >= 1) reportInterval = configParts[0].trim()
        if (configParts.length >= 2) powerOnTime = timeWindowCodec.formatTimeRange(configParts[1].trim())
        // 第3段：普通设备=GPS工作时间；中继设备=接收时间窗口
        if (configParts.length >= 3) {
          gpsReportTime = timeWindowCodec.formatTimeRange(configParts[2].trim())
          recvTime = gpsReportTime
        }
        // 主周期（参数 1-10 = 10-100分钟），仅当存在且有效时记录，用于上报周期后显示（n×10分钟）
        if (configParts.length >= 4) {
          const mp = parseInt(configParts[3].trim(), 10)
          if (!isNaN(mp) && mp >= 1 && mp <= 10) mainPeriod = mp
        }
      }
    }
    // 更新 deviceInfo 中的配置信息
    if (this.data.deviceInfo) {
      // 判断是否在休眠时间内（含最后上报时间>1小时的判断）
      const rawTime = this.data.deviceInfo.rawTime || ''
      const isDormant = this._isDormantNow(configLorastr, rawTime)
      // 当前是否在开机时间窗口内（仅按窗口判断），用于"上报周期 X分钟（Y分钟）"高亮当前生效周期
      const inPowerOn = this._isInPowerOnNow(configLorastr)
      const updated = Object.assign({}, this.data.deviceInfo, { configLorastr, reportInterval, mainPeriod, powerOnTime, gpsReportTime, recvTime, isDormant, inPowerOn })
      this.setData({ deviceInfo: updated, deviceConfig: Object.assign({}, this.data.deviceConfig, { lorastr: configLorastr }) })
    } else {
      this.setData({ deviceConfig: Object.assign({}, this.data.deviceConfig, { lorastr: configLorastr }) })
    }
    // 配置周期就绪后尝试上报周期校验（需记录也已就绪）
    this._maybeCheckReportInterval()
  },

  // 拉取设备配置（上报周期/开机时间/GPS工作时间等）
  // 通过 getDeviceConfigById 按 deviceId 只查询当前设备的一条配置记录
  // 网络数据未返回前先从缓存取对应设备配置立即显示，网络返回后再刷新覆盖
  // @param {string} deviceId - 设备ID
  // @param {function} [callback] - 网络请求完成后的回调（无论成功失败均触发），用于下拉刷新关闭动画/提示
  loadDeviceConfig(deviceId, callback) {
    if (!deviceId) {
      if (callback) callback()
      return
    }
    const that = this
    // 缓存预显示：配置下发后网络未返回前先用缓存配置
    const cachedConfig = dataCache.getCachedDeviceConfig(deviceId)
    if (cachedConfig && cachedConfig.lorastr) {
      that._applyConfigFromLorastr(cachedConfig.lorastr)
    }
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        action: 'getDeviceConfigById',
        info: { deviceId: deviceId, wechatid: getApp().getWechatId() }
      },
      success: (res) => {
        console.log('设备配置查询返回:', JSON.stringify(res.data))
        // getDeviceConfigById 只返回当前设备的一条记录
        // 兼容三种返回形态：data.data 为单条对象 / data.data 为单元素数组 / 直接返回对象
        let record = null
        if (res.data && res.data.data) {
          if (Array.isArray(res.data.data)) {
            const devId = deviceId
            record = res.data.data.find(r => {
              const id = r.deviceId || (r.primaryKey && r.primaryKey.find(p => p.name === 'deviceId') ? r.primaryKey.find(p => p.name === 'deviceId').value : null)
              return id === devId
            }) || res.data.data[0] || null
          } else if (typeof res.data.data === 'object') {
            record = res.data.data
          }
        } else if (res.data && typeof res.data === 'object' && !Array.isArray(res.data) && (res.data.lorastr || res.data.attributes)) {
          record = res.data
        }
        if (record) {
          const attr = {}
          if (record.attributes) {
            record.attributes.forEach(item => { attr[item.columnName] = item.columnValue })
          }
          if (record.primaryKey) {
            record.primaryKey.forEach(item => { attr[item.name] = item.value })
          }
          // 也取直接的属性
          if (record.lorastr) attr.lorastr = record.lorastr
          // 将该设备的最新配置合并进 deviceConfigAll 缓存表，
          // 使首页/地图页/设备列表等依赖 getDeviceConfigAll 的页面立即读到最新值
          try {
            dataCache.setDeviceConfigById(deviceId, record)
          } catch (e) {
            console.error('[device-detail] 写入设备配置缓存失败:', e)
          }
          // 更新 deviceInfo 中的配置信息：网络配置与蓝牙 6 号配置按时间取最新
          const effectiveCfg = dataCache.getEffectiveDeviceConfig(deviceId, null)
          that._applyConfigFromLorastr((effectiveCfg && effectiveCfg.lorastr) || attr.lorastr || '')
        } else {
          // 网络无配置：若蓝牙 6 号有更新的真配置则兜底显示，否则清空
          const bleCfg = dataCache.getCachedDeviceConfig(deviceId)
          if (bleCfg && bleCfg._fromBle && bleCfg.lorastr) {
            that._applyConfigFromLorastr(bleCfg.lorastr)
          } else if (that.data.deviceInfo) {
            const updated = Object.assign({}, that.data.deviceInfo, { reportInterval: '-', mainPeriod: 0, powerOnTime: '-', gpsReportTime: '-', inPowerOn: true })
            that.setData({ deviceInfo: updated, deviceConfig: Object.assign({}, that.data.deviceConfig, { lorastr: '' }) })
          }
        }
      },
      fail: (err) => {
        console.error('设备配置查询失败:', err)
      },
      complete: () => {
        // 网络请求结束（成功/失败均触发），通知调用方关闭刷新动画
        if (callback) callback()
      }
    })
  },

  // 根据设备配置lorastr和最后上报时间判断当前是否休眠
  // 规则：最后上报时间超过1小时 → 直接判定为休眠；否则按配置的开机时间段判断
  _isDormantNow(configLorastr, rawTime) {
    // 如果最后上报时间超过1小时，直接判定为休眠
    if (rawTime) {
      const lastTime = new Date(String(rawTime).replace(/-/g, '/')).getTime()
      if (!isNaN(lastTime)) {
        const oneHourAgo = Date.now() - 3600000
        if (lastTime < oneHourAgo) {
          return true
        }
      }
    }
    // 如果上报时间在1小时内，按配置的开机时间段判断（两位代号，兼容旧格式 8-6）
    if (!configLorastr) return false
    const parts = configLorastr.split('|')
    if (parts.length < 3 || !parts[2]) return false
    const configParts = parts[2].split(',')
    if (configParts.length < 2 || !configParts[1]) return false
    const powerRaw = configParts[1].trim()
    const win = timeWindowCodec.parseTimeWindow(powerRaw)
    if (!win) return false
    const now = new Date()
    const currentMinutes = now.getHours() * 60 + now.getMinutes()
    const startMinutes = win.start * 60
    // end=23 代表 23:59
    const endMinutes = win.end === 23 ? 23 * 60 + 59 : win.end * 60
    return currentMinutes < startMinutes || currentMinutes >= endMinutes
  },

  // 当前时刻是否处于开机时间窗口内（仅按配置窗口与当前时钟判断，不受"最后上报超1小时视为休眠"影响）
  // 用于"上报周期 X分钟（Y分钟）"高亮当前生效周期：
  //   开机时间内 → X分钟(上报周期)白色、括号内(主周期)灰色；不在开机时间 → 反之
  _isInPowerOnNow(configLorastr) {
    if (!configLorastr) return true
    const parts = configLorastr.split('|')
    if (parts.length < 3 || !parts[2]) return true
    const configParts = parts[2].split(',')
    if (configParts.length < 2 || !configParts[1]) return true
    const win = timeWindowCodec.parseTimeWindow(configParts[1].trim())
    if (!win) return true
    const now = new Date()
    const currentMinutes = now.getHours() * 60 + now.getMinutes()
    const startMinutes = win.start * 60
    // end=23 代表 23:59
    const endMinutes = win.end === 23 ? 23 * 60 + 59 : win.end * 60
    return currentMinutes >= startMinutes && currentMinutes < endMinutes
  },

  // 按当前时间刷新"是否在开机时间内"状态（页面长开跨窗口边界时也能自动切换高亮）
  _refreshInPowerOn() {
    const deviceInfo = this.data.deviceInfo
    if (!deviceInfo) return
    const configLorastr = (this.data.deviceConfig && this.data.deviceConfig.lorastr) || ''
    const inPowerOn = this._isInPowerOnNow(configLorastr)
    if (deviceInfo.inPowerOn !== inPowerOn) {
      this.setData({ 'deviceInfo.inPowerOn': inPowerOn })
    }
  },

  _startWindowTimer() {
    this._stopWindowTimer()
    this._windowTimer = setInterval(() => {
      this._refreshInPowerOn()
    }, 30000)
  },

  _stopWindowTimer() {
    if (this._windowTimer) {
      clearInterval(this._windowTimer)
      this._windowTimer = null
    }
  },

  // 自动加载轨迹记录
  loadTodayRecords(offset, callback) {
    const deviceId = this.data.deviceId
    if (!deviceId) return
    const info = { limit: this.data.recordLimit, deviceId: deviceId, type: this.data.recordType, offset: offset || 0, wechatid: getApp().getWechatId() }
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        action: 'getDeviceLogbyId',
        info: info,
        time: getApp().formatTime()
      },
      success: (res) => {
        console.log('设备轨迹查询返回:', JSON.stringify(res.data))
        // 服务器异常（如502/进程崩溃）：返回的是 errorMessage 而不是数据，明确提示而不是误显示"暂无记录"
        const srvErr = (res.data && res.data.errorMessage)
          ? '服务器暂时不可用，请稍后下拉重试'
          : ''
        if (srvErr) console.warn('[记录] 服务器异常(' + res.statusCode + '):', res.data.errorMessage)
        const newRecords = srvErr ? [] : this._parseRecords(res.data)
        // 记录返回后 type=8 缓存可能已更新（_parseRecords 内扫描），刷新版本号显示
        this._refreshType8Info(deviceId)
        if (offset > 0) {
          // 加载更多：只维护纯网络记录列表，再与蓝牙缓存合并（蓝牙项不重复累积）。
          // 分页 offset 只按网络返回条数推进（缓存项不参与分页）。
          this._netRecordList = (this._netRecordList || []).concat(newRecords)
          const merged = this._mergeBleRxCache(this._netRecordList)
          this.setData({
            recordList: merged,
            recordOffset: offset + newRecords.length,
            hasMore: newRecords.length >= this.data.recordLimit,
            isLoadingMore: false,
            showRecordTable: merged.length > 0
          })
          this._maybeCheckReportInterval()
        } else {
          // 首次加载或刷新：保存纯网络记录，合并蓝牙缓存后替换整个列表
          this._netRecordList = newRecords
          const merged = this._mergeBleRxCache(newRecords)
          this.setData({
            recordList: merged,
            recordOffset: newRecords.length,
            hasMore: newRecords.length >= this.data.recordLimit,
            isLoadingMore: false,
            isRefreshing: false,
            showRecordTable: merged.length > 0,
            recordServerError: srvErr
          })
        }
        this._maybeCheckReportInterval()
        if (callback) callback(!srvErr)
      },
      fail: (err) => {
        console.error('设备轨迹查询失败:', err)
        if (offset > 0) {
          // 加载更多失败：仅关闭加载状态，保留已展示内容
          this.setData({ isLoadingMore: false, isRefreshing: false })
          if (callback) callback(false)
          return
        }
        // 断网兜底：网络不可用时用本地缓存拼出记录列表
        //   对时表缓存 + 蓝牙缓存(已收到未上传)
        this._netRecordList = []
        const offlineRecords = this._buildOfflineRecords()
        this.setData({
          recordList: offlineRecords,
          recordOffset: offlineRecords.length,
          hasMore: false,
          isLoadingMore: false,
          isRefreshing: false,
          showRecordTable: offlineRecords.length > 0
        })
        if (offlineRecords.length > 0) {
          wx.showToast({ title: '网络不可用，已显示缓存数据', icon: 'none', duration: 2000 })
        }
        if (callback) callback(false)
      }
    })
  },

  // 断网兜底：用本地缓存构造记录列表（时间倒序，应用当前类型筛选）
  //   1) 对时表(device_sync)缓存中该设备的对时记录
  //   2) 蓝牙缓存中该设备"已收到但尚未上传"的记录
  _buildOfflineRecords() {
    const deviceId = this.data.deviceId
    if (!deviceId) return []
    const srcList = []

    // 1) 对时表缓存：该设备的对时记录
    const syncRec = dataCache.getCachedDeviceSyncRecord(deviceId)
    if (syncRec && syncRec.lorastr) {
      srcList.push({
        deviceId,
        lorastr: syncRec.lorastr,
        rawTime: syncRec.rawTime || '',
        upDateDevice: syncRec.upDateDevice || '',
        rssi: syncRec.rssi,
        snr: syncRec.snr
      })
    }

    // 2) 蓝牙缓存：已接收但尚未上传的记录（可能有多条）
    const btRecords = bleManager.getCachedRecords(deviceId) || []
    btRecords.forEach(rec => {
      srcList.push({
        deviceId: rec.deviceId || deviceId,
        lorastr: rec.lorastr,
        rawTime: rec.rawTime || '',
        upDateDevice: rec.upDateDevice || '',
        rssi: rec.rssi,
        snr: rec.snr
      })
    })

    // 3) 蓝牙 [LORA RX] 专用缓存（含历史、每条带接收时刻），全部显示带蓝牙图标
    const bleRxSrc = this._parseBleRxCache()
    bleRxSrc.forEach(src => srcList.push(src))

    // 不去重：对时表 / 上传队列 / 蓝牙缓存全部显示（与在线合并保持一致，蓝牙项带图标可区分）
    const items = []
    let idx = 0
    srcList.forEach(src => {
      items.push(this._buildCacheRecordItem(src, idx++))
    })

    // 类型筛选（0=全部 1=定位 2=对时），与在线记录筛选保持一致
    const type = this.data.recordType
    const filtered = type === 0 ? items : items.filter(it => String(it.msgType) === String(type))

    // 时间倒序（最新在前）
    filtered.sort((a, b) => this._cmpRecordTime(a, b))
    return filtered
  },

  // 由缓存来源构造记录项（结构、显示文本、颜色与 _parseRecords 输出保持一致）
  _buildCacheRecordItem(src, idx) {
    const lorastr = (src.lorastr && src.lorastr !== '') ? src.lorastr : '-'
    const rawTime = src.rawTime || '-'
    const upDateDevice = src.upDateDevice || '-'
    const upDateDeviceAlias = (this._deviceRenameMap && this._deviceRenameMap[upDateDevice]) || ''

    let msgType = '-'
    if (lorastr && lorastr !== '-') {
      msgType = String(lorastr).split('|')[0] || '-'
    }

    // rssi/snr 为空时尝试从 lorastr 末尾段提取（与 _parseRecords 一致）
    let rssi = (src.rssi !== undefined && src.rssi !== null) ? String(src.rssi) : ''
    let snr = (src.snr !== undefined && src.snr !== null) ? String(src.snr) : ''
    if (lorastr && lorastr !== '-') {
      const parts = String(lorastr).split('|')
      if (parts.length >= 2) {
        const lastPart = parts[parts.length - 1]
        const secLastPart = parts[parts.length - 2]
        if (rssi === '' && /^-?\d+$/.test(lastPart)) rssi = lastPart
        if (snr === '' && /^-?\d+(\.\d+)?$/.test(secLastPart)) snr = secLastPart
      }
    }

    const [date, time_part] = rawTime.includes(' ') ? rawTime.split(' ') : [rawTime, '']
    const displayLorastr = (this.data.showConverted && (msgType === '2' || msgType === '6'))
      ? this._buildDisplayLorastr(lorastr, msgType)
      : lorastr

    return {
      _key: 'offline_' + (src.ts || 0) + '_' + idx + '_' + rawTime,
      deviceId: src.deviceId || this.data.deviceId,
      upDateDevice,
      upDateDeviceAlias,
      lorastr,
      displayLorastr,
      msgType,
      rssi,
      snr,
      date: date || '-',
      time_part: time_part || '',
      rawTime,
      ts: src.ts || 0,
      bgColor: this._devicePastel(upDateDevice),
      deviceColor: this._deviceColor(upDateDevice),
      fromBle: !!src.fromBle
    }
  },

  // ========== 蓝牙 [LORA RX] 缓存合并进设备记录 ==========
  // 从 bleManager 的 LORA RX 缓存解析出本设备的记录源项（结构对齐 _parseRecords 的输入）
  // 每条 [LORA RX] 行格式： "[LORA RX] 8|v3-107|1797033601|... rssi=-51 snr=6"
  // 第2段是目标设备，用它与当前 deviceId 比对；时间用有效上报时间（优先 t=，否则接收时刻）。
  _parseBleRxCache() {
    const deviceId = this.data.deviceId
    if (!deviceId) return []
    let list = []
    try { list = bleManager.getLoraRxList() || [] } catch (e) { list = [] }
    const srcList = []
    list.forEach((item) => {
      const text = (item && item.text) ? item.text : (typeof item === 'string' ? item : '')
      const prefix = bleManager.loraBizPrefix(text)
      if (!prefix) return
      // 去掉 "[LORA RX]"/"[RELAY]" 前缀与尾部 key=value（rssi/snr/dev/t）
      let body = text.substring(text.indexOf(prefix) + prefix.length).trim()
      let rssi = '', snr = '', dev = ''
      const m = body.match(/\brssi=(-?\d+)/i)
      const ms = body.match(/\bsnr=(-?\d+)/i)
      const md = body.match(/\bdev=([^\s]+)/i)
      if (m) rssi = m[1]
      if (ms) snr = ms[1]
      if (md) dev = md[1]
      body = body.replace(/\s+\w+=[^\s]+/g, '').trim()
      const lorastr = body
      const parts = lorastr.split('|')
      if (parts.length < 2) return
      // 只保留目标设备 = 当前查看设备的记录
      if (parts[1] !== deviceId) return
      // 时间：与蓝牙接收列表完全统一——有 t= 用墙面时间串，没有 t= 用接收时刻本地串；
      // 排序/倒计时用真实 epoch ms（ts）。
      const ts = bleManager.getLoraRxEffectiveTs(item)
      const rawTime = bleManager.getLoraRxEffectiveRawTime(item) || '-'
      srcList.push({
        deviceId: deviceId,
        lorastr: lorastr,
        ts: ts,
        rawTime: rawTime,
        // 上报设备：优先用蓝牙行的 dev 字段（如 v3-119），没有再回退当前连接设备/目标设备
        upDateDevice: (dev || bleManager.getState().connectedDeviceName || deviceId),
        rssi: rssi,
        snr: snr,
        fromBle: true
      })
    })
    return srcList
  },

  // 把蓝牙缓存记录合并进网络记录列表：不去重 + 类型筛选 + 时间倒序
  // 蓝牙来源记录带 fromBle 标记，界面上显示「蓝牙」角标以区分网络记录。
  // netRecords 为网络返回的记录项数组（已经 _parseRecords 处理）
  _mergeBleRxCache(netRecords) {
    const net = Array.isArray(netRecords) ? netRecords.slice() : []
    const bleSrc = this._parseBleRxCache()
    let idx = 0
    bleSrc.forEach(src => {
      // 类型筛选（0=全部）
      const type = this.data.recordType
      const msgType = String(src.lorastr || '').split('|')[0]
      if (type !== 0 && String(msgType) !== String(type)) return
      const item = this._buildCacheRecordItem(src, idx++)
      item._key = 'ble_' + (item.ts || 0) + '_' + idx + '_' + item.rawTime
      item.fromBle = true
      net.push(item)
    })
    net.sort((a, b) => this._cmpRecordTime(a, b))
    return net
  },

  // 记录时间倒序比较（最新在前），无效时间排末尾；优先用统一的有效时间戳 ts
  _cmpRecordTime(a, b) {
    const ta = (a && a.ts) ? Number(a.ts) : new Date((a && a.rawTime) || '').getTime()
    const tb = (b && b.ts) ? Number(b.ts) : new Date((b && b.rawTime) || '').getTime()
    if (isNaN(ta) && isNaN(tb)) return 0
    if (isNaN(ta)) return 1
    if (isNaN(tb)) return -1
    return tb - ta
  },

  // 下拉刷新：重新拉取当前筛选类型的记录列表（offset=0 替换整个列表），
  // 顶部设备配置也顺带刷新；记录请求结束会自动关闭刷新动画
  onRefreshRecords() {
    if (this.data.isRefreshing) return
    this.setData({ isRefreshing: true })
    this.loadTodayRecords(0, (ok) => {
      if (ok === false) return  // 断网/服务器异常时 loadTodayRecords 已自行提示
      wx.showToast({ title: '记录已刷新', icon: 'none', duration: 1000 })
    })
    this.loadDeviceConfig(this.data.deviceId)
  },

  // 滚动到底部加载更多
  onLoadMoreRecords() {
    if (this.data.isLoadingMore || !this.data.hasMore) return
    this.setData({ isLoadingMore: true })
    this.loadTodayRecords(this.data.recordOffset)
  },

  // 切换记录类型筛选（0=全部 1=定位 2=对时）
  // 切换后清空当前列表并重新从 offset=0 拉取；下拉刷新与加载更多都按当前 recordType 请求
  onRecordTypeTap(e) {
    const type = parseInt(e.currentTarget.dataset.type, 10)
    const nextType = isNaN(type) ? 0 : type
    if (nextType === this.data.recordType) return
    this.setData({
      recordType: nextType,
      recordList: [],
      recordOffset: 0,
      hasMore: true,
      isLoadingMore: false,
      isRefreshing: false,
      showRecordTable: false
    })
    this.loadTodayRecords(0)
  },


  // ========== 编辑设备弹窗 ==========
  // 弹窗初始信息从设备表（缓存）读取：ProductKey/DeviceName/DeviceSecret/rename/picurl/visible 均取设备表最新值
  // 有 ProductKey 即为中继设备 → 默认展开中继配置输入框
  onDetailEdit() {
    const info = this.data.deviceInfo
    if (!info) return
    const deviceId = info.deviceId
    dataCache.getDeviceList((deviceData) => {
      let dev = null
      if (deviceData && deviceData.recordList) {
        dev = deviceData.recordList.find(v => v.deviceId === deviceId) || null
      }
      // 设备表缓存未命中时，回退到当前 deviceInfo
      dev = dev || info
      this.setData({
        showEditModal: true,
        editOldDeviceKey: info.deviceId,
        editRename: dev.rename || '',
        editProductKey: dev.ProductKey || '',
        editDeviceName: dev.DeviceName || '',
        editDeviceSecret: dev.DeviceSecret || '',
        editPicurl: dev.picurl || '',
        editPicFilePath: '',
        editVisible: dev.visible === true || dev.visible === 'true' || dev.visible === 1,
        // 有 ProductKey 即为中继：设备表已有则直接显示中继配置输入框（保留原样式）
        // 没有 ProductKey：隐藏，需点击"设为中继"才展开
        showRelayFields: !!(dev.ProductKey)
      })
    })
  },

  // 点击"设为中继"：展开 ProductKey/DeviceName/DeviceSecret 输入框（弹框自动变长）
  onSetRelayTap() {
    this.setData({ showRelayFields: true })
  },

  onEditRenameInput(e) {
    this.setData({ editRename: e.detail.value })
  },

  onEditProductKeyInput(e) {
    this.setData({ editProductKey: e.detail.value })
  },

  onEditDeviceNameInput(e) {
    this.setData({ editDeviceName: e.detail.value })
  },

  onEditDeviceSecretInput(e) {
    this.setData({ editDeviceSecret: e.detail.value })
  },

  onEditVisibleChange(e) {
    this.setData({ editVisible: e.detail.value })
  },

  onEditPic() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (res) => {
        const file = res.tempFiles[0]
        this.setData({
          editPicFilePath: file.tempFilePath,
          editPicurl: file.tempFilePath
        })
      },
      fail: () => { console.log('取消选择图片') }
    })
  },

  onEditClose() {
    this.setData({ showEditModal: false })
  },

  onEditConfirm() {
    const oldKey = this.data.editOldDeviceKey
    const rename = this.data.editRename.trim()
    const ProductKey = this.data.editProductKey.trim()
    const DeviceName = this.data.editDeviceName.trim()
    const DeviceSecret = this.data.editDeviceSecret.trim()
    const visible = this.data.editVisible
    const picFilePath = this.data.editPicFilePath

    this.setData({ showEditModal: false })

    if (picFilePath) {
      wx.showLoading({ title: '压缩上传...' })
      const objectKey = 'device/' + oldKey + '_' + Date.now() + '.jpg'
      compressImage(picFilePath).then((compressedPath) => {
        return uploadToOSS(compressedPath, objectKey, 'device/')
      }).then((ossUrl) => {
        this._doEditConfirm(oldKey, rename, ProductKey, DeviceName, DeviceSecret, visible, ossUrl)
      }).catch((err) => {
        wx.hideLoading()
        console.error('OSS 上传失败:', err)
        wx.showToast({ title: '上传失败', icon: 'error', duration: 2000 })
      })
    } else {
      this._doEditConfirm(oldKey, rename, ProductKey, DeviceName, DeviceSecret, visible, this.data.editPicurl)
    }
  },

  _doEditConfirm(oldKey, rename, ProductKey, DeviceName, DeviceSecret, visible, picurl) {
    wx.showLoading({ title: '更新中...' })
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        action: 'updateDevice',
        info: { deviceId: oldKey,  rename, ProductKey, DeviceName, DeviceSecret, visible, picurl, wechatid: getApp().getWechatId() }
      },
      success: (res) => {
        wx.hideLoading()
        console.log('编辑设备返回:', JSON.stringify(res.data))
        let result = res.data
        if (typeof result === 'string') {
          try { result = JSON.parse(result) } catch (e) {}
        }
        if (result && result.status === 'success') {
          wx.showToast({ title: result.msg || '更新成功', icon: 'success', duration: 1500 })
          dataCache.clearCache()
          this.loadDeviceInfo(this.data.deviceId)
        } else {
          wx.showToast({ title: (result && result.msg) || '更新失败', icon: 'none', duration: 2500 })
        }
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('编辑设备失败:', err)
        wx.showToast({ title: '网络请求失败', icon: 'error', duration: 2000 })
      }
    })
  },

  // ========== 连接牛羊弹窗 ==========
  onDetailBind() {
    const info = this.data.deviceInfo
    if (!info) return
    let nameIdx = 0
    if (info.link_cowsheep_id && info.bindName) {
      nameIdx = this.data.livestockNames.indexOf(info.bindName)
      if (nameIdx < 0) nameIdx = 0
    }

    // 加载牛名列表
    dataCache.getLivestockList((livestockData) => {
      const names = (livestockData && livestockData.livestockNames) ? livestockData.livestockNames : []
      this.setData({
        showBindModal: true,
        bindDeviceId: info.deviceId,
        bindNameIndex: nameIdx,
        livestockNames: names
      })
    })
  },

  onBindNameChange(e) {
    this.setData({ bindNameIndex: parseInt(e.detail.value) })
  },

  onBindClose() {
    this.setData({ showBindModal: false })
  },

  onBindConfirm() {
    const name = this.data.livestockNames[this.data.bindNameIndex]
    const deviceId = this.data.bindDeviceId
    if (!name || !deviceId) {
      wx.showToast({ title: '请选择牛羊', icon: 'none' })
      return
    }

    dataCache.getLivestockList((livestockData) => {
      const item = (livestockData.livestockList || []).find(v => v.name === name)
      if (!item || !item.cowsheepId) {
        wx.showToast({ title: '未找到对应牛羊', icon: 'none' })
        return
      }

      this.setData({ showBindModal: false })
      wx.showLoading({ title: '绑定中...' })

      wx.request({
        url: API_COWSHEEP_URL,
        method: 'POST',
      data: {
        action: 'bindDeviceCow',
        info: { deviceId, cowsheepId: item.cowsheepId, wechatid: getApp().getWechatId() }
      },
        success: (res) => {
          wx.hideLoading()
          console.log('设备绑定返回:', JSON.stringify(res.data))
          let result = res.data
          if (typeof result === 'string') {
            try { result = JSON.parse(result) } catch (e) {}
          }
          if (result && result.status === 'success') {
            wx.showToast({ title: result.msg || '绑定成功', icon: 'success', duration: 1500 })
            this.loadDeviceInfo(this.data.deviceId)
          } else {
            wx.showToast({ title: (result && result.msg) || '绑定失败', icon: 'none', duration: 2500 })
          }
        },
        fail: (err) => {
          wx.hideLoading()
          console.error('设备绑定失败:', err)
          wx.showToast({ title: '网络请求失败', icon: 'error', duration: 2000 })
        }
      })
    })
  },

  // 查看设备轨迹 — 弹日期选择 → 查GPS数据 → 跳转地图页
  // 点击发送指令图标 → 根据是否有ProductKey跳转不同页面
  onSendCmdTap() {
    const deviceId = this.data.deviceId
    if (!deviceId) return
    const deviceInfo = this.data.deviceInfo
    // 有 ProductKey 则走中继DTU指令页
    if (deviceInfo && deviceInfo.ProductKey) {
      wx.navigateTo({
        url: '/pages/relay-dtu-cmd/relay-dtu-cmd?deviceId=' + encodeURIComponent(deviceId)
      })
    } else {
      wx.navigateTo({
        url: '/pages/dtu-cmd/dtu-cmd?deviceId=' + encodeURIComponent(deviceId)
      })
    }
  },

  // 查看定位轨迹 → 跳转轨迹地图（轨迹页自行加载数据）
  onViewTrackTap() {
    wx.navigateTo({ url: '/pages/trackmap/trackmap?deviceId=' + encodeURIComponent(this.data.deviceId || '') })
  },

  // 查看电量走势 → 跳转电量走势页（带上本机设备ID，页面自动选中该设备）
  onBatteryChartTap() {
    const deviceId = this.data.deviceId || ''
    if (!deviceId) {
      wx.showToast({ title: '设备ID为空', icon: 'none' })
      return
    }
    wx.navigateTo({
      url: '/pages/battery-chart/battery-chart?deviceId=' + encodeURIComponent(deviceId),
      fail: (err) => {
        console.error('[电量走势] 跳转失败:', JSON.stringify(err))
        wx.showToast({ title: '跳转失败', icon: 'none' })
      }
    })
  },

  // ========== 中继设置坐标 ==========
  // 仅中继设备（有 ProductKey）可用：打开地图选坐标页（复用地名选取页），
  // 选点确定返回后在 onShow 中读取 globalData._placePickedGps，确认后提交 insertlog
  onSetCoordTap() {
    const info = this.data.deviceInfo
    if (!info || !info.ProductKey) {
      wx.showToast({ title: '仅中继设备可设置坐标', icon: 'none' })
      return
    }
    // 注册回调：选点页确定后直接回调提交，避免依赖 onShow 时机
    getApp().globalData._onPlacePicked = (gps) => { this._confirmRelayGps(gps) }
    // 已有该中继的坐标（最新记录 lorastr 第3段 lat,lng）时作为初始中心
    let url = '/pages/places/picker/picker'
    let lat = null, lng = null
    if (info.lorastr && info.lorastr !== '-') {
      const segs = String(info.lorastr).split(/[｜|]/)
      if (segs.length >= 3 && segs[2]) {
        const parts = segs[2].split(/[,，]\s*/)
        if (parts.length >= 2) {
          lat = parseFloat(parts[0])
          lng = parseFloat(parts[1])
        }
      }
    }
    if (!isNaN(lat) && !isNaN(lng) && !(lat === 0 && lng === 0)) {
      url += '?lat=' + lat + '&lng=' + lng
    }
    wx.navigateTo({ url: url })
  },

  // 选点返回：弹确认框，确认后提交服务器
  _confirmRelayGps(gps) {
    const info = this.data.deviceInfo
    // 防御：非中继设备不处理选点结果
    if (!info || !info.ProductKey) return
    wx.showModal({
      title: '设置中继坐标',
      content: '已选取坐标 ' + gps + '，提交到服务器？',
      success: (res) => {
        if (res.confirm) {
          this._doSubmitRelayGps(this.data.deviceId, gps)
        }
      }
    })
  },

  // 提交中继坐标：insertlog 插入一条定位记录，lorastr = "1|设备名|gps坐标|88!"
  // （末尾 88! 为手动设置中继坐标的标记）；upDateDevice=wechat，与功能页手动插入格式一致
  _doSubmitRelayGps(deviceId, gps) {
    const lorastr = '1|' + deviceId + '|' + gps + '|88!'
    wx.showLoading({ title: '提交中...' })
    wx.request({
      url: API_URL,
      method: 'POST',
      timeout: 15000,
      data: {
        time: getApp().formatTime(),
        action: 'insertlog',
        info: {
          deviceId: deviceId,
          lorastr: lorastr,
          upDateDevice: 'wechat',
          time: getApp().formatTime(),
          rssi: '0',
          snr: '0',
          wechatid: getApp().getWechatId()
        }
      },
      success: (res) => {
        wx.hideLoading()
        console.log('中继坐标插入返回:', JSON.stringify(res.data))
        wx.showToast({ title: '坐标已设置', icon: 'success', duration: 1500 })
        // 刷新记录列表，让新插入的定位记录显示出来
        this.setData({ recordList: [], recordOffset: 0, hasMore: true, showRecordTable: false })
        this.loadTodayRecords(0)
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('中继坐标插入失败:', err)
        wx.showToast({ title: '提交失败', icon: 'error', duration: 2000 })
      }
    })
  },

  // ========== 获取定位（快捷DTU指令） ==========
  // 优先从 device_gps 缓存表（getDeviceGpsAll）取最新定位；
  // 若该设备在缓存中有"新鲜"GPS（时间未超过当前应生效的上报间隔），直接跳定位地图页展示；
  // 否则才发送 upgps DTU 指令让设备立即上报一次。
  onGetLocationTap() {
    const deviceId = this.data.deviceId
    if (!deviceId) return
    const that = this
    // 1) 先尝试从 device_gps 缓存表中读取该设备的最新定位坐标
    //    有缓存就回填（内存→本地），无缓存再走一次网络，确保最近一次上报能被读到
    this._tryUseCachedGps(deviceId, (rec) => {
      if (rec) {
        // 已有新鲜定位 → 直接跳到定位地图页
        wx.showToast({ title: '使用最近定位 ' + that._formatGpsAge(rec.ts), icon: 'none', duration: 1500 })
        wx.navigateTo({
          url: '/pages/location-map/location-map' +
            '?lat=' + rec.lat +
            '&lng=' + rec.lng +
            '&deviceId=' + encodeURIComponent(deviceId) +
            '&time=' + encodeURIComponent(rec.rawTime || '') +
            '&lorastr=' + encodeURIComponent(rec.lorastr || '') +
            '&upDateDevice=' + encodeURIComponent(rec.upDateDevice || '')
        })
        return
      }
      // 2) 缓存中无该设备/记录已过期 → 发送 upgps DTU 指令（保持原行为）
      that._sendUpgpsByDtu(deviceId)
    })
  },

  // 尝试从 device_gps 缓存表中获取该设备"新鲜"的定位（同步读取，不发网络）
  // callback(coord|null)
  _tryUseCachedGps(deviceId, callback) {
    // 优先读 getDeviceGpsAll 缓存表（之前打开地图中心时已写入的定位坐标）；
    // 走纯本地读：内存 → 本地存储回退，不会触发网络请求
    const rec = dataCache.getCachedDeviceGps(deviceId)
    if (!rec || !rec.lat || !rec.lng || !rec.ts) {
      console.log('[时时定位] 缓存中无该设备定位:', deviceId)
      callback(null)
      return
    }
    // 新鲜度判断：当前应生效的上报间隔（工作周期用 reportInterval, 大周期用 mainPeriodMin），
    // 都取不到则按 30 分钟兜底。处于该窗口内的记录视为"新鲜"，不必再发指令
    const cfg = dataCache.getCachedDeviceConfig(deviceId) || {}
    const inPowerOn = !cfg.isDormant
    const periodMin = inPowerOn
      ? (cfg.reportInterval || 30)
      : (cfg.mainPeriodMin || 60)
    const thresholdMs = periodMin * 60 * 1000
    if (Date.now() - rec.ts <= thresholdMs) {
      console.log('[时时定位] 命中缓存 GPS:', deviceId, 'lat=' + rec.lat, 'lng=' + rec.lng,
        '上报于', rec.rawTime, '已过', this._formatGpsAge(rec.ts))
      callback(rec)
    } else {
      console.log('[时时定位] 缓存 GPS 已过期:', deviceId, '已过', this._formatGpsAge(rec.ts),
        '阈值', periodMin, '分钟')
      callback(null)
    }
  },

  // 把"距上次上报"的毫秒数格式化为短文本（用于 toast/控制台日志）
  _formatGpsAge(ts) {
    if (!ts) return '未知时间'
    const diff = Math.floor((Date.now() - ts) / 1000)
    if (diff < 0) diff = 0
    if (diff < 60) return '刚刚'
    const minutes = Math.floor(diff / 60)
    if (minutes < 60) return minutes + '分钟前'
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return hours + '小时前'
    const days = Math.floor(hours / 24)
    const restHours = hours % 24
    return restHours > 0 ? (days + '天' + restHours + '小时前') : (days + '天前')
  },

  // 走原 upgps DTU 指令流程（缓存没有/已过期时调用）
  _sendUpgpsByDtu(deviceId) {
    const that = this
    // 页面内存中的设备配置 lorastr（网络已返回/缓存预填），供工作周期/大周期判断
    const configLorastr = (this.data.deviceConfig && this.data.deviceConfig.lorastr) ||
      (this.data.deviceInfo && this.data.deviceInfo.configLorastr) || ''
    const send = (cmdText) => {
      const deviceInfo = that.data.deviceInfo
      // 设备已有密钥，直接发送
      if (deviceInfo && deviceInfo.ProductKey && deviceInfo.DeviceName) {
        that._doSendDTU(deviceInfo, deviceId, cmdText)
      } else {
        // 设备缺少密钥，通过 getDeviceLogbyId 查找上传设备获取密钥
        wx.showLoading({ title: '查询上传设备...' })
        that._queryUploadDevice(deviceId, cmdText)
      }
    }
    // upgps value = 目标设备当前应生效的上报间隔（工作周期用上报周期，大周期用主周期），取不到配置保持 0
    dataCache.resolveUpgpsCmdText(deviceId, configLorastr, send)
  },

  // 通过 getDeviceLogbyId 查询目标设备的最新记录，找到信号最佳的上传设备以获取密钥
  _queryUploadDevice(targetDeviceId, cmdText) {
    const that = this
    const todayStr = this._getTodayStr()
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        action: 'getDeviceBestRssibyId',
        info: { limit: 2, deviceId: targetDeviceId, wechatid: getApp().getWechatId() } 
      },
      success: (res) => {
        wx.hideLoading()
        console.log('[获取定位] getDeviceBestRssibyId 返回:', JSON.stringify(res.data))

        let rawList = []
        if (res.data && res.data.data && Array.isArray(res.data.data)) {
          rawList = res.data.data
        } else if (Array.isArray(res.data)) {
          rawList = res.data
        }

        if (rawList.length === 0) {
          wx.showToast({ title: '该设备当天无记录，无法获取上传设备', icon: 'none', duration: 2500 })
          return
        }

        const parsedRecords = rawList.map(record => {
          const attr = {}
          if (record.attributes) {
            record.attributes.forEach(item => { attr[item.columnName] = item.columnValue })
          }
          if (record.primaryKey) {
            record.primaryKey.forEach(item => { attr[item.name] = item.value })
          }
          const upDateDevice = attr.upDateDevice || attr.updatedevice || record.upDateDevice || record.updatedevice || ''
          const rssi = this._parseRssi(attr.rssi || attr.RSSI || record.rssi || record.RSSI)
          return { upDateDevice, rssi }
        }).filter(r => r.upDateDevice && r.upDateDevice !== '-')

        if (parsedRecords.length === 0) {
          wx.showToast({ title: '记录中未找到有效上传设备', icon: 'none', duration: 2500 })
          return
        }

        const deviceBestRssi = {}
        const deviceCount = {}
        parsedRecords.forEach(r => {
          if (!deviceBestRssi[r.upDateDevice] || r.rssi > deviceBestRssi[r.upDateDevice]) {
            deviceBestRssi[r.upDateDevice] = r.rssi
          }
          deviceCount[r.upDateDevice] = (deviceCount[r.upDateDevice] || 0) + 1
        })

        let bestDevice = null
        let bestRssi = -999
        let bestCount = 0
        Object.keys(deviceBestRssi).forEach(devId => {
          const r = deviceBestRssi[devId]
          const c = deviceCount[devId]
          const hasRssi = r > -999
          if (hasRssi) {
            // RSSI 越大（越接近0）信号越好，用 > 比较
            if (r > bestRssi || (r === bestRssi && c > bestCount)) {
              bestRssi = r; bestCount = c; bestDevice = devId
            }
          } else if (bestRssi <= -999) {
            if (c > bestCount) { bestCount = c; bestDevice = devId }
          }
        })

        console.log('[获取定位] 候选上传设备:', JSON.stringify(deviceBestRssi),
          '出现次数:', JSON.stringify(deviceCount),
          '最佳设备:', bestDevice, 'RSSI:', bestRssi)

        // 从设备缓存中查找上传设备
        dataCache.getDeviceList((deviceData) => {
          const allDevices = (deviceData && deviceData.recordList) ? deviceData.recordList : []
          const uploadDevice = allDevices.find(d => d.deviceId === bestDevice)
          if (!uploadDevice) {
            wx.showToast({ title: '上传设备 ' + bestDevice + ' 不在设备列表中', icon: 'none', duration: 2500 })
            return
          }
          if (!uploadDevice.ProductKey || !uploadDevice.DeviceName) {
            wx.showToast({ title: '上传设备 ' + bestDevice + ' 也缺少密钥', icon: 'none', duration: 2500 })
            return
          }
          const rssiInfo = bestRssi > -999 ? ' RSSI:' + bestRssi : ''
          that._doSendDTU(uploadDevice, targetDeviceId, cmdText)
        }, false)
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('[获取定位] getDeviceLogbyId 失败:', err)
        wx.showToast({ title: '查询上传设备失败', icon: 'error' })
      }
    })
  },

  // 实际执行DTU发送
  _doSendDTU(credDevice, targetDeviceId, cmdText) {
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
      deviceName: credDevice.DeviceName,
      productKey: credDevice.ProductKey,
      msg: finalMsg,
      timestamp: Date.now(),
      info: { wechatid: getApp().getWechatId() }
    }

    console.log('[获取定位] 发送DTU:', JSON.stringify(payload))
    wx.showLoading({ title: '发送定位指令...' })

    wx.request({
      url: FC_URL,
      method: 'POST',
      data: payload,
      timeout: 10000,
      success: (res) => {
        wx.hideLoading()
        console.log('[获取定位] DTU返回:', JSON.stringify(res.data))
        wx.showToast({ title: '定位指令已发送 → ' + targetDeviceId, icon: 'success' })
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('[获取定位] DTU发送失败:', err)
        wx.showToast({ title: '发送失败', icon: 'error' })
      }
    })
  },

  // 解析 RSSI
  _parseRssi(val) {
    if (val === undefined || val === null || val === '' || val === '-') return -999
    const n = parseInt(val, 10)
    return isNaN(n) ? -999 : n
  },

  // 获取今天日期字符串 yyyy-MM-dd
  _getTodayStr() {
    const d = new Date()
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
  },

  // 点击"数据记录"标题栏：打开下一页展示这台设备的数据记录（隐藏设备信息，仅展示记录）
  onOpenRecordsTap() {
    // 当前已在记录页（records 模式）时不重复跳转
    if (this.data.hideDeviceInfo) return
    const deviceId = this.data.deviceId
    if (!deviceId) return
    wx.navigateTo({
      url: '/pages/device-detail/device-detail?deviceId=' + encodeURIComponent(deviceId) + '&mode=records'
    })
  },

  // 点击数据记录：如果是定位记录(msgType=1)，跳转到定位地图页
  onRecordTap(e) {
    const index = e.currentTarget.dataset.index
    const record = this.data.recordList[index]
    if (!record) return
    // 定位(msgType=1)和跟踪(msgType=5)才响应点击
    if (record.msgType !== '1' && record.msgType !== '5') return

    // 从 lorastr 中提取 GPS 坐标：格式 type|deviceId|lat,lng|...
    let lat = null, lng = null
    if (record.lorastr && record.lorastr !== '-') {
      const segs = record.lorastr.split(/[｜|]/)
      if (segs.length >= 3 && segs[2]) {
        const parts = segs[2].split(/[,，]\s*/)
        if (parts.length >= 2) {
          lat = parseFloat(parts[0])
          lng = parseFloat(parts[1])
        }
      }
    }
    if (isNaN(lat) || isNaN(lng) || (lat === 0 && lng === 0)) {
      wx.showToast({ title: '该记录无有效坐标', icon: 'none' })
      return
    }

    // 跳转到定位地图页
    wx.navigateTo({
      url: '/pages/location-map/location-map' +
        '?lat=' + lat +
        '&lng=' + lng +
        '&deviceId=' + encodeURIComponent(record.deviceId || '') +
        '&time=' + encodeURIComponent(record.rawTime || '') +
        '&lorastr=' + encodeURIComponent(record.lorastr || '') +
        '&upDateDevice=' + encodeURIComponent(record.upDateDevice || '')
    })
  },

  // 点击设备图片放大预览
  onPreviewImage() {
    const picurl = this.data.deviceInfo && this.data.deviceInfo.picurl
    if (picurl) {
      wx.previewImage({
        current: picurl,
        urls: [picurl]
      })
    }
  },



  // 列出数据的解析：和features页parseRecordList格式一致
  _parseRecords(data) {
    // 顺手扫描 type=8 记录（发射功率/固件版本），更新每台设备的缓存
    dataCache.cacheType8FromRecords(data)
    let rawList = []
    if (data && data.data && Array.isArray(data.data)) {
      rawList = data.data
    } else if (Array.isArray(data)) {
      rawList = data
    }
    const records = rawList.map((record, idx) => {
      const attr = {}
      if (record.attributes) {
        record.attributes.forEach(item => {
          attr[item.columnName] = item.columnValue
        })
      }
      if (record.primaryKey) {
        record.primaryKey.forEach(item => {
          attr[item.name] = item.value
        })
      }
      const deviceId = attr.deviceId || attr.deviceid || record.deviceId || record.deviceid || '-'
      const upDateDevice = attr.upDateDevice || attr.updatedevice || record.upDateDevice || record.updatedevice || '-'
      const upDateDeviceAlias = (this._deviceRenameMap && this._deviceRenameMap[upDateDevice]) || ''
      const lorastr = attr.lorastr || record.lorastr || '-'
      const rawTime = attr.time || record.time || '-'
      const rssi = attr.rssi != null ? attr.rssi : (record.rssi != null ? record.rssi : '')
      const snr = attr.snr != null ? attr.snr : (record.snr != null ? record.snr : '')
      const [date, time_part] = rawTime.includes(' ') ? rawTime.split(' ') : [rawTime, '']

      // 如果 rssi/snr 为空，尝试从 lorastr 末尾段提取
      let finalRssi = rssi
      let finalSnr = snr
      if (lorastr && lorastr !== '-') {
        const parts = lorastr.split('|')
        if (parts.length >= 2) {
          const lastPart = parts[parts.length - 1]
          const secLastPart = parts[parts.length - 2]
          if (finalRssi === '' && /^-?\d+$/.test(lastPart)) {
            finalRssi = lastPart
          }
          if (finalSnr === '' && /^-?\d+(\.\d+)?$/.test(secLastPart)) {
            finalSnr = secLastPart
          }
        }
      }

      // 解析 lorastr 类型：格式为 type|deviceId|data
      // 1=定位  2=对时  3=转发  5=跟踪  6=设置
      let msgType = '-'
      if (lorastr && lorastr !== '-') {
        const parts = lorastr.split('|')
        msgType = parts[0] || '-'
      }

      // 显示文本：默认显示原始LORA数据；仅当设置"显示转换"时，对时记录(TYPE=2)与配置记录(TYPE=6)显示换算内容，其余类型仍保持原始数据
      const displayLorastr = (this.data.showConverted && (msgType === '2' || msgType === '6')) ? this._buildDisplayLorastr(lorastr, msgType) : lorastr

      return { _key: rawTime + '_' + idx, deviceId, upDateDevice, upDateDeviceAlias, lorastr, displayLorastr, msgType, rssi: finalRssi, snr: finalSnr, date: date || '-', time_part: time_part || '', rawTime, bgColor: this._devicePastel(upDateDevice), deviceColor: this._deviceColor(upDateDevice) }
    })
    records.sort((a, b) => {
      const ta = new Date(a.rawTime).getTime()
      const tb = new Date(b.rawTime).getTime()
      if (isNaN(ta) && isNaN(tb)) return 0
      if (isNaN(ta)) return 1
      if (isNaN(tb)) return -1
      return tb - ta
    })
    return records
  },

  // 对时/配置记录显示转换：按消息类型分派
  // TYPE=2 对时：把第3段秒级时间戳替换为日期时间（按UTC显示）
  //   如 "2|v4-0|1787230505|93|2" → "2|v4-0|2026-08-20 12:55:05|93|2"
  // TYPE=6 配置：把第3段的工作时间/GPS工作时间代号转换为可读时间窗
  //   如 "6|v4-26|5,0M,30|1" → "6|v4-26|5,00:00-23:59 10:00-12:00|1"
  //   带主周期: "6|v4-26|5,0M,30,2|1" → "6|v4-26|5,00:00-23:59 10:00-12:00,2|1"
  // 无法转换时原样返回
  _buildDisplayLorastr(lorastr, msgType) {
    if (!lorastr || lorastr === '-') return lorastr
    if (msgType === '2') {
      const parts = String(lorastr).split('|')
      if (parts.length < 3 || !parts[2]) return lorastr
      const fmt = this._formatTsToDateTime(parts[2])
      if (!fmt) return lorastr
      parts[2] = fmt
      return parts.join('|')
    }
    if (msgType === '6') {
      return this._formatConfigLorastr(lorastr)
    }
    return lorastr
  },

  // TYPE=6 配置记录转换：第3段格式 "周期,开机时间代号,GPS工作时间代号[,主周期]"
  // → "周期,工作时间 GPS工作时间[,主周期]"（换算后不再保留原始代号；第4段主周期原样保留显示）
  _formatConfigLorastr(lorastr) {
    if (!lorastr || lorastr === '-') return lorastr
    const parts = String(lorastr).split('|')
    if (parts.length < 3 || !parts[2]) return lorastr
    const segs = parts[2].split(',')
    if (segs.length < 3) return lorastr
    const workTime = timeWindowCodec.formatTimeRange(segs[1])
    const gpsTime = timeWindowCodec.formatTimeRange(segs[2])
    // 解析失败时保留原代号
    const workDisplay = workTime === '-' ? segs[1] : workTime
    const gpsDisplay = gpsTime === '-' ? segs[2] : gpsTime
    // 第4段主周期（参数 1-10 = 10-100分钟），存在则追加在两个时间后面显示
    let mainPeriodPart = ''
    if (segs.length >= 4 && /^\d{1,2}$/.test(segs[3])) {
      mainPeriodPart = ',' + segs[3]
    }
    parts[2] = segs[0] + ',' + workDisplay + ' ' + gpsDisplay + mainPeriodPart
    return parts.join('|')
  },

  // 秒级时间戳（兼容13位毫秒）→ "YYYY-MM-DD HH:mm:ss"（UTC时间）；无法转换返回空串
  _formatTsToDateTime(raw) {
    if (raw === undefined || raw === null || raw === '') return ''
    const s = String(raw).trim()
    let ms = NaN
    if (/^\d{10}$/.test(s)) {
      // 秒级时间戳
      ms = parseInt(s, 10) * 1000
    } else if (/^\d{13}$/.test(s)) {
      // 毫秒级时间戳
      ms = parseInt(s, 10)
    } else if (/^\d{10}\.\d+$/.test(s)) {
      // 带小数的秒级时间戳
      ms = Math.round(parseFloat(s) * 1000)
    }
    if (isNaN(ms)) return ''
    const d = new Date(ms)
    if (isNaN(d.getTime())) return ''
    const pad = (n) => String(n).padStart(2, '0')
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) +
      ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds())
  },

})
