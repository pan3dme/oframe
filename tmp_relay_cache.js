const fs = require('fs');

function apply(file, replacements) {
  let content = fs.readFileSync(file, 'latin1');
  console.log(file);
  for (const [oldText, newText] of replacements) {
    const variants = [oldText, oldText.replace(/\n/g, '\r\n')];
    let matched = 0;
    let use = null;
    for (const v of variants) {
      const c = content.split(v).length - 1;
      if (c === 1) { matched = c; use = v; break; }
      if (c > 1) { matched = c; break; }
    }
    if (matched !== 1) {
      console.log('  [FAIL] matches=' + matched + ' :: ' + oldText.split('\n')[0]);
      process.exitCode = 1;
      continue;
    }
    const nv = newText.includes('\r\n') ? newText : newText.replace(/\n/g, variants[0] === use ? '\n' : '\r\n');
    content = content.replace(use, nv);
    console.log('  OK   ' + oldText.split('\n')[0].slice(0, 72));
  }
  fs.writeFileSync(file, content, 'latin1');
}

const esp32Cores = [
  'd:/oframesrc/arduino/esp32_centen_433/centen_core.cpp',
  'd:/oframesrc/arduino/esp32_centen_915/centen_core.cpp',
];
const coreReplacements = [
  [
    'static Preferences prefs;\n',
    'static Preferences prefs;\n#define CENTEN_CACHE_LIMIT_MIN   10u\n#define CENTEN_CACHE_LIMIT_MAX   100u\n#define CENTEN_CACHE_LIMIT_DEF   100u\n',
  ],
  [
    'static uint8_t gPower = DEFAULT_POWER;\n',
    'static uint8_t gPower = DEFAULT_POWER;\nstatic uint16_t gCacheLimit = CENTEN_CACHE_LIMIT_DEF;\n',
  ],
  [
    '    prefs.putUInt("freq", gFreqHz);\n    prefs.end();\n',
    '    prefs.putUInt("freq", gFreqHz);\n    prefs.putUInt("climit", gCacheLimit);\n    prefs.end();\n',
  ],
  [
    '    gSeq = prefs.getUInt("seq", 0);\n',
    '    gSeq = prefs.getUInt("seq", 0);\n    gCacheLimit = prefs.getUInt("climit", CENTEN_CACHE_LIMIT_DEF);\n',
  ],
  [
    '    if (gPower < 1 || gPower > max_tx_power()) gPower = DEFAULT_POWER;\n',
    '    if (gPower < 1 || gPower > max_tx_power()) gPower = DEFAULT_POWER;\n    if (gCacheLimit < CENTEN_CACHE_LIMIT_MIN || gCacheLimit > CENTEN_CACHE_LIMIT_MAX)\n        gCacheLimit = CENTEN_CACHE_LIMIT_DEF;\n',
  ],
  [
    '    ++gSeq;\n}\n\nstatic void load_settings(void) {\n',
    '    ++gSeq;\n}\n\nuint16_t centen_cache_limit(void) {\n    return gCacheLimit;\n}\n\nstatic void load_settings(void) {\n',
  ],
  [
    '    } else if (strcmp(c, "info") == 0) {\n        send_readinfo();\n',
    '    } else if (strcmp(c, "cache") == 0) {\n        uint32_t lim = 0;\n        if (parse_uint(v, CENTEN_CACHE_LIMIT_MIN, CENTEN_CACHE_LIMIT_MAX, &lim)) {\n            gCacheLimit = (uint16_t)lim;\n            if (gCacheClear) gCacheClear();\n            centen_save_settings();\n            centen_debug_printf("[CMD] cache limit %u\\r\\n", (unsigned int)lim);\n        } else {\n            centen_debug_printf("[CMD] cache bad %s (10-100)\\r\\n", v);\n        }\n    } else if (strcmp(c, "info") == 0) {\n        send_readinfo();\n',
  ],
];
const coreHeaderReplacements = [
  [
    'const char *centen_device_name(void);\n',
    'const char *centen_device_name(void);\n/* LoRa 接收缓存上限（10~100，默认100），由 DTU 指令 cache 设置并持久化。 */\nuint16_t centen_cache_limit(void);\n',
  ],
];
const esp32Ino = [
  'd:/oframesrc/arduino/esp32_centen_433/esp32_centen_433.ino',
  'd:/oframesrc/arduino/esp32_centen_915/esp32_centen_915.ino',
];
const inoReplacements = [
  [
    '    gRxCacheNext = (uint16_t)((gRxCacheNext + 1) % RX_CACHE_MAX);\n    if (gRxCacheCount < RX_CACHE_MAX) gRxCacheCount++;\n',
    '    uint16_t limit = centen_cache_limit();\n    if (gRxCacheCount > limit) {\n        gRxCacheCount = limit;\n        gRxCacheNext %= limit;\n    }\n    gRxCacheNext = (uint16_t)((gRxCacheNext + 1) % limit);\n    if (gRxCacheCount < limit) gRxCacheCount++;\n',
  ],
  [
    '    uint16_t slot = (uint16_t)((gRxCacheNext + RX_CACHE_MAX - gRxCacheCount) % RX_CACHE_MAX);\n    for (i = 0; i < gRxCacheCount; ++i) {\n',
    '    uint16_t limit = centen_cache_limit();\n    uint16_t slot = (uint16_t)((gRxCacheNext + limit - gRxCacheCount) % limit);\n    for (i = 0; i < gRxCacheCount; ++i) {\n',
  ],
  [
    '            cache_set_text_time(r->text, sizeof(r->text), r->epoch);\n        }\n        slot = (uint16_t)((slot + 1u) % RX_CACHE_MAX);\n',
    '            cache_set_text_time(r->text, sizeof(r->text), r->epoch);\n        }\n        slot = (uint16_t)((slot + 1u) % limit);\n',
  ],
  [
    '    if (gRxCacheCount == 0) return false;\n    uint16_t slot = (uint16_t)((gRxCacheNext + RX_CACHE_MAX - gRxCacheCount) % RX_CACHE_MAX);\n',
    '    if (gRxCacheCount == 0) return false;\n    uint16_t limit = centen_cache_limit();\n    uint16_t slot = (uint16_t)((gRxCacheNext + limit - gRxCacheCount) % limit);\n',
  ],
  [
    '    uint16_t slot = (uint16_t)((gRxCacheNext + RX_CACHE_MAX - gRxCacheCount) % RX_CACHE_MAX);\n    centen_queue_ble_text(gRxCache[slot].text);\n',
    '    uint16_t limit = centen_cache_limit();\n    uint16_t slot = (uint16_t)((gRxCacheNext + limit - gRxCacheCount) % limit);\n    centen_queue_ble_text(gRxCache[slot].text);\n',
  ],
];

