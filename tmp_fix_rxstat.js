const fs = require('fs');

function repl(file, pairs) {
  const before = fs.readFileSync(file, 'latin1');
  let after = before;
  for (const [a, b] of pairs) {
    if (after.includes(a)) after = after.split(a).join(b);
  }
  if (after !== before) {
    fs.writeFileSync(file, after, 'latin1');
    console.log('updated', file);
  } else {
    console.log('no change', file);
  }
}

repl('d:/oframesrc/cowsheepwechat/pages/dtu-cmd/dtu-cmd.js', [
  ["cmd: 'rxstat'", "cmd: 'stat'"],
]);
repl('d:/oframesrc/wechat/STM32_ONLY_SEND/Core/Src/main.c', [
  ['strcmp(fields[2], "rxstat")', 'strcmp(fields[2], "stat")'],
  ['printf("[CMD] rxstat:', 'printf("[CMD] stat:'],
]);
repl('d:/oframesrc/arduino/esp32_only_send_433/esp32_only_send_433.ino', [
  ['strcmp(fields[2], "rxstat")', 'strcmp(fields[2], "stat")'],
  ['Serial.printf("[CMD] rxstat:', 'Serial.printf("[CMD] stat:'],
]);

const mapw = 'd:/oframesrc/cowsheepwechat/pages/map/map.wxml';
const before = fs.readFileSync(mapw, 'utf8');
const after = before.replace('{"cmd":"gpstim","value":30}', '{"cmd":"gwin","value":30}');
if (after !== before) {
  fs.writeFileSync(mapw, after, 'utf8');
  console.log('updated', mapw);
} else {
  console.log('no change', mapw);
}
