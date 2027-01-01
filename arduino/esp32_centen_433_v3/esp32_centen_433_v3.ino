/*
 * esp32_centen - ESP32-S3 / SX1262 version of STM32_LORA_CENTEN
 *
 * Board: Heltec WiFi LoRa 32 (V4)
 * LoRa:  SX1262, 915MHz default (lorahz cmd: 400-960MHz) / SF11 / BW125 /
 *        CR4-8 / HW-CRC OFF + SW CRC16
 * DTU:   Serial2, 115200, RX=39, TX=38, CENTEN_DTU_ENABLE=1 (queries
 *        config,get,nettime for the clock that feeds "4|ts|name")
 * Debug: USB Serial, 115200; accepts JSON commands just like CENTEN USART1
 * BLE:   FFE0/FFE1, writes feed the command parser, serial logs are notified
 */


#include "Arduino.h"
#include "LoRaWan_APP.h"
#include "HT_SSD1306Wire.h"
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <WiFi.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <AliyunIoTSDK.h>

/* Aliyun IoT triple for this relay (MQTT endpoint: cn-shanghai). */
#define ALIYUN_PRODUCT_KEY   "iq66cDleQPs"
#define ALIYUN_DEVICE_NAME   "esp32_112"
#define ALIYUN_DEVICE_SECRET "e9061bd3412bc60a6ad735ce2845a06c"
#define ALIYUN_REGION_ID     "cn-shanghai"

/* CENTEN_DTU_ENABLE lives in centen_core.h (default 1). Do not define it
 * here: a macro set in the .ino is invisible to centen_core.cpp, which would
 * then skip every DTU query and never learn the network time. */

#include "centen_core.h"
#include "centen_radio.h"

#ifndef HELTEC_BOARD
#define HELTEC_BOARD 30
#endif
#ifndef SLOW_CLK_TPYE
#define SLOW_CLK_TPYE 0
#endif

#define DTU_RX_PIN   39
#define DTU_TX_PIN   38
#define PA_POWER     7
#define PA_EN        2
#define PA_TX_EN     46
#define SERVICE_UUID           "0000ffe0-0000-1000-8000-00805f9b34fb"
#define CHARACTERISTIC_UUID    "0000ffe1-0000-1000-8000-00805f9b34fb"

static BLECharacteristic *gBleChar = NULL;
static bool gBleConnected = false;
static uint32_t gBleNotifyTick = 0;
static String gBleName;

/* BLE ????????? LoRa ??????????100 ??????????????????????? * ????????{"syncing":true,...} ??? 0.5s/?????????????BLE ????????*/
#define RX_CACHE_MAX 100
struct RxCacheRec {
    uint32_t epoch;       /* valid wall epoch, or boot-relative seconds while pending */
    uint32_t millis;      /* receive millis(), used to correct pending timestamps */
    uint8_t timePending;  /* 1 = epoch is boot-relative and needs correction */
    char text[176];
};
static RxCacheRec gRxCache[RX_CACHE_MAX];
static uint16_t gRxCacheCount = 0;
uint16_t centen_cache_count(void) { return gRxCacheCount; }
static uint16_t gRxCacheNext = 0;
static uint8_t gReplayActive = 0;
static uint32_t gReplayTick = 0;
/* ????BLE ????????????????? syncing:true ??????????????????? * ????????? 0????????yncing:false ??? 0 ?????????????*/
static uint8_t gBlePushEnabled = 0;

/* 强制推送队列：[ALLINFO] 行（其它中继回发的 name|xxx）无视 syncing 门控，
 * 连上蓝牙就转发给小程序。与受门控的普通队列分开，互不干扰。 */
#define FORCE_Q_MAX 16
static char gForceQueue[FORCE_Q_MAX][160];
static uint8_t gForceHead = 0, gForceTail = 0;

void centen_clear_force(void) { gForceTail = gForceHead; }

static void force_queue_text(const char *text) {
    uint8_t next = (uint8_t)((gForceHead + 1u) % FORCE_Q_MAX);
    if (next == gForceTail) return;              /* 队列满，丢弃最旧压力下的新行 */
    strncpy(gForceQueue[gForceHead], text, sizeof(gForceQueue[0]) - 1);
    gForceQueue[gForceHead][sizeof(gForceQueue[0]) - 1] = 0;
    gForceHead = next;
}

static bool force_pop_text(char *out, size_t size) {
    if (gForceTail == gForceHead) return false;
    strncpy(out, gForceQueue[gForceTail], size - 1);
    out[size - 1] = 0;
    gForceTail = (uint8_t)((gForceTail + 1u) % FORCE_Q_MAX);
    return true;
}