for (const f of esp32Cores) apply(f, coreReplacements);
for (const f of esp32Cores) apply(f.replace('centen_core.cpp', 'centen_core.h'), coreHeaderReplacements);
for (const f of esp32Ino) apply(f, inoReplacements);

const relayH = 'd:/oframesrc/wechat/STM32_LORA_CENTEN/User/centen_relay.h';
apply(relayH, [[
  'void centen_relay_cache(const char *text, uint32_t epoch, uint8_t timePending);\n',
  'void centen_relay_cache(const char *text, uint32_t epoch, uint8_t timePending);\n/* Set LoRa replay cache limit (10~100, default 100). */\nvoid centen_relay_set_limit(uint16_t limit);\n',
]]);

const relayC = 'd:/oframesrc/wechat/STM32_LORA_CENTEN/User/centen_relay.c';
apply(relayC, [
  [
    '#define CACHE_LIMIT 100u\n',
    'static uint16_t cacheLimit = 100u;\n',
  ],
  [
    '    while (count >= CACHE_LIMIT || used + 1u + sizeof(epoch) + n > CACHE_BYTES) {\n',
    '    while (count >= cacheLimit || used + 1u + sizeof(epoch) + n > CACHE_BYTES) {\n',
  ],
  [
    '    ++count;\n}\n\n/* Called when a valid wall clock arrives.\n',
    '    ++count;\n}\n\nvoid centen_relay_set_limit(uint16_t limit)\n{\n    if (limit < 10u) limit = 10u;\n    if (limit > 100u) limit = 100u;\n    cacheLimit = limit;\n    while (count > cacheLimit) {\n        take(NULL, 1u + sizeof(uint32_t) + (cache[head] & 0x7Fu));\n        --count;\n        if (remaining) --remaining;\n    }\n}\n\n/* Called when a valid wall clock arrives.\n',
  ],
]);

