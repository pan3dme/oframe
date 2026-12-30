// pages/relay-dtu-cmd/relay-dtu-cmd.js
// 中继管理入口。蓝牙和云端使用独立的目标与发送路径。
const dataCache = require('../../config/data-cache.js')
const timeWindowCodec = require('../../utils/time-window-codec.js')
const relayInfo = require('../../utils/relay-info.js')
const wifiProvision = require('../../utils/wifi-provision.js')

// DTU 指令转发云函数地址
const FC_URL = 'https://gpsmoveinfo.cn/fc/sendtodtucmd'
// 指令缓存时间：小程序本地缓存，默认取上次选择
const CMD_TIME_STORAGE_KEY = 'dtu_cmd_time'

const ble = require('../../utils/ble-manager.js')
const validName = name => /^[A-Za-z0-9_-]{1,15}$/.test(name)
const { bareName: bare, relayIdentity } = require('../../utils/aliyun-provision.js')
// 从当前中继名提取同前缀定位器前缀（如 v3-110-433 → V3）。
// 固件 filt 是白名单：V3 中继天然接收 V3 上报，开启过滤即屏蔽 V4 等其它前缀。
const relayPrefix = name => {
  const m = String(bare(name) || '').match(/^([a-z]+\d+)/i)
  return m ? m[1].toUpperCase().slice(0, 7) : ''
}

