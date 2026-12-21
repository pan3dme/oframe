const fs = require('fs');

function apply(file, replacements) {
  let content = fs.readFileSync(file, 'latin1');
  console.log(file);
  for (const [oldText, newText] of replacements) {
    const variants = [oldText, oldText.replace(/\n/g, '\r\n')];
    let used = null;
    for (const v of variants) {
      if (content.split(v).length - 1 === 1) { used = v; break; }
    }
    if (!used) {
      console.log('  [FAIL] ' + oldText.split('\n')[0]);
      process.exitCode = 1;
      continue;
    }
    const nl = used.includes('\r\n') ? '\r\n' : '\n';
    content = content.replace(used, newText.split('\n').join(nl));
    console.log('  OK   ' + oldText.split('\n')[0].slice(0, 76));
  }
  fs.writeFileSync(file, content, 'latin1');
}

const ino = 'd:/oframesrc/arduino/esp32_only_send_433/esp32_only_send_433.ino';
apply(ino, [
  [
    'static uint8_t gpsWaitForFix(uint32_t minMs, uint32_t timeoutMs) {\n',
    '/* 无卫星提前结束阈值：设定搜星时间的一半，最小 2 分钟。 */\nstatic uint32_t gpsEmptyLimitMs(void) {\n  uint32_t half = gpsSearchMaxMs / 2u;\n  return half > GPS_EMPTY_MS ? half : GPS_EMPTY_MS;\n}\n\nstatic uint8_t gpsWaitForFix(uint32_t minMs, uint32_t timeoutMs) {\n',
  ],
  [
    '  gpsNoSignalStop = 0;\n  uint32_t startTick = millis();\n',
    '  gpsNoSignalStop = 0;\n  uint32_t startTick = millis();\n  uint32_t emptyLimit = gpsEmptyLimitMs();\n',
  ],
  [
    '    if (!gpsContTotalMin && gpsSignal.empty &&\n        millis() - gpsSignal.emptySince >= GPS_EMPTY_MS) {\n      gpsNoSignalStop = 1;\n      Serial.printf("[GPS] no tracked satellite for 120s, stop early\\r\\n");\n',
    '    if (!gpsContTotalMin && gpsSignal.empty &&\n        millis() - gpsSignal.emptySince >= emptyLimit) {\n      gpsNoSignalStop = 1;\n      Serial.printf("[GPS] no tracked satellite for %lus, stop early\\r\\n",\n                    (unsigned long)(emptyLimit / 1000u));\n',
  ],
]);

const stm = 'd:/oframesrc/wechat/STM32_ONLY_SEND/Core/Src/main.c';
apply(stm, [
  [
    'static uint8_t gpsWaitForFix(uint32_t minMs, uint32_t timeoutMs)\n{\n',
    '/* 无卫星提前结束阈值：设定搜星时间的一半，最小 2 分钟。 */\nstatic uint32_t gpsEmptyLimitMs(void)\n{\n  uint32_t half = gpsSearchMaxMs / 2u;\n  return half > GPS_EMPTY_MS ? half : GPS_EMPTY_MS;\n}\n\nstatic uint8_t gpsWaitForFix(uint32_t minMs, uint32_t timeoutMs)\n{\n',
  ],
  [
    '  gpsNoSignalStop = 0;\n  uint32_t startTick  = HAL_GetTick();\n',
    '  gpsNoSignalStop = 0;\n  uint32_t startTick  = HAL_GetTick();\n  uint32_t emptyLimit = gpsEmptyLimitMs();\n',
  ],
  [
    '    if (!gpsContTotalMin && gpsSignal.empty &&\n        HAL_GetTick() - gpsSignal.emptySince >= GPS_EMPTY_MS) {\n      gpsNoSignalStop = 1;\n      printf("[GPS] no tracked satellite for 120s, stop early\\r\\n");\n',
    '    if (!gpsContTotalMin && gpsSignal.empty &&\n        HAL_GetTick() - gpsSignal.emptySince >= emptyLimit) {\n      gpsNoSignalStop = 1;\n      printf("[GPS] no tracked satellite for %lus, stop early\\r\\n",\n             (unsigned long)(emptyLimit / 1000u));\n',
  ],
]);

for (const f of [
  'd:/oframesrc/arduino/esp32_only_send_433/gps_signal.h',
  'd:/oframesrc/wechat/STM32_ONLY_SEND/Core/Inc/gps_signal.h',
]) {
  apply(f, [[
    '#define GPS_EMPTY_MS 120000u\n',
    '#define GPS_EMPTY_MS 120000u  /* 无卫星提前结束的最小等待；实际阈值=max(此值, 设定搜星时间/2) */\n',
  ]]);
}