static void cache_set_text_time(char *line, size_t cap, uint32_t epoch) {
    char *p = strstr(line, " dev=");
    if (!p) p = line;
    p = strstr(p, " t=");
    if (!p) return;
    char *digits = p + 3;
    char *end = digits;
    while (*end >= '0' && *end <= '9') end++;
    char num[11];
    int n = snprintf(num, sizeof(num), "%lu", (unsigned long)epoch);
    if (n <= 0) return;
    size_t prefix = (size_t)(digits - line);
    size_t suffix = strlen(end);
    if (prefix + (size_t)n + suffix >= cap) return;
    memmove(digits + n, end, suffix + 1u);
    memcpy(digits, num, (size_t)n);
}

/* Snapshot indices, not a second copy of the relay data. */
static uint8_t pairKeep[RX_CACHE_MAX];
static uint16_t pairNext, pairTotal, pairLeft, pairRetained;
static uint16_t pair_slot(unsigned i) {
    uint16_t limit = centen_cache_limit();
    return (uint16_t)((pairNext + limit - 1u - i) % limit);
}

static const char *pair_read(unsigned i) {
    const char *s = gRxCache[pair_slot(i)].text;
    return !strncmp(s, "[LORA RX] ", 10) ? s+10 : s;
}

/* 从 "[LORA RX] <body> dev=.. t=.. rssi=.. snr=.." 行取原始信号强度。 */
static void cache_line_signal(const char *text, int16_t *rssi, int16_t *snr) {
    const char *rp = strstr(text, " rssi=");
    const char *sp = strstr(text, " snr=");
    if (rssi) *rssi = rp ? (int16_t)atoi(rp + 6) : CENTEN_CACHE_NO_SIGNAL;
    if (snr) *snr = sp ? (int16_t)atoi(sp + 5) : CENTEN_CACHE_NO_SIGNAL;
}

/* pull|2: indexes are newest first. No float parser or per-device table.
 * A failed 1/5 may be the latest report, but never counts as a GPS fix. */
static int pair_coord(const char **src, unsigned limit, int *nonzero) {
    const char *p = *src;
    unsigned v = 0;
    int frac = 0;
    if (*p == '-' || *p == '+') ++p;
    if (*p < '0' || *p > '9') return 0;
    while (*p >= '0' && *p <= '9') {
        v = v * 10u + (unsigned)(*p++ - '0');
        if (v > limit) return 0;
    }
    /* Bare integers can be offsets that the relay could not restore. */
    if (*p++ != '.' || *p < '0' || *p > '9') return 0;
    while (*p >= '0' && *p <= '9') if (*p++ != '0') frac = 1;
    if (v == limit && frac) return 0;
    if (v || frac) *nonzero = 1;
    *src = p;
    return 1;
}

static int pair_fix(const char *p) {
    int nonzero = 0;
    return pair_coord(&p,90,&nonzero) && *p++ == ',' &&
           pair_coord(&p,180,&nonzero) && (*p == '|' || *p == ' ' || !*p) && nonzero;
}

/* pair_read(i) returns scratch text valid until the next read. */
static void pair_select(unsigned total, uint8_t *keep) {
    uint8_t seen[100] = {0};
    char id[32];
    unsigned i, j;
    memset(keep, 0, 100);
    for (i = 0; i < total; ++i) {
        const char *row, *bar;
        unsigned len, gps = total, sync1 = total, sync2 = total;
        int newestFix;
        if (seen[i]) continue;
        row = pair_read(i);
        if (!row || (row[0]!='1' && row[0]!='2' && row[0]!='5') || row[1]!='|') continue;
        bar = strchr(row+2, '|');
        if (!bar || bar == row+2 || !bar[1]) continue;
        len = (unsigned)(bar-row-2);
        if (len >= sizeof(id)) continue;
        memcpy(id, row+2, len);
        id[len] = 0;
        newestFix = row[0]!='2' && pair_fix(bar+1);
        if (row[0]=='2') sync1 = i;
        for (j = i+1; j < total; ++j) {
            if (seen[j]) continue;
            row = pair_read(j);
            if (!row || (row[0]!='1' && row[0]!='2' && row[0]!='5') || row[1]!='|' ||
                strncmp(row+2,id,len) || row[2+len]!='|' || !row[3+len]) continue;
            seen[j] = 1;
            if (row[0]=='2') {
                if (sync1==total) sync1=j;
                else if (sync2==total) sync2=j;
            } else if (gps==total && pair_fix(row+3+len)) gps=j;
        }
        if (newestFix || gps < total) {
            keep[i] = 1;
            if (gps < total) keep[gps] = 1;
            else if (sync1 < total) keep[sync1] = 1;
        } else {
            if (sync1 < total) keep[sync1] = 1;
            if (sync2 < total) keep[sync2] = 1;
        }
    }
}

