// 中继 WiFi 配网共用逻辑：获取当前手机连接的 WiFi 名、构造配网命令、生成反馈文案。

// 尝试读取手机当前连接的 WiFi 名称（SSID）。
// 微信小程序需 startWifi + 定位授权，iOS 通常拿不到；拿不到时返回空字符串，
// 由页面提示用户手动填写，不阻断配网流程。
function getCurrentWifiSsid(callback) {
  const done = (ssid) => callback(ssid || '')
  try {
    if (typeof wx.startWifi !== 'function' || typeof wx.getConnectedWifi !== 'function') {
      done('')
      return
    }
    wx.startWifi({
      success: () => {
        wx.getConnectedWifi({
          success: (res) => {
            const w = res && res.wifi
            done(w && w.SSID ? w.SSID : '')
          },
          fail: () => done('')
        })
      },
      fail: () => done('')
    })
  } catch (e) {
    done('')
  }
}

// 构造 ESP32 配网命令：ssid/pass 走原始帧字段（value 仅 32 字节装不下）。
function buildWifiCommand(ssid, pass, deviceId) {
  return JSON.stringify({
    cmd: 'wifi',
    ssid: String(ssid || ''),
    pass: String(pass || ''),
    deviceId: deviceId || '',
    time: 0
  })
}

// 把 [WIFI] 回报转成弹窗标题与内容；返回 null 表示无需弹窗。
function feedbackOf(status) {
  if (!status) return null
  const ssid = status.ssid ? '「' + status.ssid + '」' : ''
  const detail = status.detail || ''
  if (status.state === 'connected') {
    return {
      ok: true,
      title: 'WiFi 连接成功',
      content: '中继已连接 ' + ssid + '\nIP：' + (detail || '已获取')
    }
  }
  if (status.state === 'connecting') {
    return {
      ok: null,
      title: '正在连接 WiFi',
      content: '中继正在连接 ' + ssid + '，请稍候…'
    }
  }
  if (status.state === 'failed') {
    const reason = { 'no-ap': '未找到该 WiFi 网络', 'auth': '密码错误或认证失败', 'timeout': '连接超时' }[detail] || detail || '连接失败'
    return {
      ok: false,
      title: 'WiFi 连接失败',
      content: ssid + reason + '\n请检查 WiFi 名称与密码后重试。'
    }
  }
  if (status.state === 'disconnected') {
    return {
      ok: false,
      title: 'WiFi 已断开',
      content: ssid + '已断开，中继会尝试自动重连。'
    }
  }
  return null
}

module.exports = { getCurrentWifiSsid, buildWifiCommand, feedbackOf }
