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

const swapSrc = [
  extract('d:/oframesrc/cowsheepwechat/config/battery-swap.js', 'function parseBatteryValue(v) {', '\n}'),
  extract('d:/oframesrc/cowsheepwechat/config/battery-swap.js', 'function parseBatteryFromLorastr(lorastr) {', '\n}'),
  extract('d:/oframesrc/cowsheepwechat/config/battery-swap.js', 'function extractBatterySamples(data, deviceId) {', '\n}'),
].join('\n');
const swap = new Function(swapSrc + '\nreturn { parseBatteryValue, parseBatteryFromLorastr, extractBatterySamples };')();

const chartSrc = `
  const MIN_VALID = 0;
  ${extract('d:/oframesrc/cowsheepwechat/pages/battery-chart/battery-chart.js', 'function parseBatteryValue(v) {', '\n}')}
  return {
    ${extract('d:/oframesrc/cowsheepwechat/pages/battery-chart/battery-chart.js', '  _parseWallTime(s) {', '\n  },')}
    ${extract('d:/oframesrc/cowsheepwechat/pages/battery-chart/battery-chart.js', '  _extractPoints(list, deviceId) {', '\n  },')}
  };
`;
const chart = new Function(chartSrc)();

const deviceId = 'v3-11';
const payload = JSON.stringify({
  action: 'getDeviceLogbyId',
  info: { limit: 100, deviceId: deviceId, offset: 0, wechatid: 'v3' },
  time: '2026/12/21 20:40:00',
});
const req = https.request({
  hostname: 'gpsmoveinfo.cn', path: '/fc/device', method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 10000,
}, (res) => {
  let body = '';
  res.on('data', c => body += c);
  res.on('end', () => {
    let json;
    try { json = JSON.parse(body); } catch (e) { console.log('bad json', body.slice(0, 200)); return; }
    const raw = (json && json.data && Array.isArray(json.data)) ? json.data : (Array.isArray(json) ? json : []);
    const typeCount = {};
    raw.forEach(r => {
      const attrs = {};
      (r.attributes || []).forEach(a => attrs[a.columnName] = a.columnValue);
      const t = String(attrs.lorastr || r.lorastr || '').split('|')[0];
      typeCount[t] = (typeCount[t] || 0) + 1;
    });
    console.log('status', res.statusCode, 'raw', raw.length, 'types', JSON.stringify(typeCount));
    raw.forEach(r => {
      const attrs = {};
      (r.attributes || []).forEach(a => attrs[a.columnName] = a.columnValue);
      const ls = String(attrs.lorastr || r.lorastr || '');
      if (/^[15]\|/.test(ls)) console.log('  GPS ' + ls);
    });
    const pts = chart._extractPoints(raw, deviceId);
    console.log('chart points', pts.length, 'low<=5%', pts.filter(p => p.pct <= 5).length, 'min%', Math.min.apply(null, pts.map(p => p.pct)), 'max%', Math.max.apply(null, pts.map(p => p.pct)));
    console.log('  low samples', pts.filter(p => p.pct <= 5).map(p => p.pct + '%@' + new Date(p.t).toISOString()).join(' | '));
    const samples = swap.extractBatterySamples(json, deviceId);
    console.log('swap samples', samples.length, samples.slice(0, 8).map(s => Math.round(s.b * 100) + '%@' + s.rawTime).join(' | '));
  });
});
req.on('error', e => console.log('ERR', e.message));
req.on('timeout', () => { console.log('TIMEOUT'); req.destroy(); });
req.write(payload);
req.end();