Page({
  data: {
    useBle: false, bleName: '', scope: 'self', remoteName: '', nearby: [],
    scanning: false, sending: false, waiting: false,
    // 目标设备列表
    deviceList: [],         // 完整设备记录 [{deviceId, ProductKey, DeviceName, rename}, ...]
    deviceDisplayList: [],  // 下拉显示用 ["deviceId (rename)", ...]
    deviceIndex: 0,

    // 指令内容
    cmdText: '',
    cmdTime: '0',      // 随指令发送的 time 参数（默认0，发送时自动注入到JSON）
    quickSelected: 0,  // 当前选中快捷按钮
    readInfoSheetShow: false,
    readinfoIndex: 0, readMenuIndex: 0,
    readinfoOptions: relayInfo.options,
    readinfoValues: relayInfo.options.map(o => o.value),

    // action 快捷指令弹框（value 由用户输入，指令体 {"cmd":"action","value":...,"time":...}）
    showActionModal: false,
    actionValue: '1',

    // 明文广播弹框（借当前中继把任意明文原样发到 LoRa：{"cmd":"raw","value":...}）
    showRawModal: false,
    rawText: '',

    // WiFi 配网弹框（仅 ESP32 中继）
    showWifiModal: false,
    wifiSsid: '',
    wifiPass: '',
    wifiSending: false,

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
    configRecvStart: 0,          // 接收时间开始（小时值，限开机时间内）
    configRecvEnd: 24,           // 接收时间结束（小时值，限开机时间内）
    configRecvStartRange: [],    // 接收开始时间可选小时（随开机时间联动）
    configRecvEndRange: [],      // 接收结束时间可选小时（随开机时间联动）
    configRecvStartIndex: 0,     // 接收开始时间在 range 中的索引
    configRecvEndIndex: 0,       // 接收结束时间在 range 中的索引
    // 非工作时段每小时接收窗口（分钟）：0=关闭，3/5=STM32 中继脉冲窗口
    configPulseRange: ['0 分钟（关闭）', '3 分钟', '5 分钟'],
    configPulseMinutes: [0, 3, 5],
    configPulseIndex: 0,

    // 发送日志
    sendLog: [],
    relayRows: [],
    relayNote: ''
  },

  onShow() {
    ble.init()
    this._radarSeq = ble.getState().discoveredRelaysSeq || 0
    if (!this._listener) this._listener = state => this._syncLink(state)
    ble.subscribe(this._listener)
    this._syncLink(ble.getState())
  },
  onHide() { this._stopListening() },
  onUnload() { this._stopListening() },
  _stopListening() {
    if (this._listener) ble.unsubscribe(this._listener)
    clearTimeout(this._scanTimer)
    clearTimeout(this._readTimer)
    this._generation = (this._generation || 0) + 1
    this.setData({ scanning: false, sending: false, waiting: false })
  },
  _resetRoute(patch) {
    this._generation = (this._generation || 0) + 1
    clearTimeout(this._readTimer)
    const scope = patch.scope || this.data.scope
    const opts = scope === 'one' ? relayInfo.options.filter(item => !['0','2','3'].includes(item.value)) : relayInfo.options
    this.setData(Object.assign({ cmdText: '', quickSelected: 0, relayNote: '', relayRows: [], readinfoOptions: opts,
      waiting: false, sending: false, readInfoSheetShow: false,
      showConfigModal: false, showActionModal: false, readinfoIndex: 0, readMenuIndex: 0 }, patch))
  },
  _syncLink(s) {
    const useBle = !!s.connected
    const id = (useBle && s.writeDeviceInfo && s.writeDeviceInfo.deviceId) || ''
    const name = useBle ? s.connectedDeviceName || '' : ''
    if (useBle !== this.data.useBle || id !== this._link || name !== this.data.bleName) {
      this._link = id
      this._seq = s.relayListSeq
      this._radarSeq = s.discoveredRelaysSeq || 0
      this._latest = s.receivedList && s.receivedList[0]
      clearTimeout(this._scanTimer)
      // Switching transports invalidates the previous draft and pending confirmations.
      this._resetRoute({ useBle, bleName: name, scanning: false, nearby: [], scope: 'self', remoteName: '' })
      return
    }
    if (!id) return
    const nearbyOf = list => (list || []).filter(x => validName(x.name) && x.name !== bare(name))
      .map(x => Object.assign({}, x, { alias: (this._aliases || {})[x.name] || '' }))
    // [ALLINFO] 逐条点亮：扫描中实时刷新附近中继列表（rlist 收尾也合入同一累积表）
    if (s.discoveredRelaysSeq !== this._radarSeq) {
      this._radarSeq = s.discoveredRelaysSeq
      if (this.data.scanning) {
        this.setData({ nearby: nearbyOf(s.discoveredRelays) })
      }
    }
    if (s.relayListSeq !== this._seq) {
      this._seq = s.relayListSeq
      if (this.data.scanning) {
        clearTimeout(this._scanTimer)
        const nearby = nearbyOf(s.discoveredRelays)
        this.setData({ nearby, scanning: false })
        this.addLog('info', '找到 ' + nearby.length + ' 台其他中继')
      }
    }
    const top = (s.receivedList || [])[0]
    if (!top || top === this._latest) return
    this._latest = top
    const line = String(top.text || '').trim()
    // ESP32 WiFi 配网回报：连接中弹 toast，成功/失败/断开弹反馈框
    if (line.startsWith('[WIFI] ')) {
      const m = line.match(/^\[WIFI\]\s*(connecting|connected|failed|disconnected|idle)\|([^|]*)\|?(.*)$/)
      if (m) {
        const fb = wifiProvision.feedbackOf({ state: m[1], ssid: m[2] || '', detail: (m[3] || '').trim() })
        if (fb) {
          if (fb.ok === null) wx.showToast({ title: fb.title, icon: 'none', duration: 1500 })
          else wx.showModal({ title: fb.title, content: fb.content, showCancel: false,
            confirmText: '知道了', confirmColor: fb.ok ? '#07c160' : '#e53935' })
        }
      }
      this.addLog('info', line)
      return
    }
    if (line.startsWith('[RM] ')) {
      const code = line.slice(5)
      const status = { queued: '入口已排队', sent: '入口已完成 LoRa 发射，未确认远端执行',
        busy: '入口正忙，请稍后重试', off: '入口 LoRa 已关闭', invalid: '入口拒绝了指令，请检查参数',
        expired: '入口等待超时，未发送', timeout: 'LoRa 发射超时' }
      const err = code !== 'queued' && code !== 'sent'
      if (err && this.data.waiting) {
        clearTimeout(this._readTimer)
        this.setData({ waiting: false, relayNote: status[code] || line })
      }
      this.addLog(err ? 'error' : 'info', status[code] || line)
      return
    }
    let raw, stamp
    if (this.data.scope === 'one') {
      const match = line.match(/^\[RELAY\]\s+(8\|.*?)\s+dev=(\S+)\s+t=(\d+)/)
      if (!match || match[2] !== this.data.remoteName) return
      raw = match[1]
      stamp = Number(match[3])
    } else if (this.data.scope === 'self') {
      try {
        const p = JSON.parse(line).params
        if (!p || p.upDateDevice !== bare(name)) return
        raw = p.lorainfo
        stamp = Number(p.tm)
      } catch (e) { return }
    } else return
    // Keep the exact type-8 payload, including empty fields and unknown firmware keys.
    if (typeof raw !== 'string' || !raw.startsWith('8|')) return
    const fields = raw.split('|', 3)
    if (fields[1] !== this._target() || !fields[2]) return
    const row = { key: fields[2].toLowerCase(), raw, stamp: stamp || 0 }
    row.when = stamp > 1577836800 ? new Date(stamp * 1000).toISOString().slice(0,19).replace('T',' ') : '未对时'
    const old = this.data.relayRows.find(x => x.key === row.key)
    if (old && old.stamp > row.stamp && old.stamp > 1577836800 && row.stamp > 1577836800) {
      clearTimeout(this._readTimer)
      this.setData({ waiting: false, relayNote: '刚收到更早的快照，保留时间较新的记录。' })
      return
    }
    clearTimeout(this._readTimer)
    this.setData({ waiting: false, relayRows: [row].concat(this.data.relayRows.filter(x => x.key !== row.key)),
      relayNote: this.data.scope === 'one' ? '显示远端缓存快照，请核对时间。' : '当前中继通过蓝牙返回的信息。' })
  },
  _target() {
    return this.data.scope === 'self' ? bare(this.data.bleName) : this.data.scope === 'all' ? '*' : this.data.remoteName
  },
  onScope(e) {
    const scope = e.currentTarget.dataset.scope
    if (scope !== this.data.scope) this._resetRoute({ scope, remoteName: '', scanning: false })
  },
  onRemoteName(e) {
    const remoteName = String(e.currentTarget.dataset.name || e.detail.value || '').trim()
    if (remoteName !== this.data.remoteName) this._resetRoute({ remoteName })
  },
  _sendBle(obj, label, done) {
    const s = ble.getState()
    if (!this.data.useBle || !s.connected || !s.writeDeviceInfo || !this._link ||
        s.writeDeviceInfo.deviceId !== this._link || s.connectedDeviceName !== this.data.bleName) {
      wx.showToast({ title: '蓝牙连接已变化，请重新选择', icon: 'none' })
      return
    }
    const generation = this._generation
    obj.deviceId = this.data.bleName
    this.setData({ sending: true })
    ble.send(JSON.stringify(obj), () => {
      if (generation !== this._generation) return
      this.setData({ sending: false })
      this.addLog('info', '蓝牙已写入 · ' + label)
      if (done) done()
    }, () => {
      if (generation !== this._generation) return
      this.setData({ sending: false, scanning: false })
      this.addLog('error', '蓝牙写入失败 · ' + label)
    })
  },
  onScanRelays() {
    if (this.data.scanning || this.data.sending || this.data.waiting) return
    // 首次搜索清零累积表；再次点「搜索附近」为补扫，保留已发现的中继
    if (!this.data.nearby.length) ble.resetDiscoveredRelays()
    this._resetRoute({ remoteName: '', nearby: [] })
    const s = ble.getState()
    this._seq = s.relayListSeq
    this._radarSeq = s.discoveredRelaysSeq
    // 用明文广播协议发 "find"：本机中继发 find 并开 7s 窗口收集 name|，回传 rlist
    this._sendBle({ cmd: 'raw', value: 'find', time: 0 }, '搜索中继', () => {
      this.setData({ scanning: true })
      clearTimeout(this._scanTimer)
      this._scanTimer = setTimeout(() => {
        if (!this.data.scanning) return
        this.setData({ scanning: false })
        this.addLog('info', '未收到搜索列表，可手动输入中继名')
      }, 10000)
    })
  },
  onReadSnapshot() {
    if (this.data.scope === 'one' && !this.data.waiting) this._manage(true)
  },
  _manage(read) {
    const scope = this.data.scope, target = this._target(), local = scope === 'self', all = scope === 'all'
    const fail = title => wx.showToast({ title, icon: 'none' })
    if (this.data.sending || this.data.scanning) return
    if (!this._link) return fail('蓝牙尚未就绪，请稍后再试')
    if (this.data.waiting) return fail('请等待状态读取完成')
    if (!all && !validName(target)) return fail('请选择或输入中继名')
    if (!local && target === bare(this.data.bleName)) return fail('请改选当前中继')
    let input
    try { input = read ? { cmd: 'read8', value: 1 } : JSON.parse(this.data.cmdText) }
    catch (e) { return fail('请输入正确的指令 JSON') }
    if (!input || typeof input.cmd !== 'string' || !['string','number'].includes(typeof input.value)) return fail('请检查指令和参数')
    const op = input.cmd
    // 明文广播：借当前蓝牙中继把任意明文原样发到 LoRa，不执行、不再走 D| 转发。
    if (op === 'raw') {
      if (!local) return fail('明文广播仅支持当前蓝牙中继')
      if (read) return fail('明文广播不能用于读取')
      const text = typeof input.value === 'string' ? input.value : String(input.value)
      if (!text || !/^[\x20-\x7e]+$/.test(text) || text.length > 31) {
        return fail('明文仅支持可打印 ASCII，最多 31 字节')
      }
      const obj = { cmd: 'raw', value: text, time: 0 }
      const generation = this._generation
      const preview = this.data.cmdText
      const send = () => {
        if (preview !== this.data.cmdText) return fail('指令已变化，请重新确认')
        if (generation !== this._generation || !this.data.useBle || !local) return fail('目标已变化，请重新确认')
        this._sendBle(obj, '明文广播 · ' + text, null)
      }
      wx.showModal({ title: '确认明文广播', content: '将通过「' + target + '」把以下明文发到 LoRa 空口:\n' + text,
        success: res => { if (res.confirm) send() } })
      return
    }
    let v = String(input.value).trim()
    if ((op !== 'filt' && !v) || (v && !/^[a-zA-Z0-9_=,.-]+$/.test(v)) || v.length > 31) return fail('参数为空、过长或含无效字符')
    const common = ['pwr','cent','cfg','cache','dbg','reset']
    if (!common.includes(op) && (all || !['info','ren','freq','rfsw','filt'].includes(op)) && !read) return fail('当前范围不支持该指令')
    if (op === 'filt') {
      if (!local) return fail('数据排除仅支持当前蓝牙中继本机或云端直发')
      if (v && !/^[a-zA-Z0-9_-]{1,7}$/.test(v)) return fail('过滤前缀为 1～7 位字母数字或留空（关闭过滤）')
    }
    if (op === 'ren') {
      const pair = v.split('=')
      if (pair.length === 2 && pair[0] === target) v = pair[1]
      if (!validName(v) || v === target) return fail('请填写不同的新中继名')
    }
    if (op === 'info' && (!/^(?:[0-9]|1[0-3])$/.test(v) ||
          (!local && ['0','2','3'].includes(v)))) return fail('远程请选单项，SIM 信息仅限本机或 DTU')
    const ranges = { pwr: [1, relayIdentity(this.data.bleName).band === '915' ? 22 : 23],
      cache: [10,100], dbg: [0,1], reset: [1,1], freq: [local ? 400 : 405,960], rfsw: [0,1] }
    const range = ranges[op]
    if (range && (!/^(0|[1-9]\d*)$/.test(v) || Number(v) < range[0] || Number(v) > range[1])) return fail('参数范围 ' + range.join('～'))
    if (op === 'cent' && (!/^-?\d+(\.\d+)?,\-?\d+(\.\d+)?$/.test(v) ||
        Math.abs(Number(v.split(',')[0])) > 90 || Math.abs(Number(v.split(',')[1])) > 180)) return fail('请检查纬度和经度')
    if (op === 'cfg') {
      const parts = v.split(','), w = timeWindowCodec.decodeTimeWindow(parts[1]), rx = timeWindowCodec.decodeTimeWindow(parts[2])
      const pulseOk = parts.length === 3 ||
        (parts.length === 4 && /^\d+$/.test(parts[3]) && +parts[3] <= 60)
      if ((parts.length !== 3 && parts.length !== 4) || !/^\d+$/.test(parts[0]) || +parts[0] < 5 || +parts[0] > 60 ||
          !pulseOk || !w || !rx || rx.start < w.start || rx.end > w.end) return fail('请检查周期和接收时间范围')
    }
    const frame = 'R|' + target + '|' + op + '|' + v
    if (!local && frame.length > 33) return fail('超过 LoRa 单包上限，请缩短参数')
    const obj = local ? { cmd: op, value: op === 'ren' ? target + '=' + v : v, time: 0 } :
      { cmd: 'rc', relay: target, op, value: v, time: 0 }
    const text = (all ? '全部同频中继（含本机）' : target) + ' · ' + op + ' ' + v
    const generation = this._generation
    const preview = this.data.cmdText
    const send = () => {
      if (!read && preview !== this.data.cmdText) return fail('指令已变化，请重新确认')
      if (generation !== this._generation || !this.data.useBle || this._target() !== target) return fail('目标已变化，请重新确认')
      this._sendBle(obj, text, () => {
        if (read) {
          this.setData({ waiting: true, relayNote: '等候缓存快照，已有内容为历史记录。' })
          clearTimeout(this._readTimer)
          this._readTimer = setTimeout(() => {
            if (!this.data.waiting) return
            this.setData({ waiting: false, relayNote: '未收到快照。缓存可能为空、已被清理或无线未送达。' })
          }, 20000)
        }
      })
    }
    const warning = { reset: '重启将丢失内存缓存。', cache: '修改容量可能清空或淘汰已有记录。',
      cfg: '工作时段变更可能使中继暂时离线。', freq: '切换频率会重启，同频连接可能中断。',
      ren: '改名后请使用新名称，ESP32 会重启。', rfsw: v === '0' ? '关闭后无法再通过 LoRa 唤醒，请确保能通过 DTU 或现场恢复。' : '' }[op]
    if (all || warning) wx.showModal({ title: '确认操作范围', content: text + '\n' + (warning || '所有直接收到广播的同频中继都将执行。'),
      success: res => { if (res.confirm) send() } })
    else send()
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
        this._aliases = Object.create(null)
        deviceData.recordList.forEach(r => {
          if (r.deviceId && r.rename && r.rename !== '-' && r.rename !== r.deviceId) this._aliases[r.deviceId] = r.rename
        })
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
    const patch = { deviceIndex: idx }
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
    const option = this.data.readinfoOptions[Number(e.currentTarget.dataset.index)]
    if (!option) return
    const idx = Number(option.value)
    if (this.data.useBle && this.data.scope === 'one' && [0,2,3].includes(idx)) {
      wx.showToast({ title: '远程请选单项，SIM 信息仅限本机或 DTU', icon: 'none' })
      return
    }
    this.setData({
      readInfoSheetShow: false,
      readinfoIndex: idx,
      readMenuIndex: Number(e.currentTarget.dataset.index),
      cmdText: JSON.stringify({ cmd: 'info', value: this.data.readinfoValues[idx], time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }),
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
      quickSelected: 20
    })
  },

  onQuickAction() {
    this.setData({ showActionModal: true, quickSelected: 14 })
  },
  // ========== 明文广播（借当前中继把任意明文原样发到 LoRa） ==========
  onQuickRaw() {
    this.setData({ showRawModal: true, rawText: '', quickSelected: 30 })
  },
  // ========== 上报过滤：按当前中继前缀一键屏蔽其它前缀定位器 ==========
  onQuickFilter() {
    const name = this.data.useBle
      ? this.data.bleName
      : (this.data.deviceList[this.data.deviceIndex] || {}).deviceId
    const prefix = relayPrefix(name)
    if (!prefix) {
      wx.showToast({ title: '无法识别中继前缀，请手动输入 filt 指令', icon: 'none' })
      return
    }
    wx.showActionSheet({
      itemList: ['开启过滤（仅上报 ' + prefix + ' 开头，屏蔽其它）', '关闭过滤（全部上报）'],
      success: ({ tapIndex }) => {
        if (tapIndex < 0 || tapIndex > 1) return
        const value = tapIndex === 0 ? prefix : ''
        this.setData({
          quickSelected: 31,
          cmdText: JSON.stringify({ cmd: 'filt', value, time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 })
        })
        this.addLog('info', '已生成过滤指令: ' + (value ? '仅上报 ' + value + ' 开头（屏蔽其它）' : '全部上报（关闭过滤）'))
      }
    })
  },
  onRawTextInput(e) {
    this.setData({ rawText: e.detail.value })
  },
  onRawCancel() {
    this.setData({ showRawModal: false })
  },
  onRawConfirm() {
    const text = String(this.data.rawText || '')
    if (!text) {
      wx.showToast({ title: '请输入要广播的明文', icon: 'none' })
      return
    }
    // 可打印 ASCII（含 | 等），最多 31 字节（CentenCommand.value[32] 限制）
    if (!/^[\x20-\x7e]+$/.test(text) || text.length > 31) {
      wx.showToast({ title: '仅支持可打印 ASCII，最多 31 字节', icon: 'none' })
      return
    }
    this.setData({
      cmdText: JSON.stringify({ cmd: 'raw', value: text, time: 0 }),
      showRawModal: false
    })
    this.addLog('info', '已生成明文广播指令: ' + text)
  },
  _pickBle(cmd, quickSelected, values, labels) {
    const generation = this._generation
    wx.showActionSheet({
      itemList: labels,
      success: ({ tapIndex }) => {
        const value = values[tapIndex]
        if (value === undefined || generation !== this._generation || !this.data.useBle) return
        this.setData({ quickSelected, cmdText: JSON.stringify({ cmd, value, time: 0 }) })
      }
    })
  },
  onQuickTxPower() {
    if (this.data.useBle) {
      const values = [10, 15, 18, 20, 22]
      if (relayIdentity(this.data.bleName).band === '433') values.push(23)
      return this._pickBle('pwr', 16, values, values.map(n => n + ' dBm'))
    }
    this.setData({ cmdText: JSON.stringify({ cmd: 'pwr', value: 20, time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }), quickSelected: 16 })
  },
  // LoRa 频段：433↔915 切换（点击发当前值，再翻转到另一个，按钮显示下一次将发送的值）
  onQuickLoraHz() {
    if (this.data.useBle) return this._pickBle('freq', 28, [433,915], ['433 MHz','915 MHz'])
    const val = this.data.loraHzValue
    this.setData({
      cmdText: JSON.stringify({ cmd: 'freq', value: val, time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }),
      quickSelected: 28,
      loraHzValue: val === 433 ? 915 : 433
    })
  },
  // 缓存条数：20/50/100 三选一，默认100；填入 {"cmd":"cache","value":N} 后由用户点发送
  onQuickCacheLimit() {
    if (this.data.useBle) return this._pickBle('cache', 29, [20,50,100], ['20 条','50 条','100 条'])
    const options = [20, 50, 100]
    wx.showActionSheet({
      itemList: ['20 条', '50 条', '100 条（默认）'],
      success: (res) => {
        const n = options[res.tapIndex]
        if (!n) return
        this.setData({
          cmdText: JSON.stringify({ cmd: 'cache', value: n, time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }),
          quickSelected: 29
        })
      }
    })
  },
  onQuickLoraSw() {
    if (this.data.useBle) return this._pickBle('rfsw', 17, [1,0], ['开启 LoRa','关闭 LoRa'])
    const newVal = this.data.loraSwValue === 0 ? 1 : 0
    this.setData({
      cmdText: JSON.stringify({ cmd: 'rfsw', value: newVal, time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }),
      quickSelected: 17,
      loraSwValue: newVal
    })
  },
  onQuickRelayReboot() {
    this.setData({ cmdText: JSON.stringify({ cmd: 'reset', value: 1, time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }), quickSelected: 18 })
  },
  // ===== WiFi 配网（仅 ESP32 中继，蓝牙直连）=====
  onOpenWifiModal() {
    if (!this.data.useBle || !this.data.bleName) {
      wx.showToast({ title: '请先连接 ESP32 中继蓝牙', icon: 'none' })
      return
    }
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
    const s = ble.getState()
    const deviceId = this.data.bleName
    if (!this.data.useBle || !s.connected || !s.writeDeviceInfo || s.writeDeviceInfo.deviceId !== this._link || !deviceId) {
      wx.showToast({ title: '蓝牙连接已变化，请重新选择', icon: 'none' })
      this.onCloseWifiModal()
      return
    }
    this.setData({ wifiSending: true })
    ble.sendWifiConfig(ssid, pass, () => {
      this.setData({ showWifiModal: false, wifiSending: false })
      this.addLog('info', 'WiFi 配网已下发并缓存为当前中继专属配置 · ' + ssid)
      wx.showToast({ title: '已下发配网，并缓存为当前中继专属配置', icon: 'none', duration: 2000 })
    }, () => {
      this.setData({ wifiSending: false })
      this.addLog('error', 'WiFi 配网发送失败')
      wx.showToast({ title: '发送失败', icon: 'error' })
    })
  },
  // 绑定IMU卡：value 就是当前选中的目标设备名（如 v3-108），
  // 点击后自动填入，用户仍可在文本框里修改后再发送
  onQuickBindImu() {
    const device = this.data.deviceList[this.data.deviceIndex]
    this.setData({
      cmdText: JSON.stringify({ cmd: 'bind', value: device ? device.deviceId : '', time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }),
      quickSelected: 24
    })
  },
  // 修改设备名：value 格式为 "目标设备名=新设备名"（如 v3-0=v3-5），
  // 点击后填入可编辑模板，用户把两端改成实际名字后再点发送
  onQuickRelayName() {
    if (this.data.useBle) {
      const generation = this._generation
      wx.showModal({ title: '设置中继新名称', editable: true, placeholderText: '1～15 位字母、数字、短横线或下划线',
        success: res => {
          if (!res.confirm || generation !== this._generation) return
          const value = String(res.content || '').trim()
          if (!validName(value) || value === this._target()) {
            wx.showToast({ title: '请检查中继新名称', icon: 'none' })
            return
          }
          this.setData({ quickSelected: 25, cmdText: JSON.stringify({ cmd: 'ren', value, time: 0 }) })
        } })
      return
    }
    this.setData({
      cmdText: JSON.stringify({ cmd: 'ren', value: 'v0-0=v0-0', time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }),
      quickSelected: 25
    })
  },
  onQuickConfig() {
    if (this.data.useBle) {
      this.setData({ quickSelected: 19 })
      this._openConfigModal(null)
      return
    }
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
      if (that.data.useBle || !that.data.showConfigModal) return // 弹框已被关闭则忽略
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
    const win = this._configWindowPatch(
      d.configWorkStart !== undefined ? d.configWorkStart : 0,
      d.configWorkEnd !== undefined ? d.configWorkEnd : 24,
      d.configRecvStart !== undefined ? d.configRecvStart : 0,
      d.configRecvEnd !== undefined ? d.configRecvEnd : 24
    )
    this.setData(Object.assign({
      showConfigModal: true,
      configPeriodIndex: pIdx,
      configPulseIndex: Math.max(0, this.data.configPulseMinutes.indexOf(
        d.configPulseMin !== undefined ? d.configPulseMin : 0))
    }, win))
  },

  // 接收时间必须落在开机时间范围内：开机时间变化时重算接收时间选项，
  // 原接收窗口若仍完全在新开机时间内则保留，否则跟随开机时间同步变化。
  _configWindowPatch(workStart, workEnd, recvStart, recvEnd) {
    let ws = Math.max(0, Math.min(23, Number(workStart) || 0))
    let we = Math.max(0, Math.min(24, Number(workEnd) || 0))
    // 结束填 24 代表 23:59，编码要求 start < 23
    if (ws >= (we >= 24 ? 23 : we)) {
      if (ws >= 23) { ws = 22; we = 24 }
      else we = Math.min(24, ws + 1)
    }
    const recvStartRange = []
    for (let h = ws; h <= Math.min(22, we - 1); h++) recvStartRange.push(h)
    const recvEndRange = []
    for (let h = ws + 1; h <= we; h++) recvEndRange.push(h)
    const rs = Number(recvStart), re = Number(recvEnd)
    let start = rs, end = re
    if (!Number.isInteger(rs) || !Number.isInteger(re) || rs < ws || re > we ||
        rs >= re || rs > 22 || recvStartRange.indexOf(rs) < 0 || recvEndRange.indexOf(re) < 0) {
      start = ws
      end = we
    }
    const si = Math.max(0, recvStartRange.indexOf(start))
    const ei = Math.max(0, recvEndRange.indexOf(end))
    return {
      configWorkStart: ws, configWorkEnd: we,
      configRecvStartRange: recvStartRange, configRecvEndRange: recvEndRange,
      configRecvStartIndex: si, configRecvEndIndex: ei,
      configRecvStart: recvStartRange[si], configRecvEnd: recvEndRange[ei]
    }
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

    // 第4段可选：非工作时段每小时接收窗口分钟数（0/3/5）
    let pulseMin = 0
    if (segs.length >= 4) {
      const pm = parseInt(segs[3], 10)
      if (pm === 3 || pm === 5) pulseMin = pm
    }

    // end=23 代表 23:59，弹框结束时间回填为 24（对应"当天最后一刻"）
    return {
      configPeriod: String(isNaN(period) || period < 5 ? 10 : (period > 60 ? 60 : period)),
      configWorkStart: workWin.start,
      configWorkEnd: workWin.end === 23 ? 24 : workWin.end,
      configRecvStart: recvWin.start,
      configRecvEnd: recvWin.end === 23 ? 24 : recvWin.end,
      configPulseMin: pulseMin
    }
  },

  // ===== 配置下发弹框交互 =====
  // 上报周期用滚轮选择（不用键盘，iOS 上键盘会干扰后续 picker 操作）
  onConfigPeriodChange(e) {
    this.setData({ configPeriodIndex: parseInt(e.detail.value, 10) })
  },

  onConfigWorkStartChange(e) {
    this.setData(this._configWindowPatch(
      parseInt(e.detail.value, 10), this.data.configWorkEnd,
      this.data.configRecvStart, this.data.configRecvEnd))
  },

  onConfigWorkEndChange(e) {
    this.setData(this._configWindowPatch(
      this.data.configWorkStart, parseInt(e.detail.value, 10),
      this.data.configRecvStart, this.data.configRecvEnd))
  },

  onConfigRecvStartChange(e) {
    const idx = parseInt(e.detail.value, 10) || 0
    const start = this.data.configRecvStartRange[idx]
    const endRange = this.data.configRecvEndRange
    let ei = endRange.indexOf(Math.max(start + 1, this.data.configRecvEnd))
    if (ei < 0) ei = endRange.length - 1
    this.setData({
      configRecvStartIndex: idx, configRecvStart: start,
      configRecvEndIndex: ei, configRecvEnd: endRange[ei]
    })
  },

  onConfigRecvEndChange(e) {
    const idx = parseInt(e.detail.value, 10) || 0
    const end = this.data.configRecvEndRange[idx]
    const startRange = this.data.configRecvStartRange
    let si = startRange.indexOf(Math.min(this.data.configRecvStart, Math.min(22, end - 1)))
    if (si < 0) si = startRange.length - 1
    this.setData({
      configRecvEndIndex: idx, configRecvEnd: end,
      configRecvStartIndex: si, configRecvStart: startRange[si]
    })
  },

  onConfigPulseChange(e) {
    this.setData({ configPulseIndex: parseInt(e.detail.value, 10) || 0 })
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
    if (!recvCode || this.data.configRecvStart < this.data.configWorkStart ||
        this.data.configRecvEnd > this.data.configWorkEnd) {
      wx.showToast({ title: '接收时间需在开机时间范围内且持续≥1小时', icon: 'none' })
      return
    }

    let value = period + ',' + workCode + ',' + recvCode
    const pulseMin = this.data.configPulseMinutes[this.data.configPulseIndex] || 0
    if (pulseMin > 0) {
      value += ',' + pulseMin
    }

    this.setData({
      cmdText: JSON.stringify({ cmd: 'cfg', value, time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }),
      showConfigModal: false
    })
    this.addLog('info', '已生成配置指令: ' + value)
  },
  onQuickDebug() {
    if (this.data.useBle) return this._pickBle('dbg', 4, [1,0], ['Debug 1','Debug 0'])
    const newVal = this.data.debugValue === 0 ? 1 : 0
    this.setData({
      cmdText: JSON.stringify({ cmd: 'dbg', value: newVal, time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }),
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
      cmdText: JSON.stringify({ cmd: 'act', value, time: this.data.useBle ? 0 : Number(this.data.cmdTime) || 0 }),
      showActionModal: false
    })
  },

  onActionCancel() {
    this.setData({ showActionModal: false })
  },

  noop() {},

  // ========== 发送指令 ==========
  onSend() {
    if (this.data.useBle) return this._manage(false)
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
        wx.showToast({ title: '获取信息编号为 0～13', icon: 'none' })
        return
      }
      if (cmdObj && cmdObj.cmd === 'batch') {
        wx.showToast({ title: '请在设备DTU指令页选择全部定位器', icon: 'none' })
        return
      }
      if (cmdObj && cmdObj.cmd === 'filt') {
        const v = cmdObj.value === undefined ? '' : String(cmdObj.value)
        if (v && !/^[a-zA-Z0-9_-]{1,7}$/.test(v)) {
          wx.showToast({ title: '过滤前缀为 1～7 位字母数字或留空（关闭过滤）', icon: 'none' })
          return
        }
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
        if (msgObj.cmd === 'info') {
          that.addLog('info', targetDeviceId + ' 查询已提交，请稍后在首页中继设备信息中查看。')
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
