const fs = require('fs');

function extractStrings(content) {
  const out = [];
  let i = 0;
  const n = content.length;
  let line = 1;
  while (i < n) {
    const c = content[i], d = content[i + 1];
    if (c === '\n') { line++; i++; continue; }
    if (c === '/' && d === '/') { const j = content.indexOf('\n', i); i = j < 0 ? n : j; continue; }
    if (c === '/' && d === '*') {
      const j = content.indexOf('*/', i + 2);
      const end = j < 0 ? n : j + 2;
      for (let k = i; k < end; k++) if (content[k] === '\n') line++;
      i = end; continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < n) {
        if (content[j] === '\\' && j + 1 < n) { j += 2; continue; }
        if (content[j] === "'") { j++; break; }
        j++;
      }
      i = j; continue;
    }
    if (c === '"') {
      let j = i + 1;
      let inner = '';
      while (j < n) {
        if (content[j] === '\\' && j + 1 < n) { inner += content[j] + content[j + 1]; j += 2; continue; }
        if (content[j] === '"') break;
        inner += content[j]; j++;
      }
      if (j >= n) { console.log('UNCLOSED STRING near line', line); break; }
      out.push({ inner, line });
      i = j + 1;
      continue;
    }
    i++;
  }
  return out;
}

const files = [
  'd:/oframesrc/arduino/esp32_only_send_433/esp32_only_send_433.ino',
  'd:/oframesrc/wechat/STM32_ONLY_SEND/Core/Src/main.c',
];
const oldRe = /\|(?:RST|DRIFT|RSSI|MAPCT|INFO|UID|SRCH|errstat|extendtime|DAYTM|TXTO)\||sendComAckMessage\("extendtime"/;
const ndRe = /^%d\|%s\|([^|]+)\|/;

for (const file of files) {
  const raw = fs.readFileSync(file);
  const s = raw.toString('latin1');
  const strs = extractStrings(s);
  const labels = new Set();
  const oldHits = [];
  for (const { inner, line } of strs) {
    if (oldRe.test(inner)) oldHits.push(`${line}: ${inner}`);
    const m = inner.match(ndRe);
    if (m && ['rst','drift','rssi','cent','info','uid','srch','txrx','err','extm','daytm','txto'].includes(m[1])) labels.add(m[1]);
    if (inner === 'extm' && /sendComAckMessage\("extm"/.test(s)) labels.add('extm');
  }
  const all = [...labels].sort();
  console.log(file);
  console.log('labels:', all.join(','));
  console.log('bad:', all.filter(x => !/^[a-z]{1,5}$/.test(x)));
  console.log('old protocol tags:', oldHits.length ? oldHits.join('\n') : '(none)');
  console.log('raw bytes contain U+FFFD:', raw.toString('utf8').includes('\uFFFD'));
}
