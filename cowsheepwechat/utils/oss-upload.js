// utils/oss-upload.js — OSS 直传（含 HMAC-SHA1 签名）
// 消除 detail.js 与 device-detail.js 中重复的 SHA1/HMAC-SHA1/OSS 上传代码

const OSS_CONFIG = require('../config/oss-config.js')

// ==================== SHA1 / HMAC-SHA1（ArrayBuffer 版本，用于 OSS Base64 签名） ====================

function _sha1Core(msgBytes) {
  const rotl = (n, s) => (n << s) | (n >>> (32 - s))
  const len = msgBytes.length * 8
  const blocks = []
  for (let i = 0; i < msgBytes.length; i += 4) {
    blocks[i >> 2] = (msgBytes[i] << 24) | (msgBytes[i + 1] << 16) | (msgBytes[i + 2] << 8) | msgBytes[i + 3]
  }
  blocks[len >> 5] |= 0x80 << (24 - (len % 32))
  blocks[((len + 64 >> 9) << 4) + 15] = len
  let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0
  for (let i = 0; i < blocks.length; i += 16) {
    let a = h0, b = h1, c = h2, d = h3, e = h4
    const w = []
    for (let j = 0; j < 80; j++) {
      w[j] = j < 16 ? (blocks[i + j] || 0) : rotl(w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16], 1)
      let f, k
      if (j < 20) { f = (b & c) | (~b & d); k = 0x5A827999 }
      else if (j < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1 }
      else if (j < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC }
      else { f = b ^ c ^ d; k = 0xCA62C1D6 }
      const temp = (rotl(a, 5) + f + e + k + (w[j] >>> 0)) >>> 0
      e = d; d = c; c = rotl(b, 30); b = a; a = temp
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0
  }
  const buf = new ArrayBuffer(20), dv = new DataView(buf)
  dv.setUint32(0, h0); dv.setUint32(4, h1); dv.setUint32(8, h2)
  dv.setUint32(12, h3); dv.setUint32(16, h4)
  return buf
}

function _strToBytes(str) {
  const bytes = new Uint8Array(str.length)
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 0xFF
  return bytes
}

function _hmacSha1(key, msg) {
  const blockSize = 64
  let keyBytes = _strToBytes(key)
  if (keyBytes.length > blockSize) {
    keyBytes = new Uint8Array(_sha1Core(keyBytes))
  }
  const padded = new Uint8Array(blockSize)
  padded.set(keyBytes)
  const ipad = new Uint8Array(blockSize), opad = new Uint8Array(blockSize)
  for (let i = 0; i < blockSize; i++) {
    ipad[i] = padded[i] ^ 0x36
    opad[i] = padded[i] ^ 0x5C
  }
  const inner = _sha1Core(_concatBytes(ipad, _strToBytes(msg)))
  return _sha1Core(_concatBytes(opad, new Uint8Array(inner)))
}

function _concatBytes(a, b) {
  const c = new Uint8Array(a.length + b.length)
  c.set(a); c.set(b, a.length); return c
}

function _base64(arrayBuffer) {
  return wx.arrayBufferToBase64(arrayBuffer)
}

// ==================== OSS 上传 ====================

/**
 * 直传到阿里云 OSS
 * @param {string} filePath - 本地文件路径
 * @param {string} objectKey - OSS 对象 key
 * @param {string} [uploadDir] - OSS 上传目录前缀，默认为 OSS_CONFIG.uploadDir
 * @returns {Promise<string>} 上传成功返回完整的 OSS URL
 */
function uploadToOSS(filePath, objectKey, uploadDir) {
  return postFile(filePath, objectKey, uploadDir, false)
}

function postFile(filePath, objectKey, uploadDir, backup) {
  return new Promise((resolve, reject) => {
    const { region, bucket, accessKeyId, accessKeySecret } = OSS_CONFIG
    const host = `https://${bucket}.${region}.aliyuncs.com/`
    const dir = uploadDir || OSS_CONFIG.uploadDir || ''

    const acl = backup ? 'private' : 'public-read'
    const expire = new Date(Date.now() + (backup ? 300000 : 86400000)).toISOString()
    const policyObj = {
      expiration: expire,
      conditions: [
        { bucket: bucket },
        backup ? { key: objectKey } : ['starts-with', '$key', dir],
        { 'x-oss-object-acl': acl },
        ['content-length-range', backup ? 1 : 0, backup ? 8388608 : 104857600]
      ]
    }
    const policyStr = JSON.stringify(policyObj)
    const policyBase64 = _base64(_strToBytes(policyStr).buffer)
    const signature = _base64(_hmacSha1(accessKeySecret, policyBase64))

    wx.uploadFile({
      url: host,
      filePath: filePath,
      name: 'file',
      formData: {
        key: objectKey,
        policy: policyBase64,
        OSSAccessKeyId: accessKeyId,
        signature: signature,
        'x-oss-object-acl': acl,
        success_action_status: '200'
      },
      success: (res) => {
        if (res.statusCode === 200 || res.statusCode === 204) {
          resolve(host + objectKey)
        } else {
          reject(new Error('OSS 返回 ' + res.statusCode))
        }
      },
      fail: (err) => {
        reject(err)
      }
    })
  })
}

// 指纹只允许写入专用私有目录。签名 URL 仅在当前请求内使用，不存盘、不打印。
function assertRangeKey(key) {
  if (!/^range-backups\/v1\/[0-9a-f]{40}\/[0-3]\.jsonl$/.test(key)) throw new Error('备份路径无效')
}
function uploadRangeFile(filePath, key) {
  assertRangeKey(key)
  return postFile(filePath, key, '', true)
}
function rangeReadUrl(key) {
  assertRangeKey(key)
  const { region, bucket, accessKeyId, accessKeySecret } = OSS_CONFIG
  const expires = Math.floor(Date.now() / 1000) + 180
  const resource = '/' + bucket + '/' + key
  const signature = _base64(_hmacSha1(accessKeySecret, 'GET\n\n\n' + expires + '\n' + resource))
  return 'https://' + bucket + '.' + region + '.aliyuncs.com/' + key +
    '?OSSAccessKeyId=' + encodeURIComponent(accessKeyId) + '&Expires=' + expires +
    '&Signature=' + encodeURIComponent(signature)
}
// 仅对 ASCII 格式的快照数据计算一致性校验值和去重标记。
function rangeDigest(ascii) {
  const bytes = new Uint8Array(_sha1Core(_strToBytes(ascii)))
  return Array.from(bytes, b => ('0' + b.toString(16)).slice(-2)).join('')
}

module.exports = { uploadToOSS, uploadRangeFile, rangeReadUrl, rangeDigest }
