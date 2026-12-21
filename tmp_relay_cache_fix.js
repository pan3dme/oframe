const fs = require('fs');

function apply(file, replacements) {
  let content = fs.readFileSync(file, 'latin1');
  console.log(file);
  for (const [oldText, newText] of replacements) {
    const variants = [oldText, oldText.replace(/\n/g, '\r\n')];
    let found = false;
    for (const v of variants) {
      if (content.split(v).length - 1 === 1) {
        content = content.replace(v, newText.includes('\r\n') ? newText : newText.replace(/\n/g, v.includes('\r\n') ? '\r\n' : '\n'));
        found = true;
        console.log('  OK   ' + oldText.split('\n')[0].slice(0, 72));
        break;
      }
    }
    if (!found) { console.log('  [FAIL] ' + oldText.split('\n')[0]); process.exitCode = 1; }
  }
  fs.writeFileSync(file, content, 'latin1');
}

apply('d:/oframesrc/wechat/STM32_LORA_CENTEN/User/centen_relay.c', [[
  '    ++count;\n}\n\n/* Called when a valid wall clock arrives. Pending records keep their local\n',
  '    ++count;\n}\n\nvoid centen_relay_set_limit(uint16_t limit)\n{\n    if (limit < 10u) limit = 10u;\n    if (limit > 100u) limit = 100u;\n    cacheLimit = limit;\n    while (count > cacheLimit) {\n        take(NULL, 1u + sizeof(uint32_t) + (cache[head] & 0x7Fu));\n        --count;\n        if (remaining) --remaining;\n    }\n}\n\n/* Called when a valid wall clock arrives. Pending records keep their local\n',
]]);

apply('d:/oframesrc/wechat/STM32_LORA_CENTEN/Core/Src/main.c', [[
  '  loadNameFromFlash();   /* override default if a bindDeviceId was saved */\n  printf_logo();         /* now prints the persisted frequency */\n',
  '  loadNameFromFlash();   /* override default if a bindDeviceId was saved */\n  centen_relay_set_limit(cacheLimit);\n  printf_logo();         /* now prints the persisted frequency */\n',
]]);