// Snapshot all three pull modes. 1=pending, 0=filtered, 2=confirmed, 3=oversized.
// No destructive pop while a frame is in flight. New arrivals remain after compaction.
static int replayRow = -1;
void centen_pair_begin(bool pairOnly) {
    pairNext = gRxCacheNext;
    pairTotal = pairLeft = pairRetained = gRxCacheCount;
    replayRow = -1;
    if (pairOnly) pair_select(pairTotal, pairKeep);
    else memset(pairKeep,1,sizeof(pairKeep));
}
void centen_replay_confirm(void) {
    if (replayRow >= 0 && (unsigned)replayRow < pairRetained) pairKeep[replayRow] = 2;
    replayRow = -1;
}
void centen_replay_finish(void) {
    const uint16_t limit = centen_cache_limit();
    const unsigned first = (gRxCacheNext + limit - gRxCacheCount) % limit;
    unsigned kept = 0;
    for (unsigned j=0; j<gRxCacheCount; ++j) {
        if (j < pairRetained) {
            unsigned flag = pairKeep[pairRetained-1u-j];
            if (flag == 2 || (!pairLeft && replayRow < 0 && !flag)) continue;
        }
        if (kept != j) gRxCache[(first+kept)%limit] = gRxCache[(first+j)%limit];
        ++kept;
    }
    gRxCacheCount = kept;
    gRxCacheNext = (first+kept)%limit;
    pairTotal = pairRetained = pairLeft = 0;
    replayRow = -1;
}
bool centen_pair_next(char *buf, size_t size, uint32_t *epoch,
                      int16_t *rssi, int16_t *snr) {
    while (pairLeft) {
        unsigned i = pairTotal - pairLeft--;
        if (i >= pairRetained || pairKeep[i]!=1) continue;
        const char *body = pair_read(i);
        size_t n = strlen(body);
        for (const char *field : {" dev=", " t=", " rssi=", "\r", "\n"}) {
            const char *tail = strstr(body,field);
            if (tail && (size_t)(tail-body)<n) n=(size_t)(tail-body);
        }
        if (!n || n >= size) { pairKeep[i]=3; continue; }
        memcpy(buf,body,n);
        buf[n]=0;
        *epoch = gRxCache[pair_slot(i)].epoch;
        cache_line_signal(gRxCache[pair_slot(i)].text,rssi,snr);
        replayRow = (int)i;
        return true;
    }
    return false;
}

static void cache_lora_rx(const char *text) {
    if (pairRetained && gRxCacheCount == centen_cache_limit()) --pairRetained;
    RxCacheRec *r = &gRxCache[gRxCacheNext];
    uint32_t nowMs = millis();
    uint8_t valid = centen_time_valid() ? 1u : 0u;
    r->millis = nowMs;
    r->epoch = valid ? centen_now_sec() : (uint32_t)(nowMs / 1000UL);
    r->timePending = valid ? 0u : 1u;
    strncpy(r->text, text, sizeof(r->text) - 1);
    r->text[sizeof(r->text) - 1] = 0;
    cache_set_text_time(r->text, sizeof(r->text), r->epoch);
    uint16_t limit = centen_cache_limit();
    if (gRxCacheCount > limit) {
        gRxCacheCount = limit;
        gRxCacheNext %= limit;
    }
    gRxCacheNext = (uint16_t)((gRxCacheNext + 1) % limit);
    if (gRxCacheCount < limit) gRxCacheCount++;
}

/* A valid wall clock arrived: convert cached boot-relative receive times. */
static void cache_time_sync(uint32_t epochNow, uint32_t nowMs) {
    uint16_t i;
    uint16_t limit = centen_cache_limit();
    uint16_t slot = (uint16_t)((gRxCacheNext + limit - gRxCacheCount) % limit);
    for (i = 0; i < gRxCacheCount; ++i) {
        RxCacheRec *r = &gRxCache[slot];
        if (r->timePending) {
            uint32_t elapsed = (nowMs - r->millis) / 1000UL;
            r->epoch = (elapsed > epochNow) ? 0u : (epochNow - elapsed);
            r->timePending = 0u;
            cache_set_text_time(r->text, sizeof(r->text), r->epoch);
        }
        slot = (uint16_t)((slot + 1u) % limit);
    }
}

