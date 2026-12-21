const fs = require('fs');

function replaceOnce(file, oldText, newText) {
  let s = fs.readFileSync(file, 'latin1');
  const variants = [oldText, oldText.replace(/\n/g, '\r\n')];
  let used = null;
  for (const v of variants) {
    if (s.split(v).length - 1 === 1) { used = v; break; }
  }
  if (!used) { console.log('[FAIL] ' + file + ' :: ' + oldText); process.exitCode = 1; return; }
  const nl = used.includes('\r\n') ? '\r\n' : '\n';
  s = s.replace(used, newText.split('\n').join(nl));
  fs.writeFileSync(file, s, 'latin1');
  console.log('OK ' + file + ' :: ' + oldText.slice(0, 60));
}

function replaceInLine(file, needle, oldSub, newSub) {
  let s = fs.readFileSync(file, 'latin1');
  const idx = s.indexOf(needle);
  if (idx < 0) { console.log('[FAIL] needle ' + file + ' :: ' + needle); process.exitCode = 1; return; }
  let start = s.lastIndexOf('\n', idx - 1) + 1;
  let end = s.indexOf('\n', idx);
  if (end < 0) end = s.length;
  const line = s.slice(start, end);
  if (line.indexOf(oldSub) < 0) { console.log('[FAIL] sub ' + file + ' :: ' + oldSub); process.exitCode = 1; return; }
  const newLine = line.replace(oldSub, newSub);
  s = s.slice(0, start) + newLine + s.slice(end);
  fs.writeFileSync(file, s, 'latin1');
  console.log('OK ' + file + ' :: ' + oldSub + ' -> ' + newSub);
}

const ino = 'd:/oframesrc/arduino/esp32_only_send_433/esp32_only_send_433.ino';
replaceOnce(ino, '#define GPS_SEARCH_MIN_MIN      1', '#define GPS_SEARCH_MIN_MIN      2');
replaceInLine(ino, '[CMD] srch', '1~10', '2~10');

const stm = 'd:/oframesrc/wechat/STM32_ONLY_SEND/Core/Src/main.c';
replaceOnce(stm, '#define GPS_SEARCH_MIN_MIN  1', '#define GPS_SEARCH_MIN_MIN  2');
replaceOnce(stm, 'searchtime cmd 1~10 min', 'searchtime cmd 2~10 min');
replaceOnce(stm, '(searchtime cmd, 1~10 min)', '(searchtime cmd, 2~10 min)');
replaceOnce(stm, 'N minutes (1~10)', 'N minutes (2~10)');
replaceInLine(stm, '[CMD] srch', '1~10', '2~10');
