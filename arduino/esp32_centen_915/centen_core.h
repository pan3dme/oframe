#ifndef CENTEN_CORE_H
#define CENTEN_CORE_H

#include <Arduino.h>

#define CENTEN_RX_RING_SIZE   1024u
#define CENTEN_FRAME_SIZE     512u
#define CENTEN_LORA_TX_MAX    36u
/* Capacity aligned with STM32_LORA_CENTEN (DTU_QUEUE_SIZE=3, PENDING_CMD_MAX_SLOTS=16). */
#define CENTEN_DTU_QUEUE      3u
#define CENTEN_DTU_MSG_MAX    384u
#define CENTEN_PENDING_MAX    16u
#define CENTEN_REPLY_JOBS     8u
#define CENTEN_LORA_RX_MAX    96u

#define CENTEN_MSG_GPS        1
#define CENTEN_MSG_TIME       2
#define CENTEN_MSG_CONFIG     6
#define CENTEN_MSG_RELAY_CMD  7
#define CENTEN_MSG_READINFO   8
#define CENTEN_MSG_COM        9
#define CENTEN_MSG_UP_GPS     5
#define CENTEN_MSG_SYN_TIME   4

#define CENTEN_CMD_DELAY_MS       800u
#define CENTEN_SYNCTIME_DELAY_MS  2300u

/* Set to 1 when field deployment needs ESP32 deep sleep between windows. */
#ifndef CENTEN_ENABLE_DEEP_SLEEP
#define CENTEN_ENABLE_DEEP_SLEEP 0
#endif

/* RX-only diagnostic: 1 prints raw frames and disables all LoRa replies. */
#ifndef CENTEN_RX_ONLY_TEST
#define CENTEN_RX_ONLY_TEST 0
#endif

/* DTU module fitted by default: enables boot/periodic DTU queries
 * (config,get,csq/nettime/iccid/imsi) and the DTU/PING reboot watchdogs.
 * Keep this in the header: a #define in the .ino only affects that
 * translation unit, centen_core.cpp would still see 0 and never ask for
 * the network time. Set to 0 when no DTU is attached. */
#ifndef CENTEN_DTU_ENABLE
#define CENTEN_DTU_ENABLE 1
#endif

typedef struct {
    char cmd[32];
    char deviceId[32];
    char value[32];
    uint32_t timeMin;
    bool pullImportant;  /* BLE pull filter=125 */
    bool pullPair;       /* BLE pull filter=2 */
} CentenCommand;

typedef struct {
    char data[CENTEN_FRAME_SIZE];
    uint16_t len, depth;
    uint8_t quoted, escaped, dropping;
    uint32_t rejected;
} CentenFramer;

void centen_init(HardwareSerial *dtuSerial);
void centen_loop(void);
void centen_store_status(const char *body);
bool centen_peek_status(char *out, size_t size);

/* Byte feeds from USB debug, BLE (FFE1 writes) and DTU UART. */
void centen_feed_debug(uint8_t byte);
void centen_feed_ble(uint8_t byte);
void centen_feed_dtu(uint8_t byte);
/* Aliyun property/set downlink JSON, parsed like a DTU command frame. */
void centen_feed_aliyun(const char *payload);

/* Called by centen_radio.cpp on SX1262 receive. */
void centen_on_lora_rx(uint8_t *payload, uint16_t size, int16_t rssi, int8_t snr);
void centen_on_lora_tx_done(void);
void centen_on_lora_tx_timeout(void);

/* Implemented by centen_radio.cpp. */
bool centenRadioSend(const uint8_t *data, uint16_t len);
void centenRadioWake(void);
void centenRadioSleep(void);
void centenRadioSetPower(uint8_t power);

/* Runtime accessors used by the radio/sketch layer. */
bool centen_lora_enabled(void);
uint32_t centen_freq_hz(void);
uint8_t centen_tx_power(void);
const char *centen_device_name(void);
/* LoRa �6X
P10~100ؤ100	1 DTU � cache �nvE */
uint16_t centen_cache_limit(void);
uint16_t centen_cache_count(void);
void centen_pair_begin(bool pairOnly);
void centen_replay_confirm(void);
void centen_replay_finish(void);
void centen_clear_force(void);
bool centen_pair_next(char *buf, size_t size, uint32_t *epoch,
                      int16_t *rssi, int16_t *snr);