/* onebyone 取帧：弹出最新一条缓存，提取 LoRa 帧本体
 * （去掉 "[LORA RX] " 前缀与 " dev=.. t=.. rssi=.. snr=.." 尾部），
 * 并通过 epoch 带出该帧接收时刻。 */
static bool cache_pop_frame(char *buf, size_t size, uint32_t *epoch,
                            int16_t *rssi, int16_t *snr) {
    return centen_pair_next(buf,size,epoch,rssi,snr);
}

// Store management snapshots even with the local BLE stream enabled.
void centen_store_status(const char *body) {
    char line[160];
    snprintf(line, sizeof(line), "[LORA RX] %s dev=%s t=0", body, centen_device_name());
    cache_lora_rx(line);
}

// Reuse the existing ring and fragment sender. A read never consumes a record.
bool centen_peek_status(char *out, size_t size) {
    char prefix[40];
    snprintf(prefix,sizeof(prefix),"[LORA RX] 8|%s|",centen_device_name());
    uint16_t limit = centen_cache_limit();
    for (uint16_t i = 0; i < gRxCacheCount; ++i) {
        const char *s = gRxCache[(gRxCacheNext + limit - i - 1u) % limit].text;
        if (strncmp(s,prefix,strlen(prefix))) continue;
        s += 10;
        if (strlen(s) >= size) return false;
        strcpy(out,s);
        return true;
    }
    return false;
}

static void cache_clear_all(void) {
    replayRow = -1;
    pairLeft = pairTotal = pairRetained = 0;
    gRxCacheCount = 0;
    gRxCacheNext = 0;
}

static void ble_serial_sink(const char *text) {
    /* [ALLINFO] 行（其它中继的 name|xxx）无视 syncing 门控，连接即转发。 */
    if (gBleConnected && strncmp(text, "[ALLINFO]", 9) == 0) {
        force_queue_text(text);
        return;
    }
    /* relaylist JSON 行（getallinfo 发现多个中继名）：无视 syncing 门控强推，
     * 小程序 JSON.parse 后弹列表让用户选择目标中继。 */
    if (gBleConnected && strncmp(text, "{\"cmd\":\"rlist\"", 14) == 0) {
        force_queue_text(text);
        return;
    }
    /* [RELAY] 行（其它中继转发的 3| 缓存帧）：只转发蓝牙，不缓存；
     * 蓝牙未连接则直接丢弃（这些是转发数据，本机不再代存）。 */
    if (strncmp(text, "[RELAY]", 7) == 0) {
        if (gBleConnected) force_queue_text(text);
        return;
    }
    /* ?????? syncing ??? BLE ??????????
     *   syncing:true  ?????????????????????????????0.5s/?????     *   syncing:false ???????????????????????? true ????????     * ?????? centen_debug_printf() ????????BLE RX] ??????????????*/
    if (gBleConnected && strstr(text, "[BLE RX]") && strstr(text, "\"syncing\"")) {
        if (strstr(text, "\"syncing\":false") || strstr(text, "\"syncing\": false")) {
            gBlePushEnabled = 0;
            gReplayActive = 0;
        } else if (strstr(text, "\"syncing\":true") || strstr(text, "\"syncing\": true")) {
            centen_clear_ble_notify();   /* ???????????? core ????????? */
            gBlePushEnabled = 1;
            gReplayActive = 1;
            gReplayTick = millis() - 500UL;
        }
    }
    /* ?????????????????????LORA RX ????????????????BLE ??? */
    if (!gBleConnected || !gBlePushEnabled) {
        if (strncmp(text, "[LORA RX]", 9) == 0) cache_lora_rx(text);
        return;
    }
    centen_queue_ble_text(text);
}

/* BLE ????????? NimBLE host ??????????????????+?????????
 * ?????????????????nimble_host ????????????????????????*/
static uint8_t gBleRxQueue[512];
static volatile uint16_t gBleRxHead = 0;
static volatile uint16_t gBleRxTail = 0;

static void ble_rx_enqueue(const uint8_t *data, size_t len) {
    for (size_t i = 0; i < len; ++i) {
        uint16_t next = (uint16_t)((gBleRxHead + 1u) % sizeof(gBleRxQueue));
        if (next == gBleRxTail) break;
        gBleRxQueue[gBleRxHead] = data[i];
        gBleRxHead = next;
    }
}

