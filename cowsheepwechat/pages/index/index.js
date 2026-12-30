// index.js - 首页：展示最近选中设备的详情（每天打开小程序先到首页）
// 设备列表点击某台设备 → 缓存选中设备 → 切回首页展示对应详情
// 无缓存选中设备时不展示设备，引导去设备列表选择
const API_URL = getApp().globalData.api_device_Url
const dataCache = require('../../config/data-cache.js')
const batterySwap = require('../../config/battery-swap.js')
const timeWindowCodec = require('../../utils/time-window-codec.js')
const relayInfo = require('../../utils/relay-info.js')
const bleManager = require('../../utils/ble-manager.js')
const { compressImage } = require('../../utils/image-compress.js')
const { uploadToOSS } = require('../../utils/oss-upload.js')

// DTU 指令转发云函数地址
const FC_URL = 'https://gpsmoveinfo.cn/fc/sendtodtucmd'

Page({
  data: {
    navTitle: '设备详情',
    // 是否已选择设备（缓存了上次选中的设备ID）
    hasSelected: false,
    selectedDeviceId: '',
    deviceInfo: null,
  type8Info: null,   // 固件版本（type=8 记录缓存，有才显示在别名后）
  visionInfo: null,  // 点击⚙️实时查询的设备信息（不缓存，需要时点击）
    loading: false,
    // 数据记录列表
    showRecordTable: false,
    recordList: [],
    recordLimit: 10,
    recordOffset: 0,
    hasMore: true,
    isLoadingMore: false,
    isRefreshing: false,
    // 管理员：显示头部编辑按钮（管理入口统一跳完整详情页）
    isAdmin: false,
    // 是否显示转换（设置页开关控制，默认开启）：开启后对时/配置记录显示可读内容
    showConverted: true,
    // 用户权限等级：数据列表/设备设置按钮 level<=1 显示，轨迹地图按钮 level<=2 显示（99=无权限/未获取）
    userLevel: 99,
    // 编辑设备弹窗
    showEditModal: false,
    editOldDeviceKey: '',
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
    // 普通设备功能按钮（每行3个）
    featureBtns: [
      { id: 'location', label: '实时定位', color: '#F56C6C', icon: '📍' },
      { id: 'records',  label: '数据列表', color: '#00ACC1', icon: '📋' },
      { id: 'track',    label: '轨迹地图', color: '#F0A020', icon: '🗺' },
      { id: 'setting',  label: '设备设置', color: '#26A69A', icon: '⚙' },
      { id: 'battery',  label: '电量走势', color: '#1E88E5', icon: '🔋' },
      { id: 'range',    label: '预估位置', color: '#5C6BC0', icon: '📍' },
      { id: 'logout',   label: '注销登入', color: '#EF5350', icon: '🚪' }
    ],
    // 中继设备功能按钮（有ProductKey，太阳能供电、无GPS定位）：数据列表/设置坐标/设备设置/修改密码/注销登入，与普通设备不同
    relayFeatureBtns: [
      { id: 'records',  label: '数据列表', color: '#00ACC1', icon: '📋' },
      { id: 'setcoord', label: '中继坐标', color: '#8E24AA', icon: '📌' },
      { id: 'setting',  label: '设备设置', color: '#26A69A', icon: '⚙' },
      { id: 'battery',  label: '电量走势', color: '#1E88E5', icon: '🔋' },
      { id: 'password', label: '修改密码', color: '#5C6BC0', icon: '🔑' },
      { id: 'logout',   label: '注销登入', color: '#EF5350', icon: '🚪' }
    ]
  },

  onLoad() {
    console.log('设备详情首页 onLoad')
    if (!this._checkLogin()) return
    this._readSettings()
    this._loadSelection(false)
  },

  onShow() {
    // 同步自定义 tabBar 选中态（首页为第 1 个 tab，下标 0）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 0 })
    }
    if (!this._checkLogin()) return
    this._readSettings()
    // 中继「（关机中）」：回到页面时刷新开DTU窗口状态，并启动边界自动刷新
    this._refreshInPowerOn()
    this._startWindowTimer()
    // 每次展示都刷新版本号显示（tab 页 onLoad 只执行一次，缓存可能在此期间被其它页面更新）
    const t8Device = this.data.selectedDeviceId || dataCache.getHomeSelectedDevice()
    if (t8Device) this._refreshType8Info(t8Device)
    // 从地图选点页返回：读取中继设置坐标结果，确认后 insertlog 提交
    const pickedGps = getApp().globalData._placePickedGps
    if (pickedGps) {
      getApp().globalData._placePickedGps = null
      this._confirmRelayGps(pickedGps)
    }
    // 从"设备详情"子页（device-detail）通过底部 TAB 切回首页：消费"待刷新"标记并执行无感刷新
    if (getApp().globalData && getApp().globalData._pendingHomeRefresh) {
      getApp().globalData._pendingHomeRefresh = false
      const id = dataCache.getHomeSelectedDevice()
      if (id) {
        this.onHomeTabRefresh()
        return
      }
    }
    // 从"完整管理"页返回：设备可能已被编辑（改名/换图/绑定牛羊），静默刷新详情
    if (this._pendingManage) {
      this._pendingManage = false
      const id = dataCache.getHomeSelectedDevice()
      if (id) {
        this._loadAll(id, false, () => {})
      }
      return
    }
    // 可能从设备列表切回，或上次加载失败重新进入，重新比对选中设备
    const cached = dataCache.getHomeSelectedDevice()
    if (cached !== this.data.selectedDeviceId || (cached && !this.data.deviceInfo && !this._loading)) {
      this._loadSelection(false)
      return
    }
    if (!cached && this.data.hasSelected) {
      this.setData({ hasSelected: false, selectedDeviceId: '', deviceInfo: null, recordList: [], showRecordTable: false, navTitle: '设备详情' })
      return
    }
    // 刷新换电相对时间显示
    if (this._swapTimeTs && this.data.deviceInfo) {
      const rel = batterySwap.formatRelativeTime(this._swapTimeTs)
      this.setData({ 'deviceInfo.swapTimeRel': rel })
    }
  },

  onHide() {
    // 页面隐藏时收回首页 TAB 转圈态，避免下次进入残留
    this._setHomeTabSpinning(false)
    this._stopWindowTimer()
  },

  // 点击底部"设备详情"TAB（已在首页）：无感刷新设备信息/配置/当天记录
  // 不弹"已刷新"提示，仅在"设备详情"TAB 上显示转圈，刷新完成后恢复
  onHomeTabRefresh() {
    const id = dataCache.getHomeSelectedDevice()
    if (!id) return
    this._setHomeTabSpinning(true)
    this._loadAll(id, true, () => {
      this._setHomeTabSpinning(false)
    })
  },

  // 设置底部"设备详情"TAB 的转圈加载态
  _setHomeTabSpinning(spinning) {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ homeRefreshing: !!spinning })
    }
  },

  // 检查登录状态：本次会话未确认登录则跳转登录页
  _checkLogin() {
    const app = getApp()
    if (app.globalData.sessionConfirmed) return true
    if (app.globalData.autoLogin) {
      try {
        const loginInfo = wx.getStorageSync('login_info')
        const serverData = wx.getStorageSync('login_server_data')
        if (loginInfo && loginInfo.isLoggedIn && serverData && serverData.data && serverData.data.primaryKey) {
          app.globalData.loginInfo = loginInfo
          app.globalData.serverData = serverData
          app.globalData.sessionConfirmed = true
          return true
        }
      } catch (e) { /* ignore */ }
    }
    wx.reLaunch({ url: '/pages/login/login' })
    return false
  },

  // 读取本地设置（管理员控制头部编辑按钮，管理按钮统一跳完整详情页）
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
    // 读取用户 level：数据列表/设备设置按钮需 level<=1，轨迹地图按钮需 level<=2
    let userLevel = 99
    try {
      const app = getApp()
      if (app && typeof app.getUserLevel === 'function') userLevel = app.getUserLevel()
    } catch (e) { /* ignore */ }
    this.setData({ isAdmin, showConverted, userLevel })
    this._refreshDisplayLorastr()
  },

  // 根据当前"显示转换"开关刷新已加载记录的显示文本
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

  // ========== 加载选中设备 ==========
  _loadSelection(force) {
    const id = dataCache.getHomeSelectedDevice()
    if (!id) {
      this.setData({ hasSelected: false, selectedDeviceId: '', deviceInfo: null, recordList: [], showRecordTable: false, navTitle: '设备详情', loading: false })
      this._loading = false
      return
    }
    this._loading = true
    this.setData({ hasSelected: true, selectedDeviceId: id, navTitle: '设备详情', loading: true })
    this._loadAll(id, force, () => {
      this._loading = false
      this.setData({ loading: false })
    })
  },

  // 并行加载设备信息/配置/换电时间/当天记录
  _loadAll(deviceId, force, done) {
    const that = this
    const finish = () => {
      if (done) done()
    }
    // 设备信息就绪后再拉记录列表
    this.loadDeviceInfo(deviceId, force, () => {
      that.loadTodayRecords(0, () => finish())
    })
    this.loadDeviceConfig(deviceId, force)
    this.loadSwapTime(deviceId)
  },

  // ========== 设备信息 ==========
  loadDeviceInfo(deviceId, force, done) {
    // 切换设备时清空上次查询的面板，避免显示别的设备的数据
    if (this.data.visionInfo && this.data.visionInfo.deviceId !== deviceId) {
      this._relayReq = (this._relayReq || 0) + 1
      this.setData({ visionInfo: null })
    }
    // 先用已缓存的版本号即时显示（无缓存则等预取/记录返回后更新）
    this._refreshType8Info(deviceId)
    // 专项预取：index 页 loadTodayRecords 不带 type:0，返回里通常没有 type=8 报文，
    // 这里用 type:0 混合记录单独拉一次，保证版本号缓存有数据
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        action: 'getDeviceLogbyId',
        info: { limit: 20, deviceId: deviceId, type: 0, offset: 0, wechatid: getApp().getWechatId() },
        time: getApp().formatTime()
      },
      timeout: 8000,
      success: (res) => {
        console.log('[type8] 首页预取返回:', JSON.stringify(res.data).slice(0, 200))
        dataCache.cacheType8FromRecords(res.data)
        this._refreshType8Info(deviceId)
      },
      fail: (err) => {
        console.error('[type8] 首页预取失败:', err)
      }
    })
    let deviceItem = null
    const merge = () => {
      if (!deviceItem) {
        // 选中设备已不存在（可能被删除/隐藏），退回空状态引导重新选择
        this.setData({ hasSelected: false, selectedDeviceId: deviceId, deviceInfo: null, recordList: [], showRecordTable: false })
        if (done) done()
        return
      }

      const enriched = Object.assign({}, deviceItem)

      // 设备表原始时间作为"上次充电时间"
      const devDate = deviceItem.date && deviceItem.date !== '-' ? deviceItem.date : ''
      const devTime = deviceItem.time_part && deviceItem.time_part !== '-' ? deviceItem.time_part : ''
      enriched.chargeTime = devDate || devTime ? (devDate + ' ' + devTime).trim() : ''

      // 解析显示字段默认值（等待配置接口刷新）
      enriched.reportInterval = '-'
      enriched.mainPeriod = 0
      enriched.pulseMin = 0
      enriched.powerOnTime = '-'
      enriched.gpsReportTime = '-'
      enriched.inPowerOn = true
      enriched.swapTime = ''
      enriched.swapTimeRel = ''

      const that = this
      const showInfo = () => {
        const baseInfo = Object.assign({}, enriched, { bindName: that._bindName || '' })
        // 若配置接口在设备信息就绪前已返回，合并解析结果，避免开机时间/上报周期显示为 '-'
        if (that._configParsed) {
          Object.assign(baseInfo, that._configParsed)
        }
        that.setData({
          deviceInfo: baseInfo,
          hasSelected: true,
          navTitle: '设备详情'
        })
        if (done) done()
      }

      if (!deviceItem.link_cowsheep_id) {
        that._bindName = ''
        showInfo()
        return
      }
      dataCache.getLivestockList((livestockData) => {
        const list = (livestockData && livestockData.livestockList) ? livestockData.livestockList : []
        const found = list.find(v => v.cowsheepId === deviceItem.link_cowsheep_id)
        that._bindName = found ? found.name : ''
        showInfo()
      }, force)
    }

    dataCache.getDeviceList((deviceData) => {
      if (deviceData && deviceData.recordList) {
        deviceItem = deviceData.recordList.find(v => v.deviceId === deviceId) || null
        // 缓存全部设备id → 别名映射，用于记录列表显示上传设备别名
        const renameMap = {}
        deviceData.recordList.forEach(v => {
          if (v.deviceId) renameMap[v.deviceId] = v.rename || ''
        })
        this._deviceRenameMap = renameMap
      }
      merge()
    }, force)
  },

  // ========== 最近换电时间（来自对时电量跳升检测缓存） ==========
  loadSwapTime(deviceId) {
    const that = this
    const apply = (swap) => {
      const timeStr = swap ? (swap.timeStr || '') : ''
      const ts = swap && swap.time ? swap.time : (timeStr ? new Date(timeStr).getTime() : 0)
      // 2025年之前视为历史脏数据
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
    const cached = batterySwap.getLastSwap(deviceId, (latest) => {
      apply(latest)
    })
    apply(cached)
  },

  // ========== 设备配置（上报周期/开机时间/GPS工作时间） ==========
  // 统一走 dataCache 的全局配置缓存：先读缓存立刻显示，再按 force 决定是否刷新网络
  loadDeviceConfig(deviceId, force) {
    if (!deviceId) return
    const that = this
    // 切换设备时清空上一台设备的缓存解析结果，避免串设备
    this._configParsed = null
    this._configLorastr = ''
    // 缓存预显示：网络数据未返回前先用配置表缓存立即显示
    const cachedConfig = dataCache.getCachedDeviceConfig(deviceId)
    if (cachedConfig && cachedConfig.lorastr) {
      that._applyConfigFromLorastr(cachedConfig.lorastr)
    }
    dataCache.getDeviceConfigAll((configData) => {
      const configMap = (configData && configData.configMap) ? configData.configMap : {}
      const config = configMap[deviceId]
      if (config && config.lorastr) {
        that._applyConfigFromLorastr(config.lorastr)
      } else {
        // 配置表无该设备记录：清空显示，并清空已缓存的解析结果
        that._configParsed = null
        that._configLorastr = ''
        if (that.data.deviceInfo) {
          const updated = Object.assign({}, that.data.deviceInfo, {
            reportInterval: '-', mainPeriod: 0, pulseMin: 0, powerOnTime: '-', gpsReportTime: '-', recvTime: '-', inPowerOn: true
          })
          that.setData({ deviceInfo: updated })
        }
      }
    }, force)
  },

  // 解析配置 lorastr：上报周期/开机时间/GPS工作时间/主周期
  _applyConfigFromLorastr(configLorastr) {
    // 保存原始配置，供 deviceInfo 尚未就绪时稍后应用
    this._configLorastr = configLorastr

    let reportInterval = '-'
    let mainPeriod = 0
    let pulseMin = 0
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
        if (configParts.length >= 4) {
          const v = parseInt(configParts[3].trim(), 10)
          if (!isNaN(v)) {
            // 普通设备第4段=主周期参数(1-10→10-100分钟)；中继第4段=非工作时段每小时接收窗口分钟数(0/3/5)
            if (v >= 1 && v <= 10) mainPeriod = v
            if (v >= 0 && v <= 60) pulseMin = v
          }
        }
      }
    }
    const parsed = {
      reportInterval, mainPeriod, pulseMin, powerOnTime, gpsReportTime, recvTime,
      inPowerOn: this._isInPowerOnNow(configLorastr)
    }
    // 缓存解析结果：deviceInfo 尚未就绪时先记录，就绪后再由 loadDeviceInfo 应用
    this._configParsed = parsed

    if (this.data.deviceInfo) {
      const updated = Object.assign({}, this.data.deviceInfo, parsed)
      this.setData({ deviceInfo: updated })
    }
  },

  // 当前是否在开机时间窗口内（仅按配置窗口判断）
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
    const endMinutes = win.end === 23 ? 23 * 60 + 59 : win.end * 60
    return currentMinutes >= startMinutes && currentMinutes < endMinutes
  },

  // 按当前时间刷新"是否在开DTU时间窗口"（中继设备名后的「（关机中）」依赖此状态）
  _refreshInPowerOn() {
    if (!this.data.deviceInfo || !this._configLorastr) return
    const inPowerOn = this._isInPowerOnNow(this._configLorastr)
    if (this.data.deviceInfo.inPowerOn !== inPowerOn) {
      this.setData({ 'deviceInfo.inPowerOn': inPowerOn })
    }
  },

  // 每 30 秒检查一次窗口边界，跨过开/关机时间点时自动切换显示
  _startWindowTimer() {
    this._stopWindowTimer()
    this._windowTimer = setInterval(() => { this._refreshInPowerOn() }, 30000)
  },

  _stopWindowTimer() {
    if (this._windowTimer) {
      clearInterval(this._windowTimer)
      this._windowTimer = null
    }
  },

  // ========== 数据记录 ==========
  loadTodayRecords(offset, callback) {
    const deviceId = this.data.selectedDeviceId
    if (!deviceId) {
      if (callback) callback()
      return
    }
    const info = { limit: this.data.recordLimit, deviceId: deviceId, offset: offset || 0, wechatid: getApp().getWechatId() }
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        action: 'getDeviceLogbyId',
        info: info,
        time: getApp().formatTime()
      },
      success: (res) => {
        const newRecords = this._parseRecords(res.data)
        // 记录返回后 type=8 缓存可能已更新（_parseRecords 内扫描），刷新版本号显示
        this._refreshType8Info()
        if (offset > 0) {
          const merged = this.data.recordList.concat(newRecords)
          this.setData({
            recordList: merged,
            recordOffset: offset + newRecords.length,
            hasMore: newRecords.length >= this.data.recordLimit,
            isLoadingMore: false,
            showRecordTable: merged.length > 0
          })
        } else {
          this.setData({
            recordList: newRecords,
            recordOffset: newRecords.length,
            hasMore: newRecords.length >= this.data.recordLimit,
            isLoadingMore: false,
            isRefreshing: false,
            showRecordTable: newRecords.length > 0
          })
        }
        this._refreshDisplayLorastr()
        if (callback) callback()
      },
      fail: (err) => {
        console.error('设备轨迹查询失败:', err)
        this.setData({ isLoadingMore: false, isRefreshing: false })
        if (callback) callback()
      }
    })
  },

  // 下拉刷新：强制刷新各数据源并重新加载
  onRefreshNow() {
    if (this.data.isRefreshing) return
    this.setData({ isRefreshing: true })
    const id = dataCache.getHomeSelectedDevice()
    if (!id) {
      this.setData({ isRefreshing: false })
      return
    }
    this._loadAll(id, true, () => {
      this.setData({ isRefreshing: false })
      wx.showToast({ title: '已刷新', icon: 'success', duration: 800 })
    })
  },

  // 滚动到底部加载更多记录
  onLoadMoreRecords() {
    if (this.data.isLoadingMore || !this.data.hasMore) return
    this.setData({ isLoadingMore: true })
    this.loadTodayRecords(this.data.recordOffset)
  },

  // ========== 顶部操作：发送指令 / 获取定位 / 轨迹 / 预览图片 ==========
  onSendCmdTap() {
    const deviceId = this.data.selectedDeviceId
    if (!deviceId) return
    const deviceInfo = this.data.deviceInfo
    if (deviceInfo && deviceInfo.ProductKey) {
      wx.navigateTo({ url: '/pages/relay-dtu-cmd/relay-dtu-cmd?deviceId=' + encodeURIComponent(deviceId) })
    } else {
      wx.navigateTo({ url: '/pages/dtu-cmd/dtu-cmd?deviceId=' + encodeURIComponent(deviceId) })
    }
  },

  onViewTrackTap() {
    wx.navigateTo({ url: '/pages/trackmap/trackmap?deviceId=' + encodeURIComponent(this.data.selectedDeviceId || '') })
  },

  onPreviewImage() {
    const picurl = this.data.deviceInfo && this.data.deviceInfo.picurl
    if (picurl) {
      wx.previewImage({ current: picurl, urls: [picurl] })
    }
  },

  // ========== 获取定位（快捷DTU指令） ==========
  onGetLocationTap() {
    const deviceId = this.data.selectedDeviceId
    if (!deviceId) return
    const that = this
    const send = (cmdText) => {
      const deviceInfo = that.data.deviceInfo
      if (deviceInfo && deviceInfo.ProductKey && deviceInfo.DeviceName) {
        that._doSendDTU(deviceInfo, deviceId, cmdText)
      } else {
        wx.showLoading({ title: '查询上传设备...' })
        that._queryUploadDevice(deviceId, cmdText)
      }
    }
    // gps value = 目标设备当前应生效的上报间隔（工作周期用上报周期，大周期用主周期），取不到配置保持 0
    dataCache.resolveGpsCmdText(deviceId, that._configLorastr || '', send)
  },

  _queryUploadDevice(targetDeviceId, cmdText) {
    const that = this
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        action: 'getDeviceBestRssibyId',
        info: { limit: 2, deviceId: targetDeviceId, wechatid: getApp().getWechatId() }
      },
      success: (res) => {
        wx.hideLoading()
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
          if (r > -999) {
            if (r > bestRssi || (r === bestRssi && c > bestCount)) {
              bestRssi = r; bestCount = c; bestDevice = devId
            }
          } else if (bestRssi <= -999) {
            if (c > bestCount) { bestCount = c; bestDevice = devId }
          }
        })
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
          that._doSendDTU(uploadDevice, targetDeviceId, cmdText)
        }, false)
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('[获取定位] getDeviceBestRssibyId 失败:', err)
        wx.showToast({ title: '查询上传设备失败', icon: 'error' })
      }
    })
  },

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
    wx.showLoading({ title: '发送定位指令...' })
    wx.request({
      url: FC_URL,
      method: 'POST',
      data: payload,
      timeout: 10000,
      success: () => {
        wx.hideLoading()
        wx.showToast({ title: '定位指令已发送 → ' + targetDeviceId, icon: 'success' })
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('[获取定位] DTU发送失败:', err)
        wx.showToast({ title: '发送失败', icon: 'error' })
      }
    })
  },

  _parseRssi(val) {
    if (val === undefined || val === null || val === '' || val === '-') return -999
    const n = parseInt(val, 10)
    return isNaN(n) ? -999 : n
  },

  // 点击数据记录：定位/跟踪记录跳转定位地图
  onRecordTap(e) {
    const index = e.currentTarget.dataset.index
    const record = this.data.recordList[index]
    if (!record) return
    if (record.msgType !== '1' && record.msgType !== '5') return
    let lat = null
    let lng = null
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
    if (isNaN(lat) || isNaN(lng)) {
      wx.showToast({ title: '该记录无有效坐标', icon: 'none' })
      return
    }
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

  // 版本号展示（type=8 缓存，每台设备一条，有缓存才显示在别名后）
  _refreshType8Info(deviceId) {
    const id = deviceId || this.data.selectedDeviceId
    if (!id) return
    // 竞态防护：只允许刷新"当前选中设备"的显示，防止切换设备后旧请求串台
    const current = this.data.selectedDeviceId
    if (current && id !== current) {
      console.log('[type8] 忽略过期刷新 device=' + id + '（当前已是 ' + current + '）')
      return
    }
    const info = dataCache.getType8Info(id)
    // 无缓存时清空显示：切换设备后不能残留上一台设备的版本号
    this.setData({ type8Info: info ? { version: info.version || '' } : null })
  },

  // ========== 记录解析（与 device-detail 一致） ==========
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
        record.attributes.forEach(item => { attr[item.columnName] = item.columnValue })
      }
      if (record.primaryKey) {
        record.primaryKey.forEach(item => { attr[item.name] = item.value })
      }
      const deviceId = attr.deviceId || attr.deviceid || record.deviceId || record.deviceid || '-'
      const upDateDevice = attr.upDateDevice || attr.updatedevice || record.upDateDevice || record.updatedevice || '-'
      const upDateDeviceAlias = (this._deviceRenameMap && this._deviceRenameMap[upDateDevice]) || ''
      const lorastr = attr.lorastr || record.lorastr || '-'
      const rawTime = attr.time || record.time || '-'
      const rssi = attr.rssi != null ? attr.rssi : (record.rssi != null ? record.rssi : '')
      const snr = attr.snr != null ? attr.snr : (record.snr != null ? record.snr : '')
      const [date, time_part] = rawTime.includes(' ') ? rawTime.split(' ') : [rawTime, '']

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

      let msgType = '-'
      if (lorastr && lorastr !== '-') {
        const parts = lorastr.split('|')
        msgType = parts[0] || '-'
      }
      const displayLorastr = (this.data.showConverted && (msgType === '2' || msgType === '6'))
        ? this._buildDisplayLorastr(lorastr, msgType)
        : lorastr

      return {
        _key: rawTime + '_' + idx,
        deviceId,
        upDateDevice,
        upDateDeviceAlias,
        lorastr,
        displayLorastr,
        msgType,
        rssi: finalRssi,
        snr: finalSnr,
        date: date || '-',
        time_part: time_part || '',
        rawTime,
        bgColor: this._devicePastel(upDateDevice),
        deviceColor: this._deviceColor(upDateDevice)
      }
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

  // 对时/配置记录显示转换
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

  _formatConfigLorastr(lorastr) {
    if (!lorastr || lorastr === '-') return lorastr
    const parts = String(lorastr).split('|')
    if (parts.length < 3 || !parts[2]) return lorastr
    const segs = parts[2].split(',')
    if (segs.length < 3) return lorastr
    const workTime = timeWindowCodec.formatTimeRange(segs[1])
    const gpsTime = timeWindowCodec.formatTimeRange(segs[2])
    const workDisplay = workTime === '-' ? segs[1] : workTime
    const gpsDisplay = gpsTime === '-' ? segs[2] : gpsTime
    let mainPeriodPart = ''
    if (segs.length >= 4 && /^\d{1,2}$/.test(segs[3])) {
      mainPeriodPart = ',' + segs[3]
    }
    parts[2] = segs[0] + ',' + workDisplay + ' ' + gpsDisplay + mainPeriodPart
    return parts.join('|')
  },

  _formatTsToDateTime(raw) {
    if (raw === undefined || raw === null || raw === '') return ''
    const s = String(raw).trim()
    let ms = NaN
    if (/^\d{10}$/.test(s)) {
      ms = parseInt(s, 10) * 1000
    } else if (/^\d{13}$/.test(s)) {
      ms = parseInt(s, 10)
    } else if (/^\d{10}\.\d+$/.test(s)) {
      ms = Math.round(parseFloat(s) * 1000)
    }
    if (isNaN(ms)) return ''
    const d = new Date(ms)
    if (isNaN(d.getTime())) return ''
    const pad = (n) => String(n).padStart(2, '0')
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) +
      ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds())
  },

  // 稳定浅色背景（按上传设备名）
  _devicePastel(deviceName) {
    if (!deviceName || deviceName === '-') return 'hsl(0, 0%, 95%)'
    let h = 0
    for (let i = 0; i < deviceName.length; i++) {
      h = (h * 31 + deviceName.charCodeAt(i)) % 360
    }
    const s = 35 + (h % 15)
    const l = 86 + (h % 10)
    return 'hsl(' + h + ', ' + s + '%, ' + l + '%)'
  },

  // 稳定鲜艳文字颜色（按上传设备名）
  _deviceColor(deviceName) {
    if (!deviceName || deviceName === '-') return '#999'
    const vividColors = ['#E53935', '#1E88E5', '#43A047', '#FB8C00', '#8E24AA', '#00ACC1', '#F4511E', '#D81B60', '#5E35B1', '#039BE5', '#2E7D32', '#C0CA33']
    let idx = 0
    for (let i = 0; i < deviceName.length; i++) {
      idx = (idx * 31 + deviceName.charCodeAt(i)) % vividColors.length
    }
    return vividColors[idx]
  },

  // ========== 设备功能按钮 ==========
  onFeatureBtnTap(e) {
    const id = e.currentTarget.dataset.id
    // 中继设备(有ProductKey)用 relayFeatureBtns，普通设备用 featureBtns
    const isRelay = this.data.deviceInfo && this.data.deviceInfo.ProductKey
    const btns = isRelay ? this.data.relayFeatureBtns : this.data.featureBtns
    const btn = btns.find(b => b.id === id)
    console.log('功能按钮点击:', id, btn && btn.label)
    if (id === 'location') {
      this.onRealtimeLocateTap()
      return
    }
    if (id === 'track') {
      this.onViewTrackTap()
      return
    }
    if (id === 'setting') {
      // 设备设置：中继设备(有ProductKey)进入中继DTU指令页 relay-dtu-cmd，普通设备进入 dtu-cmd
      this.onSendCmdTap()
      return
    }
    if (id === 'records') {
      this.onDataListTap()
      return
    }
    if (id === 'battery') {
      this.onBatteryChartTap()
      return
    }
    if (id === 'range') {
      this.onEstimateRangeTap()
      return
    }
    if (id === 'setcoord') {
      // 中继设置坐标：打开地图选点页，选点确定返回后在 onShow 确认并 insertlog 提交
      this.onSetCoordTap()
      return
    }
    if (id === 'logout') {
      // 注销登入：确认弹框后清除本地登录状态并跳转登录页
      this.onLogoutTap()
      return
    }
    // TODO: 根据 id 跳转到对应子页
    wx.showToast({ title: '功能开发中', icon: 'none' })
  },

  // 查看电量走势 → 跳转电量走势页（带上当前选中设备ID，页面自动选中）
  onBatteryChartTap() {
    const deviceId = this.data.selectedDeviceId || ''
    if (!deviceId) {
      wx.showToast({ title: '请先选择设备', icon: 'none' })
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

  // 预估位置 → 跳转设备范围估计页（带当前设备ID，页面自动选中）
  onEstimateRangeTap() {
    const deviceId = this.data.selectedDeviceId || ''
    if (!deviceId) {
      wx.showToast({ title: '请先选择设备', icon: 'none' })
      return
    }
    wx.navigateTo({
      url: '/pages/range-map/range-map?deviceId=' + encodeURIComponent(deviceId),
      fail: (err) => {
        console.error('[预估位置] 跳转失败:', JSON.stringify(err))
        wx.showToast({ title: '跳转失败', icon: 'none' })
      }
    })
  },

  // ========== 注销登入 ==========
  onLogoutTap() {
    wx.showModal({
      title: '注销登入',
      content: '确定要退出当前账号吗？',
      confirmText: '退出',
      cancelText: '取消',
      success: (res) => {
        if (!res.confirm) return
        // 清除本地登录记录与服务器用户数据
        try {
          wx.removeStorageSync('login_info')
          wx.removeStorageSync('login_server_data')
        } catch (e) {
          console.error('[注销登入] 清除本地登录数据失败:', e)
        }
        // 重置全局登录状态
        const app = getApp()
        app.globalData.loginInfo = null
        app.globalData.serverData = null
        app.globalData.isLoggedIn = false
        app.globalData.sessionConfirmed = false
        wx.reLaunch({ url: '/pages/login/login' })
      }
    })
  },

  // ========== 中继设置坐标 ==========
  // 仅中继设备（有 ProductKey）可用：打开地图选点页（复用地名选取页），
  // 选点确定返回后在 onShow 中读取 globalData._placePickedGps，确认后 insertlog 提交
  onSetCoordTap() {
    const info = this.data.deviceInfo
    if (!info || !info.ProductKey) {
      wx.showToast({ title: '仅中继设备可查看坐标', icon: 'none' })
      return
    }
    // 点击进入「中继坐标」页：由数据分析估算中继大致范围与中心点（手动校正入口保留在页内）
    const id = this.data.selectedDeviceId
    wx.navigateTo({ url: '/pages/relay-coord/relay-coord?relayId=' + encodeURIComponent(id || '') })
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
          this._doSubmitRelayGps(this.data.selectedDeviceId, gps)
        }
      }
    })
  },

  // 提交中继坐标：insertlog 插入一条定位记录，lorastr = "1|设备名|gps坐标|88!"
  // （末尾 88! 为手动设置中继坐标的标记，与设备详情页保持一致的格式）
  _doSubmitRelayGps(deviceId, gps) {
    if (!deviceId) return
    const lorastr = '1|' + deviceId + '|' + gps + '|88|'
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
        // 强制刷新设备信息与当天记录，让新插入的定位记录显示出来
        this._loadAll(deviceId, true, () => {})
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('中继坐标插入失败:', err)
        wx.showToast({ title: '提交失败', icon: 'error', duration: 2000 })
      }
    })
  },

  // ========== 数据列表：打开设备记录子页（不显示设备信息） ==========
  onDataListTap() {
    const deviceId = this.data.selectedDeviceId
    if (!deviceId) return
    // 标记从管理页返回后需要刷新
    this._pendingManage = true
    wx.navigateTo({ url: '/pages/device-detail/device-detail?deviceId=' + encodeURIComponent(deviceId) + '&mode=records' })
  },

  // ========== 实时定位：取该设备最新一条 1/5 有效定位 → 打开单设备定位地图 ==========
  // 汇总蓝牙[LORA RX]缓存、device_gps、device_sync、deviceInfo、首页记录的全部有效候选，
  // 只保留 type=1/5 且坐标有效非 0,0 的定位，按上报时间取最新一条。
  onRealtimeLocateTap() {
    const deviceId = this.data.selectedDeviceId
    if (!deviceId) return
    const that = this
    // 打开单设备定位地图，仅以该设备坐标为中心显示
    const open = (coord, rawTime, lorastr, upDateDevice, source) => {
      console.log('[实时定位] 打开定位地图:', deviceId, '来源=' + source,
        'lat=' + coord.lat, 'lng=' + coord.lng,
        'time=' + (rawTime || '-'), 'upDateDevice=' + (upDateDevice || '-'),
        'lorastr=' + (lorastr || '-'))
      wx.navigateTo({
        url: '/pages/location-map/location-map' +
          '?lat=' + coord.lat +
          '&lng=' + coord.lng +
          '&deviceId=' + encodeURIComponent(deviceId) +
          '&time=' + encodeURIComponent(rawTime || '') +
          '&lorastr=' + encodeURIComponent(lorastr || '') +
          '&upDateDevice=' + encodeURIComponent(upDateDevice || '')
      })
    }

    const candidates = []
    const push = (source, coord, rawTime, lorastr, upDateDevice, ts) => {
      if (!coord) return
      const t = ts || that._parseGpsCandidateTs(rawTime)
      candidates.push({
        order: candidates.length,
        source,
        coord,
        rawTime: rawTime || '',
        lorastr: lorastr || '',
        upDateDevice: upDateDevice || '',
        ts: t || 0
      })
    }

    // ① 蓝牙 [LORA RX] 缓存：设备刚通过蓝牙收到、尚未上传到服务器的定位(1)/跟踪(5)
    let bleGps = null
    try { bleGps = bleManager.getLoraRxLatestValidGps(deviceId) } catch (e) { console.warn('[实时定位] 读取蓝牙缓存失败:', e) }
    if (bleGps) {
      push('蓝牙缓存', { lat: bleGps.lat, lng: bleGps.lng }, bleGps.rawTime, bleGps.lorastr, bleGps.upDateDevice, bleGps.ts)
    }
    // ② device_gps 有效GPS表（getDeviceGpsAll 或蓝牙实时定位写入）
    const gpsRec = dataCache.getCachedDeviceGps(deviceId)
    if (gpsRec && gpsRec.lat != null && gpsRec.lng != null &&
        !(gpsRec.lat === 0 && gpsRec.lng === 0)) {
      push('device_gps', { lat: gpsRec.lat, lng: gpsRec.lng }, gpsRec.rawTime, gpsRec.lorastr, gpsRec.upDateDevice, gpsRec.ts)
    }
    // ③ device_sync 最新上报（仅当该条本身是有效 1/5 定位帧时）
    const syncRec = dataCache.getCachedDeviceSyncRecord(deviceId)
    if (syncRec) push('device_sync', that._parseCoordFromLora(syncRec.lorastr), syncRec.rawTime, syncRec.lorastr, syncRec.upDateDevice)
    // ④ 首页 deviceInfo.lorastr
    const info = that.data.deviceInfo || {}
    const lorastr = info.lorastr || ''
    push('deviceInfo', that._parseCoordFromLora(lorastr), info.rawTime || '', lorastr, '')
    // ⑤ 首页已加载的记录列表
    const list = that.data.recordList || []
    for (let i = 0; i < list.length; i++) {
      const r = list[i]
      const c = (r.msgType === '1' || r.msgType === '5') ? that._parseCoordFromLora(r.lorastr) : null
      if (c) push('recordList', c, r.rawTime || '', r.lorastr || '', r.upDateDevice || '')
    }

    console.log('[实时定位] 候选:', candidates.length, candidates.map(c =>
      c.source + '@' + (c.rawTime || '-') + '(ts=' + c.ts + ',lat=' + c.coord.lat + ',lng=' + c.coord.lng + ')').join(' | '))
    // 按上报时间取最新一条；时间相同按来源优先级（蓝牙 > device_gps > device_sync > deviceInfo > recordList）
    if (candidates.length) {
      candidates.sort((a, b) => (b.ts - a.ts) || (a.order - b.order))
      const best = candidates[0]
      open(best.coord, best.rawTime, best.lorastr, best.upDateDevice, best.source)
      return
    }
    console.warn('[实时定位] 所有来源均无有效 1/5 定位:', deviceId,
      '| 蓝牙缓存:', bleGps ? (bleGps.rawTime || '-') : '无',
      '| device_gps缓存:', !!gpsRec,
      '| device_sync:', syncRec ? (syncRec.lorastr || '-') : '无',
      '| deviceInfo.lorastr:', lorastr || '-',
      '| recordList:', list.length, '条')
    wx.showToast({ title: '该设备暂无有效定位点，请稍后再试', icon: 'none', duration: 2500 })
  },

  // 把候选定位的时间串统一转成毫秒时间戳
  _parseGpsCandidateTs(rawTime) {
    if (!rawTime || rawTime === '-') return 0
    let t = new Date(String(rawTime).replace(/-/g, '/')).getTime()
    if (isNaN(t) || t <= 0) {
      const n = parseInt(rawTime, 10)
      if (!isNaN(n) && n > 0) t = n < 1e10 ? n * 1000 : n
    }
    return (isFinite(t) && t > 0) ? t : 0
  },

  // 从 lorastr 第3段解析经纬度，如 "1|v4-22|26.52968,109.39078|1.0|5.1"
  // 仅接受定位(1)/跟踪(5)帧；与设备列表 _isInvalidGpsLorastr 口径一致：坐标 0,0 视为定位失败，返回 null
  _parseCoordFromLora(lorastr) {
    if (!lorastr || lorastr === '-') return null
    const segs = String(lorastr).split(/[｜|]/)
    if (segs.length < 3 || !segs[2]) return null
    const type = (segs[0] || '').trim()
    if (type !== '1' && type !== '5') return null
    const parts = segs[2].split(/[,，]\s*/)
    if (parts.length < 2) return null
    const lat = parseFloat(parts[0])
    const lng = parseFloat(parts[1])
    if (isNaN(lat) || isNaN(lng)) return null
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null
    if (lat === 0 && lng === 0) return null
    return { lat: lat, lng: lng }
  },

  // ========== 跳转 ==========
  // 无选中设备/想换设备 → 去设备列表
  goDeviceTab() {
    wx.switchTab({ url: '/pages/device/device' })
  },

  // 中继信息按回执项合并，定位器继续使用原有展示。
  _getRelayInfo(deviceId) {
    const req = this._relayReq = (this._relayReq || 0) + 1
    this.setData({ visionInfo: { relay: true, deviceId, rows: [], note: '正在查询云端回执…' } })
    relayInfo.load(deviceId, result => {
      const current = this.data.deviceInfo || {}
      if (req !== this._relayReq || deviceId !== (current.deviceId || current.deviceid || this.data.selectedDeviceId) ||
          (this.data.selectedDeviceId && this.data.selectedDeviceId !== deviceId)) return
      const rows = result ? result.rows : []
      if (result && result.raw.length) {
        dataCache.cacheType8FromRecords(result.raw)
        this._refreshType8Info(deviceId)
      }
      const note = !result ? '无法读取云端记录，请重试' : rows.length
        ? '各项按最近一次回执显示，状态以标注时间为准。'
        : '暂无中继回执，请在中继 DTU 指令页发送“获取信息”。'
      this.setData({ visionInfo: { relay: true, deviceId, rows, note } })
    })
  },

  onGetVisionInfo() {
    const info = this.data.deviceInfo
    const deviceId = (info && (info.deviceId || info.deviceid)) || this.data.selectedDeviceId || ''
    if (!deviceId) {
      wx.showToast({ title: '未选中设备', icon: 'none' })
      return
    }
    if (info && info.ProductKey && info.ProductKey !== '-') return this._getRelayInfo(deviceId)
    console.log('[getallinfo] 请求 deviceId=' + deviceId)
    wx.showLoading({ title: '获取中' })
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        // getallinfo：返回该设备最新的全部 type=8 帧（INFO参数/ICCID/IMSI等，最多6条）
        action: 'getallinfo',
        info: { deviceId: deviceId, wechatid: getApp().getWechatId() }
      },
      timeout: 10000,
      success: (res) => {
        const current = this.data.deviceInfo || {}
        if (deviceId !== (current.deviceId || current.deviceid || this.data.selectedDeviceId)) return
        if (res.data && res.data.errorMessage) {
          wx.showToast({ title: '服务器异常', icon: 'none' })
          return
        }
        // data 为按帧类型分组的对象：{ drift, rssi, cent, info, uid, srch }
        // 各帧含义（定位器 readinfo 上报，段2=帧标识，段3=内容）：
        //   drift  RTC漂移   8|dev|drift|0s/h|3|
        //   rssi   收包质量  8|dev|rssi|-60dBm,3|4|（开机未收过包为 noRX）
        //   cent   农场中心  8|dev|cent|lat,lng|5|（未设置为 0,0）
        //   info   概况     8|dev|info|15T|433HZ|20dbm|V2.6|6|
        //   uid    芯片UID  8|dev|uid|67183727|7|（96位UID尾字，8位hex）
        //   srch   搜星时间  8|dev|srch|240s|9|
        // 兼容旧数组结构：取首条当 INFO 处理
        const raw = res.data && res.data.data
        let groups = null
        if (raw && !Array.isArray(raw) && typeof raw === 'object') groups = raw
        else if (Array.isArray(raw) && raw.length) groups = { INFO: raw[0] }
        if (!groups || !Object.keys(groups).length) {
          wx.showToast({ title: '暂无设备信息', icon: 'none' })
          this.setData({ visionInfo: null })
          return
        }
        // 每帧汇总 primaryKey + attributes 为普通对象；行缺失/非对象/字段畸形一律返回 {}
        const pick = (key) => {
          const row = groups ? groups[key] : null
          if (!row || typeof row !== 'object') return {}
          const a = {}
          try {
            const pk = Array.isArray(row.primaryKey) ? row.primaryKey : []
            pk.forEach(k => { if (k && k.name !== undefined) a[k.name] = k.value })
            const attrs = Array.isArray(row.attributes) ? row.attributes : []
            attrs.forEach(k => { if (k && k.columnName !== undefined) a[k.columnName] = k.columnValue })
          } catch (err) { /* 单帧畸形不影响其它帧 */ }
          return a
        }
        const pickAny = (...keys) => {
          for (const k of keys) {
            if (groups && groups[k] && typeof groups[k] === 'object') return pick(k)
          }
          return {}
        }
        const infoF = pickAny('info', 'INFO')
        const driftF = pickAny('drift', 'DRIFT')
        const rssiF = pickAny('rssi', 'RSSI')
        const coordF = pickAny('cent', 'mapct', 'coord', 'MAPCT', 'COORD')
        const uidF = pickAny('uid', 'UID')
        const srchF = pickAny('srch', 'SRCH')
        // 各帧内容段（8|设备|标识|内容|上报数| → 索引3）
        const segOf = (a) => (String((a && a.lorastr) || '').split(/[｜|]/)[3] || '').trim()
        // INFO 帧逐段解析（模式匹配，段数可变）
        const segs = String(infoF.lorastr || '').split(/[｜|]/)
        let txPower = ''
        let version = ''
        let farmCount = ''
        let freq = ''
        for (let i = 2; i < segs.length; i++) {
          const seg = String(segs[i] || '').trim()
          if (!seg) continue
          const m = seg.match(/^(\d+(?:\.\d+)?)\s*dbm$/i)
          if (m && !txPower) { txPower = seg; continue }
          if (/^v\d+(\.\d+)*$/i.test(seg) && !version) { version = seg; continue }
          const fc = seg.match(/^(\d+)t$/i)
          if (fc && !farmCount) { farmCount = fc[1] + '台'; continue }
          if (/^\d+HZ$/i.test(seg) && !freq) { freq = seg }
        }
        // 记录时间取各帧里最新的
        const tsOf = (a) => {
          const t = new Date(String((a && a.time) || '').replace(/-/g, '/')).getTime()
          return isNaN(t) ? 0 : t
        }
        let latest = infoF
        ;[driftF, rssiF, coordF, uidF, srchF].forEach(a => {
          if (a && a.lorastr && tsOf(a) > tsOf(latest)) latest = a
        })
        // setData 套兜底：任何未预料的解析异常都不崩页面，面板提示数据异常
        try {
          this.setData({
            visionInfo: {
              deviceId: infoF.deviceId || deviceId,
              version: version,
              txPower: txPower,
              freq: freq,
              farmCount: farmCount,
              drift: segOf(driftF),
              lastRx: segOf(rssiF),
              coord: segOf(coordF),
              uid: segOf(uidF),
              searchTime: segOf(srchF),
              time: (latest && latest.time) || '',
              lorastr: infoF.lorastr || ''
            }
          })
        } catch (err) {
          console.error('[getallinfo] 面板渲染异常:', err)
          wx.showToast({ title: '数据格式异常', icon: 'none' })
          this.setData({ visionInfo: null })
        }
        // 各帧同为 type=8 报文：写进版本号缓存（分组对象 → 行数组）
        dataCache.cacheType8FromRecords(Object.keys(groups).map(k => groups[k]))
        this._refreshType8Info(deviceId)
      },
      fail: (err) => {
        console.error('[getallinfo] 请求失败:', JSON.stringify(err))
        wx.showToast({ title: '请求失败', icon: 'none' })
      },
      complete: () => {
        wx.hideLoading()
      }
    })
  },

  // 关闭设备信息面板
  onCloseVisionInfo() {
    this._relayReq = (this._relayReq || 0) + 1
    this.setData({ visionInfo: null })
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
        info: { deviceId: oldKey, rename, ProductKey, DeviceName, DeviceSecret, visible, picurl, wechatid: getApp().getWechatId() }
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
          // 刷新当前选中的设备详情
          const id = this.data.selectedDeviceId || oldKey
          if (id) {
            this._loadAll(id, true, () => {})
          }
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

  // 完整管理（编辑/绑定/发指令等都在原设备详情页）
  goFullManage() {
    const id = this.data.selectedDeviceId
    if (!id) return
    // 标记从管理页返回后需要刷新
    this._pendingManage = true
    wx.navigateTo({ url: '/pages/device-detail/device-detail?deviceId=' + encodeURIComponent(id) })
  },

  // ========== 分享 ==========
  onShareAppMessage() {
    return {
      title: '牛羊GPS定位管理 - 实时掌握每头牛羊的位置',
      path: '/pages/index/index'
    }
  },

  onShareTimeline() {
    return {
      title: '牛羊GPS定位管理 - 实时掌握每头牛羊的位置'
    }
  }
})
