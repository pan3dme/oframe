const farm = require('../../utils/farm-scope.js')
const dataCache = require('../../config/data-cache.js')
const ble = require('../../utils/ble-manager.js')
const records = require('../../utils/relay-records.js')
const display = require('../../utils/record-display.js')

const PAGE = 20
const PER_SCREEN = 60

Page({
  data: {
    relay: '', alias: '', channel: 'cloud', includeSelf: false, showConverted: true,
    type: 0, types: [{ id: 0, label: '全部' }, { id: 1, label: '定位' },
      { id: 2, label: '对时' }, { id: 6, label: '配置' }, { id: 8, label: '状态' }],
    choices: [{ id: '', label: '全部设备' }], selected: 0, sourceId: '',
    rows: [], shown: 0, devices: 0, busy: false, more: false, refreshing: false,
    error: '', blocked: '', anchor: '', section: 0, chunks: 1
  },

  onLoad(options) {
    this.ctx = farm.context()
    this.seq = 0
    this.all = []
    this.names = Object.create(null)
    const relay = options.deviceId || ''
    if (!this.allowed() || !records.belongs(this.ctx.wid, relay)) return this.block()
    this.setData({ relay, busy: true, showConverted: display.showConverted() })
    dataCache.getDeviceList(result => {
      if (this.disposed) return
      if (!this.allowed() || (result && result.farm && result.farm !== this.ctx.key)) return this.block()
      const list = result && result.recordList || []
      const current = list.find(r => r.deviceId === relay)
      if (!current) return this.block('找不到这台中继，请返回设备列表刷新')
      if (!records.isRelay(current)) return this.block('这台设备不是中继')
      list.forEach(r => {
        if (records.belongs(this.ctx.wid, r.deviceId)) this.names[r.deviceId] = r.rename === '-' ? '' : r.rename || ''
      })
      this.setData({ alias: this.names[relay] || '' })
      this.ready = true
      this.reload()
    })
  },

  allowed() {
    return !this.disposed && farm.same(this.ctx) && getApp().getUserLevel() <= 1
  },
  block(message) {
    this.seq++
    this.ready = false
    this.all = []
    this.names = Object.create(null)
    this.cursor = ''
    if (this.task && this.task.abort) this.task.abort()
    this.setData({ rows: [], choices: [], alias: '', relay: '', sourceId: '', more: false, shown: 0, devices: 0, busy: false, refreshing: false, blocked: message || '账号或权限已变化，请返回设备列表重新选择' })
  },
  onShow() {
    if (this.ctx && !this.allowed()) return this.block()
    // 设置页切换「显示转换」后返回时，立即按新开关重算对时/配置报文
    const showConverted = display.showConverted()
    if (showConverted !== this.data.showConverted) {
      this.setData({ showConverted })
      if (this.ready && this.all.length) this.render(this.data.section)
    }
  },
  onUnload() {
    this.disposed = true
    this.seq++
    if (this.task && this.task.abort) this.task.abort()
  },

  _filters() {
    return { wid: this.ctx.wid, relay: this.data.relay, includeSelf: this.data.includeSelf,
      type: this.data.type, sourceId: this.data.sourceId }
  },
  updateChoices() {
    const choices = [{ id: '', label: '全部设备' }]
    Object.keys(this.names).filter(id => this.data.includeSelf || id !== this.data.relay)
      .sort((a, b) => a.localeCompare(b)).forEach(id => {
        const alias = this.names[id]
        choices.push({ id, label: id + (alias ? ' · ' + alias : '') + (id === this.data.relay ? '（本机）' : '') })
      })
    this.setData({ choices, selected: Math.max(0, choices.findIndex(x => x.id === this.data.sourceId)) })
  },
  onType(e) {
    const type = Number(e.currentTarget.dataset.id)
    if (type !== this.data.type) this.change({type})
  },
  onChannel(e) {
    const channel = e.currentTarget.dataset.id
    if (channel !== this.data.channel) this.change({channel})
  },
  onSelf(e) {
    const includeSelf = e.detail.value
    this.change({includeSelf, sourceId: !includeSelf && this.data.sourceId === this.data.relay ? '' : this.data.sourceId})
  },
  onDevice(e) {
    const choice = this.data.choices[Number(e.detail.value)]
    if (choice && choice.id !== this.data.sourceId) this.change({sourceId:choice.id})
  },
  change(patch) {
    if (!this.ready) return
    this.setData(patch)
    this.reload()
  },
  refresh() {
    if (!this.ready || this.data.refreshing) return
    this.setData({refreshing:true})
    this.reload(true)
  },
  reload(keep) {
    if (!this.allowed()) return this.block()
    this.seq++
    if (this.task && this.task.abort) this.task.abort()
    if (!keep) {
      this.all = []
      this.cursor = ''
      this.setData({rows:[], more:false, shown:0, devices:0, section:0, chunks:1, refreshing:false})
    }
    this.updateChoices()
    if (this.data.channel === 'ble') {
      this.all = records.cached(ble, this.ctx, this._filters(), this.names)
      this.cursor = ''
      this.render(0, true)
    } else {
      this.load(false)
    }
  },
  loadMore() {
    if (!this.data.busy && this.data.more) this.load(true)
  },
  retry() {
    if (this.data.busy) return
    if (this.retryMore) this.loadMore()
    else this.reload(true)
  },
  load(append) {
    if (!this.allowed()) return this.block()
    const seq = ++this.seq
    const filter = this._filters()
    const start = append ? this.cursor : ''
    this.setData({busy:true, error:''})
    const fail = msg => {
      if (this.disposed || seq !== this.seq) return
      if (!this.allowed()) return this.block()
      this.retryMore = append
      this.setData({busy:false, refreshing:false, error:msg || '云端读取失败，请重试或查看蓝牙缓存'})
    }
    this.task = wx.request({
      url:getApp().globalData.api_device_Url, method:'POST', timeout:15000,
      data:{action:'getRelayLogs', info:{wechatid:filter.wid, deviceId:filter.relay, type:filter.type,
        sourceId:filter.sourceId, includeSelf:filter.includeSelf, limit:PAGE, cursor:start}},
      success:res => {
        if (this.disposed || seq !== this.seq) return
        if (!this.allowed()) return this.block()
        const d = res.data
        if (res.statusCode !== 200 || !d || d.status !== 'success' || !Array.isArray(d.data)) return fail(d && d.msg)
        if (d.hasMore && (!d.nextCursor || d.nextCursor === start)) return fail('翻页位置已失效，请下拉刷新')
        const list = append ? this.all : []
        const seen = new Set(list.map(r => r.key))
        const before = list.length
        d.data.forEach(row => {
          const item = records.normalize(row, filter, this.names)
          if (item && !seen.has(item.key)) { seen.add(item.key); list.push(item) }
        })
        this.all = list
        this.cursor = d.hasMore ? d.nextCursor : ''
        this.render(list.length > before ? Math.floor(before / PER_SCREEN) : this.data.section, !append)
      },
      fail:() => fail()
    })
  },
  // 分段渲染，避免长时间翻页后整批日志超出单次 setData 的大小限制。
  render(section, reset) {
    if (!this.allowed()) return this.block()
    const chunks = Math.max(1, Math.ceil(this.all.length / PER_SCREEN))
    section = Math.max(0, Math.min(chunks - 1, section))
    const ids = new Set(this.all.map(r => r.id))
    ids.forEach(id => { if (!(id in this.names)) this.names[id] = '' })
    this.updateChoices()
    const anchor = reset || section !== this.data.section
      ? (this.data.anchor === 'beginA' ? 'beginB' : 'beginA') : this.data.anchor
    const bgColor = display.devicePastel(this.data.relay)
    const showConv = this.data.showConverted
    const rows = this.all.slice(section * PER_SCREEN, (section + 1) * PER_SCREEN)
      .map(r => Object.assign({}, r, {
        bgColor,
        nameColor: display.deviceColor(r.id),
        // 对时(2)/配置(6)按全局「显示转换」开关换算；原始报文仍在 r.raw，查看位置使用原始值
        displayLorastr: display.buildDisplayLorastr(r.raw, r.tag, showConv)
      }))
    this.setData({anchor, rows,
      section, chunks, shown:this.all.length, devices:ids.size, more:!!this.cursor, busy:false, refreshing:false, error:''})
  },
  prevSection() { if (!this.data.busy) this.render(this.data.section - 1) },
  nextSection() { if (!this.data.busy) this.render(this.data.section + 1) },
  // 点击转发记录：与设备记录一致，定位(1)/跟踪(5)点击整张卡片跳转同一个定位地图页
  onRecordTap(e) {
    if (!this.allowed()) return this.block()
    const r = this.data.rows[e.currentTarget.dataset.index]
    if (!r || (r.tag !== '1' && r.tag !== '5')) return
    const point = records.coordinates(r.raw, r.upDateDevice || this.data.relay)
    if (!point) {
      wx.showToast({ title: '该记录无有效坐标', icon: 'none' })
      return
    }
    const { lat, lng } = point
    wx.navigateTo({
      url: '/pages/location-map/location-map' +
        '?lat=' + lat +
        '&lng=' + lng +
        '&deviceId=' + encodeURIComponent(r.id || '') +
        '&time=' + encodeURIComponent(r.time || '') +
        '&lorastr=' + encodeURIComponent(r.raw || '') +
        '&upDateDevice=' + encodeURIComponent(r.upDateDevice || this.data.relay || '')
    })
  }
})