static void service_ble_rx(void) {
    while (gBleRxTail != gBleRxHead) {
        uint8_t b = gBleRxQueue[gBleRxTail];
        gBleRxTail = (uint16_t)((gBleRxTail + 1u) % sizeof(gBleRxQueue));
        centen_feed_ble(b);
    }
}

class CentenBleCallbacks : public BLEServerCallbacks {
    void onConnect(BLEServer *server) {
        centen_clear_ble_notify();
        centen_clear_ble_reply_notify();
        centen_clear_force();
        centen_set_ble_linked(true);
        gBleConnected = true;
        gBlePushEnabled = 0;   /* ????????????????syncing:true */
        gReplayActive = 0;
        centen_debug_printf("[BLE] connected\r\n");
    }
    void onDisconnect(BLEServer *server) {
        centen_clear_force();
        centen_set_ble_linked(false);
        gBleConnected = false;
        gBlePushEnabled = 0;
        gReplayActive = 0;
        BLEDevice::startAdvertising();
        centen_debug_printf("[BLE] disconnected\r\n");
    }
};

class CentenBleCharacteristicCallbacks : public BLECharacteristicCallbacks {
    void onWrite(BLECharacteristic *ch) {
        String value = ch->getValue();
        ble_rx_enqueue((const uint8_t *)value.c_str(), value.length());
    }
};

static void init_ble(void) {
    BLEDevice::init(gBleName.c_str());
    BLEServer *server = BLEDevice::createServer();
    server->setCallbacks(new CentenBleCallbacks());
    BLEService *service = server->createService(SERVICE_UUID);
    gBleChar = service->createCharacteristic(
        CHARACTERISTIC_UUID,
        BLECharacteristic::PROPERTY_READ |
        BLECharacteristic::PROPERTY_WRITE |
        BLECharacteristic::PROPERTY_NOTIFY);
    gBleChar->addDescriptor(new BLE2902());
    gBleChar->setCallbacks(new CentenBleCharacteristicCallbacks());
    gBleChar->setValue("CENTEN-ESP32");
    service->start();
    BLEDevice::startAdvertising();
}

static void service_ble_notify(void) {
    if (!gBleConnected || !gBleChar) return;
    char line[256];
    /* 强制队列优先：即使门控关闭（未 syncing:true）也转发 [ALLINFO]。
     * 保留 30ms 节流，避免与正常推送互相挤占。 */
    if (millis() - gBleNotifyTick >= 30UL) {
        if (force_pop_text(line, sizeof(line))) {
            gBleChar->setValue(line);
            gBleChar->notify();
            gBleNotifyTick = millis();
            return;
        }
        /* 命令回包（readinfo/config/MAPCT/bindDeviceId 等）：不受 syncing 门控。 */
        if (centen_pop_ble_reply_notify(line, sizeof(line))) {
            gBleChar->setValue(line);
            gBleChar->notify();
            gBleNotifyTick = millis();
            return;
        }
    }
    /* ???????????syncing:true ?????????????????????????     * ?????????/??????????????????????core ????????JSON??*/
    if (!gBlePushEnabled) {
        while (centen_pop_ble_notify(line, sizeof(line))) { }
        return;
    }
    if (millis() - gBleNotifyTick < 30UL) return;
    if (!centen_pop_ble_notify(line, sizeof(line))) return;
    gBleChar->setValue(line);
    gBleChar->notify();
    gBleNotifyTick = millis();
}

/* ??0.5s ????????????????????????OLED ??C<n> ???????? * ?????????????? [LORA RX] ??????????????"rssi=<n> snr=<n>"?? * ?????_parseLoraRxLine ????????snr ??????????????????????*/
static void service_ble_replay(void) {
    if (!gReplayActive || !gBleConnected || !gBlePushEnabled || centen_onebyone_tx_active()) return;
    if (millis() - gReplayTick < 500UL) return;
    if (gRxCacheCount == 0) {
        gReplayActive = 0;
        return;
    }
    uint16_t limit = centen_cache_limit();
    uint16_t slot = (uint16_t)((gRxCacheNext + limit - gRxCacheCount) % limit);
    centen_queue_ble_text(gRxCache[slot].text);
    gRxCacheCount--;              /* ??????OLED ??C ?????*/
    gReplayTick = millis();
}

/* OLED: 128x64 SSD1306, ??BatterRead_v4 ?????V4 ??????
 * (SDA_OLED / SCL_OLED / RST_OLED / Vext)?????????????????*/
static SSD1306Wire gOled(0x3c, 500000, SDA_OLED, SCL_OLED,
                         GEOMETRY_128_64, RST_OLED);