/* BLE 广播名（设备名+频段后缀），让小程序用它作 deviceId 发的命令也能被识别。 */
void centen_set_ble_alias(const char *alias);
uint32_t centen_report_interval_ms(void);
uint32_t centen_now_sec(void);
bool centen_time_valid(void);
bool centen_wifi_connected(void);
/* True when WiFi/Aliyun should stay online: work window, boot grace, or the
 * hourly non-work-time receive pulse window (segment 4 of cfg). */
bool centen_cloud_window_open(void);
/* Sketch registers an OLED power-off callback; core calls it right before
 * esp_deep_sleep_start() so the panel is off before GPIOs are released. */
typedef void (*CentenOledSleepFn)(void);
void centen_set_oled_sleep_sink(CentenOledSleepFn fn);
/* Aliyun MQTT connected-state hint: STM32 waits for DTU PING after nettime;
 * on ESP32 the live Aliyun MQTT link is the equivalent end-to-end proof. */
void centen_set_cloud_ready(bool ready);
/* Aliyun IoT MQTT triple supplied over BLE and stored in NVS.
 * Generation increments on every accepted BLE update so the MQTT layer knows
 * when to reconnect with the new credentials. */
uint32_t centen_aliyun_config_generation(void);
bool centen_aliyun_get_config(char *pk, size_t pk_size, char *dn, size_t dn_size,
                              char *ds, size_t ds_size, char *region, size_t region_size);
void centen_debug_printf(const char *fmt, ...);

/* onebyone 逐条转发：core 负责状态机与发送，sketch 提供缓存帧访问。
 * cache_pop 取最新一帧本体（去掉 [LORA RX]/dev/t/rssi/snr）到 buf，
 * 并通过 epoch 带出该帧接收时刻（Unix 秒）、rssi/snr 带出该帧收到时的
 * 原始信号强度（无该字段时写 CENTEN_CACHE_NO_SIGNAL），成功返回 true；
 * cache_clear 仅用于重设缓存容量。 */
#define CENTEN_CACHE_NO_SIGNAL (-32768)
typedef bool (*CentenCachePop)(char *buf, size_t size, uint32_t *epoch,
                               int16_t *rssi, int16_t *snr);
typedef void (*CentenCacheClear)(void);
/* Notify the cache when a valid wall clock becomes available so records
 * cached with boot-relative times can be rewritten to Unix receive times. */
typedef void (*CentenCacheTimeSync)(uint32_t epochNow, uint32_t uptimeNowMs);
void centen_set_cache_sink(CentenCachePop pop, CentenCacheClear clear);
void centen_set_cache_time_sink(CentenCacheTimeSync sync);
/* onebyone 发送期间为 true，radio.cpp 据此在 TX 完成后不立即恢复接收。 */
bool centen_onebyone_tx_active(void);

/* Settings helpers exposed for diagnostics. */
void centen_save_settings(void);
void centen_print_settings(void);
bool centen_pop_ble_notify(char *out, size_t size);
void centen_clear_ble_notify(void);
void centen_queue_ble_text(const char *text);
/* 命令回包队列：不受小程序 syncing 门控，蓝牙连接即推。 */
bool centen_pop_ble_reply_notify(char *out, size_t size);
void centen_clear_ble_reply_notify(void);
void centen_set_ble_sink(void (*sink)(const char *text));
/* Aliyun IoT uplink sink: params is the complete JSON object, e.g.
 * {"lorainfo":"...","upDateDevice":"...","tm":...,"rssi":...,"snr":...},
 * ready to be placed after "params": in thing.event.property.post. Return
 * true when accepted (queued/published) so the legacy DTU UART output is
 * skipped. NULL keeps the DTU path. */
typedef bool (*CentenAliyunSink)(const char *params);
void centen_set_aliyun_sink(CentenAliyunSink sink);
void centen_set_ble_linked(bool linked);

#endif
