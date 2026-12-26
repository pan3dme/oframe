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
// 只暴露安全分类，不转发微信原始 errMsg、请求 URL 或签名。
function failure(message) {
  const e = new Error(message)
  e.safe = true
  return e
}
function networkError(err, method, host) {
  const msg = String(err && (err.errMsg || err.message) || '')
  const label = method === 'uploadFile' ? '上传' : '读取'
  if (/domain list|not in.*domain|url not in|合法域名|域名校验|未配置.*域名/i.test(msg)) {
    return failure('微信未允许 ' + method + ' 域名，请核对 ' + host)
  }
  if (/timeout|timed out|超时/i.test(msg)) return failure('OSS ' + label + '超时，请稍后重试')
  if (/ssl|certificate|tls|证书/i.test(msg)) return failure('OSS ' + label + '时 HTTPS 证书验证失败')
  if (/resolve host|dns|host not found|domain name resolution/i.test(msg)) return failure('OSS 域名解析失败，请检查网络')
  if (/offline|disconnected|not connected|network is unreachable|无网络/i.test(msg)) return failure('当前网络不可用，请联网重试')
  if (/interrupted|abort|cancel/i.test(msg)) return failure('OSS ' + label + '被中断，请保持小程序在前台重试')
  if (/storage|no space|quota|file size/i.test(msg)) return failure('手机存储空间不足或文件超过限制')
  const code = Number(err && (err.errno || err.errCode))
  return failure('微信 ' + method + ' 请求失败' + (Number.isInteger(code) && code ? '（' + code + '）' : '') +
    '，请检查网络和对应合法域名')
}
function httpError(status, body) {
  const m = /<Code>\s*([A-Za-z0-9]{1,48})\s*<\/Code>/.exec(body || '')
  const code = m && m[1]
  if (code === 'SignatureDoesNotMatch') return failure('OSS 签名校验失败，请检查私有读取签名')
  if (code === 'RequestTimeTooSkewed' || code === 'RequestExpired') return failure('OSS 请求时间异常，请检查手机时间')
  if (code === 'NoSuchBucket') return failure('OSS 存储空间不存在，请核对配置')
  if (status === 403) return failure('OSS 读取被拒绝（403），请核对私有文件读取权限和签名')
  if (status === 404) return failure('OSS 返回 404，未能确认是否为空备份')
  return failure('OSS 读取失败（HTTP ' + status + '）')
}
function hostOf(url) {
  return String(url).split('/').slice(0, 3).join('/')
}
function validateResponse(status, body, partial) {
  if (status === 404 && /<Code>\s*NoSuchKey\s*<\/Code>/.test(body)) return null
  if (status !== 200 && !(partial && status === 206)) throw httpError(status, body)
  if (typeof body !== 'string' || !body.length || body.length > MAX) throw failure('OSS 文件为空或超出大小限制')
  return body
}

// 两个微信接口的合法域名分别配置。仅在传输失败或 404 缺失正文时换一种接口。
// 任一通道没明确返回 NoSuchKey，都不能仅凭请求失败把已有备份当作空槽。
let preferred = 'downloadFile'
function transfer(url, partial, method) {
  const header = { 'Cache-Control': 'no-cache' }
  if (partial) header.Range = 'bytes=0-255'
  return new Promise((resolve, reject) => {
    const fail = err => {
      const problem = networkError(err, method, hostOf(url))
      problem.retry = !/网络不可用|超时|证书|中断|空间不足|域名解析/.test(problem.message)
      reject(problem)
    }
    const success = res => {
      const path = method === 'downloadFile' ? res.tempFilePath : ''
      try {
        const status = Number(res.statusCode)
        let body = typeof res.data === 'string' ? res.data : ''
        if (path) {
          const fs = wx.getFileSystemManager()
          if (fs.statSync && fs.statSync(path).size > MAX) throw failure('OSS 备份过大')
          body = fs.readFileSync(path, 'utf8')
        }
        if (status === 404 && !body) {
          const error = httpError(status, body)
          error.retry = true
          throw error
        }
        resolve(validateResponse(status, body, partial))
      } catch (err) {
        reject(err.safe ? err : failure('手机读取 OSS 临时文件失败'))
      } finally { removeTemp(path) }
    }
    const options = { url, header, success, fail, timeout: 12000 }
    try {
      if (method === 'request') wx.request({ ...options, method: 'GET', responseType: 'text', dataType: 'text' })
      else wx.downloadFile(options)
    } catch (err) { fail(err) }
  })
}
async function readText(objectKey, partial) {
  const url = oss.rangeReadUrl(objectKey)
  const first = preferred
  const second = first === 'request' ? 'downloadFile' : 'request'
  try { return await transfer(url, partial, first) }
  catch (err) {
    if (!err.retry || typeof wx[second] !== 'function') throw err
    try {
      const text = await transfer(url, partial, second)
      preferred = second
      return text
    } catch (other) {
      if (other.retry && /微信未允许/.test(other.message) && /微信未允许/.test(err.message)) {
        throw failure('微信读取域名未通过，请核对 downloadFile 和 request 的合法域名 ' + hostOf(url))
      }
      throw other
    }
  }
}
async function download(owner, slot, headerOnly) {
  const text = await readText(key(owner, slot), headerOnly)
  if (text === null) return null
  try { return parse(owner, slot, text, headerOnly) }
  catch (_) { return { corrupt: true, slot } }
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
    if (status) throw failure('OSS 私有上传失败（HTTP ' + status[1] + '）')
    throw networkError(err, 'uploadFile', hostOf(oss.rangeReadUrl(key(owner, slot))))
  } finally { removeTemp(path) }
  let saved
  try { saved = await download(owner, slot, true) }
  catch (err) { throw failure('已上传，读回未确认。' + (err.safe ? err.message : '请重新核验云端')) }
  if (!saved || saved.hash !== snapshot.meta.hash || saved.time !== snapshot.meta.time ||
      saved.start !== snapshot.meta.start) throw new Error('暂未确认云端写入')
}
// 手动检查：每个农场独立的一个探测对象，重复测试覆盖它，不占 4 个正式备份槽。
// 只写测试标记和时间，不包含登录信息、终端 ID、位置和信号。
async function probe(owner) {
  const bucketKey = oss.rangeDigest('range-probe-v1/' + encodeURIComponent(owner))
  const objectKey = 'range-backups/v1/' + bucketKey + '/0.jsonl'
  const path = wx.env.USER_DATA_PATH + '/range_check_' + bucketKey + '.jsonl'
  const text = JSON.stringify({ check: 'private-read-write', time: Date.now() })
  try {
    wx.getFileSystemManager().writeFileSync(path, text, 'utf8')
    await oss.uploadRangeFile(path, objectKey)
  } catch (err) {
    const status = /OSS 返回 (\d+)/.exec(String(err && err.message))
    if (status) throw failure('私有上传失败（HTTP ' + status[1] + '），请核对备份目录写入权限')
    throw networkError(err, 'uploadFile', hostOf(oss.rangeReadUrl(objectKey)))
  } finally { removeTemp(path) }
  try {
    const body = await readText(objectKey, false)
    if (body !== text) throw failure('读回内容不一致')
    return preferred
  } catch (err) {
    throw failure('私有上传成功，读回失败。' + (err.safe ? err.message : '请检查 OSS 读取设置'))
  }
}

module.exports = { probe, inspect, fetchSnapshot, pack, upload }