static uint32_t gOledTick = 0;

static bool gOledPowerOn = false;

static void oled_power_on(void) {
    if (gOledPowerOn) return;
    pinMode(Vext, OUTPUT);
    digitalWrite(Vext, LOW);
    delay(5);
    pinMode(RST_OLED, OUTPUT);
    digitalWrite(RST_OLED, HIGH); delay(1);
    digitalWrite(RST_OLED, LOW);  delay(1);
    digitalWrite(RST_OLED, HIGH); delay(1);
    gOled.init();
    gOled.setFont(ArialMT_Plain_16);
    gOledPowerOn = true;
}

static void oled_power_off(void) {
    if (!gOledPowerOn) return;
    gOled.displayOff();
    pinMode(Vext, OUTPUT);
    digitalWrite(Vext, HIGH);
    digitalWrite(RST_OLED, LOW);
    gOledPowerOn = false;
}

static void init_oled(void) {
    pinMode(Vext, OUTPUT);
    digitalWrite(Vext, HIGH);   /* default off; service_oled enables in receive window */
    pinMode(RST_OLED, OUTPUT);
    digitalWrite(RST_OLED, LOW);
    gOledPowerOn = false;
    gOledTick = 0;
}

static void service_oled(void) {
    if (!centen_cloud_window_open()) {
        if (gOledPowerOn) oled_power_off();
        return;
    }
    bool wasOn = gOledPowerOn;
    if (!wasOn) oled_power_on();
    if (wasOn && millis() - gOledTick < 1000UL) return;
    gOledTick = millis();
    char line[32];
    gOled.clear();
    /* ???????????????????????[B] ??? */
    snprintf(line, sizeof(line), "%s%s%s", centen_device_name(),
             gBleConnected ? " [B]" : "",
             centen_wifi_connected() ? " [W]" : "");
    gOled.drawString(0, 0, line);
    snprintf(line, sizeof(line), "%luM %udBm",
             (unsigned long)(centen_freq_hz() / 1000000UL),
             (unsigned int)centen_tx_power());
    gOled.drawString(0, 16, line);
    snprintf(line, sizeof(line), "L:%s C%u", centen_lora_enabled() ? "ON" : "OFF",
             (unsigned int)gRxCacheCount);
    gOled.drawString(0, 32, line);
    uint32_t now = centen_now_sec() % 86400UL;
    snprintf(line, sizeof(line), "T %02lu:%02lu:%02lu",
             (unsigned long)(now / 3600UL),
             (unsigned long)((now / 60UL) % 60UL),
             (unsigned long)(now % 60UL));
    gOled.drawString(0, 48, line);
    gOled.display();
}

/* ???????????? GPIO ??????????????????????? * ??? strap / flash-PSRAM / USB / SX1262 / PA / UART / ????????????? * ?????PIO45 ??ESP32-S3 ??VDD_SPI ??? strap??=1.8V/1=3.3V???
 * ????????????????????? flash ???????????????????? * ???????????????????ESP32 Family Device??*/
static void pull_unused_pins_low(void) {
    static const uint8_t spare[] = {5, 6, 16, 22, 23, 24, 25, 40, 41};
    for (size_t i = 0; i < sizeof(spare) / sizeof(spare[0]); ++i) {
        pinMode(spare[i], INPUT_PULLDOWN);
    }
}

/* Aliyun IoT MQTT relay: start only after WiFi STA is connected; the SDK
 * handles reconnects in loop() every 10s. The triple comes from BLE (persisted
 * in NVS); compile-time constants are only a fallback before any BLE update. */
static WiFiClient gAliyunClient;
static uint8_t gAliyunStarted = 0;
static uint32_t gAliyunLastCall = 0;
static uint32_t gAliyunAppliedGen = 0xFFFFFFFFu;
static char gAliyunPk[24] = "";
static char gAliyunDn[48] = "";
static char gAliyunDs[96] = "";
static char gAliyunRegion[24] = "";

/* Uplink JSON params queued from LoRa/command path; flushed to Aliyun once
 * MQTT is connected. This replaces the external DTU UART upload path.
 * The queue is also mirrored to NVS so uplinks made while WiFi is offline or
 * before a reboot are replayed after the link comes back. */
