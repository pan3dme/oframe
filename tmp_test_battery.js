const fs = require('fs');

function extract(file, startMarker, endMarker) {
  const s = fs.readFileSync(file, 'utf8');
  const a = s.indexOf(startMarker);
  if (a < 0) throw new Error('marker not found: ' + startMarker);
  const b = s.indexOf(endMarker, a);
  if (b < 0) throw new Error('end marker not found: ' + endMarker);
  return s.slice(a, b + endMarker.length);
}

const dcSrc = [
  extract('d:/oframesrc/cowsheepwechat/config/data-cache.js', 'function _parseGpsBattery(lorastr) {', '\n}'),
  extract('d:/oframesrc/cowsheepwechat/config/data-cache.js', 'function _parseTimeToTs(rawTime) {', '\n}'),
  extract('d:/oframesrc/cowsheepwechat/config/data-cache.js', 'function _parseDeviceGpsRecords(data) {', '\n}'),
].join('\n');
const dc = new Function(dcSrc + '\nreturn { _parseDeviceGpsRecords, _parseGpsBattery };')();

const devSrc = extract('d:/oframesrc/cowsheepwechat/pages/device/device.js', '  _parseBatteryFromLorastr(lorastr) {', '\n  },');
const dev = new Function('return { ' + devSrc + '\n};')();

const cases = [
  ['1|v3-6|0.0,0.0|99|0B|240|X|V2.23|14|', '99', '99'],
  ['1|v3-1|26.52957,109.39082|68|31|A08|131|', '68', '68'],
  ['5|v3-10|0.0,0.0|69|65.41K|241|W|V2.27|7|', '69', '69'],
  ['1|v3-14|26.52951,109.39075|93|26|A05|202|', '93', '93'],
  ['1|v3-11|26.52958,109.39087|3|', '3', '3'],
  ['1|v3-11|26.52958,109.39087|', '', ''],
  ['2|v3-18|2026/8/10 23:13:33|1.0|4.2|0', '', '1.0'],
];

let ok = true;
for (const [ls, expectedDc, expectedDev] of cases) {
  const got = dc._parseGpsBattery(ls);
  const gotDev = dev._parseBatteryFromLorastr(ls);
  const pass = got === expectedDc && gotDev === expectedDev;
  if (!pass) ok = false;
  console.log((pass ? 'OK  ' : 'FAIL') + ' dc=' + JSON.stringify(got) + '/' + JSON.stringify(expectedDc) + ' dev=' + JSON.stringify(gotDev) + '/' + JSON.stringify(expectedDev) + ' | ' + ls);
}

const raw = [
  { attributes: [{ columnName: 'deviceId', columnValue: 'v3-6' }, { columnName: 'lorastr', columnValue: cases[0][0] }, { columnName: 'time', columnValue: '2026/12/21 20:33:03' }] },
  { attributes: [{ columnName: 'deviceId', columnValue: 'v3-10' }, { columnName: 'lorastr', columnValue: cases[2][0] }, { columnName: 'time', columnValue: '2026/12/21 19:29:48' }] },
  { attributes: [{ columnName: 'deviceId', columnValue: 'v3-11' }, { columnName: 'lorastr', columnValue: cases[4][0] }, { columnName: 'time', columnValue: '2026/12/21 18:50:12' }] },
];
const parsed = dc._parseDeviceGpsRecords({ data: raw });
console.log('batteryMap:', JSON.stringify(parsed.batteryMap));
console.log('gpsList devices:', parsed.gpsList.map(x => x.deviceId + ':' + x.lat + ',' + x.lng).join(' '));
if (!parsed.batteryMap['v3-6'] || parsed.batteryMap['v3-6'].battery !== '99') ok = false;
if (!parsed.batteryMap['v3-10'] || parsed.batteryMap['v3-10'].battery !== '69') ok = false;
if (!parsed.batteryMap['v3-11'] || parsed.batteryMap['v3-11'].battery !== '3') ok = false;
console.log(ok ? 'ALL PASS' : 'SOME FAILED');
