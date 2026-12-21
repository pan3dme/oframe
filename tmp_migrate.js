const fs = require('fs');
const path = require('path');

// old protocol command name -> new lowercase <=5 byte name
const MAP = {
  bindDeviceId: 'bind',
  relayreboot: 'reset',
  getallinfo: 'scan',
  devicecount: 'dcnt',
  extendtime: 'extm',
  realyname: 'ren',
  lorasw: 'rfsw',
  searchtime: 'srch',
  settxlen: 'txlen',
  sendmode: 'mode',
  callname: 'find',
  onebyone: 'pull',
  relaylist: 'rlist',
  lorahz: 'freq',
  txpower: 'pwr',
  readinfo: 'info',
  gpstm: 'gwin',
  MAPCT: 'cent',
  debug: 'dbg',
  action: 'act',
  upgps: 'gps',
  setfreq: 'sfreq',
  synctime: 'sync',
  reboot: 'boot',
  A: 'cfg',
  B: 'trk',
  getDeviceList: 'dlist',
};

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sortedKeys = Object.keys(MAP).sort((a, b) => b.length - a.length);

// ---------- firmware C/C++/ino: replace only inside double-quoted string literals ----------
const PROTECT_KEYS = new Set(['sendmode', 'debug', 'extendtime']);
const NVS_LINE_RE = /(?:prefs\.(?:getUInt|putUInt|getString|putString|getBool|putBool)|saveUInt)\s*\(/;

function transformCInner(inner, line, file) {
  // Keep NVS preference keys stable across firmware upgrade.
  if (NVS_LINE_RE.test(line) && PROTECT_KEYS.has(inner)) return inner;
  // readinfo item 10 report label (extendtime minutes), not a command name.
  if (inner === 'extendtime' && line.includes('sendComAckMessage("extendtime"')) return inner;
  // Type-8/uplink report tag MAPCT used by cloud/app; keep report field label unchanged.
  if (inner.includes('|MAPCT|')) return inner;

  if (inner === 'A') return 'cfg';
  if (inner === 'B') return 'trk';
  let out = inner;
  for (const old of sortedKeys) {
    if (old.length === 1) continue; // A/B handled by exact literal above
    const re = new RegExp(`(?<![A-Za-z0-9_])${esc(old)}(?![A-Za-z0-9_])`, 'g');
    out = out.replace(re, MAP[old]);
  }
  return out;
}

function transformC(content, file) {
  let out = '';
  let i = 0;
  const n = content.length;
  while (i < n) {
    const c = content[i];
    const d = content[i + 1];
    if (c === '/' && d === '/') {
      let j = content.indexOf('\n', i);
      if (j < 0) j = n;
      out += content.slice(i, j);
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      let j = content.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      out += content.slice(i, j);
      i = j;
      continue;
    }
    if (c === "'") {
      // char literal: preserve
      let j = i + 1;
      while (j < n) {
        if (content[j] === '\\' && j + 1 < n) { j += 2; continue; }
        if (content[j] === "'") { j++; break; }
        j++;
      }
      out += content.slice(i, j);
      i = j;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let inner = '';
      let closed = false;
      while (j < n) {
        if (content[j] === '\\' && j + 1 < n) {
          inner += content[j] + content[j + 1];
          j += 2;
          continue;
        }
        if (content[j] === '"') {
          closed = true;
          break;
        }
        inner += content[j];
        j++;
      }
      if (!closed) { out += c; i++; continue; }
      const lineStart = content.lastIndexOf('\n', i) + 1;
      let lineEnd = content.indexOf('\n', j);
      if (lineEnd < 0) lineEnd = n;
      const line = content.slice(lineStart, lineEnd);
      out += '"' + transformCInner(inner, line, file) + '"';
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// ---------- app JS: replace only JSON command fields / cmd comparisons ----------
function transformJs(content, file) {
  let out = content;
  for (const old of sortedKeys) {
    const nw = MAP[old];
    const oldEsc = esc(old);
    // { cmd: 'old' ... }
    let re = new RegExp(`(?<![A-Za-z0-9_$])cmd(\\s*:\\s*)(['"])${oldEsc}\\2`, 'g');
    out = out.replace(re, (m, sep, q) => `cmd${sep}${q}${nw}${q}`);
    // .cmd === 'old'
    re = new RegExp(`(?<![A-Za-z0-9_$])cmd(\\s*===\\s*)(['"])${oldEsc}\\2`, 'g');
    out = out.replace(re, (m, sep, q) => `cmd${sep}${q}${nw}${q}`);
  }
  return out;
}

const cRoots = [
  'd:/oframesrc/wechat/STM32_LORA_CENTEN',
  'd:/oframesrc/arduino/esp32_centen_433',
  'd:/oframesrc/arduino/esp32_centen_915',
  'd:/oframesrc/wechat/STM32_ONLY_SEND',
  'd:/oframesrc/arduino/esp32_only_send_433',
];
const appRoot = 'd:/oframesrc/cowsheepwechat';
const skipC = /(^|[\\/])(backups|Drivers|Middlewares|CMSIS|MDK-ARM|RTE|build|\.git)([\\/]|$)/i;
const skipApp = /(^|[\\/])(node_modules|miniprogram_npm|scripts|\.git)([\\/]|$)/i;

function walk(dir, skip, exts, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!skip.test(p)) walk(p, skip, exts, out); }
    else if (exts.has(path.extname(e.name).toLowerCase())) out.push(p);
  }
}

const cExts = new Set(['.c', '.h', '.cpp', '.ino']);
const cFiles = [];
for (const r of cRoots) walk(r, skipC, cExts, cFiles);

let changedC = 0;
for (const file of cFiles) {
  const before = fs.readFileSync(file, 'latin1');
  let after = transformC(before, file);
  // ESP32 relay BLE prefix strncmp length: {"cmd":"relaylist" (18) -> {"cmd":"rlist" (14)
  if (file.endsWith('.ino')) {
    after = after.split(/\r?\n/).map(line => {
      if (line.includes('strncmp(text,') && line.includes('rlist') && line.includes(', 18)')) {
        return line.replace(', 18)', ', 14)');
      }
      return line;
    }).join(before.includes('\r\n') ? '\r\n' : '\n');
  }
  // test_support.c: escaped nested JSON command name A in test fixture (only uppercase A on this line)
  if (file.endsWith('STM32_LORA_CENTEN\\tests\\test_support.c') || file.endsWith('STM32_LORA_CENTEN/tests/test_support.c')) {
    after = after.split(/\r?\n/).map(line => {
      if (line.includes('const char *json =') && (line.match(/A/g) || []).length === 1) {
        return line.replace('A', 'cfg');
      }
      return line;
    }).join(before.includes('\r\n') ? '\r\n' : '\n');
  }
  if (after !== before) {
    fs.writeFileSync(file, after, 'latin1');
    changedC++;
  }
}

const appExts = new Set(['.js']);
const appFiles = [];
walk(appRoot, skipApp, appExts, appFiles);
let changedApp = 0;
const syncFiles = new Set([
  path.join(appRoot, 'pages', 'bluetooth', 'bluetooth.js'),
]);
for (const file of appFiles) {
  const before = fs.readFileSync(file, 'latin1');
  let after = transformJs(before, file);
  if (syncFiles.has(file)) after = after.replace(/'synctime'/g, "'sync'");
  if (after !== before) {
    fs.writeFileSync(file, after, 'latin1');
    changedApp++;
  }
}

// WXML targeted edits (UTF-8 safe)
function editWxml(rel, fn) {
  const file = path.join(appRoot, rel);
  const before = fs.readFileSync(file, 'utf8');
  const after = fn(before);
  if (after !== before) fs.writeFileSync(file, after, 'utf8');
  else console.log('WXML unchanged:', rel);
}
editWxml('pages/bluetooth/bluetooth.wxml', s => s.replace(/'synctime'/g, "'sync'"));
editWxml('pages/relay-dtu-cmd/relay-dtu-cmd.wxml', s => s
  .replace(/\{"cmd":"action"/g, '{"cmd":"act"')
  .replace(/🎬 action 指令/g, '🎬 act 指令')
);

console.log(`done: changed C files=${changedC}, changed JS files=${changedApp}`);
