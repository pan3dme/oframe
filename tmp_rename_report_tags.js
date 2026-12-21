const fs = require('fs');

const files = [
  'd:/oframesrc/arduino/esp32_only_send_433/esp32_only_send_433.ino',
  'd:/oframesrc/wechat/STM32_ONLY_SEND/Core/Src/main.c',
];

const pairs = [
  ['|DAYTM|', '|daytm|'],
  ['|INFO|', '|info|'],
  ['|DRIFT|', '|drift|'],
  ['|RSSI|', '|rssi|'],
  ['|MAPCT|', '|cent|'],
  ['|UID|', '|uid|'],
  ['|SRCH|', '|srch|'],
  ['|errstat||', '|err||'],
  ['|RST|', '|rst|'],
  ['|TXTO|', '|txto|'],
  ['sendComAckMessage("extendtime"', 'sendComAckMessage("extm"'],
];

for (const file of files) {
  const before = fs.readFileSync(file, 'latin1');
  let after = before;
  const counts = {};
  for (const [a, b] of pairs) {
    const parts = after.split(a);
    counts[a] = parts.length - 1;
    if (parts.length > 1) after = parts.join(b);
  }
  fs.writeFileSync(file, after, 'latin1');
  console.log(file);
  console.log(counts);
}
