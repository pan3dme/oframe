const fs = require('fs');
const path = require('path');

const OLD = ['bindDeviceId','relayreboot','getallinfo','devicecount','extendtime','realyname','lorasw','searchtime','settxlen','sendmode','callname','onebyone','relaylist','lorahz','txpower','readinfo','gpstm','MAPCT','debug','action','upgps','setfreq','synctime','reboot','getDeviceList'];

// ---------- app ----------
const appRoot = 'd:/oframesrc/cowsheepwechat';
const appDirs = ['config', 'utils', 'pages'];
const cmdVals = new Map();
const oldAppHits = [];
function walk(dir, exts, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|miniprogram_npm/.test(p)) walk(p, exts, out); }
    else if (exts.has(path.extname(e.name).toLowerCase())) out.push(p);
  }
}
const jsFiles = [];
for (const d of appDirs) walk(path.join(appRoot, d), new Set(['.js']), jsFiles);
for (const f of jsFiles) {
  const s = fs.readFileSync(f, 'latin1');
  const rel = f.replace(/\\/g, '/').replace(appRoot + '/', '');
  for (const re of [
    /(?<![A-Za-z0-9_$])cmd\s*:\s*(['"])([^'"\r\n]+)\1/g,
    /(?<![A-Za-z0-9_$])cmd\s*===\s*(['"])([^'"\r\n]+)\1/g,
  ]) {
    let m;
    while ((m = re.exec(s))) {
      const v = m[2];
      if (!cmdVals.has(v)) cmdVals.set(v, []);
      cmdVals.get(v).push(rel);
      if (!/^[a-z]{1,5}$/.test(v)) oldAppHits.push(`${rel}: non-short-name cmd '${v}'`);
    }
  }
}
const wxmlFiles = [];
for (const d of appDirs) walk(path.join(appRoot, d), new Set(['.wxml']), wxmlFiles);
const wxmlCmdVals = [];
for (const f of wxmlFiles) {
  const s = fs.readFileSync(f, 'utf8');
  const rel = f.replace(/\\/g, '/').replace(appRoot + '/', '');
  let m;
  const re = /"cmd"\s*:\s*"([^"]+)"/g;
  while ((m = re.exec(s))) wxmlCmdVals.push(`${rel}: ${m[1]}`);
}
console.log('=== APP cmd values (cmd: / cmd ===) ===');
for (const [v, files] of [...cmdVals.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.log(`${v} (${v.length}) <- ${[...new Set(files)].join(', ')}`);
}
console.log('=== APP WXML embedded cmd ===');
console.log(wxmlCmdVals.join('\n') || '(none)');
console.log('=== APP bad cmd values ===');
console.log(oldAppHits.join('\n') || '(none)');

// ---------- firmware string literal scan ----------
const cRoots = [
  'd:/oframesrc/wechat/STM32_LORA_CENTEN',
  'd:/oframesrc/arduino/esp32_centen_433',
  'd:/oframesrc/arduino/esp32_centen_915',
  'd:/oframesrc/wechat/STM32_ONLY_SEND',
  'd:/oframesrc/arduino/esp32_only_send_433',
];
const skipC = /(^|[\\/])(backups|Drivers|Middlewares|CMSIS|MDK-ARM|RTE|build|\.git)([\\/]|$)/i;
const cFiles = [];
function walkC(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!skipC.test(p)) walkC(p); }
    else if (/\.(c|h|cpp|ino)$/i.test(e.name)) cFiles.push(p);
  }
}
for (const r of cRoots) walkC(r);

function extractStrings(content) {
  const out = [];
  let i = 0;
  const n = content.length;
  let line = 1;
  let lineStart = 0;
  while (i < n) {
    const c = content[i], d = content[i + 1];
    if (c === '\n') { line++; lineStart = i + 1; i++; continue; }
    if (c === '/' && d === '/') { const j = content.indexOf('\n', i); i = j < 0 ? n : j; continue; }
    if (c === '/' && d === '*') {
      const j = content.indexOf('*/', i + 2);
      const end = j < 0 ? n : j + 2;
      for (let k = i; k < end; k++) if (content[k] === '\n') { line++; lineStart = k + 1; }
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
      if (j >= n) break;
      const endLine = content.lastIndexOf('\n', j);
      const lineEnd = endLine > i ? endLine : content.indexOf('\n', j);
      const fullLine = content.slice(lineStart, lineEnd < 0 ? n : lineEnd);
      out.push({ inner, line, fullLine });
      i = j + 1;
      continue;
    }
    i++;
  }
  return out;
}

const oldHits = [];
const newCmdCandidates = new Map();
const nvsKept = [];
const reportKept = [];
for (const f of cFiles) {
  const s = fs.readFileSync(f, 'latin1');
  const rel = f.replace(/\\/g, '/').replace('d:/oframesrc/', '');
  for (const str of extractStrings(s)) {
    const { inner, line, fullLine } = str;
    // Old command tokens remaining in string literals
    for (const old of OLD) {
      const re = new RegExp(`(?<![A-Za-z0-9_])${old}(?![A-Za-z0-9_])`);
      if (re.test(inner)) {
        oldHits.push(`${rel}:${line}: [${old}] ${fullLine.trim().slice(0, 170)}`);
      }
    }
    if (inner === 'sendmode' || inner === 'debug' || inner === 'extendtime') {
      if (/prefs\.|saveUInt\(/.test(fullLine)) nvsKept.push(`${rel}:${line}: ${fullLine.trim().slice(0, 120)}`);
    }
    if (inner.includes('|MAPCT|') || (inner === 'extendtime' && fullLine.includes('sendComAckMessage("extendtime"'))) {
      reportKept.push(`${rel}:${line}: ${fullLine.trim().slice(0, 140)}`);
    }
    // command compare literals
    const m = fullLine.match(/strcmp\s*\(\s*(?:fields\[2\]|c|cmd|command\.cmd)\s*,\s*"([^"]+)"\s*\)/);
    if (m) {
      const v = m[1];
      if (!newCmdCandidates.has(v)) newCmdCandidates.set(v, []);
      newCmdCandidates.get(v).push(`${rel}:${line}`);
    }
  }
}
console.log('\n=== FIRMWARE strcmp command literals ===');
for (const [v, locs] of [...newCmdCandidates.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.log(`${v} (${v.length}) <- ${locs.slice(0, 6).join(', ')}${locs.length > 6 ? ' ...' : ''}`);
}
console.log('\n=== FIRMWARE old tokens left in double-quoted string literals ===');
console.log([...new Set(oldHits)].join('\n') || '(none)');
console.log('\n=== NVS keys kept ===');
console.log(nvsKept.join('\n') || '(none)');
console.log('\n=== report labels kept ===');
console.log(reportKept.join('\n') || '(none)');