const stmMain = 'd:/oframesrc/wechat/STM32_LORA_CENTEN/Core/Src/main.c';
apply(stmMain, [
  [
    'static uint32_t currentFreqHz = DEFAULT_FREQ; /* lorahz: saved separately, applied on RF wake */\n',
    'static uint32_t currentFreqHz = DEFAULT_FREQ; /* lorahz: saved separately, applied on RF wake */\nstatic uint16_t cacheLimit = 100u;  /* LoRa replay cache limit (10~100), persisted separately */\n',
  ],
  [
    '#define FREQ_COMMIT     0x51524531u /* "FRE1" */\n',
    '#define FREQ_COMMIT     0x51524531u /* "FRE1" */\n\n/* LoRa cache count record: 16 bytes at +352, same page as lorahz. */\n#define CACHE_REC_OFF   352u\n#define CACHE_MAGIC     0x48434143u /* "CACH" */\n#define CACHE_COMMIT    0x4B434143u /* "CACK" */\n',
  ],
  [
    'static uint32_t freq_record_read(uint32_t address) {\n  const uint32_t *p = (const uint32_t *)(address + FREQ_REC_OFF);\n  if (p[0] == FREQ_MAGIC && p[3] == FREQ_COMMIT && p[2] == ~p[1] &&\n      p[1] >= 405000000u && p[1] <= 1080000000u) return p[1];\n  return 0;\n}\n',
    'static uint32_t freq_record_read(uint32_t address) {\n  const uint32_t *p = (const uint32_t *)(address + FREQ_REC_OFF);\n  if (p[0] == FREQ_MAGIC && p[3] == FREQ_COMMIT && p[2] == ~p[1] &&\n      p[1] >= 405000000u && p[1] <= 1080000000u) return p[1];\n  return 0;\n}\n\nstatic uint16_t cache_record_read(uint32_t address) {\n  const uint32_t *p = (const uint32_t *)(address + CACHE_REC_OFF);\n  if (p[0] == CACHE_MAGIC && p[3] == CACHE_COMMIT && p[2] == ~p[1] &&\n      p[1] >= 10u && p[1] <= 100u) return (uint16_t)p[1];\n  return 0;\n}\n',
  ],
  [
    '  uint32_t pageError, address, oldFreq;\n',
    '  uint32_t pageError, address, oldFreq;\n  uint16_t oldCache;\n',
  ],
  [
    '  oldFreq = configActiveAddr ? freq_record_read(configActiveAddr) : 0;\n',
    '  oldFreq = configActiveAddr ? freq_record_read(configActiveAddr) : 0;\n  oldCache = configActiveAddr ? cache_record_read(configActiveAddr) : 0;\n',
  ],
  [
    '      strcmp(old->name, deviceName) == 0 && old->power == localTxPower &&\n      oldFreq == currentFreqHz) return 1;\n',
    '      strcmp(old->name, deviceName) == 0 && old->power == localTxPower &&\n      oldFreq == currentFreqHz && oldCache == cacheLimit) return 1;\n',
  ],
  [
    '    if (ok && !flash_program_hwords(address + FREQ_REC_OFF,\n                                    (const uint8_t *)freqRec, sizeof(freqRec))) ok = 0;\n  }\n  /* Settings commit is written last; the frequency record has its own commit. */\n',
    '    if (ok && !flash_program_hwords(address + FREQ_REC_OFF,\n                                    (const uint8_t *)freqRec, sizeof(freqRec))) ok = 0;\n  }\n  {\n    uint32_t cacheRec[4];\n    cacheRec[0] = CACHE_MAGIC;\n    cacheRec[1] = cacheLimit;\n    cacheRec[2] = ~cacheLimit;\n    cacheRec[3] = CACHE_COMMIT;\n    if (ok && !flash_program_hwords(address + CACHE_REC_OFF,\n                                    (const uint8_t *)cacheRec, sizeof(cacheRec))) ok = 0;\n  }\n  /* Settings commit is written last; frequency/cache records have their own commits. */\n',
  ],
  [
    '    if (savedFreq) currentFreqHz = savedFreq;\n  }\n  syncRelayCenter();\n',
    '    if (savedFreq) currentFreqHz = savedFreq;\n  }\n  {\n    uint16_t savedCache = configActiveAddr ? cache_record_read(configActiveAddr) : 0;\n    if (!savedCache) savedCache = cache_record_read(CONFIG_PAGE_A);\n    if (!savedCache) savedCache = cache_record_read(CONFIG_PAGE_B);\n    if (savedCache) cacheLimit = savedCache;\n  }\n  syncRelayCenter();\n',
  ],
  [
    '  loadConfigFromFlash();\n  loadNameFromFlash();   /* override default if a bindDeviceId was saved */\n  printf_logo();\n',
    '  loadConfigFromFlash();\n  loadNameFromFlash();   /* override default if a bindDeviceId was saved */\n  centen_relay_set_limit(cacheLimit);\n  printf_logo();\n',
  ],
  [
    '    if (!flash_save_all()) printf("[DTU] save fail\\r\\n");\n    printf("[DTU] freq %luMHz boot\\r\\n", (unsigned long)mhz);\n    HAL_Delay(500);\n    recoveryReboot(CENTEN_FAULT_CMD);\n  } else if (strcmp(cmd, "ren") == 0) {\n',
    '    if (!flash_save_all()) printf("[DTU] save fail\\r\\n");\n    printf("[DTU] freq %luMHz boot\\r\\n", (unsigned long)mhz);\n    HAL_Delay(500);\n    recoveryReboot(CENTEN_FAULT_CMD);\n  } else if (strcmp(cmd, "cache") == 0) {\n    uint32_t lim;\n    if (!centen_parse_uint(val, 10u, 100u, &lim)) {\n      printf("[DTU] cache bad %s (10-100)\\r\\n", val);\n      return;\n    }\n    cacheLimit = (uint16_t)lim;\n    centen_relay_set_limit(cacheLimit);\n    if (!flash_save_all()) printf("[DTU] save fail\\r\\n");\n    printf("[DTU] cache %u\\r\\n", (unsigned int)lim);\n  } else if (strcmp(cmd, "ren") == 0) {\n',
  ],
]);
