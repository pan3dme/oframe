// 单文件快照：第一行只有版本、部署起点和校验信息，第二行是指纹。
// 轮换四个槽，查版本时用 Range 读取文件开头。无需 ListBucket，也不另传清单。
const oss = require('./oss-upload.js')
const { mergeCuts } = require('./relay-change.js')
const SLOTS = 4
const MAX = 8 * 1024 * 1024
const validId = id => typeof id === 'string' && !!id && id.length <= 64 && !/[\s|]/.test(id) &&
  !Object.prototype.hasOwnProperty.call(Object.prototype, id)
const inRange = (x, a, b) => Number.isFinite(x) && x >= a && x <= b
const validTs = t => Number.isSafeInteger(t) && t >= Date.UTC(2020, 0, 1) && t <= Date.now() + 15 * 3600000
const ascii = value => JSON.stringify(value).replace(/[^\x20-\x7e]/g, c =>
  '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4))
const scope = owner => oss.rangeDigest('farm-account-v2/' + encodeURIComponent(owner))
const key = (owner, slot) => 'range-backups/v1/' + scope(owner) + '/' + slot + '.jsonl'
const invalid = () => new Error('备份内容校验失败')

function validPoint(p, start) {
  if (!p || !validId(p.id) || (p.type !== '1' && p.type !== '5') ||
      !validTs(p.ts) || p.ts < start || !inRange(p.lat, 1, 80) || !inRange(p.lng, 70, 140) ||
      p.ambiguous || p.reused || !p.rx || typeof p.rx !== 'object' || Array.isArray(p.rx) ||
      !Array.isArray(p.missing) || !p.missing.every(validId) ||
      (p.stars != null && !inRange(p.stars, 4, 99)) ||
      (p.waitBound != null && !inRange(p.waitBound, 0, 604))) return false
  let count = 0
  for (const k of Object.keys(p.rx)) {
    const v = p.rx[k]
    if (!validId(k) || !v || (v.r != null && !inRange(v.r, -150, -1)) ||
        (v.s != null && !inRange(v.s, -40, 40))) return false
    if (v.r != null) count++
  }
  return count > 0
}
function pack(owner, start, points, time, cuts = {}) {
  if (!owner || !validTs(start) || (!points.length && !Object.keys(cuts).length) || points.length > 6000 ||
      !points.every(p => validPoint(p, start))) throw invalid()
  const body = ascii({ points, cuts: mergeCuts(cuts) })
  if (body.length > MAX - 512) throw new Error('指纹库超过备份大小限制')
  const meta = { v: 2, moved: Object.keys(cuts).length > 0, account: scope(owner), start, time, count: points.length, hash: oss.rangeDigest(body) }
  return { meta, text: JSON.stringify(meta) + '\n' + body }
}
function parse(owner, slot, text, headerOnly) {
  const pos = text.indexOf('\n')
  if (pos < 1 || pos > 510 || text.length > MAX) throw invalid()
  const meta = JSON.parse(text.slice(0, pos))
  if (!meta || ![1,2].includes(meta.v) || meta.account !== scope(owner) || !validTs(meta.start) ||
      !validTs(meta.time) || !Number.isInteger(meta.count) || !inRange(meta.count, meta.v === 2 ? 0 : 1, 6000) ||
      !/^[0-9a-f]{40}$/.test(meta.hash)) throw invalid()
  meta.slot = slot
  if (headerOnly) return meta
  const body = text.slice(pos + 1)
  if (oss.rangeDigest(body) !== meta.hash) throw invalid()
  const data = JSON.parse(body)
  const points = meta.v === 1 ? data : data.points
  const cuts = mergeCuts(meta.v === 1 ? {} : data.cuts)
  if (!Array.isArray(points) || (!points.length && !Object.keys(cuts).length) || points.length !== meta.count || !points.every(p => validPoint(p, meta.start))) throw invalid()
  return { meta, points, cuts }
}
function removeTemp(path) {
  if (path) try { wx.getFileSystemManager().unlinkSync(path) } catch (_) {}
}
function download(owner, slot, headerOnly) {
  return new Promise((resolve, reject) => {
    wx.downloadFile({
      url: oss.rangeReadUrl(key(owner, slot)),
      header: headerOnly ? { Range: 'bytes=0-255', 'Cache-Control': 'no-cache' } : { 'Cache-Control': 'no-cache' },
      timeout: 20000,
      success(r) {
        try {
          const fs = wx.getFileSystemManager()
          const path = r.tempFilePath
          if (r.statusCode === 404) {
            // 只有明确的 NoSuchKey 才是空槽。拒绝把域名错误、无权限当成空云库。
            if (path && /<Code>NoSuchKey<\/Code>/.test(fs.readFileSync(path, 'utf8'))) return resolve(null)
            return reject(new Error('无法确认备份目录'))
          }
          if (r.statusCode !== 200 && !(headerOnly && r.statusCode === 206)) {
            return reject(new Error('OSS 读取失败 ' + r.statusCode))
          }
          if (fs.statSync && fs.statSync(path).size > MAX) throw invalid()
          const raw = fs.readFileSync(path, 'utf8')
          try { resolve(parse(owner, slot, raw, headerOnly)) }
          catch (_) { resolve({ corrupt: true, slot }) }
        } catch (_) { reject(new Error('本地读取备份失败')) }
        finally { removeTemp(r.tempFilePath) }
      },
      fail() { reject(new Error('未连接云端，请检查网络和下载域名')) }
    })
  })
}
async function inspect(owner) {
  const results = await Promise.all(Array.from({ length: SLOTS }, (_, i) => download(owner, i, true)))
  const records = results.filter(x => x && !x.corrupt).sort((a, b) => b.time - a.time || b.slot - a.slot)
  return { records, damaged: results.some(x => x && x.corrupt), free: results.indexOf(null) }
}
async function fetchSnapshot(owner, meta) {
  if (!meta || meta.account !== scope(owner)) throw invalid()
  const copy = await download(owner, meta.slot, false)
  if (!copy || copy.corrupt) throw invalid()
  if (copy.meta.hash !== meta.hash || copy.meta.start !== meta.start || copy.meta.time !== meta.time) {
    throw new Error('云端版本已变化，请重新同步')
  }
  return { points: copy.points, cuts: copy.cuts }
}
async function upload(owner, slot, snapshot) {
  const path = wx.env.USER_DATA_PATH + '/range_upload_' + scope(owner) + '.jsonl'
  try {
    wx.getFileSystemManager().writeFileSync(path, snapshot.text, 'utf8')
    await oss.uploadRangeFile(path, key(owner, slot))
  } catch (err) {
    const status = /OSS 返回 (\d+)/.exec(String(err && err.message))
    throw new Error(status ? 'OSS 上传失败 ' + status[1] : '备份未上传，请检查网络和本地空间')
  } finally { removeTemp(path) }
  const saved = await download(owner, slot, true)
  if (!saved || saved.hash !== snapshot.meta.hash || saved.time !== snapshot.meta.time ||
      saved.start !== snapshot.meta.start) throw new Error('暂未确认云端写入')
}
module.exports = { inspect, fetchSnapshot, pack, upload }
