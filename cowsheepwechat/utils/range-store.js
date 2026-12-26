// 按账号和部署起点隔离。第一次正式部署之前仅在内存试算，不写入农场库。
// 两个轮换文件，保留上一份有效数据。写完并且成功切换索引后，才读取新文件。
const VERSION = 1
function owner() {
  const app = getApp()
  return String(app && app.getWechatId ? app.getWechatId() || '' : '')
}
function storageKey() { return 'rangeDeployment_' + owner() }
function startTime() {
  const value = Number(wx.getStorageSync(storageKey()))
  return Number.isFinite(value) && value > 0 ? value : 0
}
function setStart(start) {
  if (!owner()) throw new Error('当前账号不可用')
  wx.setStorageSync(storageKey(), start)
}
function slotKey() { return 'rangeSlot_' + owner() }
function file(slot) {
  return wx.env.USER_DATA_PATH + '/farm_samples_' + encodeURIComponent(owner()).replace(/\./g, '%2E') + '_' + slot + '.json'
}
function read(start) {
  if (!start || !owner()) return []
  const slot = Number(wx.getStorageSync(slotKey())) === 1 ? 1 : 0
  const fs = wx.getFileSystemManager()
  for (const n of [slot, 1 - slot]) {
    const path = file(n)
    try { fs.accessSync(path) } catch (err) { continue }
    try {
      const saved = JSON.parse(fs.readFileSync(path, 'utf8'))
      if (saved.version === VERSION && saved.start === start && Array.isArray(saved.points)) return saved.points
    } catch (err) {
      if (n !== slot) throw err
      try { fs.accessSync(file(1 - slot)) } catch (_) { throw err }
    }
  }
  return []
}
function save(start, points) {
  if (!start || !owner() || start !== startTime() || !points.length) return
  const slot = Number(wx.getStorageSync(slotKey())) === 1 ? 0 : 1
  wx.getFileSystemManager().writeFileSync(file(slot), JSON.stringify({ version: VERSION, start, points }), 'utf8')
  wx.setStorageSync(slotKey(), slot)
}
module.exports = { startTime, setStart, read, save, owner }
