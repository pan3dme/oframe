// features.js
const API_URL = getApp().globalData.api_device_Url
const dataCache = require('../../config/data-cache.js')
 
Page({
  data: {
    receivedMsg: '',
    showInsertModal: false,
    insertDeviceId: '',
    insertLorastr: '',
    deviceIdOptions: ['v4-1'],
    selectedDeviceIndex: 0,
    // 功能按钮：minLevel = 显示所需的最大 level（用户 level <= minLevel 才显示）
    // 道路管理/地名管理/连接蓝牙/设置 需 level<=2；其余需 level<=1
    featureBtns: [{
        id: 1,
        label: '最近10条记录',
        minLevel: 1
      },
      {
        id: 2,
        label: '上报设备LORA',
        minLevel: 1
      },
      {
        id: 3,
        label: '设置',
        minLevel: 2
      },
      {
        id: 4,
        label: '管理牛羊',
        minLevel: 1
      },
      {
        id: 5,
        label: '道路管理',
        minLevel: 2
      },
      {
        id: 6,
        label: '地名管理',
        minLevel: 2
      },
      {
        id: 7,
        label: '连接蓝牙',
        minLevel: 2
      },
      {
        id: 8,
        label: '道路优化',
        minLevel: 1
      },
      {
        id: 9,
        label: 'DTU发送指令',
        minLevel: 1
      },
      {
        id: 10,
        label: '电量走势',
        minLevel: 1
      },
      {
        id: 11,
        label: '数据分析',
        minLevel: 1
      },
    ],
    // 按用户 level 过滤后的可见按钮列表（wxml 渲染用）
    visibleFeatureBtns: []
  },

  onLoad() {
  },

  onShow() {
    // 同步自定义 tabBar 选中态（功能为第 3 个 tab，下标 2）
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 2 })
    }
    this._applyLevelFilter()
  },

  // 按用户 level 过滤功能按钮：level <= minLevel 才显示
  _applyLevelFilter() {
    let userLevel = 99
    try {
      const app = getApp()
      if (app && typeof app.getUserLevel === 'function') userLevel = app.getUserLevel()
    } catch (e) { /* ignore */ }
    const visible = this.data.featureBtns.filter(btn => userLevel <= btn.minLevel)
    this.setData({ visibleFeatureBtns: visible })
  },

  // 功能按钮事件
  onFeatureTap(e) {
    // dataset 里的 id 可能是数字或数字字符串，统一转成数字再比较
    const id = Number(e.currentTarget.dataset.id)
    console.log('功能按钮 ' + id + ' 被点击')

    if (id === 1) {
      // 最近10条记录 — 跳转到云端记录页
      wx.navigateTo({ url: '/pages/cloud-records/cloud-records' })
    } else if (id === 2) {
      // 插入一条记录 — 先从缓存获取设备列表，再弹出选择框
      dataCache.getDeviceList((deviceData) => {
        const idSet = new Set()
        if (deviceData && deviceData.recordList) {
          deviceData.recordList.forEach(record => {
            if (record.deviceId && record.deviceId !== '-') idSet.add(record.deviceId)
          })
        }
        const options = idSet.size > 0 ? Array.from(idSet).sort() : ['v4-1']
        const defaultId = options[0]
        this.setData({
          showInsertModal: true,
          deviceIdOptions: options,
          selectedDeviceIndex: 0,
          insertDeviceId: defaultId,
          insertLorastr: '2|v4-6|2026/07/18 23:02:24.938|1.0|4.4|13'
        })
      })

    } else if (id === 3) {
      // 设置 → 跳转设置页面
      wx.navigateTo({ url: '/pages/settings/settings' })
    } else if (id === 4) {
      // 管理牛羊 - 跳转管理页面
      wx.navigateTo({
        url: '/pages/livestock/livestock'
      })
    } else if (id === 5) {
      // 道路管理
      wx.navigateTo({ url: '/pages/road/road' })
    } else if (id === 6) {
      // 地名管理
      wx.navigateTo({ url: '/pages/places/places' })
    } else if (id === 7) {
      // 连接蓝牙 - 跳转蓝牙页面
      wx.navigateTo({
        url: '/pages/bluetooth/bluetooth'
      })
    } else if (id === 8) {
      // 道路优化
      wx.navigateTo({ url: '/pages/road-optimize/road-optimize' })
    } else if (id === 9) {
      // DTU发送指令
      wx.navigateTo({ url: '/pages/dtu-cmd/dtu-cmd' })
    } else if (id === 10) {
      // 电量走势
      wx.navigateTo({
        url: '/pages/battery-chart/battery-chart',
        fail: (err) => {
          console.error('[电量走势] 跳转失败:', JSON.stringify(err))
          wx.showToast({ title: '跳转失败: ' + (err && err.errMsg ? err.errMsg : '未知'), icon: 'none', duration: 3000 })
        }
      })
    } else if (id === 11) {
      // 数据分析
      wx.navigateTo({ url: '/pages/data-analysis/data-analysis' })
    }
  },

  // ========== 插入记录弹窗 ==========
  onDevicePickerChange(e) {
    const idx = parseInt(e.detail.value)
    this.setData({
      selectedDeviceIndex: idx,
      insertDeviceId: this.data.deviceIdOptions[idx]
    })
  },
  onInsertLorastrInput(e) {
    this.setData({ insertLorastr: e.detail.value })
  },
  onInsertClose() {
    this.setData({ showInsertModal: false })
  },
  onInsertConfirm() {
    const deviceId = this.data.insertDeviceId.trim()
    const lorastr = this.data.insertLorastr.trim()
    if (!deviceId) {
      wx.showToast({ title: '请输入设备ID', icon: 'none' })
      return
    }
    if (!lorastr) {
      wx.showToast({ title: '请输入LoRa数据', icon: 'none' })
      return
    }
    this.setData({ showInsertModal: false })
    wx.showLoading({ title: '插入中...' })
    wx.request({
      url: API_URL,
      method: 'POST',
      data: {
        action: 'insertlog',
        info: {
          deviceId: deviceId,
          lorastr: lorastr,
          // lorastr: "2|v4-6|2026/07/18 23:02:24.938|1.0|4.4|13",
          upDateDevice:"wechat",
          time: getApp().formatTime(),
          rssi:  "0",
          snr:  "0",
          wechatid: getApp().getWechatId()
        }

      },
      success: (res) => {
        wx.hideLoading()
        console.log(JSON.stringify(res.data))
        wx.showToast({ title: '插入成功', icon: 'success', duration: 1500 })
        this.setData({
          receivedMsg: JSON.stringify(res.data)
        })
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('插入失败:', err)
        wx.showToast({ title: '插入失败', icon: 'error', duration: 2000 })
      }
    })
  },

})