const fs = require('fs');
const path = require('path');
const roots = [
  'd:/oframesrc/cowsheepwechat',
  'd:/oframesrc/wechat/STM32_LORA_CENTEN',
  'd:/oframesrc/arduino/esp32_centen_433',
  'd:/oframesrc/arduino/esp32_centen_915',
  'd:/oframesrc/wechat/STM32_ONLY_SEND',
  'd:/oframesrc/arduino/esp32_only_send_433',
];
const exts = new Set(['.js', '.wxml', '.c', '.h', '.cpp', '.ino']);
const skipDir = /(^|[\\/])(backups|Drivers|Middlewares|CMSIS|node_modules|miniprogram_npm|MDK-ARM|RTE|build|\.git)([\\/]|$)/i;
function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!skipDir.test(p)) walk(p, out); }
    else if (exts.has(path.extname(e.name).toLowerCase())) out.push(p);
  }
}
const files = [];
for (const r of roots) walk(r, files);
const oldNames = ['relaylist','getDeviceList','callname','onebyone','synctime','bindDeviceId','getallinfo','devicecount','extendtime','relayreboot','setfreq','settxlen','searchtime','txpower','upgps','realyname','lorasw','lorahz','MAPCT','gpstm','action','debug','reboot','rxstat','sendmode','readinfo','A','B'];
for (const nm of oldNames) {
  const out = [];
  for (const file of files) {
    const isC = /\.(c|h|cpp|ino)$/i.test(file);
    const txt = fs.readFileSync(file, 'utf8');
    const lines = txt.split(/\r?\n/);
    lines.forEach((ln, idx) => {
      // Quoted string tokens only
      const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g;
      let m;
      const found = [];
      while ((m = re.exec(ln))) {
        const lit = m[1] !== undefined ? m[1] : m[2];
        if (nm.length <= 1) {
          if (lit === nm) found.push(m[0]);
        } else if (new RegExp(`(^|[|\\s])${nm}($|[|\\s:])`).test(lit) || lit === nm) {
          found.push(m[0]);
        }
      }
      if (found.length) out.push(`${file.replace('d:/oframesrc/', '')}:${idx + 1}: ${found.join(' ')}  ||  ${ln.trim().slice(0, 160)}`);
    });
  }
  console.log(`\n### ${nm} (${out.length})`);
  console.log(out.slice(0, 120).join('\n'));
}