#define ALIYUN_PENDING_MAX 32u
#define ALIYUN_PARAM_MAX   512u
#define ALIYUN_PERSIST_MAX 24u   /* cap NVS blob to stay well within one entry */
#define ALIYUN_PERSIST_MS  2000UL
static char gAliyunPending[ALIYUN_PENDING_MAX][ALIYUN_PARAM_MAX];
static uint8_t gAliyunPendingHead = 0, gAliyunPendingTail = 0, gAliyunPendingCount = 0;
static uint32_t gAliyunPublishTick = 0;
static uint8_t gAliyunDirty = 0;
static uint32_t gAliyunPersistTick = 0;

/* Persist pending uplinks as newline-separated params JSON (no raw newlines
 * in JSON). Throttled by service_aliyun() to coalesce bursts and limit NVS
 * flash wear; a power loss can at most lose changes within ALIYUN_PERSIST_MS. */
static void aliyun_persist(void) {
    Preferences p;
    if (!p.begin("centen", false)) return;
    uint8_t n = gAliyunPendingCount;
    uint8_t idx = gAliyunPendingTail;
    if (!n) {
        p.remove("alq");
        p.end();
        gAliyunDirty = 0;
        gAliyunPersistTick = millis();
        return;
    }
    if (n > ALIYUN_PERSIST_MAX) {
        idx = (uint8_t)((idx + (uint8_t)(n - ALIYUN_PERSIST_MAX)) % ALIYUN_PENDING_MAX);
        n = ALIYUN_PERSIST_MAX;
    }
    String blob;
    for (uint8_t i = 0; i < n; ++i) {
        blob += gAliyunPending[idx];
        blob += '\n';
        idx = (uint8_t)((idx + 1u) % ALIYUN_PENDING_MAX);
    }
    size_t wrote = p.putString("alq", blob);
    p.end();
    if (wrote) {
        gAliyunDirty = 0;
        gAliyunPersistTick = millis();
    }
}

static void aliyun_restore(void) {
    Preferences p;
    if (!p.begin("centen", false)) return;
    String blob = p.getString("alq", "");
    p.end();
    if (!blob.length()) return;
    int start = 0, restored = 0;
    while (start < (int)blob.length()) {
        int nl = blob.indexOf('\n', start);
        if (nl < 0) nl = blob.length();
        String line = blob.substring(start, nl);
        start = nl + 1;
        if (!line.length() || (size_t)line.length() >= ALIYUN_PARAM_MAX) continue;
        if (gAliyunPendingCount >= ALIYUN_PENDING_MAX) {
            gAliyunPendingTail = (uint8_t)((gAliyunPendingTail + 1u) % ALIYUN_PENDING_MAX);
            gAliyunPendingCount--;
        }
        memcpy(gAliyunPending[gAliyunPendingHead], line.c_str(), line.length() + 1u);
        gAliyunPendingHead = (uint8_t)((gAliyunPendingHead + 1u) % ALIYUN_PENDING_MAX);
        gAliyunPendingCount++;
        restored++;
    }
    if (restored) centen_debug_printf("[ALIYUN] restored %d pending uplinks\r\n", restored);
}

static bool aliyun_publish_sink(const char *params) {
    size_t len = params ? strlen(params) : 0;
    if (!len) return true;
    if (len >= ALIYUN_PARAM_MAX) {
        centen_debug_printf("[ALIYUN] drop long uplink len=%u\r\n", (unsigned)len);
        return true;
    }
    if (gAliyunPendingCount >= ALIYUN_PENDING_MAX) {
        gAliyunPendingTail = (uint8_t)((gAliyunPendingTail + 1u) % ALIYUN_PENDING_MAX);
        gAliyunPendingCount--;
    }
    memcpy(gAliyunPending[gAliyunPendingHead], params, len + 1u);
    gAliyunPendingHead = (uint8_t)((gAliyunPendingHead + 1u) % ALIYUN_PENDING_MAX);
    gAliyunPendingCount++;
    gAliyunDirty = 1;
    return true;
}

static void aliyun_downlink_sink(const char *topic, const char *payload) {
    if (!topic || !payload) return;
    if (!strstr(topic, AliyunIoTSDK::ALINK_TOPIC_PROP_SET)) return;
    centen_feed_aliyun(payload);
}

