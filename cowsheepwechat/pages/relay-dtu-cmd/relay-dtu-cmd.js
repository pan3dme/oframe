// pages/relay-dtu-cmd/relay-dtu-cmd.js
// 中继DTU指令页面：选择设备 → 输入/快捷指令 → HTTP发送到云函数
const dataCache = require('../../config/data-cache.js')
const timeWindowCodec = require('../../utils/time-window-codec.js')
const relayInfo = require('../../utils/relay-info.js')

// DTU 指令转发云函数地址
const FC_URL = 'https://gpsmoveinfo.cn/fc/sendtodtucmd'
// 指令缓存时间：小程序本地缓存，默认取上次选择
const CMD_TIME_STORAGE_KEY = 'dtu_cmd_time'

Page({
  data: {
    // 目标设备列表
    deviceList: [],         // 完整设备记录 [{deviceId, ProductKey, DeviceName, rename}, ...]
    deviceDisplayList: [],  // 下拉显示用 ["deviceId (rename)", ...]
    deviceIndex: 0,

    // 指令内容
    cmdText: '',
    cmdTime: '0',      // 随指令发送的 time 参数（默认0，发送时自动注入到JSON）
    quickSelected: 0,  // 当前选中快捷按钮
    readInfoSheetShow: false,
    readinfoIndex: 0,
    readinfoOptions: relayInfo.options,
    readinfoValues: relayInfo.options.map(o => o.value),

    // action 快捷指令弹框（value 由用户输入，指令体 {"cmd":"action","value":...,"time":...}）
    showActionModal: false,
    actionValue: '1',

    // Debug开关状态
    debugValue: 0,
    // Lora开关状态
    loraSwValue: 0,
    // LoRa 频段：433↔915 切换（点击发当前值，再翻转）
    loraHzValue: 433,

    // ===== 配置下发弹框 =====
    // 中继为太阳能供电，无GPS定位/主周期概念，弹窗含：上报周期 + 开机时间 + 接收时间
    showConfigModal: false,
    hourRange: (() => { const arr = []; for (let i = 0; i <= 24; i++) arr.push(i); return arr })(),      // 结束时间可选 0-24
    startHourRange: (() => { const arr = []; for (let i = 0; i <= 23; i++) arr.push(i); return arr })(),  // 开始时间可选 0-23
    configPeriodRange: [5, 10, 15, 30, 60], // 上报周期可选档位（分钟）
    configPeriodIndex: 1,        // 上报周期滚轮索引（默认10分钟）
    configWorkStart: 0,          // 开机时间开始（小时索引）
    configWorkEnd: 24,           // 开机时间结束（24=23:59）
    configRecvStart: 0,          // 接收时间开始（小时索引）
    configRecvEnd: 24,           // 接收时间结束（24=23:59）

    // 发送日志
    sendLog: [],
    relayRows: [],
    relayNote: '',
    readingRelay: false
  },

  onLoad(options) {
    // 指令缓存时间默认取上次选择（本地缓存）
    const savedTime = wx.getStorageSync(CMD_TIME_STORAGE_KEY)
    if (savedTime !== '' && savedTime !== null && savedTime !== undefined) {
      this.setData({ cmdTime: String(savedTime) })
    }
    const preselectDeviceId = options.deviceId || ''
    // 从缓存获取设备列表
    dataCache.getDeviceList((deviceData) => {
      if (deviceData && deviceData.recordList && deviceData.recordList.length > 0) {
        // 只显示有 ProductKey 的设备
        const validDevices = deviceData.recordList.filter(r =>
          r.deviceId && r.deviceId !== '-' && r.ProductKey && r.ProductKey !== '-'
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

          this.setData({
            deviceList: uniqueDevices,
            deviceDisplayList: displayList,
            deviceIndex: selectedIndex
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

  // ========== 设备选择 ==========
  onDeviceChange(e) {
    const idx = parseInt(e.detail.value)
    const oldDevice = this.data.deviceList[this.data.deviceIndex]
    const newDevice = this.data.deviceList[idx]
    this._relayReq = (this._relayReq || 0) + 1
    const patch = { deviceIndex: idx, relayRows: [], relayNote: '', readingRelay: false }
    // 已生成「绑定IMU卡」模板且 value 仍是旧设备名（未被手动改过）时，
    // 同步成新设备名：发送时 deviceId 会自动注入当前设备，value 需与之保持一致
    if (oldDevice && newDevice && oldDevice.deviceId !== newDevice.deviceId) {
      try {
        const obj = JSON.parse(this.data.cmdText)
        if (obj && obj.cmd === 'bind' && obj.value === oldDevice.deviceId) {
          obj.value = newDevice.deviceId
          patch.cmdText = JSON.stringify(obj)
        }
      } catch (err) { /* 非JSON，忽略 */ }
    }
    this.setData(patch)
  },

  onRefreshRelay() {
    const target = this.data.deviceList[this.data.deviceIndex]
    if (!target || this.data.readingRelay) return
    const req = this._relayReq = (this._relayReq || 0) + 1
    this.setData({ readingRelay: true })
    relayInfo.load(target.deviceId, result => {
      if (req !== this._relayReq) return
      if (result && result.raw.length) dataCache.cacheType8FromRecords(result.raw)
      const rows = result ? result.rows : []
      this.setData({
        readingRelay: false, relayRows: rows,
        relayNote: !result ? '读取失败，请重试' : rows.length
          ? '显示各项最近的云端回执。请核对回执时间。' : '暂无回执，中继上报后可再次刷新。'
      })
    })
  },

  // ========== 指令输入 ==========
  onCmdInput(e) {
    this.setData({ cmdText: e.detail.value, quickSelected: 0 })
  },

  // 按编号查询中继，0 为全部。
  onQuickReadInfo() {
    this.setData({ readInfoSheetShow: true })
  },
  onCloseReadInfoSheet() {
    this.setData({ readInfoSheetShow: false })
  },
  // 选中获取信息项：填入 readinfo 指令并关闭弹层
  onSelectReadInfo(e) {
    const idx = Number(e.currentTarget.dataset.index)
    if (!relayInfo.options[idx]) return
    this.setData({
      readInfoSheetShow: false,
      readinfoIndex: idx,
      cmdText: JSON.stringify({ cmd: 'info', value: this.data.readinfoValues[idx], time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 21
    })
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

  // ========== action 快捷按钮（弹出输入框，value 自定义） ==========
  onQuickAction() {
    this.setData({ showActionModal: true, quickSelected: 14 })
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
  // 缓存条数：20/50/100 三选一，默认100；填入 {"cmd":"cache","value":N} 后由用户点发送
  onQuickCacheLimit() {
    const options = [20, 50, 100]
    wx.showActionSheet({
      itemList: ['20 条', '50 条', '100 条（默认）'],
      success: (res) => {
        const n = options[res.tapIndex]
        if (!n) return
        this.setData({
          cmdText: JSON.stringify({ cmd: 'cache', value: n, time: Number(this.data.cmdTime) || 0 }),
          quickSelected: 29
        })
      }
    })
  },
  onQuickLoraSw() {
    const newVal = this.data.loraSwValue === 0 ? 1 : 0
    this.setData({
      cmdText: JSON.stringify({ cmd: 'rfsw', value: newVal, time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 17,
      loraSwValue: newVal
    })
  },
  onQuickRelayReboot() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'reset', value: 1, time: Number(this.data.cmdTime) || 0 }), quickSelected: 18 })
  },
  // 绑定IMU卡：value 就是当前选中的目标设备名（如 v3-108），
  // 点击后自动填入，用户仍可在文本框里修改后再发送
  onQuickBindImu() {
    const device = this.data.deviceList[this.data.deviceIndex]
    this.setData({
      cmdText: JSON.stringify({ cmd: 'bind', value: device ? device.deviceId : '', time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 24
    })
  },
  // 修改设备名：value 格式为 "目标设备名=新设备名"（如 v3-0=v3-5），
  // 点击后填入可编辑模板，用户把两端改成实际名字后再点发送
  onQuickRelayName() {
    this.setData({
      cmdText: JSON.stringify({ cmd: 'ren', value: 'v0-0=v0-0', time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 25
    })
  },
  onQuickConfig() {
    const device = this.data.deviceList[this.data.deviceIndex]
    if (!device) {
      wx.showToast({ title: '请先选择目标设备', icon: 'none' })
      return
    }

    this.setData({ quickSelected: 19 })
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

  // 打开配置下发弹框，defaults 为空时使用默认值 10,0-24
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
      configRecvStart: d.configRecvStart !== undefined ? d.configRecvStart : 0,
      configRecvEnd: d.configRecvEnd !== undefined ? d.configRecvEnd : 24
    })
  },

  // 解析设备配置 lorastr 第3段: 上报周期,开机时间(,GPS工作时间,主周期) → 弹框默认值
  // 中继只用前两段（周期+开机时间）；兼容两位代号（新格式）与 start-duration（旧格式）
  _parseLoraConfigToModal(lorastr) {
    const parts = String(lorastr || '').split('|')
    if (parts.length < 3 || !parts[2]) return null
    const segs = parts[2].split(',')
    if (segs.length < 2) return null

    const period = parseInt(segs[0], 10)
    const workWin = timeWindowCodec.parseTimeWindow(segs[1])
    if (!workWin) return null

    // 第3段可选：接收时间窗口代号，旧配置无此段时用默认全天 0-24
    let recvWin = { start: 0, end: 24 }
    if (segs.length >= 3) {
      const w = timeWindowCodec.parseTimeWindow(segs[2])
      if (w) recvWin = w
    }

    // end=23 代表 23:59，弹框结束时间回填为 24（对应"当天最后一刻"）
    return {
      configPeriod: String(isNaN(period) || period < 5 ? 10 : (period > 60 ? 60 : period)),
      configWorkStart: workWin.start,
      configWorkEnd: workWin.end === 23 ? 24 : workWin.end,
      configRecvStart: recvWin.start,
      configRecvEnd: recvWin.end === 23 ? 24 : recvWin.end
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

  onConfigRecvStartChange(e) {
    this.setData({ configRecvStart: parseInt(e.detail.value, 10) })
  },

  onConfigRecvEndChange(e) {
    this.setData({ configRecvEnd: parseInt(e.detail.value, 10) })
  },

  onConfigModalCancel() {
    this.setData({ showConfigModal: false })
  },

  // 弹框内任意点按都收一次键盘（iOS 残留键盘会盖住 picker 滚轮）
  onConfigModalTap() {
    try { wx.hideKeyboard({}) } catch (e) { /* ignore */ }
  },

  // 确定：时间窗口编码为两位代号，生成指令内容并填入 cmdText
  // 中继无GPS/主周期，value 含: 周期,开机代号,接收时间代号 （如 10,0K,3t）
  onConfigModalConfirm() {
    // 滚轮选择的周期恒定在 5-60 之间，无需再校验
    const period = this.data.configPeriodRange[this.data.configPeriodIndex]

    const workCode = timeWindowCodec.encodeTimeWindow(this.data.configWorkStart, this.data.configWorkEnd)
    if (!workCode) {
      wx.showToast({ title: '开机时间需为当天整点且持续≥1小时', icon: 'none' })
      return
    }
    const recvCode = timeWindowCodec.encodeTimeWindow(this.data.configRecvStart, this.data.configRecvEnd)
    if (!recvCode) {
      wx.showToast({ title: '接收时间需为当天整点且持续≥1小时', icon: 'none' })
      return
    }

    const value = period + ',' + workCode + ',' + recvCode

    this.setData({
      cmdText: JSON.stringify({ cmd: 'cfg', value, time: Number(this.data.cmdTime) || 0 }),
      showConfigModal: false
    })
    this.addLog('info', '已生成配置指令: ' + value)
  },
  onQuickDebug() {
    const newVal = this.data.debugValue === 0 ? 1 : 0
    this.setData({
      cmdText: JSON.stringify({ cmd: 'dbg', value: newVal, time: Number(this.data.cmdTime) || 0 }),
      quickSelected: 4,
      debugValue: newVal
    })
  },

  onActionValueInput(e) {
    this.setData({ actionValue: e.detail.value })
  },

  onActionConfirm() {
    const raw = this.data.actionValue
    if (raw === '' || raw === undefined || raw === null) {
      wx.showToast({ title: '请输入 action 的 value', icon: 'none' })
      return
    }
    // 纯数字转 Number，否则保留字符串
    const value = /^-?\d+(\.\d+)?$/.test(String(raw).trim()) ? Number(raw) : raw
    this.setData({
      cmdText: JSON.stringify({ cmd: 'act', value, time: Number(this.data.cmdTime) || 0 }),
      showActionModal: false
    })
  },

  onActionCancel() {
    this.setData({ showActionModal: false })
  },

  noop() {},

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
      if (cmdObj && cmdObj.cmd === 'info' && cmdObj.value !== undefined &&
          !this.data.readinfoValues.includes(String(cmdObj.value))) {
        wx.showToast({ title: '获取信息编号为 0～12', icon: 'none' })
        return
      }
      if (cmdObj && cmdObj.cmd === 'batch') {
        wx.showToast({ title: '请在设备DTU指令页选择全部定位器', icon: 'none' })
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

    // 直接用选定设备的密钥发送
    if (!device.DeviceName || device.DeviceName === '-') {
      wx.showToast({ title: '请先补全中继的 DTU 配置', icon: 'none' })
      return
    }
    this._doSend(device, device.deviceId, cmdText)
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
    console.log('[中继DTU] 请求设备', targetDeviceId)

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
        if ((res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) || (data && data.errorMessage)) {
          that.addLog('error', '提交失败，请检查中继连接')
          wx.showToast({ title: '指令提交失败', icon: 'none' })
          return
        }
        const current = that.data.deviceList[that.data.deviceIndex]
        if (msgObj.cmd === 'info' && current && current.deviceId === targetDeviceId) {
          that.setData({ relayNote: Number(msgObj.value || 0) === 0
            ? '已提交全部查询。各项分时回传，约 25 秒后刷新查看，繁忙时更久。'
            : '查询已提交，请稍后刷新并核对回执时间。' })
        }
        that.addLog('success', '返回: ' + JSON.stringify(data))
        wx.showToast({ title: '指令已提交', icon: 'success' })
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('[中继DTU] 失败:', err)
        that.addLog('error', '发送失败: ' + (err.errMsg || '网络错误'))
        wx.showToast({ title: '发送失败', icon: 'error' })
      }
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
