const fs = require('fs');

const tasks = [
  {
    file: 'd:/oframesrc/arduino/esp32_only_send_433/esp32_only_send_433.ino',
    replacements: [
      ['#define DEMO_VER            "V2.23-ESP"', '#define DEMO_VER            "V2.24-ESP"'],
      ['#define APP_VERSION         32u', '#define APP_VERSION         33u'],
    ],
  },
  {
    file: 'd:/oframesrc/wechat/STM32_ONLY_SEND/Core/Src/main.c',
    replacements: [
      ['#define DEMO_VER     "V2.25"', '#define DEMO_VER     "V2.26"'],
      ['#define APP_VERSION         34u', '#define APP_VERSION         35u'],
    ],
  },
  {
    file: 'd:/oframesrc/arduino/esp32_centen_433/centen_core.cpp',
    replacements: [
      ['"%d|%s|INFO|0T|%luHZ|%udbm|V1.4|%lu|"', '"%d|%s|INFO|0T|%luHZ|%udbm|V1.5|%lu|"'],
    ],
  },
  {
    file: 'd:/oframesrc/arduino/esp32_centen_915/centen_core.cpp',
    replacements: [
      ['"%d|%s|INFO|0T|%luHZ|%udbm|V1.4|%lu|"', '"%d|%s|INFO|0T|%luHZ|%udbm|V1.5|%lu|"'],
    ],
  },
  {
    file: 'd:/oframesrc/wechat/STM32_LORA_CENTEN/Core/Src/main.c',
    replacements: [
      ['#define DEMO_VER "V1.6"', '#define DEMO_VER "V1.7"'],
    ],
  },
];

for (const { file, replacements } of tasks) {
  let content = fs.readFileSync(file, 'latin1');
  console.log(file);
  for (const [oldText, newText] of replacements) {
    const count = content.split(oldText).length - 1;
    if (count !== 1) {
      console.log(`  [SKIP/CHECK] "${oldText}" matches=${count}`);
      continue;
    }
    content = content.replace(oldText, newText);
    console.log(`  ${oldText} -> ${newText}`);
  }
  fs.writeFileSync(file, content, 'latin1');
}
