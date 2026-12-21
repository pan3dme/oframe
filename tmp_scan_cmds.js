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
const exts = new Set(['.js', '.wxml', '.wxss', '.json', '.c', '.h', '.cpp', '.ino']);
const skipDir = /(^|[\\/])(backups|Drivers|Middlewares|CMSIS|node_modules|miniprogram_npm|MDK-ARM|RTE|build|\.git)([\\/]|$)/i;

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!skipDir.test(p)) walk(p, out);
    } else if (exts.has(path.extname(e.name).toLowerCase())) {
      out.push(p);
    }
  }
}

const files = [];
for (const r of roots) walk(r, files);

const names = process.argv.slice(2);
const modes = names.length ? ['occ'] : ['occ'];
const check = names.length ? names : [
  'cfg','trk','act','bind','dbg','dcnt','extm','scan','gps','gwin','freq','rfsw','cent','pull','info','ren','boot','reset','stat','mode','sfreq','txlen','srch','sync','pwr','find',
  'relaylist','rlist','getDeviceList','tip','callname','onebyone','synctime','realyname','bindDeviceId','getallinfo','devicecount','extendtime','relayreboot','setfreq','settxlen','searchtime','txpower','upgps','LORA','readinfo','lorasw','lorahz','MAPCT','gpstm','action','debug','reboot'
];

for (const nm of check) {
  const re = new RegExp(nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  const hits = [];
  for (const file of files) {
    const txt = fs.readFileSync(file, 'utf8');
    const lines = txt.split(/\r?\n/);
    lines.forEach((ln, i) => {
      if (re.test(ln)) hits.push(`${file.replace('d:/oframesrc/', '')}:${i + 1}: ${ln.trim().slice(0, 220)}`);
      re.lastIndex = 0;
    });
  }
  console.log(`\n### ${nm} (${hits.length})`);
  console.log(hits.slice(0, 80).join('\n'));
}
