const fs = require('fs');

function fixCommentBefore(file, marker, replacement) {
  let s = fs.readFileSync(file, 'latin1');
  const idx = s.indexOf(marker);
  if (idx < 0) { console.log('[FAIL] marker ' + file); process.exitCode = 1; return; }
  const start = s.lastIndexOf('\n', idx - 2) + 1;
  const end = idx - 1; // exclude newline before marker
  const oldLine = s.slice(start, end);
  s = s.slice(0, start) + replacement + s.slice(end);
  fs.writeFileSync(file, s, 'latin1');
  console.log('OK ' + file + ' :: ' + oldLine.slice(0, 50));
}

function fixDefineLine(file, marker, replacement) {
  let s = fs.readFileSync(file, 'latin1');
  const idx = s.indexOf(marker);
  if (idx < 0) { console.log('[FAIL] marker ' + file); process.exitCode = 1; return; }
  const start = s.lastIndexOf('\n', idx - 1) + 1;
  let end = s.indexOf('\n', idx);
  if (end < 0) end = s.length;
  const oldLine = s.slice(start, end);
  s = s.slice(0, start) + replacement + s.slice(end);
  fs.writeFileSync(file, s, 'latin1');
  console.log('OK ' + file + ' :: ' + oldLine.slice(0, 50));
}

fixCommentBefore(
  'd:/oframesrc/arduino/esp32_only_send_433/esp32_only_send_433.ino',
  'static uint32_t gpsEmptyLimitMs(void)',
  '/* No-signal early-stop threshold: half of configured search time, min 2 min. */'
);
fixCommentBefore(
  'd:/oframesrc/wechat/STM32_ONLY_SEND/Core/Src/main.c',
  'static uint32_t gpsEmptyLimitMs(void)',
  '/* No-signal early-stop threshold: half of configured search time, min 2 min. */'
);
for (const f of [
  'd:/oframesrc/arduino/esp32_only_send_433/gps_signal.h',
  'd:/oframesrc/wechat/STM32_ONLY_SEND/Core/Inc/gps_signal.h',
]) {
  fixDefineLine(
    f,
    '#define GPS_EMPTY_MS 120000u',
    '#define GPS_EMPTY_MS 120000u  /* minimum no-signal wait; actual = max(this, search/2) */'
  );
}
