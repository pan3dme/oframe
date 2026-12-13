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

static void ble_serial_sink(const char *text) {
    if (!gBleConnected) return;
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
        centen_debug_printf("[BLE] connected\r\n");
    }
    void onDisconnect(BLEServer *server) {
        centen_set_ble_linked(false);
        gBleConnected = false;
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
    if (millis() - gBleNotifyTick < 30UL) return;
    char line[160];
    if (!centen_pop_ble_notify(line, sizeof(line))) return;
    gBleChar->setValue(line);
    gBleChar->notify();
    gBleNotifyTick = millis();
}

/* 省电：确认空闲的 GPIO 设内部下拉，避免悬空输入漏电。
 * 启动 strap / flash-PSRAM / USB / SX1262 / PA / UART / 电池等引脚不动。 */
static void pull_unused_pins_low(void) {
    static const uint8_t spare[] = {5, 6, 16, 22, 23, 24, 25, 40, 41, 45};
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

    /* BLE advertised name is exactly the device name. */
    gBleName = String(centen_device_name());
    centen_set_ble_sink(ble_serial_sink);
    init_ble();
    pull_unused_pins_low();

    centen_debug_printf("[BOOT] esp32_centen ready name=%s\r\n", centen_device_name());
}

void loop() {
    centen_radio_loop();
    centen_loop();
    service_ble_rx();
    service_ble_notify();
    yield();
}
