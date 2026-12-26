// 农场唯一标识来自服务器 wechatid。同一农场的不同登录名共享指纹。
// 不采用地图中心、昵称、密码或者可变登录时间作为存储标识。
function context() {
  const app = typeof getApp === 'function' && getApp()
  if (!app || typeof app.isLoggedIn !== 'function' || !app.isLoggedIn() ||
      typeof app.getWechatId !== 'function') return null
  const raw = app.getWechatId()
  const wid = raw == null ? '' : String(raw).trim()
  const g = app.globalData || {}
  const info = g.loginInfo || {}
  const user = String(info.username || '').trim()
  const data = g.serverData && g.serverData.data
  const pk = data && data.primaryKey
  const name = Array.isArray(pk) && pk.find(p => p && (p.name || p.columnName) === 'username')
  const serverUser = name ? String(name.value != null ? name.value : name.columnValue || '').trim() : ''
  if (serverUser && user && serverUser !== user) return null
  const username = serverUser || user
  if (!username || !wid || info.isLoggedIn === false || wid === '-') return null
  return { key: 'wid:' + wid, wid, username, legacy: 'farm2:' + JSON.stringify([username, wid]) }
}
function owner() {
  const c = context()
  return c ? c.key : ''
}
function filePart(key) {
  if (!key) throw new Error('无法确认农场账号')
  // 避免大小写不敏感的文件系统把两个只差大小写的账号视为同一个文件。
  return encodeURIComponent(key).replace(/%[0-9A-F]{2}|[A-Z.]/g, c =>
    c.length === 3 ? c : '%' + c.charCodeAt(0).toString(16))
}
function same(c) { return !!c && c.key === owner() }
// v3 / v30 前缀在搜索接口中可能重叠，使用报文中的实际终端号核对。
// 对非前缀式的设备命名保留原接口的账号过滤行为。
function accepts(c, id) {
  if (!c) return false
  const match = /^(v\d+)-/i.exec(String(id || ''))
  return !match || !/^v\d+$/i.test(c.wid) || match[1].toLowerCase() === c.wid.toLowerCase()
}
module.exports = { context, owner, same, filePart, accepts }
