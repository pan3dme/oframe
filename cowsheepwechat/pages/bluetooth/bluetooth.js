// bluetooth.js - 蓝牙连接页（纯UI层）
// 连接/收数等核心逻辑在 utils/ble-manager.js 全局单例中，离开本页连接保持、数据照常接收；
// 本页只负责展示与操作入口：收到的每条原始文本逐条显示在下方（最新在上）。
const bleManager = require('../../utils/ble-manager.js')
const dataCache = require('../../config/data-cache')
const timeWindowCodec = require('../../utils/time-window-codec.js')
const relayInfo = require('../../utils/relay-info.js')
const wifiProvision = require('../../utils/wifi-provision.js')

Page({
  data: {
    bluetoothConnected: false,
    bluetoothScanning: false,
    isSyncing: false,
    connectedDeviceName: '',
    devices: [],
    // 显示模式：'list'=逐条列表（默认，最新在上）；'terminal'=黑底白字终端窗口（最新在下）
    displayMode: 'list',
    // 列表模式：结构化记录（最新在前），默认显示全部
    recordList: [],
    filteredList: [],
    // 是否只显示 [LORA RX] 数据（含独立缓存的历史）；进入蓝牙页默认开启
    loraRxOnly: true,
    // 显示转换：开启时把对时/设置记录里的时间戳转成明文（与设备记录页一致）
    showConverted: true,
    // 原始文本行（终端模式用，最早在前、最新在后）+ 自动滚动定位
    terminalLines: [],
    terminalScrollTo: '',
    // 终端模式：是否显示行首时间
    termShowTime: true,
    // 发送指令弹窗
    showCmdModal: false,
    cmdMode: '',
    cmdText: '',
    cmdQuickSelected: 0,  // 当前选中的快捷按钮（value值），0=未选中
    // WiFi 配网弹窗
    showWifiModal: false,
    wifiSsid: '',
    wifiPass: '',
    wifiSending: false,
    loraHzValue: 433,     // LoRa 频段：433↔915 切换
    // 中继名选择弹层（雷达扫描逐步点亮 [ALLINFO] + rlist 收尾合并）
    relaySheetShow: false,
    pullMode: 'all',
    relayNames: [],
    radarScanning: false,
    radarCountdown: 10,
    radarRounds: 0,
    readInfoSheetShow: false,
    readinfoIndex: 0,
    readinfoOptions: relayInfo.options,
    readinfoValues: relayInfo.options.map(o => o.value),
  },

  _scanTimer: null,       // 扫描超时定时器
  _relaySeqSeen: 0,       // 已处理的中继名列表序号（避免同一批列表重复弹框）
  _radarSeqSeen: 0,       // 已同步的雷达累积发现表序号
  _radarTimer: null,      // 雷达 10s 扫描窗口计时
  _radarTickTimer: null,  // 雷达倒计时 1s 定时器
  _wifiSeqSeen: 0,        // 已处理的 WiFi 回报序号（避免同一条反馈重复弹框）

  _deviceRenameMap: {},   // deviceId -> 云端别名（用于记录列表显示 设备(别名)）

  // ========== 页面生命周期 ==========
  onLoad() {
    try {
      const mode = wx.getStorageSync('relay_pull_filter')
      this.setData({ pullMode: ['125','2'].includes(mode) ? mode : 'all' })
    } catch (err) { console.warn('读取中继回传偏好失败', err) }
    // 初始化全局蓝牙管理（幂等，只注册一次数据接收回调）
    bleManager.init()
    // 进入页面把已处理序号对齐到当前全局序号：上次已关闭的中继列表不再重复弹框。
    // （页面实例重建后 _relaySeqSeen 会归零，若不对齐，历史 relaylist 会再次触发弹框）
    this._relaySeqSeen = bleManager.getState().relayListSeq || 0
    this._radarSeqSeen = bleManager.getState().discoveredRelaysSeq || 0
    // 读取"显示转换"设置，供列表解析时对时/设置记录时间转明文
    this._readShowConverted()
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

  openRelayManagement() {
    this._fromManagement = true
    wx.navigateTo({ url: '/pages/relay-dtu-cmd/relay-dtu-cmd' })
  },
  onShow() {
    if (this._fromManagement) {
      this._fromManagement = false
      this._relaySeqSeen = bleManager.getState().relayListSeq || 0
      this._radarSeqSeen = bleManager.getState().discoveredRelaysSeq || 0
    }
    // 订阅全局状态：每次状态变化（收到数据、连接变化）自动刷新
    if (!this._onBleUpdateBound) {
      this._onBleUpdateBound = this._onBleUpdate.bind(this)
    }
    bleManager.subscribe(this._onBleUpdateBound)
    // 每次进入页面默认回到列表模式 + 默认选中 [LORA RX] 筛选
    if (this.data.displayMode !== 'list') this.setData({ displayMode: 'list' })
    if (!this.data.loraRxOnly) this.setData({ loraRxOnly: true })
    // 读取"显示转换"设置（从设置页返回时同步最新开关），再重建列表应用转换
    this._readShowConverted()
    this._syncFromManager()
  },

  // 读取设置页的"显示转换"开关（与设备记录页同款逻辑：默认开启，仅明确关闭时关闭）
  _readShowConverted() {
    let showConverted = true
    try {
      const conv = wx.getStorageSync('setting_show_converted')
      if (conv !== '' && conv !== undefined && conv !== null) {
        showConverted = conv === true || conv === 'true' || conv === 1 || conv === '1'
      }
    } catch (e) { /* ignore */ }
    this.data.showConverted = showConverted
  },

  onHide() {
    if (this._onBleUpdateBound) bleManager.unsubscribe(this._onBleUpdateBound)
  },

  onUnload() {
    // 注意：不再断开蓝牙，连接与数据接收由全局 manager 保持
    if (this._onBleUpdateBound) bleManager.unsubscribe(this._onBleUpdateBound)
    if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null }
    this._clearRadarTimers()
    wx.stopBluetoothDevicesDiscovery({ complete: () => {} })
    if (this._onDeviceFound) {
      try { wx.offBluetoothDeviceFound(this._onDeviceFound) } catch (e) { /* ignore */ }
    }
  },

  // 全局状态变更回调（订阅触发）
  _onBleUpdate() {
    this._syncFromManager()
  },

  // 将全局状态同步到页面 data
  _syncFromManager() {
    const s = bleManager.getState()
    // 雷达逐条点亮：[ALLINFO] 每来一个中继就追加到累积列表，rlist 收尾也合并进同一表
    if (s.discoveredRelaysSeq > this._radarSeqSeen) {
      this._radarSeqSeen = s.discoveredRelaysSeq
      if (this.data.relaySheetShow) {
        this.setData({ relayNames: this._decorateRelayList(s.discoveredRelays) })
      }
    }
    // getallinfo 窗口结束回传 rlist：结束雷达扫描态；若弹层未开则补开让用户选 ONEBYONE 目标
    if (s.relayListSeq > this._relaySeqSeen) {
      this._relaySeqSeen = s.relayListSeq
      this._clearRadarTimers()
      if (this.data.radarScanning) this.setData({ radarScanning: false, radarCountdown: 0 })
      if (s.relayList && s.relayList.length >= 1 && !this.data.relaySheetShow) {
        this.setData({ relaySheetShow: true, relayNames: this._decorateRelayList(s.discoveredRelays) })
      }
    }
    // ESP32 WiFi 配网回报：连接中弹 toast，成功/失败/断开弹反馈框
    // 关闭「WiFi 断连提醒」时不弹窗（设备端也会停止推送自动状态变化）
    if (s.wifiStatusSeq > this._wifiSeqSeen) {
      this._wifiSeqSeen = s.wifiStatusSeq
      const fb = bleManager.getWifiAlert() ? wifiProvision.feedbackOf(s.wifiStatus) : null
      if (fb) {
        if (fb.ok === null) {
          wx.showToast({ title: fb.title, icon: 'none', duration: 1500 })
        } else {
          wx.showModal({
            title: fb.title,
            content: fb.content,
            showCancel: false,
            confirmText: '知道了',
            confirmColor: fb.ok ? '#07c160' : '#e53935'
          })
        }
      }
    }
    // 当前蓝牙连接设备名（供 [LORA RX] 行显示，避免用管道里的原始发包设备）
    this._connDeviceName = s.connectedDeviceName || ''
    // 数据源：默认用全部接收消息 receivedList；
    // 开启「[LORA RX]」时改用独立缓存 loraRxList（含历史，断开不清空）
    const srcList = this.data.loraRxOnly ? (s.loraRxList || []) : (s.receivedList || [])
    const rows = srcList.map((item, i) => {
      const text = (item && item.text !== undefined)
        ? (typeof item.text === 'string' ? item.text : JSON.stringify(item.text))
        : (typeof item === 'string' ? item : JSON.stringify(item))
      const ts = (item && item.ts) ? item.ts : Date.now()
      // key 必须稳定（不能含下标，否则新数据插入后所有 key 变化导致整表重建）
      return { _key: ts + '_' + text, ts, text }
    })

    // 列表模式：结构化解析每条（最新在前），默认显示全部
    const recordList = rows.map((row, i) => this._parseRecord(row, i))

    // 标记本次新到达的项（与上次渲染的 key 对比），用于入场动画；
    // 首次加载 / 切换数据源时不播放动画，避免整屏一起动。
    const prevKeys = this._seenKeys
    const firstLoad = !prevKeys
    const nextKeys = new Set()
    recordList.forEach(r => {
      nextKeys.add(r._key)
      r.isNew = !firstLoad && !prevKeys.has(r._key)
    })
    this._seenKeys = nextKeys

    const filteredList = recordList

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
    let lorainfo = ''
    let upDateDevice = ''
    let tm = 0
    let rssi = ''
    let snr = ''
    // 新版固件字段：dev=设备名、t=时间（可能包在 JSON 里，也可能带 [LORA RX] 前缀）。
    // 统一先从整段文本里尝试提取 JSON，拿到 dev/t，作为设备名/时间的优先来源。
    let bleDev = ''
    let bleT = 0
    const braceAtGlobal = text.indexOf('{')
    if (braceAtGlobal !== -1) {
      try {
        const gobj = JSON.parse(text.substring(braceAtGlobal))
        const gp = (gobj && gobj.params) ? gobj.params : gobj
        if (gp) {
          if (gp.dev !== undefined && gp.dev !== null) bleDev = String(gp.dev)
          const tv = gp.t !== undefined ? gp.t : gp.tm
          if (tv !== undefined && tv !== null && tv !== '') {
            const tn = Number(tv)
            if (!isNaN(tn) && tn > 0) bleT = tn
          }
        }
      } catch (e) { /* 非JSON文本，忽略 */ }
    }

    // 主格式：[LORA RX] 或 [RELAY] 2|v3-5|1797033601|0|1 dev=v3-110 t=... rssi=-78 snr=8
    // 两者待遇完全一致：同一解析、同一显示、同一声音与缓存。
    const rxPrefix = bleManager.loraBizPrefix(text)
    const rxAt = rxPrefix ? text.indexOf(rxPrefix) : -1
    if (rxAt !== -1) {
      let body = text.substring(rxAt + rxPrefix.length).trim()
      // 新版固件在管道串尾部追加 key=value：dev=设备名 t=时间 rssi= snr=
      // 逐个提取，并从管道串剥离，避免混入 lorainfo 显示。
      const md = body.match(/\bdev=([^\s]+)/i)
      if (md) bleDev = md[1]
      const mt = body.match(/\bt=(-?\d+(?:\.\d+)?)/i)
      if (mt && !bleT) {
        const tn = Number(mt[1])
        if (!isNaN(tn) && tn > 0) bleT = tn
      }
      const mr = body.match(/\brssi=(-?\d+)/i)
      if (mr) rssi = mr[1]
      const ms = body.match(/\bsnr=(-?\d+)/i)
      if (ms) snr = ms[1]
      // 剥离尾部所有 "key=value" 片段（dev/t/rssi/snr 及其任意组合），只留纯管道串
      body = body.replace(/\s+\w+=[^\s]+/g, '').trim()
      lorainfo = body
    } else {
      // 兼容旧格式：[DTU Q TX] {...} JSON 或纯 JSON
      // 提取 { ... } JSON 片段（兼容日志前缀）
      const braceAt = text.indexOf('{')
      try {
        const obj = JSON.parse(braceAt !== -1 ? text.substring(braceAt) : text)
        if (obj && obj.params) params = obj.params
      } catch (e) { /* 非JSON */ }
      lorainfo = params ? (params.lorainfo || params.info || '') : text
      upDateDevice = params ? (params.dev || params.upDateDevice || '') : ''
      tm = params ? ((params.t !== undefined ? params.t : params.tm) || 0) : 0
      rssi = params && params.rssi !== undefined ? String(params.rssi) : ''
      snr = params && params.snr !== undefined ? String(params.snr) : ''
    }

    if (typeof lorainfo !== 'string') lorainfo = String(lorainfo)
    const seg = lorainfo.split('|')
    const typeId = seg[0] || ''
    const deviceId = seg[1] || upDateDevice || ''

    // 只有「1-2 位数字」才是合法的管道类型 id（如 1/2/3/5/6/8）。
    // 非管道消息（[BOOT]/[DTU Q TX] JSON/纯文本等）的 seg[0] 是整行文本，
    // 不能当标签，否则超长文本会撑爆标签、把右侧数据挤没。
    const isPipeType = /^\d{1,2}$/.test(typeId)

    // 类型映射：与「云端记录」「设备记录」完全一致
    //   1=定位(蓝) 2=对时(橙) 3=转发(绿，onebyone 缓存帧转发) 5=跟踪(紫) 6=设置(灰蓝) 其它(含8)=原样显示数字(灰)
    let typeLabel = '其它'
    let typeCls = 'rt-other'
    if (isPipeType) {
      typeLabel = typeId   // 未分类的合法类型（如 8）原样显示数字
      if (typeId === '1') {
        typeLabel = '定位'
        typeCls = 'rt-gps'
      } else if (typeId === '2') {
        typeLabel = '对时'
        typeCls = 'rt-time'
      } else if (typeId === '3') {
        typeLabel = '转发'
        typeCls = 'rt-batt'
      } else if (typeId === '5') {
        typeLabel = '跟踪'
        typeCls = 'rt-track'
      } else if (typeId === '6') {
        typeLabel = '设置'
        typeCls = 'rt-set'
      }
    }

    // 时间：优先用新字段 t（bleT），其次旧 params.tm（Unix秒），否则用接收时刻
    const effTm = bleT || tm
    let timeText = ''
    if (effTm && Number(effTm) > 0) {
      timeText = this._fmtUnixDate(Number(effTm))
    } else {
      timeText = this._fmtTime(ts, true)
    }

    // 设备显示名：优先新字段 dev（bleDev），其次上传设备 upDateDevice（旧 JSON 帧）；
    // [LORA RX] 原始行没有这些字段，回退为当前蓝牙连接的设备（如 V0-100），
    // 再回退 lorainfo 第2段。括号内为云端设备表的 rename 别名。
    const connDevice = this._connDeviceName || this.data.connectedDeviceName || ''
    const showDevice = bleDev || upDateDevice || connDevice || deviceId || '-'
    const alias = (this._deviceRenameMap && this._deviceRenameMap[showDevice]) || ''

    return {
      _key: row._key,
      typeLabel,
      typeCls,
      typeId,
      timeText,
      device: showDevice,
      alias,
      deviceColor: this._deviceColor(showDevice),
      // 管道消息显示 lorainfo；非管道消息（日志/JSON/纯文本）显示完整原文
      // 开启"显示转换"时，对时/设置记录里的时间戳转明文（与设备记录页一致）
      loraValue: isPipeType ? this._buildDisplayLoraValue((lorainfo || text), typeId) : text,
      // LORA 数值颜色：与云端记录 / 设备记录一致，统一蓝色
      valueColor: '#1565c0',
      rssi,
      snr,
      // 背景与云端记录一致：按上传设备名生成固定淡色（同设备同色）
      bgColor: this._devicePastel(showDevice)
    }
  },

  // 中继列表附上云端别名与雷达光点坐标（与记录列表 设备(别名) 一致；无别名/同名/- 不显示）
  _decorateRelayList(list) {
    const map = this._deviceRenameMap || {}
    return (list || []).map(r => {
      const al = map[r.name] || ''
      const pos = this._radarBlipPos(r.name, r.rssi)
      return {
        name: r.name,
        rssi: r.rssi,
        snr: r.snr,
        alias: (al && al !== '-' && al !== r.name) ? al : '',
        left: pos.left,
        top: pos.top
      }
    })
  },

  // 由中继名哈希定角度、RSSI 定半径，给雷达盘上的光点一个稳定位置（强信号更靠近中心）
  _radarBlipPos(name, rssi) {
    const nm = String(name || '')
    let h = 0
    for (let i = 0; i < nm.length; i++) h = (h * 31 + nm.charCodeAt(i)) % 360
    const angle = h * Math.PI / 180
    let r = 22
    if (typeof rssi === 'number' && !isNaN(rssi)) {
      const k = Math.max(0, Math.min(1, (-rssi - 50) / 70))
      r = 16 + k * 30
    } else {
      r = 16 + (h % 26)
    }
    return {
      left: (50 + r * Math.cos(angle)).toFixed(1) + '%',
      top: (50 + r * Math.sin(angle)).toFixed(1) + '%'
    }
  },

  // BLE 广播名去掉频段/平台后缀，得到云端 deviceId（如 v3-114（433）→ v3-114）
  _bleNameToDeviceId(name) {
    return String(name || '').replace(/\s*[（(]\s*(?:PI)?(?:433|915)\s*[）)]\s*$/i, '').trim()
  },

  // BLE 广播名对应的云端设备别名（没有别名返回空）
  _deviceAliasOfBleName(name) {
    const base = this._bleNameToDeviceId(name)
    const al = (this._deviceRenameMap && this._deviceRenameMap[base]) || ''
    return (al && al !== '-' && al !== base) ? al : ''
  },

  // 别名表加载/变化后，刷新扫描列表中的别名
  _refreshScanDeviceAliases() {
    if (!this.data.devices || !this.data.devices.length) return
    const devices = this.data.devices.map(d => Object.assign({}, d, {
      alias: this._deviceAliasOfBleName(d.name)
    }))
    this.setData({ devices })
  },

  // 加载云端设备别名表（deviceId -> rename），用于记录列表/扫描列表显示 设备(别名)
  _loadRenameMap() {
    dataCache.getDeviceList((cacheData) => {
      const list = (cacheData && cacheData.recordList) ? cacheData.recordList : []
      const map = {}
      list.forEach(v => { if (v.deviceId) map[v.deviceId] = v.rename || '' })
      if (JSON.stringify(map) !== JSON.stringify(this._deviceRenameMap)) {
        this._deviceRenameMap = map
        // 别名变化后刷新扫描列表的别名
        if (this.data.devices && this.data.devices.length) this._refreshScanDeviceAliases()
        // 别名变化后刷新中继选择弹层的别名
        if (this.data.relayNames && this.data.relayNames.length) {
          this.setData({ relayNames: this._decorateRelayList(this.data.relayNames) })
        }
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

  // 设备发来的 Unix 时间戳 → YYYY-MM-DD HH:mm:ss（UTC）。
  // 固件把"北京时间墙面时间"直接编码成 Unix 秒（伪 UTC），必须用 UTC 方法还原，
  // 用本地时区(+8)会多出 8 小时。与 _formatTsToDateTime / 设备详情 / 首页保持一致。
  // 兼容秒级(10位)/毫秒级(13位)。
  _fmtUnixDate(sec) {
    const n = Number(sec)
    if (!isFinite(n) || n <= 0) return ''
    const ms = String(Math.abs(n)).length >= 12 ? n : n * 1000
    const d = new Date(ms)
    if (isNaN(d.getTime())) return ''
    const p = (v) => String(v).padStart(2, '0')
    return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
      ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
  },

  // ===== 显示转换：与设备记录页同款，把管道串里的时间/配置代号转成明文 =====
  _buildDisplayLoraValue(loraValue, typeId) {
    if (!this.data.showConverted || !loraValue || loraValue === '-') return loraValue
    if (typeId === '2') {
      // 对时记录：第3段是秒级时间戳 → YYYY-MM-DD HH:mm:ss
      const parts = String(loraValue).split('|')
      if (parts.length < 3 || !parts[2]) return loraValue
      const fmt = this._formatTsToDateTime(parts[2])
      if (!fmt) return loraValue
      parts[2] = fmt
      return parts.join('|')
    }
    if (typeId === '6') {
      // 设置记录：第3段 "周期,开机代号,GPS代号[,主周期]" → 明文时间窗口
      const parts = String(loraValue).split('|')
      if (parts.length < 3 || !parts[2]) return loraValue
      const segs = parts[2].split(',')
      if (segs.length < 3) return loraValue
      const workTime = timeWindowCodec.formatTimeRange(segs[1])
      const gpsTime = timeWindowCodec.formatTimeRange(segs[2])
      const workDisplay = workTime === '-' ? segs[1] : workTime
      const gpsDisplay = gpsTime === '-' ? segs[2] : gpsTime
      let mainPeriodPart = ''
      if (segs.length >= 4 && /^\d{1,2}$/.test(segs[3])) mainPeriodPart = ',' + segs[3]
      parts[2] = segs[0] + ',' + workDisplay + ' ' + gpsDisplay + mainPeriodPart
      return parts.join('|')
    }
    return loraValue
  },

  // 秒级时间戳（兼容13位毫秒/带小数秒）→ "YYYY-MM-DD HH:mm:ss"（UTC）；无法转换返回空串
  _formatTsToDateTime(raw) {
    if (raw === undefined || raw === null || raw === '') return ''
    const s = String(raw).trim()
    let ms = NaN
    if (/^\d{10}$/.test(s)) ms = parseInt(s, 10) * 1000
    else if (/^\d{13}$/.test(s)) ms = parseInt(s, 10)
    else if (/^\d{10}\.\d+$/.test(s)) ms = Math.round(parseFloat(s) * 1000)
    if (isNaN(ms)) return ''
    const d = new Date(ms)
    if (isNaN(d.getTime())) return ''
    const pad = (n) => String(n).padStart(2, '0')
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) +
      ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds())
  },

  // 切换显示模式：逐条列表 <-> 终端窗口（单按钮，点一下取反）
  onToggleDisplayMode() {
    const mode = this.data.displayMode === 'list' ? 'terminal' : 'list'
    this.setData({ displayMode: mode })
  },

  // 点击接收数据条数：确认后清空所有蓝牙缓存（接收列表 + [LORA RX] 缓存 + 上传队列）
  onClearCache() {
    wx.showModal({
      title: '清理蓝牙缓存',
      content: '确定清理所有蓝牙缓存吗？接收数据、[LORA RX] 历史记录都会被清空，且无法恢复。',
      confirmText: '清理',
      confirmColor: '#e64340',
      success: (res) => {
        if (!res.confirm) return
        bleManager.clearAllCache()
        this._seenKeys = null   // 重置入场动画标记，避免清空后残留旧 key
        this._syncFromManager()
        wx.showToast({ title: '蓝牙缓存已清理', icon: 'success' })
      }
    })
  },

  // 终端模式：切换是否显示行首时间
  onToggleTermTime() {
    this.setData({ termShowTime: !this.data.termShowTime })
  },

  // 切换「只显示 [LORA RX]」：数据源在 receivedList / loraRxList 间切换
  onToggleLoraRx() {
    const next = !this.data.loraRxOnly
    // 切换数据源：重置已见 key，避免整屏一起播放入场动画
    this._seenKeys = null
    this.setData({ loraRxOnly: next }, () => {
      this._syncFromManager()
    })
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
        // 只显示目标设备：名称以 V/v 开头（如 V0-100），或含「牛羊GPS」
        if (deviceName && (/^[Vv]/.test(deviceName) || deviceName.includes('牛羊GPS'))) {
          const devices = that.data.devices
          if (!devices.some(d => d.deviceId === device.deviceId)) {
            devices.push({
              deviceId: device.deviceId,
              name: deviceName,
              RSSI: device.RSSI,
              alias: that._deviceAliasOfBleName(deviceName)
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

  // 打开指令弹窗（目标设备固定为当前蓝牙连接设备，无需选择）
  _openCmdModalWithPreset(presetText, mode) {
    this.setData({
      showCmdModal: true,
      cmdText: presetText || '',
      cmdMode: mode || 'custom'
    })
  },

  // 同步时间 — 只选设备，确定时以即时时间为准
  onPresetSyncTime() {
    this._openCmdModalWithPreset('', 'sync')
  },

  // 改变频率预填
  onPresetSetFreq() {
    this._openCmdModalWithPreset(JSON.stringify({ cmd: 'sfreq', value: 5 }), 'custom')
  },

  // 重启设备预填
  onPresetReboot() {
    this._openCmdModalWithPreset(JSON.stringify({ cmd: 'boot' }), 'custom')
  },

  closeCmdModal() {
    this.setData({ showCmdModal: false })
  },

  // 按编号查询中继，0 为全部。
  noop() {},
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
      cmdText: JSON.stringify({ cmd: 'info', value: this.data.readinfoValues[idx], time: 0 }),
      cmdQuickSelected: 21
    })
  },
  // 快捷填充：发射功率（与设备DTU指令页一致，默认 20）
  onQuickTxPower() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'pwr', value: 20, time: 0 }), cmdQuickSelected: 16 })
  },
  // 快捷填充：明文广播 find（本机中继发 find 并开 7s 窗口收集 name|，回传 rlist）
  onQuickGetAllInfo() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'raw', value: 'find', time: 0 }), cmdQuickSelected: 32 })
  },
  // 快捷填充：重启中继
  onQuickRelayReboot() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'reset', value: 1, time: 0 }), cmdQuickSelected: 18 })
  },
  // 快捷填充：修改设备名（value 格式 "目标设备名=新设备名"，如 v0-0=v0-0，用户改成实际名字后发送）
  onQuickRelayName() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'ren', value: 'v0-0=v0-0', time: 0 }), cmdQuickSelected: 25 })
  },
  // 快捷填充：LoRa 频段 433↔915 切换（点击发当前值，再翻转；按钮显示下一次将发送的值）
  onQuickLoraHz() {
    const val = this.data.loraHzValue
    this.setData({
      cmdText: JSON.stringify({ cmd: 'freq', value: val, time: 0 }),
      cmdQuickSelected: 28,
      loraHzValue: val === 433 ? 915 : 433
    })
  },
  // 快捷填充：农场中心 — 从登录信息读取 mapcenter，生成 {"cmd":"cent","value":"lat,lng"}
  onQuickFarmCenter() {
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
      if (!center && serverData.data.mapcenter) center = String(serverData.data.mapcenter)
    }
    if (!center || center === '-') {
      wx.showToast({ title: '未获取到农场坐标', icon: 'none' })
      return
    }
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
    const value = lat.toFixed(5) + ',' + lng.toFixed(5)
    this.setData({
      cmdText: JSON.stringify({ cmd: 'cent', value, time: 0 }),
      cmdQuickSelected: 20
    })
  },

  onCmdInput(e) {
    this.setData({ cmdText: e.detail.value, cmdQuickSelected: 0 })
  },

  onCmdSend() {
    // 目标设备固定为当前蓝牙连接设备
    const deviceId = this.data.connectedDeviceName
    let cmdText = this.data.cmdText.trim()

    if (!deviceId) {
      wx.showToast({ title: '未连接蓝牙设备', icon: 'none' })
      return
    }

    // 同步时间模式：以点击确定时的即时时间为准
    if (this.data.cmdMode === 'sync') {
      cmdText = JSON.stringify({ cmd: 'sync', time: getApp().formatTime() })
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
    // 明文广播 find：立即打开雷达弹层，逐条点亮 [ALLINFO] 发现的中继
    let isRawFind = false
    let isInfo = false
    try {
      const obj = JSON.parse(sendText)
      isRawFind = obj.cmd === 'raw' && obj.value === 'find'
      isInfo = obj.cmd === 'info'
    } catch (e) { /* 原始文本 */ }
    bleManager.send(sendText, () => {
      if (isRawFind) {
        console.log('雷达扫描指令已发送:', sendText)
        this.setData({ showCmdModal: false })
        this._startRadarScan(false)
        return
      }
      wx.showToast({ title: '指令已发送 → ' + deviceId, icon: 'success' })
      console.log('BLE指令已发送:', sendText)
      // 本机的命令回复不属于 LoRa 收包，切回全部消息以免被默认筛选隐藏。
      if (isInfo) {
        this._seenKeys = null
        this.setData({ showCmdModal: false, loraRxOnly: false, displayMode: 'list' }, () => this._syncFromManager())
      } else this.setData({ showCmdModal: false })
    }, (err) => {
      console.error('BLE指令发送失败:', err)
      wx.showToast({ title: '发送失败', icon: 'error' })
    })
  },

  // ===== WiFi 配网（仅 ESP32 中继）=====
  onOpenWifiModal() {
    const s = bleManager.getState()
    if (!s.connected || !s.connectedDeviceName) {
      wx.showToast({ title: '请先连接 ESP32 中继', icon: 'none' })
      return
    }
    // 只弹本次配网之后的新回报，避免历史反馈重复弹出
    this._wifiSeqSeen = s.wifiStatusSeq || 0
    this.setData({ showWifiModal: true, wifiSsid: '', wifiPass: '', wifiSending: false })
    wifiProvision.getCurrentWifiSsid((ssid) => {
      if (this.data.showWifiModal && ssid) this.setData({ wifiSsid: ssid })
    })
  },
  onCloseWifiModal() {
    this.setData({ showWifiModal: false, wifiSending: false })
  },
  onWifiSsidInput(e) {
    this.setData({ wifiSsid: e.detail.value })
  },
  onWifiPassInput(e) {
    this.setData({ wifiPass: e.detail.value })
  },
  onWifiSubmit() {
    const ssid = (this.data.wifiSsid || '').trim()
    const pass = this.data.wifiPass || ''
    if (!ssid) {
      wx.showToast({ title: '请填写 WiFi 名称', icon: 'none' })
      return
    }
    if (pass.length > 0 && pass.length < 8) {
      wx.showToast({ title: 'WiFi 密码至少 8 位', icon: 'none' })
      return
    }
    const s = bleManager.getState()
    const deviceId = s.connectedDeviceName
    if (!s.connected || !s.writeDeviceInfo || !deviceId) {
      wx.showToast({ title: '蓝牙连接已变化，请重新连接', icon: 'none' })
      this.onCloseWifiModal()
      return
    }
    this.setData({ wifiSending: true })
    bleManager.sendWifiConfig(ssid, pass, () => {
      this.setData({ showWifiModal: false, wifiSending: false })
      wx.showToast({ title: '已下发配网，并缓存为当前中继专属配置', icon: 'none', duration: 2000 })
    }, () => {
      this.setData({ wifiSending: false })
      wx.showToast({ title: '发送失败', icon: 'error' })
    })
  },

  // ===== 中继名选择弹层（getallinfo → 选一个 → ONEBYONE 转发）=====
  onPullMode(e) {
    const mode = e.currentTarget.dataset.mode
    if (!['all','125','2'].includes(mode)) return
    this.setData({ pullMode: mode })
    try {
      wx.setStorageSync('relay_pull_filter', mode)
    } catch (err) { console.warn('保存中继回传偏好失败', err) }
  },
  onCloseRelaySheet() {
    this._clearRadarTimers()
    this.setData({ relaySheetShow: false, radarScanning: false, radarCountdown: 0 })
  },

  // ===== 雷达扫描（明文广播 find 的交互） =====
  _clearRadarTimers() {
    if (this._radarTimer) { clearTimeout(this._radarTimer); this._radarTimer = null }
    if (this._radarTickTimer) { clearInterval(this._radarTickTimer); this._radarTickTimer = null }
  },

  // 打开雷达弹层并启动 10s 扫描态；isRescan=true 时保留已发现的中继，累积补扫
  _startRadarScan(isRescan) {
    if (!isRescan) bleManager.resetDiscoveredRelays()
    const s = bleManager.getState()
    this._radarSeqSeen = s.discoveredRelaysSeq || 0
    this._relaySeqSeen = s.relayListSeq || 0
    this._clearRadarTimers()
    this.setData({
      relaySheetShow: true,
      radarScanning: true,
      radarCountdown: 10,
      radarRounds: (this.data.radarRounds || 0) + 1,
      relayNames: this._decorateRelayList(s.discoveredRelays)
    })
    this._radarTickTimer = setInterval(() => {
      const left = Math.max(0, (this.data.radarCountdown || 0) - 1)
      this.setData({ radarCountdown: left })
      if (left <= 0) { clearInterval(this._radarTickTimer); this._radarTickTimer = null }
    }, 1000)
    this._radarTimer = setTimeout(() => {
      this._radarTimer = null
      this._clearRadarTimers()
      this.setData({ radarScanning: false, radarCountdown: 0 })
    }, 10000)
  },

  // 再扫一次：重新发 raw find 补扫漏掉的中继，结果累积合并不清空
  onRadarRescan() {
    if (this.data.radarScanning) return
    const deviceId = this.data.connectedDeviceName
    if (!deviceId || !bleManager.getState().writeDeviceInfo) {
      wx.showToast({ title: '未连接蓝牙设备', icon: 'none' })
      return
    }
    const sendText = JSON.stringify({ cmd: 'raw', value: 'find', deviceId, time: 0 })
    bleManager.send(sendText, () => {
      console.log('雷达补扫指令已发送:', sendText)
      this._startRadarScan(true)
    }, (err) => {
      console.error('雷达补扫失败:', err)
      wx.showToast({ title: '发送失败', icon: 'error' })
    })
  },

  // 选中中继名后由目标中继过滤本批缓存，保留原类型 3 分片协议。
  onSelectRelay(e) {
    const name = e.currentTarget.dataset.name
    if (!name) return
    const deviceId = this.data.connectedDeviceName
    if (!deviceId || !bleManager.getState().writeDeviceInfo) {
      wx.showToast({ title: '未连接蓝牙设备', icon: 'none' })
      return
    }
    const mode = this.data.pullMode
    if (!['all','125','2'].includes(mode)) return
    const suffix = mode === 'all' ? '|pull' : '|pull|' + mode
    if (name.length + suffix.length > 31) {
      wx.showToast({ title: '中继名过长，无法点名', icon: 'none' })
      return
    }
    const request = { cmd: 'raw', value: name + suffix, deviceId, time: 0 }
    const sendText = JSON.stringify(request)
    bleManager.send(sendText, () => {
      const label = mode === '2' ? '每台两条' : mode === '125' ? '重要数据' : '全部数据'
      wx.showToast({ title: '已请求' + label + ' · ' + name, icon: 'none' })
      console.log('ONEBYONE 指令已发送:', sendText)
      this._clearRadarTimers()
      this.setData({ relaySheetShow: false, radarScanning: false, radarCountdown: 0 })
    }, (err) => {
      console.error('ONEBYONE 指令发送失败:', err)
      wx.showToast({ title: '发送失败', icon: 'error' })
    })
  }
})
