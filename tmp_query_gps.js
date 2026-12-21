const https = require('https');
const fs = require('fs');

function extract(file, startMarker, endMarker) {
  const s = fs.readFileSync(file, 'utf8');
  const a = s.indexOf(startMarker);
  if (a < 0) throw new Error('marker not found: ' + startMarker);
  const b = s.indexOf(endMarker, a);
  if (b < 0) throw new Error('end marker not found: ' + endMarker);
  return s.slice(a, b + endMarker.length);
}
const src = [
  extract('d:/oframesrc/cowsheepwechat/config/data-cache.js', 'function _parseGpsBattery(lorastr) {', '\n}'),
  extract('d:/oframesrc/cowsheepwechat/config/data-cache.js', 'function _parseTimeToTs(rawTime) {', '\n}'),
  extract('d:/oframesrc/cowsheepwechat/config/data-cache.js', 'function _parseDeviceGpsRecords(data) {', '\n}'),
].join('\n');
const parser = new Function(src + '\nreturn { _parseDeviceGpsRecords };')();

const payload = JSON.stringify({ action: 'getDeviceGpsAll', info: { wechatid: 'v3' } });
const req = https.request({
  hostname: 'gpsmoveinfo.cn', path: '/fc/device', method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 10000,
}, (res) => {
  let body = '';
  res.on('data', c => body += c);
  res.on('end', () => {
    let json;
    try { json = JSON.parse(body); } catch (e) { console.log('bad json', body.slice(0, 200)); return; }
    const parsed = parser._parseDeviceGpsRecords(json);
    const entries = Object.keys(parsed.batteryMap).sort();
    console.log('status', res.statusCode, 'gpsList', parsed.gpsList.length, 'battery devices', entries.length);
    entries.slice(0, 25).forEach(d => console.log(d, parsed.batteryMap[d].battery));
  });
});
req.on('error', e => console.log('ERR', e.message));
req.on('timeout', () => { console.log('TIMEOUT'); req.destroy(); });
req.write(payload);
req.end();