static void service_aliyun(void) {
    uint32_t now = millis();
    if (gAliyunDirty && now - gAliyunPersistTick >= ALIYUN_PERSIST_MS) aliyun_persist();
    /* 非工作时段 WiFi 由 ESP32 核心按工作窗/每小时脉冲窗门控；窗口关闭时
     * 主动停掉 MQTT 客户端并复位启动标志，下一窗口重新 begin。 */
    if (!centen_cloud_window_open() || !centen_wifi_connected()) {
        if (gAliyunStarted) {
            gAliyunClient.stop();
            gAliyunStarted = 0;
            gAliyunAppliedGen = 0xFFFFFFFFu;
            centen_debug_printf("[ALIYUN] link stop\r\n");
        }
        centen_set_cloud_ready(false);
        return;
    }
    if (now - gAliyunLastCall < 100UL) return;
    gAliyunLastCall = now;
    uint32_t gen = centen_aliyun_config_generation();
    if (!gAliyunStarted || gen != gAliyunAppliedGen) {
        if (!centen_aliyun_get_config(gAliyunPk, sizeof(gAliyunPk),
                                      gAliyunDn, sizeof(gAliyunDn),
                                      gAliyunDs, sizeof(gAliyunDs),
                                      gAliyunRegion, sizeof(gAliyunRegion))) {
            snprintf(gAliyunPk, sizeof(gAliyunPk), "%s", ALIYUN_PRODUCT_KEY);
            snprintf(gAliyunDn, sizeof(gAliyunDn), "%s", ALIYUN_DEVICE_NAME);
            snprintf(gAliyunDs, sizeof(gAliyunDs), "%s", ALIYUN_DEVICE_SECRET);
            snprintf(gAliyunRegion, sizeof(gAliyunRegion), "%s", ALIYUN_REGION_ID);
        }
        bool reconf = gAliyunStarted != 0;
        gAliyunStarted = 1;
        gAliyunAppliedGen = gen;
        if (reconf) gAliyunClient.stop();
        centen_debug_printf("[ALIYUN] %s pk=%s dev=%s region=%s\r\n",
                            reconf ? "reconfigure" : "begin",
                            gAliyunPk, gAliyunDn, gAliyunRegion);
        AliyunIoTSDK::begin(gAliyunClient, gAliyunPk, gAliyunDn,
                            gAliyunDs, gAliyunRegion);
    }
    AliyunIoTSDK::loop();
    bool cloudConnected = AliyunIoTSDK::connected();
    centen_set_cloud_ready(cloudConnected);
    if (!gAliyunPendingCount || !cloudConnected) return;
    if (now - gAliyunPublishTick < 150UL) return;
    gAliyunPublishTick = now;
    const char *pending = gAliyunPending[gAliyunPendingTail];
    if (AliyunIoTSDK::publish(pending)) {
        centen_debug_printf("[ALIYUN TX] ok (pending=%u)\r\n", (unsigned)(gAliyunPendingCount - 1u));
        gAliyunPendingTail = (uint8_t)((gAliyunPendingTail + 1u) % ALIYUN_PENDING_MAX);
        gAliyunPendingCount--;
        gAliyunDirty = 1;
    }
}

void setup() {
    Serial.begin(115200);
    Serial2.begin(115200, SERIAL_8N1, DTU_RX_PIN, DTU_TX_PIN);

    Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);

    pinMode(PA_POWER, OUTPUT);
    digitalWrite(PA_POWER, LOW);
    pinMode(PA_EN, OUTPUT);
    digitalWrite(PA_EN, LOW);
    pinMode(PA_TX_EN, OUTPUT);
    digitalWrite(PA_TX_EN, LOW);

    centen_set_aliyun_sink(aliyun_publish_sink);
    AliyunIoTSDK::setDownlinkCallback(aliyun_downlink_sink);
    centen_init(&Serial2);
    aliyun_restore();   /* 恢复上次掉电/重启前未上报的阿里云数据 */
    centen_radio_init();

    /* BLE ?????= ?????+ ????????33/915???????????LED/DTU ????????     * ???????????????????????? deviceId ?????????????????*/
    uint32_t fhz = centen_freq_hz();
    gBleName = String(centen_device_name()) + (fhz < 600000000UL ? "（433）" : "（915）");
    centen_set_ble_alias(gBleName.c_str());
    centen_set_ble_sink(ble_serial_sink);
    centen_set_cache_sink(cache_pop_frame, cache_clear_all);  /* onebyone 逐条转发用 */
    centen_set_cache_time_sink(cache_time_sync);              /* 对时后回填缓存接收时间 */
    init_ble();
    pull_unused_pins_low();
    init_oled();
    centen_set_oled_sleep_sink(oled_power_off);

    centen_debug_printf("[BOOT] esp32_centen ready name=%s\r\n", centen_device_name());
}

void loop() {
    centen_radio_loop();
    centen_loop();
    service_ble_rx();
    service_ble_notify();
    service_ble_replay();
    service_oled();
    service_aliyun();
    yield();
}
