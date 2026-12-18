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

/* BLE 未连接时缓存 LoRa 接收帧（最多 100 条，环形覆盖），连同接收时刻。
 * 小程序发来 {"syncing":true,...} 后按 0.5s/条回放，走同一个 BLE 通知队列。 */
#define RX_CACHE_MAX 100
struct RxCacheRec {
    uint32_t epoch;  /* 接收时 centen_now_sec()，时钟未同步则为 0 */
    uint32_t millis; /* 接收时 millis()，用于事后反推接收时刻 */
    char text[160];
};
static RxCacheRec gRxCache[RX_CACHE_MAX];
static uint16_t gRxCacheCount = 0;
static uint16_t gRxCacheNext = 0;
static uint8_t gReplayActive = 0;
static uint32_t gReplayTick = 0;
/* 所有 BLE 推送的总门控：只有收到 syncing:true 才允许向蓝牙发任何数据。
 * 连接后默认为 0（不发）；syncing:false 只置 0 暂停，不清缓存。 */
static uint8_t gBlePushEnabled = 0;

static void cache_lora_rx(const char *text) {
    RxCacheRec *r = &gRxCache[gRxCacheNext];
    r->epoch = centen_now_sec();
    r->millis = millis();
    strncpy(r->text, text, sizeof(r->text) - 1);
    r->text[sizeof(r->text) - 1] = 0;
    gRxCacheNext = (uint16_t)((gRxCacheNext + 1) % RX_CACHE_MAX);
    if (gRxCacheCount < RX_CACHE_MAX) gRxCacheCount++;
}

static void ble_serial_sink(const char *text) {
    /* 小程序用 syncing 控制 BLE 推送总门控：
     *   syncing:true  —— 打开推送，清空待发队列，把缓存按 0.5s/条回放
     *   syncing:false —— 关闭推送（保留缓存），下次 true 可继续回放
     * 本函数在 centen_debug_printf() 内被回调，[BLE RX] 那行就是它打印的。 */
    if (gBleConnected && strstr(text, "[BLE RX]") && strstr(text, "\"syncing\"")) {
        if (strstr(text, "\"syncing\":false") || strstr(text, "\"syncing\": false")) {
            gBlePushEnabled = 0;
            gReplayActive = 0;
        } else if (strstr(text, "\"syncing\":true") || strstr(text, "\"syncing\": true")) {
            centen_clear_ble_notify();   /* 丢弃门控关闭期间 core 入队的旧数据 */
            gBlePushEnabled = 1;
            gReplayActive = 1;
            gReplayTick = millis() - 500UL;
        }
    }
    /* 未连接 或 门控关闭：只把实时 LORA RX 存进缓存，不推送任何 BLE 数据 */
    if (!gBleConnected || !gBlePushEnabled) {
        if (strncmp(text, "[LORA RX]", 9) == 0) cache_lora_rx(text);
        return;
    }
    centen_queue_ble_text(text);
}

/* BLE 写回调运行在 NimBLE host 任务（栈很小）；命令解析+打印链较深，
 * 直接在回调里处理会触发 nimble_host 栈溢出。先入队，主循环再处理。 */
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
        centen_set_ble_linked(true);
        gBleConnected = true;
        gBlePushEnabled = 0;   /* 连接后不主动推送，等 syncing:true */
        gReplayActive = 0;
        centen_debug_printf("[BLE] connected\r\n");
    }
    void onDisconnect(BLEServer *server) {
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
    char line[160];
    /* 总门控：未收到 syncing:true 前，把队列里的数据逐个取出丢弃，
     * 确保缓存回放/实时帧从干净队列开始，也拦住 core 直接入队的 JSON。 */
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

/* 每 0.5s 推一条缓存帧，并把它从缓存移除，OLED 的 C<n> 随之递减。
 * 推送文本必须与实时 [LORA RX] 行完全一致：行尾是 "rssi=<n> snr=<n>"，
 * 小程序 _parseLoraRxLine 的正则要求 snr 在行尾，不能附加时间等后缀。 */
static void service_ble_replay(void) {
    if (!gReplayActive || !gBleConnected || !gBlePushEnabled) return;
    if (millis() - gReplayTick < 500UL) return;
    if (gRxCacheCount == 0) {
        gReplayActive = 0;
        return;
    }
    uint16_t slot = (uint16_t)((gRxCacheNext + RX_CACHE_MAX - gRxCacheCount) % RX_CACHE_MAX);
    centen_queue_ble_text(gRxCache[slot].text);
    gRxCacheCount--;              /* 已同步，OLED 上 C 数减少 */
    gReplayTick = millis();
}

/* OLED: 128x64 SSD1306, 与 BatterRead_v4 相同的 V4 引脚定义
 * (SDA_OLED / SCL_OLED / RST_OLED / Vext)，仅在本项目内初始化。 */
static SSD1306Wire gOled(0x3c, 500000, SDA_OLED, SCL_OLED,
                         GEOMETRY_128_64, RST_OLED);
static uint32_t gOledTick = 0;

static void init_oled(void) {
    pinMode(Vext, OUTPUT);
    digitalWrite(Vext, LOW);
    pinMode(RST_OLED, OUTPUT);
    digitalWrite(RST_OLED, HIGH); delay(1);
    digitalWrite(RST_OLED, LOW);  delay(1);
    digitalWrite(RST_OLED, HIGH); delay(1);
    gOled.init();
    gOled.setFont(ArialMT_Plain_16);
    gOled.clear();
    gOled.drawString(0, 0, "CENTEN OLED");
    gOled.display();
}

static void service_oled(void) {
    if (millis() - gOledTick < 1000UL) return;
    gOledTick = millis();
    char line[32];
    gOled.clear();
    /* 第一行：设备名，蓝牙连接后追加 [B] 标记 */
    snprintf(line, sizeof(line), "%s%s", centen_device_name(), gBleConnected ? " [B]" : "");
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

/* 省电：确认空闲的 GPIO 设内部下拉，避免悬空输入漏电。
 * 启动 strap / flash-PSRAM / USB / SX1262 / PA / UART / 电池等引脚不动。
 * 注意：GPIO45 是 ESP32-S3 的 VDD_SPI 电压 strap（0=1.8V/1=3.3V），
 * 绝不能下拉，否则看门狗重启后 flash 电压选错，芯片会启动失败、
 * 串口完全无输出、被识别成 ESP32 Family Device。 */
static void pull_unused_pins_low(void) {
    static const uint8_t spare[] = {5, 6, 16, 22, 23, 24, 25, 40, 41};
    for (size_t i = 0; i < sizeof(spare) / sizeof(spare[0]); ++i) {
        pinMode(spare[i], INPUT_PULLDOWN);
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

    centen_init(&Serial2);
    centen_radio_init();

    /* BLE 广播名 = 设备名 + 频段后缀（433/915），仅广播名，OLED/DTU 仍用原名。
     * 同时注册为别名，让小程序用该名作 deviceId 的命令也能被识别执行。 */
    uint32_t fhz = centen_freq_hz();
    gBleName = String(centen_device_name()) + (fhz < 600000000UL ? "-433" : "-915");
    centen_set_ble_alias(gBleName.c_str());
    centen_set_ble_sink(ble_serial_sink);
    init_ble();
    pull_unused_pins_low();
    init_oled();

    centen_debug_printf("[BOOT] esp32_centen ready name=%s\r\n", centen_device_name());
}

void loop() {
    centen_radio_loop();
    centen_loop();
    service_ble_rx();
    service_ble_notify();
    service_ble_replay();
    service_oled();
    yield();
}
