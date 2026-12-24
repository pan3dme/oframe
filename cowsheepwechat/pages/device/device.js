// device.js - 设备管理
const dataCache = require('../../config/data-cache.js')
const bleManager = require('../../utils/ble-manager.js')

Page({
  data: {
    // 新增设备弹窗
    showAddModal: false,
    addDeviceId: '',

    // 设备列表
    deviceList: [],
    // 分类筛选：设备(device，无ProductKey) / 中继(relay，有ProductKey) / 离线(offline，久未上报)
    activeCategory: 'device',
    // "设备"分类下的显示模式：false=全部设备，true=仅在线设备（再次点击"设备"切换）
    deviceOnlineOnly: false,
    categoryCount: { all: 0, device: 0, relay: 0, offline: 0 },
    // "中继"分类TAB 是否显示（用户 level<=2 才显示）
    showRelayTab: false,
    // "新增设备"按钮是否显示（用户 level<=1 才显示）
    showAddBtn: false,
    isAdmin: false,
    showAllDevices: false,
    refresherTriggered: false,
    // 设备配置休眠状态映射 deviceId -> { isDormant, powerOnTime }
    deviceConfigMap: {},
    // 地图中心当前选中的设备 deviceId（来自 dataCache.getMapSelectedDevice()）
    // 用于在列表中高亮对应行，便于用户回到设备列表后知道"刚才在地图上选的是哪台"
    selectedDeviceId: '',
    // 滚动定位：scroll-into-view 的目标元素 id，加载/筛选完成后跳到选中行
    scrollIntoViewId: ''
  },

  // 是否为中继设备：有有效 ProductKey
  _isRelay(item) {
    return !!(item && item.ProductKey && item.ProductKey !== '-')
  },

  _readSettings() {
    let isAdmin = false
    let showAllDevices = false
    try {
      const adminVal = wx.getStorageSync('setting_is_admin')
      isAdmin = !!(getApp().globalData.isAdmin || adminVal)
    } catch (e) { /* ignore */ }
    try {
      const raw = wx.getStorageSync('setting_show_all_devices')
      showAllDevices = raw === true || raw === 'true' || raw === 1 || raw === '1'
    } catch (e) { /* ignore */ }
    // "中继"TAB：仅用户 level<=2（有权限）时显示
    let userLevel = 99
    try {
      const app = getApp()
      if (app && typeof app.getUserLevel === 'function') userLevel = app.getUserLevel()
    } catch (e) { /* ignore */ }
    const showRelayTab = userLevel <= 2
    // "新增设备"按钮：仅用户 level<=1 显示
    const showAddBtn = userLevel <= 1
    this.setData({ isAdmin, showAllDevices, showRelayTab, showAddBtn })
  },

  onLoad() {
    this._readSettings()
    // 确保蓝牙管理器已初始化：注册全局接收回调并从本地恢复 [LORA RX] 缓存，
    // 使设备列表页不经过蓝牙页也能拿到最新接收时间来判断状态
    try { bleManager.init() } catch (e) { console.error('蓝牙管理器初始化失败:', e) }
    this.fetchDeviceList()
  },

  onShow() {
    this._syncTabBar()
    this._readSettings()
    // 同步"地图中心选中"→ 列表高亮：从地图页切回时自动读取并刷新当前行
    const mapSelected = dataCache.getMapSelectedDevice()
    if (mapSelected !== this.data.selectedDeviceId) {
      this.setData({ selectedDeviceId: mapSelected })
    }
    // 页面重新可见：若有列表则用缓存重新合并一次（把离开期间蓝牙缓存新增的记录时间
    // 也计入"最后上报时间"），并按当前时间刷新倒计时、恢复每秒跳动
    if (this.data.deviceList && this.data.deviceList.length) {
      if (this._lastDeviceData) {
        this._applyMergedData(this._lastSyncData, false)
      } else {
        this._startCountdownTimer()
      }
    }
  },

  // 同步自定义 tabBar 的选中态（设备为第 2 个 tab，下标 1）
  _syncTabBar() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 1 })
    }
  },

  // 设置底部"设备"TAB 的转圈加载态
  _setDeviceTabSpinning(spinning) {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ deviceRefreshing: !!spinning })
    }
  },

  onHide() {
    this._stopCountdownTimer()
    // 页面隐藏时收回转圈态，避免下次进入残留
    this._setDeviceTabSpinning(false)
  },

  onUnload() {
    this._stopCountdownTimer()
  },

  // 点击底部"设备"TAB（已在设备页）：无感刷新设备列表
  // 只更新 SYNC(getDevicesyncAll) 实时上报数据，
  // 复用已缓存的设备列表(deviceList)与设备配置(deviceConfigMap)重新合并——不请求 deviceList / config
  // 不弹提示、不显示全局加载，仅在"设备"TAB 上显示转圈，刷新完成后恢复
  onDeviceTabRefresh() {
    this._setDeviceTabSpinning(true)
    this._refreshSyncOnly(() => {
      this._setDeviceTabSpinning(false)
    })
  },

  // ========== 获取设备列表（下拉刷新/首屏/新增设备后）：刷新全部 4 个数据源 ==========
  // silent=true 时强制刷新但不弹"已刷新"提示（用于点击底部"设备"TAB 的无感刷新）
  fetchDeviceList(forceRefresh, onComplete, silent) {
    // 刷新开始前重置网络失败标记（4 个数据源任一 fail 会由 dataCache 置位）
    dataCache.resetNetworkFailed()
    let deviceData, syncData, configMapData, gpsData
    let done = 0
    const merge = () => {
      done++
      if (done < 4) return
      // 缓存最近一次的全量数据，供底部 TAB 无感刷新复用
      this._lastDeviceData = deviceData
      this._lastConfigMap = configMapData
      this._lastGpsData = gpsData
      this._applyMergedData(syncData, !!(forceRefresh && !silent), onComplete)
    }

    dataCache.getDeviceList((data) => { deviceData = data; merge() }, forceRefresh)
    dataCache.getDeviceSyncAll((data) => { syncData = data; merge() }, forceRefresh)
    dataCache.getDeviceGpsAll((data) => { gpsData = data; merge() }, forceRefresh)
    this.fetchDeviceConfigAll(forceRefresh, (configMap) => { configMapData = configMap; merge() })
  },

  // ========== 仅刷新 SYNC + GPS（底部"设备"TAB 单击无感刷新） ==========
  // 复用 _lastDeviceData + _lastConfigMap 重新合并；不弹"已刷新"toast
  // GPS 表(type=1/5)也要刷新，否则新定位帧里的电量拿不到。
  // 若缓存尚未建立（如首屏首次加载时点 TAB），兜底走全量刷新
  _refreshSyncOnly(onComplete) {
    let syncData, gpsData, done = 0
    const apply = () => {
      done++
      if (done < 2) return
      if (!this._lastDeviceData || !this._lastConfigMap) {
        // 兜底：缓存还没建立 → 回退到全量刷新
        this.fetchDeviceList(true, onComplete, true)
        return
      }
      this._lastGpsData = gpsData
      this._applyMergedData(syncData, false, onComplete)
    }
    dataCache.getDeviceSyncAll((data) => { syncData = data; apply() }, true)
    dataCache.refreshDeviceGpsAll((data) => { gpsData = data; apply() })
  },

  // 把 4 类原始数据(deviceList + sync + gps + config)合并成最终 UI 列表的统一入口
  // 供 fetchDeviceList（下拉刷新/首屏）与 _refreshSyncOnly（底部 TAB 无感刷新）复用
  _applyMergedData(syncData, showToast, onComplete) {
    // 记录本次使用的 SYNC 原始数据，供 onShow 返回页面时用缓存重新合并
    // （无需重新请求网络，即可把期间蓝牙缓存新增的记录时间计入"最后上报时间"）
    this._lastSyncData = syncData
    const filteredList = this._buildMergedList(
      this._lastDeviceData,
      syncData,
      this._lastConfigMap,
      this._lastGpsData
    )
    this._allDeviceList = filteredList
    this._applyCategoryFilter()
    // 列表就绪后启动倒计时刷新
    this._startCountdownTimer()
    if (showToast) {
      // 四个数据源（设备列表/同步时间/GPS/配置）任一请求失败即提示，
      // 不论是否用本地缓存兜底；全部成功才提示"已刷新"
      const netFailed = dataCache.wasNetworkFailed()
      if (netFailed) {
        wx.showToast({ title: '请求失败', icon: 'none', duration: 1200 })
      } else {
        wx.showToast({ title: '已刷新', icon: 'success', duration: 1000 })
      }
    }
    if (onComplete) onComplete()
  },

  // 纯函数式：把 4 类原始数据合并为排序+过滤后的设备列表（不含 UI 副作用，可复用）
  _buildMergedList(deviceData, syncData, configMapData, gpsData) {
    const syncMap = (syncData && syncData.syncMap) || {}

    // GPS 表(type=1/5)中的电量：由 dataCache 从定位/跟踪帧第4段解析，
    // 坐标为 0,0（定位失败）的记录也会保留电量，不会因地图过滤而丢失
    let gpsBatteryMap = {}
    try {
      const rawMap = (gpsData && gpsData.batteryMap) || {}
      Object.keys(rawMap).forEach(did => {
        if (rawMap[did] && rawMap[did].battery) gpsBatteryMap[did] = rawMap[did].battery
      })
    } catch (e) { gpsBatteryMap = {} }

    // 蓝牙缓存中"每台设备最新一条记录"的时间：这些数据刚通过蓝牙收到、尚未上传到服务器，
    // 对时表里没有，需要一并作为"最后上报时间"的候选来源（读取失败不影响主流程）
    let bleLatestMap = {}
    try {
      // 从 [LORA RX] 专用缓存（真实有数据的持久缓存）取每台设备最新接收时刻
      bleLatestMap = bleManager.getLoraRxLatestByDevice() || {}
    } catch (e) {
      console.error('读取蓝牙缓存最新记录时间失败:', e)
      bleLatestMap = {}
    }
    // 缓存里电量兜底也改从 LORA RX 对时记录取（旧的 getCachedRecords 队列恒空）
    let bleBatteryMap = {}
    try {
      bleBatteryMap = bleManager.getLoraRxBatteryByDevice() || {}
    } catch (e) { bleBatteryMap = {} }

    // deviceData 可能为 null（网络失败且无本地缓存兜底时 getDeviceList 回传 null），此处做空值保护
    const deviceList = ((deviceData && deviceData.recordList) || []).map(item => {
      const syncInfo = syncMap[item.deviceId]

      // —— 最后上报时间：从两类来源取（对时同步表 + 蓝牙缓存），取其中更晚的一次 ——
      // 蓝牙缓存 lorastr 首段为类型编号：1=GPS定位, 2=对时, 5=跟踪（视为定位）
      let lastTs = NaN            // 最后上报时间戳(ms)
      let lastRaw = ''            // 最后上报原始时间串
      let lastType = ''           // 'gps' | 'time' | ''
      let lastLorastr = ''        // 最后上报原始 lorastr（判断定位坐标是否有效用）

      if (syncInfo && syncInfo.rawTime && syncInfo.rawTime !== '-') {
        const ts = new Date(syncInfo.rawTime).getTime()
        if (!isNaN(ts)) {
          lastTs = ts
          lastRaw = syncInfo.rawTime
          lastLorastr = syncInfo.lorastr || ''
          // 最后一条记录类型：解析 lorastr 首段（1/5=定位 → 'gps'，2=对时 → 'time'）
          lastType = this._lorastrRecordType(syncInfo.lorastr)
        }
      }

      // —— 第二个来源：蓝牙缓存 ——
      // 缓存里该设备最新一条记录的时间（尚未上传服务器），若比对时表更晚也计为一次上报
      const bleRec = bleLatestMap[item.deviceId]
      if (bleRec && bleRec.ts && (isNaN(lastTs) || bleRec.ts > lastTs)) {
        lastTs = bleRec.ts
        lastRaw = bleRec.rawTime
        lastLorastr = bleRec.lorastr || ''
        const bleType = bleRec.type
        lastType = bleType === '1' ? 'gps' : (bleType === '5' ? 'track' : (bleType === '2' ? 'time' : ''))
      }

      // 定位/跟踪记录坐标有效性：坐标段为 0,0（含 0.0,0.0）视为"定位无效"，
      // 列表里该设备的圆点用空心样式区分（直观看出这次定位没拿到坐标）
      const gpsInvalid = (lastType === 'gps' || lastType === 'track') && this._isInvalidGpsLorastr(lastLorastr)

      const hasReport = !isNaN(lastTs)
      let lastDate = '-'
      let lastTimePart = ''
      if (hasReport) {
        if (lastRaw.includes(' ')) {
          const seg = lastRaw.split(' ')
          lastDate = seg[0]
          lastTimePart = seg[1]
        } else {
          lastDate = lastRaw
        }
      }

      // 电量来源优先级：对时(2) → GPS定位/跟踪(1/5) → 蓝牙 → 本地缓存。
      // 1|/5| 帧第4段即电量（如 1|v3-6|0.0,0.0|99|...）；第4段为空则没有电量。
      let battery = ''
      if (syncInfo && syncInfo.battery) {
        // 来源①：对时表（device_sync）中该设备最新一条对时记录的电量
        battery = this._formatBatteryPercent(syncInfo.battery)
      } else if (syncInfo && syncInfo.lorastr) {
        // 兜底①：sync 表记录存在但 battery 字段为空（该条 lorastr 段数/格式异常）→ 直接从 lorastr 再解析一次
        const syncBattery = this._parseBatteryFromLorastr(syncInfo.lorastr)
        if (syncBattery) battery = this._formatBatteryPercent(syncBattery)
      }
      if (!battery && gpsBatteryMap[item.deviceId]) {
        // 兜底②：GPS 表（device_gps）中定位/跟踪帧的电量，含定位失败(0,0)的记录
        battery = this._formatBatteryPercent(gpsBatteryMap[item.deviceId])
      }
      if (!battery) {
        // 兜底③：蓝牙 [LORA RX] 缓存中最新的对时/定位/跟踪电量（刚收到、尚未上传服务器）
        const bleBattery = bleBatteryMap[item.deviceId]
        if (bleBattery) battery = this._formatBatteryPercent(bleBattery)
      }
      // 一旦本次成功拿到电量，写入"最近一次电量"本地缓存，给后续所有来源都拿不到时兜底用
      // 缓存值是"归一化后"的百分比字符串（如 "99" / "0"），与显示一致；与 _formatBatteryPercent 输出一致即可
      if (battery) {
        dataCache.setCachedDeviceLastBattery(item.deviceId, battery)
      } else {
        // 兜底④：所有来源都拿不到 → 用本地缓存的"最近一次电量"
        const lastBattery = dataCache.getCachedDeviceLastBattery(item.deviceId)
        if (lastBattery) {
          battery = this._formatBatteryPercent(lastBattery)
          console.log('[电量] ' + item.deviceId + ' 来自"最近一次电量"缓存: ' + battery)
        }
      }
      // 调试：电量仍缺失时打印来源数据，便于排查（如 v4-12 有对时却无电量）
      if (!battery) {
        console.warn('[电量] ' + item.deviceId + ' 无电量 | syncInfo:',
          syncInfo ? JSON.stringify({ battery: syncInfo.battery, lorastr: syncInfo.lorastr, rawTime: syncInfo.rawTime }) : '无',
          '| lastType:', lastType || '-')
      }

      // 配置：上报间隔（分钟）来自配置表 lorastr 第3段第1项；配置表无此设备 → 不猜测，按未配置处理
      const cfg = dataCache.getEffectiveDeviceConfig(item.deviceId, (configMapData && configMapData[item.deviceId]) || null)
      const isDormant = !!(cfg && cfg.isDormant)
      const reportIntervalMin = (cfg && cfg.reportInterval && cfg.reportInterval > 0) ? cfg.reportInterval : 0
      // 主周期（分钟）：配置第3段第4个参数 1-10 = 10-100分钟；不在工作时段时设备按主周期上报
      const mainPeriodMin = (cfg && cfg.mainPeriodMin && cfg.mainPeriodMin > 0) ? cfg.mainPeriodMin : 0
      // "工作期"边界：只按设备"开机时间窗口"判断（不使用GPS时间窗口）——
      // 开机时间内按上报周期(第3段第1项，如5分钟)推算；不在开机时间(非工作时间)按主周期(第4项×10，如20分钟)
      // 跨时段由每秒定时器动态切换推算周期
      const cadenceWin = (cfg && cfg.powerWin) || null

      // 倒计时初始状态（进入页面后由定时器每秒刷新文本）
      // 工作时段内按"上报周期"推算；不在工作时段按"主周期"推算（未配置主周期则回退上报周期）
      const nowMs = Date.now()
      const effIntervalMin = this._effectiveIntervalFor({ reportIntervalMin, mainPeriodMin, cadenceWin }, nowMs)
      const isRelay = this._isRelay(item)
      // 中继：不在开DTU时间窗口（配置第2段）时，倒计时指向下一次开DTU时间点
      const cd = this._buildCountdownState(lastTs, effIntervalMin, nowMs, { isRelay, cadenceWin })
      // 中继当前处于非DTU工作时间 → 设备名后显示（关机中）（实时判断，随每秒定时器在 tick 中更新）
      const relayOff = isRelay && !!cadenceWin && this._nextRelayOpenTs(cadenceWin, nowMs) !== 0

      // 信号图标颜色：
      // 中继设备（有 ProductKey）：不在工作区间 → 灰色
      // 其它设备（GPS设备）：超过2个上报周期未上报数据 → 灰色
      const signalColor = isRelay
        ? (isDormant ? '#999999' : '#4caf50')
        : (cd.overdue ? '#999999' : '#4caf50')

      // 设备名颜色：与信号图标灰色条件一致
      // 中继设备不在工作区间 → 灰色；其它设备超过2个上报周期未上报 → 灰色；其余黑色
      const nameColor = signalColor === '#999999' ? '#999999' : ''

      // 离线判定：从未上报 或 超过1个完整上报周期仍未上报（久未上报）
      // 注：中继设备处于休眠时段属正常现象，不计入离线
      const isOffline = !hasReport || cd.overdue

      // 注意：不使用对象展开 {...item}，展开会被增强编译转成 require('@babel/runtime/helpers/objectSpread2')
      // → 其内部 require('./defineProperty') 在小程序运行时会找不到该模块导致页面崩溃，改用 Object.assign 等价实现
      return Object.assign({}, item, {
        date: lastDate,
        time_part: lastTimePart,
        rawTime: lastRaw,
        hasReport,
        lastReportTs: lastTs,
        reportIntervalMin,
        mainPeriodMin,
        cadenceWin,
        countdownText: cd.text,
        timeColor: cd.color,
        timeBgColor: cd.bgColor,
        nextTimeText: cd.nextText,
        overdue: cd.overdue,
        dotColor: cd.color,
        lastRecordType: lastType,
        gpsInvalid: gpsInvalid,
        battery,
        batteryColor: isDormant ? '#999999' : (battery && parseFloat(battery) < 50) ? '#f44336' : '#333',
        isDormant: isDormant,
        isRelay: isRelay,
        relayOff: relayOff,
        powerOnTime: (cfg && cfg.powerOnTime) || '-',
        signalColor: signalColor,
        nameColor: nameColor,
        isOffline: isOffline
      })
    })

    // 排序：无ProductKey的在前，有ProductKey的排到最后，各自内部按设备ID中"-"后面的序号数字排序
    deviceList.sort((a, b) => {
      const hasPK = (item) => !!(item.ProductKey && item.ProductKey !== '-')
      // 有ProductKey的排后面
      if (hasPK(a) !== hasPK(b)) return hasPK(a) ? 1 : -1
      // 同组内按设备ID序号升序
      const getSeq = (id) => {
        if (!id) return 0
        const match = id.match(/-(\d+)$/)
        return match ? parseInt(match[1], 10) : 0
      }
      return getSeq(a.deviceId) - getSeq(b.deviceId)
    })

    // 根据设置过滤：如果未开启"显示所有设备"，仅显示 visible=true 的设备
    return this.data.showAllDevices
      ? deviceList
      : deviceList.filter(item => item.visible === true)
  },

  // ========== 获取设备配置（工作时间判断休眠） ==========
  // 走 dataCache 缓存：forceRefresh=true 强制从网络刷新缓存；否则命中已缓存的 configMap（请求去重，多个页面同时请求只发一次）
  fetchDeviceConfigAll(forceRefresh, callback) {
    const that = this
    const handler = (configData) => {
      const configMap = (configData && configData.configMap) || {}
      that.setData({ deviceConfigMap: configMap })
      if (callback) callback(configMap)
    }
    if (forceRefresh) {
      dataCache.refreshDeviceConfigAll(handler)
    } else {
      dataCache.getDeviceConfigAll(handler, false)
    }
  },

  // 当前时间应采用的推算周期（分钟）：
  // "工作期"只按"开机时间窗口"判断（不使用GPS时间窗口）——开机时间内用上报周期（第3段第1项，如5分钟）；
  // 不在开机时间（非工作时间）→ 用主周期（第4个参数×10分钟，如参数2=20分钟）；未配置主周期时回退到上报周期
  _effectiveIntervalFor(item, now) {
    const work = (item && item.reportIntervalMin > 0) ? item.reportIntervalMin : 0
    const win = (item && item.cadenceWin) || null
    if (!win) return work
    const d = now ? new Date(now) : new Date()
    const cur = d.getHours() * 60 + d.getMinutes()
    const start = win.start * 60
    const end = win.end === 23 ? 23 * 60 + 59 : win.end * 60
    const inWork = cur >= start && cur < end
    if (inWork) return work
    const main = (item && item.mainPeriodMin > 0) ? item.mainPeriodMin : 0
    return main || work
  },

  // 按当前分类筛选并写入展示列表，同时刷新各分类数量
  _applyCategoryFilter() {
    const all = this._allDeviceList || []
    const nonRelayList = all.filter(item => !this._isRelay(item))
    const deviceCount = nonRelayList.length
    const relayCount = all.length - deviceCount
    const offlineCount = all.filter(item => item.isOffline).length
    const cat = this.data.activeCategory || 'device'
    let list
    if (cat === 'relay') list = all.filter(item => this._isRelay(item))
    else if (cat === 'offline') list = all.filter(item => item.isOffline)
    else {
      // "设备"分类：默认全部，点击"设备"再次切换为仅在线设备
      list = this.data.deviceOnlineOnly
        ? nonRelayList.filter(item => !item.isOffline)
        : nonRelayList
    }
    // 给每条记录附加 `selected` 标记：来自地图中心选中的设备 → 在列表中显眼高亮
    // 仅在 deviceId 完全匹配时标记为选中，避免 rename 字段影响
    // 同时附加 `version`：读每台设备自己的 type=8 缓存（在详情页/⚙️查询时填充），无缓存则不显示
    const selId = this.data.selectedDeviceId
    const decorated = list.map(it => {
      const t8 = dataCache.getType8Info(it.deviceId)
      return Object.assign({}, it, {
        selected: !!(selId && it.deviceId === selId),
        version: (t8 && t8.version) || ''
      })
    })
    // 若当前筛选后的列表中存在选中行，则把 scroll-into-view 目标指向它；
    // 否则清空，避免后续切换分类时继续滚动到上一个选中行
    const hasSelectedInList = !!(selId && decorated.some(it => it.selected))
    const nextScrollId = hasSelectedInList ? ('device-item-' + selId) : ''
    this.setData({
      deviceList: decorated,
      categoryCount: { all: all.length, device: deviceCount, relay: relayCount, offline: offlineCount },
      scrollIntoViewId: nextScrollId
    })
  },

  // 切换分类：设备 / 中继 / 离线
  // 再次点击已选中的"设备"：在 全部设备 / 仅在线设备 之间切换
  onSwitchCategory(e) {
    const cat = (e && e.currentTarget && e.currentTarget.dataset.cat) || 'device'
    if (cat === this.data.activeCategory) {
      if (cat === 'device') {
        const onlineOnly = !this.data.deviceOnlineOnly
        this.setData({ deviceOnlineOnly: onlineOnly })
        this._applyCategoryFilter()
        this._startCountdownTimer()
        wx.showToast({ title: onlineOnly ? '仅显示在线设备' : '显示全部设备', icon: 'none', duration: 1200 })
      }
      return
    }
    this.setData({ activeCategory: cat })
    this._applyCategoryFilter()
    // 重新按当前时间刷新一次倒计时（切换后索引变化）
    this._startCountdownTimer()
  },

  refreshDeviceList() {
    this.fetchDeviceList(true)
  },

  onPullDownRefresh() {
    this.setData({ refresherTriggered: true })
    const startTs = Date.now()
    this.fetchDeviceList(true, () => {
      // 至少展示刷新动画 600ms 再回弹，避免网络太快时一闪而过不跟手
      const elapsed = Date.now() - startTs
      const delay = Math.max(0, 600 - elapsed)
      setTimeout(() => {
        this.setData({ refresherTriggered: false })
      }, delay)
    })
  },

  // 解析 lorastr 首段类型编号 → 列表 ICON 类型
  //   '1'=GPS定位 / '5'=跟踪 → 'gps'（列表显示定位绿点）
  //   '2'=对时               → 'time'（列表显示时钟图标）
  //   其它类型 / 无 lorastr  → ''（不显示类型图标）
  _lorastrRecordType(lorastr) {
    if (!lorastr) return ''
    const segs = String(lorastr).split(/[｜|]/)
    const t = (segs[0] || '').trim()
    if (t === '1') return 'gps'
    if (t === '5') return 'track'   // 跟踪记录：图标用紫色区分
    if (t === '2') return 'time'
    return ''
  },

  // 判断"定位记录"的坐标是否无效（定位失败）
  //   定位格式 "1|v4-22|26.52968,109.39078|1.0|5.1"，坐标在第3段
  //   0,0 / 0.0,0.0 / 0.000000,0.000000 或坐标缺失、无法解析 → 视为无效，返回 true
  _isInvalidGpsLorastr(lorastr) {
    if (!lorastr) return true
    const parts = String(lorastr).split(/[｜|]/)
    if (parts.length < 3 || !parts[2]) return true
    const coord = String(parts[2]).split(/[,，]/)
    if (coord.length < 2) return true
    const lat = parseFloat(coord[0])
    const lng = parseFloat(coord[1])
    if (isNaN(lat) || isNaN(lng)) return true
    return lat === 0 && lng === 0
  },

  // 电量归一化为 0~100 显示：兼容 0~1 小数（如 1.0/0.87）与 0~100 整数（如 99）
  _formatBatteryPercent(raw) {
    if (raw === null || raw === undefined || raw === '') return ''
    const n = parseFloat(raw)
    if (isNaN(n)) return raw
    const percent = n > 1 ? Math.round(n) : Math.round(n * 100)
    return String(percent)
  },

  // 从 lorastr 第4段（索引3）解析电量：
  //   对时 "2|v3-18|2026/8/10 23:13:33|1.0|4.2|0" → "1.0"
  //   定位 "1|v3-6|0.0,0.0|99|0B|240|X|V2.23|14|" → "99"
  //   跟踪 "5|v3-10|0.0,0.0|69|65.41K|241|W|V2.27|7|" → "69"
  // 定位/跟踪帧第4段即电量，空段表示没有电量；取值为 0~1 小数或 0~100 整数。
  _parseBatteryFromLorastr(lorastr) {
    if (!lorastr) return ''
    const parts = String(lorastr).split(/[｜|]/).map(s => String(s || '').trim())
    const type = parts[0]
    if (type === '2') {
      return parts.length > 3 && parts[3] && parts[3] !== '-' ? parts[3] : ''
    }
    if (type === '1' || type === '5') {
      const raw = parts[3]
      if (!raw) return ''
      const n = Number(raw)
      if (!isFinite(n)) return ''
      if (raw.indexOf('.') >= 0) return (n >= 0 && n <= 1) ? raw : ''
      return (n >= 0 && n <= 100) ? raw : ''
    }
    return ''
  },

  // ========== 时间倒计时（距下次预计上报） ==========
  // 依据：最后上报时间(对时/定位) + 配置表上报间隔(分钟) → 下次预计时间 → 实时倒计时
  // 颜色：
  //   未到下次预计 → 绿色（倒计时中）
  //   已过下次预计、未超过1个完整周期 → 红色（超时）
  //   已超过1个完整周期仍未上报（约2个周期无数据）→ 灰色（久未上报）
  _buildCountdownState(lastTs, intervalMin, now, item) {
    const empty = { text: '', color: '#999', bgColor: '#f5f5f5', nextText: '', overdue: false }
    if (!lastTs || isNaN(lastTs)) return empty

    const fmtTime = (ts) => this._formatFullTime(ts)
    // 中继设备：不在开DTU时间窗口（配置第2段 powerWin）时不会上报，
    // 倒计时不再按"最后上报时间+周期"推算，而是指向"下一次开DTU的时间点"；
    // 与信号图标/设备名的休眠态一致，徽章也用灰色（非异常，不标绿）
    if (item && item.isRelay && item.cadenceWin) {
      const nextOpenTs = this._nextRelayOpenTs(item.cadenceWin, now)
      if (nextOpenTs) {
        return {
          text: '距下次 ' + this._formatClock(nextOpenTs - now),
          color: '#999',
          bgColor: '#f5f5f5',
          nextText: '下次开DTU ' + fmtTime(nextOpenTs),
          overdue: false
        }
      }
    }
    if (!intervalMin || intervalMin <= 0) {
      // 配置表无上报间隔 → 无法推算下次预计时间
      return {
        text: '周期未配置',
        color: '#999',
        bgColor: '#f5f5f5',
        nextText: '最后上报 ' + fmtTime(lastTs),
        overdue: false
      }
    }

    const periodMs = intervalMin * 60000
    const nextTs = lastTs + periodMs
    const remain = nextTs - now

    if (remain > 0) {
      // 正常：距下次预计上报的实时倒计时
      return {
        text: '距下次 ' + this._formatClock(remain),
        color: '#4caf50',
        bgColor: '#e8f5e9',
        nextText: '预计上报 ' + fmtTime(nextTs),
        overdue: false
      }
    }

    const past = -remain
    if (past >= periodMs) {
      // 超过1个完整周期未再上报 → 灰色（久未上报）：
      // 徽章由静态"久未上报"改为"自上次上报时间至今"的累计时长（随每秒定时器实时跳动）
      return {
        text: '未上报 ' + this._formatLongClock(now - lastTs),
        color: '#999',
        bgColor: '#f5f5f5',
        nextText: '最后上报 ' + fmtTime(lastTs),
        overdue: true
      }
    }
    // 已过下次预计、尚未超过1个周期 → 红色超时
    return {
      text: '超时 ' + this._formatClock(past),
      color: '#f44336',
      bgColor: '#ffebee',
      nextText: '预计 ' + fmtTime(nextTs) + ' 未上报',
      overdue: false
    }
  },

  // 中继下一次"开DTU"的时间戳；当前已在窗口内返回 0
  // win: 配置第2段开机窗口 { start, end }（小时），end=23 代表 23:59
  // 窗口未开始 → 今天 start:00；窗口已过 → 明天 start:00
  _nextRelayOpenTs(win, now) {
    if (!win || typeof win.start !== 'number' || typeof win.end !== 'number') return 0
    const d = now ? new Date(now) : new Date()
    const cur = d.getHours() * 60 + d.getMinutes()
    const start = win.start * 60
    const end = win.end === 23 ? 23 * 60 + 59 : win.end * 60
    if (cur >= start && cur < end) return 0 // 正在开DTU窗口内，按正常周期倒计时
    const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), win.start, 0, 0, 0).getTime()
    return cur < start ? todayStart : todayStart + 86400000
  },

  // 毫秒 → 倒计时文本（≥1小时 HH:MM:SS，不足1小时 MM:SS）
  _formatClock(ms) {
    const total = Math.max(0, Math.floor(ms / 1000))
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = total % 60
    const p2 = (n) => String(n).padStart(2, '0')
    return h > 0 ? p2(h) + ':' + p2(m) + ':' + p2(s) : p2(m) + ':' + p2(s)
  },

  // 毫秒 → 累计时长文本（"上次上报时间至今"的正计时）：
  // ≥1天 → "X天HH:MM:SS"；≥1小时 → "HH:MM:SS"；不足1小时 → "MM:SS"
  _formatLongClock(ms) {
    const total = Math.max(0, Math.floor(ms / 1000))
    const d = Math.floor(total / 86400)
    const h = Math.floor((total % 86400) / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = total % 60
    const p2 = (n) => String(n).padStart(2, '0')
    if (d > 0) return d + '天 ' + p2(h) + ':' + p2(m) + ':' + p2(s)
    if (h > 0) return p2(h) + ':' + p2(m) + ':' + p2(s)
    return p2(m) + ':' + p2(s)
  },

  // 时间戳 → "YYYY/M/D HH:mm:ss"
  _formatFullTime(ts) {
    const d = new Date(ts)
    const p2 = (n) => String(n).padStart(2, '0')
    return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() +
      ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds())
  },

  // 每秒刷新列表中每台设备的倒计时文本/颜色
  // 推算周期随当前时段动态切换：开机时间窗口内用上报周期（如5分钟），不在开机时间（非工作时间）用主周期（如20分钟）
  _tickCountdown() {
    const list = this.data.deviceList
    if (!list || !list.length) return
    const now = Date.now()

    // 实时感知新到的蓝牙数据：若 [LORA RX] 缓存里某设备的最新接收时刻变了，
    // 说明刚收到新上报（服务器对时表还没有），走完整重算链路：更新最后上报时间、
    // 倒计时、变灰、离线判定、tab 计数、电量——全部联动，无需等下拉刷新。
    let bleMap = {}
    let fp = ''
    try {
      bleMap = bleManager.getLoraRxLatestByDevice() || {}
      const keys = Object.keys(bleMap).sort()
      for (let k = 0; k < keys.length; k++) fp += keys[k] + ':' + bleMap[keys[k]].ts + ';'
    } catch (e) { bleMap = {} }
    if (fp !== this._lastBleFingerprint) {
      const hadPrev = this._lastBleFingerprint !== undefined
      this._lastBleFingerprint = fp
      // 首次记录指纹时不重算（首屏已合并过），仅后续真正出现新数据才重算
      if (hadPrev && this._lastSyncData !== undefined) {
        this._applyMergedData(this._lastSyncData, false)
        return
      }
    }

    const patch = {}
    for (let i = 0; i < list.length; i++) {
      const it = list[i]
      const effMin = this._effectiveIntervalFor(it, now)
      const cd = this._buildCountdownState(it.lastReportTs, effMin, now, it)
      patch['deviceList[' + i + '].countdownText'] = cd.text
      patch['deviceList[' + i + '].timeColor'] = cd.color
      patch['deviceList[' + i + '].timeBgColor'] = cd.bgColor
      patch['deviceList[' + i + '].nextTimeText'] = cd.nextText
      patch['deviceList[' + i + '].dotColor'] = cd.color
      patch['deviceList[' + i + '].overdue'] = cd.overdue
      // 中继跨过开DTU窗口边界时实时切换（关机中）显示
      patch['deviceList[' + i + '].relayOff'] = !!(it.isRelay && it.cadenceWin && this._nextRelayOpenTs(it.cadenceWin, now))
    }
    this.setData(patch)
  },

  _startCountdownTimer() {
    this._stopCountdownTimer()
    this._tickCountdown()
    this._countdownTimer = setInterval(() => {
      this._tickCountdown()
    }, 1000)
  },

  _stopCountdownTimer() {
    if (this._countdownTimer) {
      clearInterval(this._countdownTimer)
      this._countdownTimer = null
    }
  },

  // ========== 新增设备 ==========
  onAdd() {
    this.setData({
      showAddModal: true,
      addDeviceId: ''
    })
  },

  onAddDeviceIdInput(e) {
    this.setData({ addDeviceId: e.detail.value })
  },

  onAddClose() {
    this.setData({ showAddModal: false })
  },

  onAddConfirm() {
    const deviceId = this.data.addDeviceId.trim()
    if (!deviceId) {
      wx.showToast({ title: '请输入设备ID', icon: 'none' })
      return
    }

    this.setData({ showAddModal: false })
    wx.showLoading({ title: '提交中...' })

    wx.request({
      url: getApp().globalData.api_device_Url,
      method: 'POST',
      data: {
        action: 'addDevice',
        info: { deviceId, wechatid: getApp().getWechatId() }
      },
      success: (res) => {
        wx.hideLoading()
        console.log('新增设备返回:', JSON.stringify(res.data))
        wx.showToast({ title: '新增成功', icon: 'success', duration: 1500 })
        this.fetchDeviceList(true)
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('新增设备失败:', err)
        wx.showToast({ title: '提交失败', icon: 'error', duration: 2000 })
      }
    })
  },

  // ========== 点击设备：缓存选中并切回首页展示（与首页一致，不再进 device-detail 子页） ==========
  // 副作用：清空"地图中心选中设备"的高亮/气泡——
  //   · 设备列表本身不应再有"选择设备"高亮
  //   · 地图页之前展开的设备气泡也要收起（即使地图页不在前台也要清掉内部状态，
  //     避免下次切回地图时残留气泡；地名气泡不受影响）
  onTapDevice(e) {
    const deviceId = e.currentTarget.dataset.deviceid
    if (!deviceId) return

    // —— 1) 取消"地图中心选中设备"高亮/气泡 ——
    // 同步两步：
    //   ① 清 dataCache（地图页下次 onShow 会读到空值，不再高亮/不再展开 callout）
    //   ② 清本设备的 selectedDeviceId 并重算一次分类过滤（deviceList 中 selected 字段立刻刷新，
    //      避免定时器下个 tick 之前还能看到残留高亮）
    //   ③ 直接调地图页实例的 _hideDeviceCallout() 立即收起当前展开的设备气泡
    dataCache.setMapSelectedDevice('')
    if (this.data.selectedDeviceId) {
      this.setData({ selectedDeviceId: '' })
      this._applyCategoryFilter()
    }

    // —— 2) 缓存选中的设备，首页每次展示都恢复该设备的首页样式详情 ——
    dataCache.setHomeSelectedDevice(deviceId)
    wx.switchTab({
      url: '/pages/index/index',
      fail: (err) => {
        console.error('切回首页失败:', err)
        wx.showToast({ title: '页面跳转失败', icon: 'none' })
      }
    })
  }
})
