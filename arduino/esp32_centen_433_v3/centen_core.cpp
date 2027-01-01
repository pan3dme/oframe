#include "centen_core.h"
#include "centen_info.h"
#include "centen_manage.h"
#include <esp_timer.h>
#define RELAY_VERSION "V1.16"
/* 1004 */
#include "centen_forward.h"
#include "lora_bin_codec.h"
#include <stdarg.h>
#include <Preferences.h>
#include <WiFi.h>
#include <esp_system.h>
#include <esp_sleep.h>
#include <esp_task_wdt.h>
#include <esp_sntp.h>
#include <sys/time.h>
#include <time.h>

#define TIME_DICT "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
#define DEFAULT_FREQ_HZ 915000000UL
#define DEFAULT_POWER   22u
#define DTU_FIRST_QUERY_MS   3000UL
#define DTU_QUERY_GAP_MS     300UL
#define DTU_SEND_GAP_MS      2000UL
#define DTU_BOOT_GRACE_MS    120000UL   /* timer deep-sleep wake: short grace before window */
#define BOOT_WORK_GRACE_MS   3600000UL  /* power-on/reboot: behave like work window for 1h */
#define BOOT_GRACE_MS        60000UL
/* No valid LoRa frame for 10 min while the radio is on -> report + re-arm RX. */
#define LORA_SILENT_REPORT_MS 600000UL

/* CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflect/xorout.
 * Must match loraCrc16() in STM32_TEST_SEND main.c. */
static uint16_t centen_crc16(const uint8_t *data, uint16_t len) {
    uint16_t crc = 0xFFFFu;
    for (uint16_t i = 0; i < len; ++i) {
        crc ^= (uint16_t)data[i] << 8;
        for (uint8_t b = 0; b < 8u; ++b)
            crc = (crc & 0x8000u) ? (uint16_t)((crc << 1) ^ 0x1021u)
                                  : (uint16_t)(crc << 1);
    }
    return crc;
}

static HardwareSerial *gDtu = NULL;
static Preferences prefs;
#define CENTEN_CACHE_LIMIT_MIN   10u
#define CENTEN_CACHE_LIMIT_MAX   100u
#define CENTEN_CACHE_LIMIT_DEF   100u
static void (*gSerialBleSink)(const char *) = NULL;
static CentenAliyunSink gAliyunSink = NULL;
static uint8_t gBleLinked = 0;
static uint8_t gBleQueryPause = 0;

static char gName[16] = "v0-100";
static char gBleAlias[48] = "";   /* BLE 广播名（设备名+频段后缀），命令 deviceId 也认它 */
static char gBleAliasWire[48] = ""; /* 兼容旧小程序 charCodeAt&0xFF 编码的蓝牙别名 */
static char gConfig[32] = "2,0M,0M";
static char gCenter[32] = "";
static uint8_t gPower = DEFAULT_POWER;
static uint16_t gCacheLimit = CENTEN_CACHE_LIMIT_DEF;
static char gUplinkFilter[8] = ""; /* device-name prefix filter (case-insensitive, ""=all) */
static uint32_t gFreqHz = DEFAULT_FREQ_HZ;
static uint8_t gLoraSw = 1;
static uint8_t gPrevLoraWin = 1;
static uint8_t gPrevDtuWin = 1;
static uint8_t gPulseActive = 0;     /* non-work-time hourly receive pulse window */
static bool gRadioWindowAsleep = false;
static bool gTimerWake = false;      /* booted from timer deep sleep */
static CentenOledSleepFn gOledSleepSink = nullptr;
void centen_set_oled_sleep_sink(CentenOledSleepFn fn) { gOledSleepSink = fn; }
static uint32_t gSeq = 0;


/* WiFi STA 配网（仅 ESP32）：SSID/密码存 NVS，开机自动重连，状态经 [WIFI] 回包上报。 */
static char gWifiSsid[64] = "";
static char gWifiPass[64] = "";
static uint8_t gWifiState = 0;      /* 0=未连接/idle 1=连接中 2=已连接 3=失败 */
static uint32_t gWifiConnectStart = 0;
static uint32_t gWifiRetryTick = 0;
static bool gWifiBootPending = false;
static bool gWifiGateOpen = false;
static char gWifiIp[16] = "";
static char gWifiFailReason[16] = "";
/* WiFi NTP is an optional clock source; missing network/NTP is not a fault
 * and must never trigger a reboot. */
static uint8_t gWifiNtpStarted = 0;
static uint8_t gWifiNtpConfirmed = 0; /* SNTP sync completed on this WiFi link */
static uint32_t gWifiNtpPollTick = 0;
/* Aliyun IoT MQTT triple set over BLE and persisted in NVS ("centen"). */
static char gAliyunPk[24] = "";
static char gAliyunDn[48] = "";
static char gAliyunDs[96] = "";
static char gAliyunRegion[24] = "";
static uint32_t gAliyunCfgGen = 0;
static uint32_t gSendCount = 0;
static uint8_t gConfigBootSent = 1;
static uint8_t gPowerDirty = 0;
static int32_t gCenterLatI = 0, gCenterLngI = 0;
static bool gCenterValid = false;

static bool gTimeValid = false;   /* real timestamp from DTU/app */
static uint32_t gNetTime = 0;
static int64_t gNetUs = 0;
/* Legacy STM32/DTU time base: network time is returned as local wall-clock
 * (UTC+8) and converted as if UTC. Server formats relay tm as UTC and the app
 * parses that string as local, so NTP true-UTC must be shifted to match. */
#define CENTEN_LOCAL_TIME_OFFSET_SEC (8UL * 3600UL)
static uint32_t gCsqTick = 0;
static uint32_t gQueryTick = 0;
static uint8_t gQueryStage = 0;
static uint8_t gQueryPending = 0;
static uint8_t gQueryAnswered = 0;
static uint8_t gNetTimeFailCount = 0;
static uint32_t gPingWinMs = 3600000UL;
static uint32_t gPingGraceStart = 0;
static uint32_t gLastPingTick = 0;
static uint8_t gPingGot = 0;
static uint8_t gDtuRstByPing = 0;
static int gCsq = 0;
static RelayStats relayStats;
static RelayQuery relayInfo;
static char gIccid[24] = "";
static char gImsi[24] = "";
static uint8_t gRebootReason = 0;
static uint8_t gResetPorPending = 0;
static uint8_t gResetIwdgPending = 0;
static uint8_t gRstDtuPending = 0;
static uint8_t gBootReportPending = 0;
static uint8_t gSyncReportPending = 0;
static uint32_t gSyncReportDue = 0;
static uint32_t gPeriodicReportTick = 0;
static uint8_t gPeriodicReportArmed = 0;
static bool gCloudReady = false;
/* 1 = WiFi 连接状态变化经 BLE 提醒小程序（可关闭，避免连不上时反复弹窗） */
static uint8_t gWifiAlert = 1;

#define CENTEN_RST_REASON_DTU_CMD   2u
#define CENTEN_RST_REASON_PING      3u
#define CENTEN_RST_REASON_RELAY     6u

static CentenFramer gDtuFrame, gDbgFrame, gBleFrame;
static uint32_t gDtuLastByte = 0;

static char gDtuQueue[CENTEN_DTU_QUEUE][CENTEN_DTU_MSG_MAX];
static uint8_t gDtuQueueLen[CENTEN_DTU_QUEUE];
static uint8_t gDtuQueueHead = 0, gDtuQueueTail = 0, gDtuQueueCount = 0;
static uint32_t gDtuLastSend = 0;

struct PendingCmd {
    char dev[32], cmd[32], val[32];
    uint32_t gen, stamp, expire;
    bool hasExpiry, used;
};
static PendingCmd gPending[CENTEN_PENDING_MAX];
static uint32_t gPendingGen = 1;
static uint32_t gPendingCleanTick = 0;

/* BLE commands for another device are cached locally and broadcast once as
 * type 7 so other relays can cache the same pending command. Received type 7
 * frames are cached only and never re-forwarded (single hop, no LoRa loops). */
#define CENTEN_FWD_QUEUE 8u
struct RelayFwd {
    bool used;
    char dev[32], cmd[24], val[32];
    uint32_t expire, seq;
    bool timed;
};
static RelayFwd gRelayFwd[CENTEN_FWD_QUEUE];
static uint32_t gRelayFwdSeq = 1;
static FwdHistory gSeen;
static bool gProtectRx;
static uint32_t gUplinkMs;
struct BatchForward {
    char spec[BATCH_TAIL_MAX + 1u];
    uint32_t start, duration, due, first;
    uint8_t attempts, id;
};
static BatchForward gBatchFwd;
static uint8_t gBatchId;
static bool gBatchIdReady;

struct ReplyJob {
    char dev[32];
    uint16_t batchGeneration;
    uint32_t due;
    bool used;
};
static CentenBatch gBatch;
static ReplyJob gJobs[CENTEN_REPLY_JOBS];

/* 收到整帧 "find" 后发两次 "name|<device>"：首次 3~6s，第二次再隔 1~3s。
 * 每次收到都重新随机计时（以最后一次为准）。 */
static uint8_t gCallnamePending = 0;
static uint8_t gCallnameLeft = 0;
static uint32_t gCallnameDue = 0;

/* 蓝牙 getallinfo：发 callname(find) 后开 10s 窗口，收集其它中继回发的 name|<dev>。 */
static constexpr uint32_t FIND_COLLECT_MS = 10000UL;
static bool gFindTx, gNameTx, gFragmentTx;
static uint32_t gCallnameQueuedAt;
static uint8_t gGetAllInfoActive = 0;
static uint32_t gGetAllInfoUntil = 0;
static uint8_t gCallnameSendPending = 0;   /* 1=发callname 2=发gCallnameSendText，radio空闲时由service发 */
static char gCallnameSendText[40] = "";    /* 待发的 "<name>|pull[|125]" 点名帧 */
/* getallinfo 窗口内收集到的其它中继名（去重）及其信号强度。
 * 无论 1 个还是多个，都把列表(含 rssi/snr)经蓝牙发给小程序显示，
 * 收到小程序下发的 onebyone 指令后才点名。 */
#define FOUND_NAME_MAX 16u
static char gFoundNames[FOUND_NAME_MAX][32];
static int16_t gFoundRssi[FOUND_NAME_MAX];
static int8_t  gFoundSnr[FOUND_NAME_MAX];
static uint8_t gFoundCount = 0;

/* ===== onebyone 缓存转发：分片发送 + 接收重组（类型 3）=====
 * 发送帧: 3|<sid>|<rec>|<idx>/<cnt>|<payload>
 *   sid=批次(1字符) rec=记录号(1字符) idx/cnt=第几片/共几片 payload=本片数据(1..28字节)
 * 接收端按 (sid,rec) 重组，集齐 cnt 片后输出一条完整记录；超时未集齐则丢弃跳过。
 * 底层已有 CRC16 逐帧校验，错帧直接丢弃，不进重组表。 */
#define CACHE_REPLAY_TAG        '3'        /* 转发帧类型：1=定位 2=对时，3 未占用 */
#define RELAY_CHUNK_MAX         28u        /* 每片 payload 上限（二进制帧 2+4+28+2=36 字节） */
#define RELAY_SLOTS             8u         /* 并发重组槽（不同 rec） */
#define RELAY_TIMEOUT_MS        6000UL     /* 单条记录重组超时 */
#define RELAY_SEND_GAP_MS       250UL      /* 片间隔 */
#define RELAY_TEXT_MAX          120u       /* 单条记录重组后最大长度 */

typedef struct {
    uint8_t  active;
    uint8_t  sid;                          /* 批次号 */
    uint8_t  rec;                          /* 记录号 */
    uint8_t  cnt;                          /* 总片数 */
    uint8_t  lens[8];                      /* 每片长度，0=未收到 */
    uint32_t stamp;                        /* 最后收到时间 */
    char     text[8u * RELAY_CHUNK_MAX];         /* 重组缓冲 */
} RelayReasm;

static CentenCachePop gCachePop = NULL;
static CentenCacheClear gCacheClear = NULL;
static CentenCacheTimeSync gCacheTimeSync = NULL;
static bool gStatusOnly = false;
static bool gPullImportant = false;
static bool gPullPair = false;
static uint8_t gOneByOneActive = 0;        /* 正在逐条转发中 */
static uint32_t gOneByOneDue = 0;
static uint8_t gRelaySid = 0;              /* 批次计数，每次转发 +1 */

/* 发送端当前记录的分片状态 */
static char    gRelaySendBuf[RELAY_TEXT_MAX];
static uint8_t gRelaySendLen = 0;
static uint8_t gRelaySendIdx = 0;          /* 当前片号 1..cnt */
static uint8_t gRelaySendCnt = 0;
static uint8_t gRelaySendRec = 0;          /* 当前记录号 */

/* 接收端重组表 */
static RelayReasm gRelayReasm[RELAY_SLOTS];
static char gExpectedRelay[16];
static uint32_t gExpectedTick;
static bool replay_busy() {
    return gExpectedRelay[0] && millis()-gExpectedTick < RELAY_TIMEOUT_MS;
}
static void expect_relay(const char *name) {
    memset(gRelayReasm,0,sizeof(gRelayReasm));
    snprintf(gExpectedRelay,sizeof(gExpectedRelay),"%s",name);
    gExpectedTick = millis();
}
static void stop_replay() {
    if (gOneByOneActive && !gStatusOnly) centen_replay_finish();
    gOneByOneActive = gStatusOnly = gFragmentTx = false;
    gRelaySendIdx = gRelaySendCnt = 0;
}

void centen_set_cache_sink(CentenCachePop pop, CentenCacheClear clear) {
    gCachePop = pop;
    gCacheClear = clear;
}
void centen_set_cache_time_sink(CentenCacheTimeSync sync) {
    gCacheTimeSync = sync;
}
bool centen_onebyone_tx_active(void) { return gOneByOneActive != 0; }

static char gBleQueue[8][176];
static uint8_t gBleHead = 0, gBleTail = 0;
/* 命令回包专用 BLE 队列（256B/条）：与受 syncing 门控的普通队列分开，
 * 蓝牙连接即推送，保证未开同步时 readinfo/config/MAPCT 等回包不被丢弃。 */
static char gBleReplyQueue[8][256];
static uint8_t gBleReplyHead = 0, gBleReplyTail = 0;
/* >0 表示正在执行指令：其 send_to_dtu 输出视为命令回包。 */
static uint8_t gCommandReplyDepth = 0;

static uint8_t gRadioTxActive = 0;
static uint32_t gRadioTxTick = 0;
static int16_t gRadioTxPendingSlot = -1;
static uint32_t gRadioTxGeneration = 0;

static uint32_t gLastSecCheck = 0;
static uint32_t gLastHealthy = 0;
/* LoRa silent watchdog baseline, refreshed on every valid uplink. */
static uint32_t gLastLoraRxTick = 0;

/* ----------------------------- utilities ----------------------------- */

void centen_debug_printf(const char *fmt, ...) {
    char buf[256];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    Serial.print(buf);
    if (gSerialBleSink) gSerialBleSink(buf);
}

static void queue_ble(const char *text) {
    uint8_t next = (uint8_t)((gBleHead + 1) % 8);
    if (next == gBleTail) gBleTail = (uint8_t)((gBleTail + 1) % 8);
    strncpy(gBleQueue[gBleHead], text, sizeof(gBleQueue[0]) - 1);
    gBleQueue[gBleHead][sizeof(gBleQueue[0]) - 1] = 0;
    gBleHead = next;
}

bool centen_pop_ble_notify(char *out, size_t size) {
    if (gBleHead == gBleTail || !out || !size) return false;
    strncpy(out, gBleQueue[gBleTail], size - 1);
    out[size - 1] = 0;
    gBleTail = (uint8_t)((gBleTail + 1) % 8);
    return true;
}

void centen_clear_ble_notify(void) {
    gBleHead = gBleTail = 0;
    memset(gBleQueue, 0, sizeof(gBleQueue));
}

void centen_queue_ble_text(const char *text) {
    if (text && *text) queue_ble(text);
}

static void queue_ble_reply(const char *text) {
    uint8_t next = (uint8_t)((gBleReplyHead + 1u) % 8u);
    if (next == gBleReplyTail) gBleReplyTail = (uint8_t)((gBleReplyTail + 1u) % 8u);
    strncpy(gBleReplyQueue[gBleReplyHead], text, sizeof(gBleReplyQueue[0]) - 1);
    gBleReplyQueue[gBleReplyHead][sizeof(gBleReplyQueue[0]) - 1] = 0;
    gBleReplyHead = next;
}

bool centen_pop_ble_reply_notify(char *out, size_t size) {
    if (gBleReplyHead == gBleReplyTail || !out || !size) return false;
    strncpy(out, gBleReplyQueue[gBleReplyTail], size - 1);
    out[size - 1] = 0;
    gBleReplyTail = (uint8_t)((gBleReplyTail + 1u) % 8u);
    return true;
}

void centen_clear_ble_reply_notify(void) {
    gBleReplyHead = gBleReplyTail = 0;
    memset(gBleReplyQueue, 0, sizeof(gBleReplyQueue));
}

void centen_set_ble_sink(void (*sink)(const char *text)) {
    gSerialBleSink = sink;
}

void centen_set_aliyun_sink(CentenAliyunSink sink) {
    gAliyunSink = sink;
}

void centen_set_ble_linked(bool linked) {
    gBleLinked = linked ? 1u : 0u;
    if (!linked) {
        gGetAllInfoActive = gFoundCount = gCallnameSendPending = 0;
        gFindTx = false;
        expect_relay("");
        gBleQueryPause = 0;
    } else if (!gTimeValid) {
        /* BLE app is a local debug link: stop cyclic DTU queries when the
         * network time never arrives, so the notify channel stays readable. */
        gBleQueryPause = 1;
    }
}

static int parse_uint(const char *s, uint32_t min, uint32_t max, uint32_t *out) {
    uint32_t v = 0;
    if (!s || !*s) return 0;
    while (*s) {
        if (*s < '0' || *s > '9') return 0;
        uint32_t d = (uint32_t)(*s++ - '0');
        if (v > max / 10u || (v == max / 10u && d > max % 10u)) return 0;
        v = v * 10u + d;
    }
    if (v < min || v > max) return 0;
    *out = v;
    return 1;
}

static bool ident_valid(const char *s) {
    if (!s || !*s) return false;
    for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
        bool ok = (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') ||
                  (*p >= '0' && *p <= '9') || *p == '-' || *p == '_';
        if (!ok) return false;
    }
    return true;
}

static bool device_name_valid(const char *s) {
    return ident_valid(s) && strlen(s) <= 15u;
}

/* Uplink device-name prefix filter: empty = accept all, max 7 ASCII ident chars. */
static bool uplink_filter_valid(const char *s) {
    size_t n = s ? strlen(s) : 0;
    if (n >= sizeof(gUplinkFilter)) return false;
    for (size_t i = 0; i < n; ++i) {
        unsigned char ch = (unsigned char)s[i];
        if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
              (ch >= '0' && ch <= '9') || ch == '-' || ch == '_')) return false;
    }
    return true;
}

/* Case-insensitive prefix match on the device name (seg[1]) of a LoRa uplink.
 * Empty filter accepts everything. Relay's own reports bypass this gate. */
static bool uplink_filter_accept(const char *frame) {
    if (!gUplinkFilter[0]) return true;
    if (!frame || frame[0] < '1' || frame[0] > '9' || frame[1] != '|') return true;
    const char *dev = frame + 2;
    const char *p = dev;
    while (*p && *p != '|') ++p;
    size_t plen = strlen(gUplinkFilter);
    if ((size_t)(p - dev) < plen) return false;
    for (size_t i = 0; i < plen; ++i) {
        char a = dev[i], b = gUplinkFilter[i];
        if (a >= 'a' && a <= 'z') a = (char)(a - 'a' + 'A');
        if (b >= 'a' && b <= 'z') b = (char)(b - 'a' + 'A');
        if (a != b) return false;
    }
    return true;
}

static bool ble_alias_match(const char *s) {
    if (!s || !gBleAlias[0]) return false;
    if (strcmp(s, gBleAlias) == 0) return true;
    return gBleAliasWire[0] && strcmp(s, gBleAliasWire) == 0;
}

static bool frame_field_valid(const char *s, bool required) {
    if (!s || (!*s && required)) return false;
    for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
        if (*p < 0x20u || *p > 0x7Eu || *p == '|') return false;
    }
    return true;
}

static bool centen_datetime_utc(int y, int mo, int d, int h, int mi, int s, uint32_t *out) {
    static const uint8_t dim[] = {31,28,31,30,31,30,31,31,30,31,30,31};
    if (y < 1970 || y > 2106 || mo < 1 || mo > 12 || h < 0 || h > 23 ||
        mi < 0 || mi > 59 || s < 0 || s > 59) return false;
    int limit = dim[mo - 1];
    if (mo == 2 && y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)) limit++;
    if (d < 1 || d > limit) return false;
    uint64_t days = 0;
    for (int yy = 1970; yy < y; ++yy)
        days += 365u + (yy % 4 == 0 && (yy % 100 != 0 || yy % 400 == 0) ? 1u : 0u);
    for (int mm = 1; mm < mo; ++mm) {
        days += dim[mm - 1];
        if (mm == 2 && y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)) days++;
    }
    days += (uint32_t)(d - 1);
    uint64_t secs = days * 86400ULL + (uint32_t)h * 3600u + (uint32_t)mi * 60u + (uint32_t)s;
    if (secs > 0xffffffffULL) return false;
    *out = (uint32_t)secs;
    return true;
}

/* Parse an app/BLE stamp like "2026/12/12 15:18:14" (or '-' separators).
 * The wall-clock is interpreted with the same base as the DTU nettime path
 * (centen_datetime_utc), i.e. the relay timestamp that SYN_TIME carries. */
static bool parse_datetime_string(const char *s, uint32_t *out) {
    int y = 0, mo = 0, d = 0, h = 0, mi = 0, sec = 0;
    if (!s || !*s || !out) return false;
    if (sscanf(s, "%d/%d/%d %d:%d:%d", &y, &mo, &d, &h, &mi, &sec) == 6)
        return centen_datetime_utc(y, mo, d, h, mi, sec, out);
    if (sscanf(s, "%d-%d-%d %d:%d:%d", &y, &mo, &d, &h, &mi, &sec) == 6)
        return centen_datetime_utc(y, mo, d, h, mi, sec, out);
    return false;
}

static bool parse_coordinate(const char **cursor, double *value) {
    const char *p = *cursor;
    uint32_t whole = 0, fraction = 0, scale = 1;
    bool negative = false;
    if (*p == '-' || *p == '+') { negative = (*p == '-'); ++p; }
    if (*p < '0' || *p > '9') return false;
    do {
        whole = whole * 10u + (uint32_t)(*p++ - '0');
        if (whole > 180u) return false;
    } while (*p >= '0' && *p <= '9');
    if (*p == '.') {
        ++p;
        if (*p < '0' || *p > '9') return false;
        do {
            if (scale >= 1000000000u) return false;
            fraction = fraction * 10u + (uint32_t)(*p++ - '0');
            scale *= 10u;
        } while (*p >= '0' && *p <= '9');
    }
    *value = (double)whole + (double)fraction / (double)scale;
    if (negative) *value = -*value;
    *cursor = p;
    return true;
}

static bool center_parse(const char *str, double *lat, double *lng) {
    if (!parse_coordinate(&str, lat) || *str++ != ',') return false;
    if (!parse_coordinate(&str, lng) || *str) return false;
    return *lat >= -90.0 && *lat <= 90.0 && *lng >= -180.0 && *lng <= 180.0;
}

static void coord1e5_str(int32_t v, char *out, size_t size) {
    uint32_t a = (v < 0) ? (uint32_t)(-v) : (uint32_t)v;
    snprintf(out, size, "%s%lu.%05lu", v < 0 ? "-" : "",
             (unsigned long)(a / 100000u), (unsigned long)(a % 100000u));
}

static void sync_relay_center(void) {
    double la = 0, lo = 0;
    if (gCenter[0] && center_parse(gCenter, &la, &lo)) {
        gCenterLatI = (int32_t)(la * 100000.0 + (la >= 0 ? 0.5 : -0.5));
        gCenterLngI = (int32_t)(lo * 100000.0 + (lo >= 0 ? 0.5 : -0.5));
        gCenterValid = true;
    } else {
        gCenterLatI = gCenterLngI = 0;
        gCenterValid = false;
    }
}

static int json_get_string(const char *json, const char *key, char *out, size_t size) {
    if (!json || !key || !out || !size) return -1;
    out[0] = 0;
    char pattern[48];
    snprintf(pattern, sizeof(pattern), "\"%s\"", key);
    const char *p = strstr(json, pattern);
    if (!p) return 0;
    p += strlen(pattern);
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') ++p;
    if (*p != ':') return -1;
    ++p;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') ++p;

    size_t n = 0;
    if (*p == '"') {
        ++p;
        while (*p && *p != '"') {
            unsigned char c = (unsigned char)*p++;
            if (c == '\\' && *p) {
                c = (unsigned char)*p++;
                if (c == 'n') c = '\n';
                else if (c == 'r') c = '\r';
                else if (c == 't') c = '\t';
                else if (c == 'u' && p[0] == '0' && p[1] == '0') {
                    p += 2;
                    char hex[3] = {p[0], p[1], 0};
                    c = (unsigned char)strtoul(hex, NULL, 16);
                    p += 2;
                }
            }
            if (n + 1 >= size) return -1;
            out[n++] = (char)c;
        }
        if (*p != '"') return -1;
        out[n] = 0;
        return 1;
    }
    while (*p && *p != ',' && *p != '}' && *p != ' ' && *p != '\r' && *p != '\n') {
        if (n + 1 >= size) return -1;
        out[n++] = *p++;
    }
    out[n] = 0;
    return n ? 1 : 0;
}

static bool log_secret_key(const char *key) {
    static const char *keys[] = {
        "pass", "Pass", "wifiPass", "password",
        "DeviceSecret", "deviceSecret", "device_secret", "secret"
    };
    for (size_t i = 0; i < sizeof(keys) / sizeof(keys[0]); ++i) {
        if (strcmp(key, keys[i]) == 0) return true;
    }
    return false;
}

/* 串口日志脱敏：保留调试信息，但把 WiFi 密码、阿里云 DeviceSecret 等值替换为 ***。 */
static void debug_log_redacted(const char *tag, const char *src) {
    char out[CENTEN_FRAME_SIZE * 2u];
    size_t n = 0;
    const char *p = src ? src : "";
    while (*p) {
        if (*p != '"') {
            if (n + 1u < sizeof(out)) out[n++] = *p;
            ++p;
            continue;
        }
        const char *keyStart = p++;
        char key[32];
        size_t kl = 0;
        while (*p && *p != '"') {
            unsigned char c = (unsigned char)*p++;
            if (c == '\\' && *p) c = (unsigned char)*p++;
            if (kl + 1u < sizeof(key)) key[kl++] = (char)c;
        }
        if (*p == '"') ++p;
        key[kl] = 0;
        while (keyStart < p && n + 1u < sizeof(out)) out[n++] = *keyStart++;
        if (!log_secret_key(key)) continue;

        while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') {
            if (n + 1u < sizeof(out)) out[n++] = *p;
            ++p;
        }
        if (*p != ':') continue;
        if (n + 1u < sizeof(out)) out[n++] = *p;
        ++p;
        while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') {
            if (n + 1u < sizeof(out)) out[n++] = *p;
            ++p;
        }
        if (*p == '"') {
            ++p;
            while (*p && *p != '"') {
                if (*p == '\\' && p[1]) ++p;
                ++p;
            }
            if (*p == '"') ++p;
            const char *mask = "\"***\"";
            while (*mask && n + 1u < sizeof(out)) out[n++] = *mask++;
        } else {
            while (*p && *p != ',' && *p != '}' && *p != ' ' && *p != '\r' && *p != '\n') {
                if (n + 1u < sizeof(out)) out[n++] = *p;
                ++p;
            }
        }
    }
    out[n] = 0;
    centen_debug_printf("%s %s\r\n", tag, out);
}

static int json_escape(const char *in, char *out, size_t size) {
    if (!size) return -1;
    size_t n = 0;
    while (in && *in) {
        unsigned char c = (unsigned char)*in++;
        size_t need = (c == '"' || c == '\\') ? 2u :
                      (c < 0x20u ? 6u : 1u);
        if (n + need + 1u >= size) return -1;
        if (need == 6u) {
            static const char hex[] = "0123456789abcdef";
            out[n++] = '\\'; out[n++] = 'u'; out[n++] = '0'; out[n++] = '0';
            out[n++] = hex[c >> 4]; out[n++] = hex[c & 15u];
        } else {
            if (need == 2u) out[n++] = '\\';
            out[n++] = (char)c;
        }
    }
    out[n] = 0;
    return (int)n;
}

static int frame_feed(CentenFramer *f, uint8_t b) {
    if (f->depth == 0xffffu) {
        f->len = f->depth = 0;
        f->quoted = f->escaped = f->dropping = 0;
    }
    if (!f->len && !f->dropping && (b == ' ' || b == '\r' || b == '\n' || b == '\t')) return 0;
    if (b == 0) { f->rejected++; f->len = f->depth = 0; f->dropping = 1; return 0; }
    if (!f->depth && (b == '\r' || b == '\n')) {
        if (f->dropping) { f->len = f->depth = 0; f->dropping = 0; return 0; }
        if (!f->len) return 0;
        f->data[f->len] = 0;
        f->depth = 0xffffu;
        return 1;
    }
    if (f->len + 1u >= CENTEN_FRAME_SIZE) { f->rejected++; f->len = f->depth = 0; f->dropping = 1; return 0; }
    f->data[f->len++] = (char)b;
    if (f->depth || (f->len == 1u && b == '{')) {
        if (f->quoted) {
            if (f->escaped) f->escaped = 0;
            else if (b == '\\') f->escaped = 1;
            else if (b == '"') f->quoted = 0;
        } else if (b == '"') {
            f->quoted = 1;
        } else if (b == '{') {
            ++f->depth;
        } else if (b == '}' && f->depth) {
            --f->depth;
            if (!f->depth) { f->data[f->len] = 0; f->depth = 0xffffu; return 1; }
        }
    }
    return 0;
}

static bool parse_command(const char *json, CentenCommand *cmd, int *scope) {
    char inner[CENTEN_FRAME_SIZE];
    memset(cmd, 0, sizeof(*cmd));
    int r = json_get_string(json, "cominfo", inner, sizeof(inner));
    const char *src = (r == 1) ? inner : json;
    if (json_get_string(src, "cmd", cmd->cmd, sizeof(cmd->cmd)) != 1) return false;
    r = json_get_string(src, "deviceId", cmd->deviceId, sizeof(cmd->deviceId));
    if (r == 0) strncpy(cmd->deviceId, gName, sizeof(cmd->deviceId) - 1);
    else if (r < 0) return false;
    r = json_get_string(src, "value", cmd->value, sizeof(cmd->value));
    if (r < 0) return false;
    char t[16] = "";
    r = json_get_string(src, "time", t, sizeof(t));
    if (r < 0 || (r == 1 && !parse_uint(t, 0, 120, &cmd->timeMin))) return false;
    if (scope) {
        // Only a BLE transport may select forwarding. Missing retains old defaults.
        if (!strcmp(cmd->cmd, "pull")) {
            char filter[4] = "";
            int has = json_get_string(src, "filter", filter, sizeof(filter));
            if (has < 0 || (has && strcmp(filter, "125") && strcmp(filter, "2")) ||
                (!has && strstr(src, "\"filter\""))) return false;
            cmd->pullImportant = has == 1 && !strcmp(filter, "125");
            cmd->pullPair = has == 1 && !strcmp(filter, "2");
        }
        char flag[3] = "";
        int got = json_get_string(src, "fwd", flag, sizeof(flag));
        if (got < 0 || (!got && strstr(src, "\"fwd\"")) ||
            (got && strcmp(flag,"0") && strcmp(flag,"1"))) return false;
        *scope = got ? flag[0] - '0' : -1;
    }
    if (!ident_valid(cmd->cmd)) return false;
    if (ident_valid(cmd->deviceId)) return true;
    /* BLE 侧 deviceId 可能是广播名（如 v3-119（915）），含全角括号；
     * 只对本机已知蓝牙别名放行，且仅限 BLE 命令（scope 非空）。 */
    return scope && ble_alias_match(cmd->deviceId);
}

/* -------------------------- config / windows -------------------------- */

static int two_char_index(const char *s) {
    if (!s || strlen(s) != 2) return -1;
    const char *a = strchr(TIME_DICT, s[0]);
    const char *b = strchr(TIME_DICT, s[1]);
    if (!a || !b) return -1;
    return (int)(a - TIME_DICT) * 62 + (int)(b - TIME_DICT);
}

static bool index_window(int idx, uint8_t *start, uint8_t *end) {
    int sum = 0;
    if (idx < 0 || idx > 275) return false;
    for (int s = 0; s < 23; ++s) {
        int valid = 23 - s;
        if (idx < sum + valid) {
            *start = (uint8_t)s;
            *end = (uint8_t)(s + 1 + (idx - sum));
            return true;
        }
        sum += valid;
    }
    return false;
}

static int config_code(const char *cfg, int n) {
    // Only decode the requested two-character field in period,work,rx[,pulse].
    if (!cfg || (n != 1 && n != 2)) return -1;
    const char *field = strchr(cfg, ',');
    if (!field) return -1;
    if (n == 2) field = strchr(field + 1, ',');
    if (!field || !field[1] || !field[2] ||
        (n == 1 ? field[3] != ',' : (field[3] != 0 && field[3] != ','))) return -1;
    char code[3] = {field[1],field[2],0};
    return two_char_index(code);
}

static int config_period(const char *cfg) {
    /* cfg 形如 "5,0M,0M"：第一段是周期分钟数，须先切出再解析。
     * 直接把整串交给 parse_uint 会因逗号返回 0，导致周期上报间隔变成
     * (uint32_t)(-1)*60000 ≈ 49.7 天，被 service_periodic_report 的上限拦截。 */
    if (!cfg) return -1;
    const char *comma = strchr(cfg, ',');
    size_t n = comma ? (size_t)(comma - cfg) : strlen(cfg);
    if (!n || n >= 8u) return -1;
    char period[8];
    memcpy(period, cfg, n);
    period[n] = 0;
    uint32_t v = 0;
    if (!parse_uint(period, 2, 60, &v)) return -1;
    return (int)v;
}

/* Optional 4th cfg segment: non-work-time hourly receive window minutes (0..60). */
static uint8_t config_pulse_min(const char *cfg) {
    if (!cfg) return 0;
    const char *c1 = strchr(cfg, ',');
    if (!c1) return 0;
    const char *c2 = strchr(c1 + 1, ',');
    if (!c2) return 0;
    const char *c3 = strchr(c2 + 1, ',');
    if (!c3 || !c3[1]) return 0;
    uint32_t v = 0;
    if (!parse_uint(c3 + 1, 0, 60, &v)) return 0;
    return (uint8_t)v;
}

static bool config_valid(const char *cfg) {
    if (!cfg || !*cfg) return false;
    const char *p1 = strchr(cfg, ',');
    if (!p1) return false;
    const char *p2 = strchr(p1 + 1, ',');
    if (!p2) return false;
    const char *p3 = strchr(p2 + 1, ',');
    if (p3 && strchr(p3 + 1, ',')) return false;
    size_t l0 = (size_t)(p1 - cfg);
    size_t l1 = (size_t)(p2 - (p1 + 1));
    size_t l2 = p3 ? (size_t)(p3 - (p2 + 1)) : strlen(p2 + 1);
    if (!l0 || l0 >= 8 || l1 != 2u || l2 != 2u) return false;
    if (p3) {
        size_t l3 = strlen(p3 + 1);
        if (!l3 || l3 >= 4u) return false;
        char pulse[4];
        memcpy(pulse, p3 + 1, l3 + 1);
        uint32_t pm = 0;
        if (!parse_uint(pulse, 0, 60, &pm)) return false;
    }
    char period[8], win1[4], win2[4];
    memcpy(period, cfg, l0); period[l0] = 0;
    memcpy(win1, p1 + 1, 2); win1[2] = 0;
    memcpy(win2, p2 + 1, 2); win2[2] = 0;
    uint32_t minutes = 0;
    int c1 = two_char_index(win1), c2 = two_char_index(win2);
    return parse_uint(period, 2, 60, &minutes) && c1 >= 0 && c1 < 276 && c2 >= 0 && c2 < 276;
}

static bool config_windows_valid(const char *cfg) {
    uint8_t ds = 0, de = 0, ls = 0, le = 0;
    if (!index_window(config_code(cfg, 1), &ds, &de)) return false;
    if (!index_window(config_code(cfg, 2), &ls, &le)) return false;
    if (de <= ds || le <= ls) return false;
    de = (de == 23) ? 24 : de;
    le = (le == 23) ? 24 : le;
    return ls >= ds && le <= de;
}

static bool in_window(int code) {
    const uint32_t grace = gTimerWake ? DTU_BOOT_GRACE_MS : BOOT_WORK_GRACE_MS;
    if (esp_timer_get_time() < (int64_t)grace * 1000LL || !gTimeValid) return true;
    if (code < 0) return true;
    uint8_t s = 0, e = 0;
    if (!index_window(code, &s, &e)) return true;
    if (e == 23) e = 24;
    uint8_t hour = (uint8_t)((centen_now_sec() % 86400UL) / 3600UL);
    return hour >= s && hour < e;
}

static bool in_dtu_window(void) { return in_window(config_code(gConfig, 1)); }
static bool in_lora_window(void) { return in_window(config_code(gConfig, 2)); }

/* Actual window check ignoring boot grace / missing time (requires gTimeValid). */
static bool actual_in_dtu_window(void) {
    if (!gTimeValid) return false;
    uint8_t s = 0, e = 0;
    if (!index_window(config_code(gConfig, 1), &s, &e)) return true;
    if (e == 23) e = 24;
    uint8_t hour = (uint8_t)((centen_now_sec() % 86400UL) / 3600UL);
    return hour >= s && hour < e;
}

static bool actual_pulse_window(void) {
    uint8_t pm = config_pulse_min(gConfig);
    if (!pm || !gTimeValid || actual_in_dtu_window()) return false;
    uint32_t secDay = centen_now_sec() % 86400UL;
    return (secDay % 3600UL) < (uint32_t)pm * 60UL;
}

bool centen_cloud_window_open(void) { return in_dtu_window() || gPulseActive != 0; }

/* ------------------------------- settings ------------------------------ */

static uint8_t max_tx_power(void) {
    return (gFreqHz < 565000000u) ? 23u : 22u;
}

static void save_reboot_reason(uint8_t reason) {
    prefs.begin("centen", false);
    prefs.putUChar("rstreason", reason);
    prefs.end();
}

/* ESP32 board has no DTU reset pin; keep STM32-equivalent reason/report chain
 * by restarting the module and reporting the reason after nettime recovers. */
static void soft_reset_dtu(uint8_t reason) {
    if (!CENTEN_DTU_ENABLE) { /* never reboot just because no DTU is present */
        centen_debug_printf("[DTU] off, skip reset reason=%u\r\n", (unsigned int)reason);
        return;
    }
    save_reboot_reason(reason);
    centen_debug_printf("[DTU] RST reason=%u\r\n", (unsigned int)reason);
    Serial.flush();
    esp_restart();
}

void centen_save_settings(void) {
    prefs.begin("centen", false);
    prefs.putUInt("seq", gSeq + 1);
    prefs.putString("name", gName);
    prefs.putString("cfg", gConfig);
    prefs.putString("cent", gCenter);
    prefs.putUChar("power", gPower);
    prefs.putUInt("freq", gFreqHz);
    prefs.putUInt("climit", gCacheLimit);
    prefs.putUChar("walert", gWifiAlert);
    prefs.putString("filt", gUplinkFilter);
    prefs.end();
    ++gSeq;
}

uint16_t centen_cache_limit(void) {
    return gCacheLimit;
}

static void load_settings(void) {
    prefs.begin("centen", false);
    String n = prefs.getString("name", gName);
    String c = prefs.getString("cfg", gConfig);
    String ctr = prefs.getString("cent", gCenter);
    String f = prefs.getString("filt", "");
    gFreqHz = prefs.getUInt("freq", DEFAULT_FREQ_HZ);
    gPower = prefs.getUChar("power", DEFAULT_POWER);
    gSeq = prefs.getUInt("seq", 0);
    gCacheLimit = prefs.getUInt("climit", CENTEN_CACHE_LIMIT_DEF);
    gWifiAlert = prefs.getUChar("walert", 1);
    f.toCharArray(gUplinkFilter, sizeof(gUplinkFilter));
    if (!uplink_filter_valid(gUplinkFilter)) gUplinkFilter[0] = 0;
    uint8_t savedReason = prefs.getUChar("rstreason", 0);
    if (savedReason) prefs.putUChar("rstreason", 0);
    gRebootReason = savedReason;
    gRstDtuPending = 0;
    if (gRebootReason == CENTEN_RST_REASON_DTU_CMD) {
        gRstDtuPending = 1;
        gRebootReason = 0;
    }
    prefs.end();
    n.toCharArray(gName, sizeof(gName));
    c.toCharArray(gConfig, sizeof(gConfig));
    ctr.toCharArray(gCenter, sizeof(gCenter));
    if (!device_name_valid(gName)) strcpy(gName, "v0-100");
    if (!config_valid(gConfig) || !config_windows_valid(gConfig)) strcpy(gConfig, "2,0M,0M");
    if (gFreqHz < 400000000UL || gFreqHz > 960000000UL) gFreqHz = DEFAULT_FREQ_HZ;
    if (gPower < 1 || gPower > max_tx_power()) gPower = DEFAULT_POWER;
    if (gCacheLimit < CENTEN_CACHE_LIMIT_MIN || gCacheLimit > CENTEN_CACHE_LIMIT_MAX)
        gCacheLimit = CENTEN_CACHE_LIMIT_DEF;
    sync_relay_center();
    /* Match STM32 wdg_capture_boot(): remember POR / IWDG causes and report
     * them once after network time is available. Software/command resets use
     * the persisted rstreason above. */
    esp_reset_reason_t rr = esp_reset_reason();
    gResetPorPending = (rr == ESP_RST_POWERON || rr == ESP_RST_BROWNOUT) ? 1u : 0u;
    gResetIwdgPending = (rr == ESP_RST_TASK_WDT || rr == ESP_RST_INT_WDT ||
                         rr == ESP_RST_WDT || rr == ESP_RST_PANIC) ? 1u : 0u;
    gBootReportPending = (gRebootReason || gResetPorPending ||
                          gResetIwdgPending || gRstDtuPending) ? 1u : 0u;
    gConfigBootSent = 1;
    gPingGraceStart = millis();
}

void centen_print_settings(void) {
    centen_debug_printf("[CFG] name=%s cfg=%s center=%s p=%u f=%luMHz\r\n",
                        gName, gConfig, gCenter, gPower,
                        (unsigned long)(gFreqHz / 1000000UL));
}

/* ---------------------------- WiFi STA 配网 ----------------------------
 * 蓝牙下发 {"cmd":"wifi","ssid":"...","pass":"..."} 配网，凭据存 NVS("centen"
 * 命名空间的 wssid/wpass)，开机自动重连；状态经 [WIFI] 命令回包队列回报，
 * 不受小程序 syncing 门控（蓝牙连上即推）。
 * 回报格式：[WIFI] <state>|<ssid>|<ip或原因>
 *   state = connecting | connected | failed | disconnected | idle
 */
static void apply_nettime(uint32_t ts);

/* Same event-driven sync report as STM32 DTU nettime success: wait for the
 * cloud link proof (here Aliyun MQTT connected), with a 10s fallback. */
static void schedule_network_sync_report(void) {
    gSyncReportPending = 1;
    gSyncReportDue = millis() + 10000UL;
}

/* Manual config / status queries always report back; automatic state changes
 * (boot auto-connect, retry, timeout) only notify BLE when gWifiAlert is on. */
static void wifi_reply_ex(const char *state, const char *detail, bool force) {
    char line[200];
    snprintf(line, sizeof(line), "[WIFI] %s|%s|%s", state, gWifiSsid, detail ? detail : "");
    if (force || gWifiAlert) queue_ble_reply(line);
    centen_debug_printf("[WIFI] %s|%s|%s\r\n", state, gWifiSsid, detail ? detail : "");
}
static void wifi_reply(const char *state, const char *detail) {
    wifi_reply_ex(state, detail, false);
}

static void wifi_start_connect(bool notify = true) {
    gWifiNtpStarted = 0;
    gWifiNtpConfirmed = 0;
    gWifiNtpPollTick = 0;
    gWifiFailReason[0] = 0;
    if (!gWifiSsid[0]) {
        gWifiState = 0;
        if (notify) wifi_reply("idle", "no-ssid");
        return;
    }
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(false);   /* 由本状态机可控重连，避免与回报状态脱节 */
    WiFi.disconnect(false);
    WiFi.begin(gWifiSsid, gWifiPass);
    gWifiState = 1;
    gWifiConnectStart = millis();
    if (notify) wifi_reply("connecting", "");
    else centen_debug_printf("[WIFI] connecting|%s|\r\n", gWifiSsid);
}

static void wifi_load_settings(void) {
    prefs.begin("centen", false);
    String ss = prefs.getString("wssid", "");
    String ps = prefs.getString("wpass", "");
    prefs.end();
    ss.toCharArray(gWifiSsid, sizeof(gWifiSsid));
    ps.toCharArray(gWifiPass, sizeof(gWifiPass));
    if (gWifiSsid[0]) {
        /* Defer WiFi.begin() until the main loop runs, after LoRa/BLE/OLED are
         * initialized. Starting WiFi during centen_init() was aborted by the
         * following BLE init and always hit the 20s timeout, while the 30s
         * retry connected immediately. */
        gWifiState = 0;
        gWifiBootPending = true;
        centen_debug_printf("[WIFI] boot auto-connect %s\r\n", gWifiSsid);
    }
}

static void wifi_save_settings(void) {
    prefs.begin("centen", false);
    prefs.putString("wssid", gWifiSsid);
    prefs.putString("wpass", gWifiPass);
    prefs.end();
}

/* 处理蓝牙 wifi 配网命令；返回 true 表示已消费该帧（不进入通用命令解析）。 */
static bool wifi_handle_command(const char *buf) {
    char cmd[16] = "";
    if (json_get_string(buf, "cmd", cmd, sizeof(cmd)) != 1) return false;
    char ssid[64] = "", pass[64] = "";
    if (strcmp(cmd, "wifi") == 0) {
        int rs = json_get_string(buf, "ssid", ssid, sizeof(ssid));
        int rp = json_get_string(buf, "pass", pass, sizeof(pass));
        char autoBuf[4] = "";
        int ra = json_get_string(buf, "auto", autoBuf, sizeof(autoBuf));
        bool autoSync = (ra == 1 && atoi(autoBuf) != 0);
        if (rs != 1 || !ssid[0]) {
            wifi_reply_ex("failed", "bad-ssid", true);
            return true;
        }
        if (rp < 0) {
            wifi_reply_ex("failed", "bad-pass", true);
            return true;
        }
        bool same = gWifiSsid[0] && strcmp(gWifiSsid, ssid) == 0 && strcmp(gWifiPass, pass) == 0;
        if (same) {
            centen_debug_printf("[CMD] wifi unchanged ssid=%s state=%u%s\r\n",
                                gWifiSsid, (unsigned)gWifiState, autoSync ? " auto" : "");
            if (autoSync) return true; /* 自动同步且配置未变：不写 NVS、不重连 */
            if (gWifiState == 2) wifi_reply_ex("connected", gWifiIp, true);
            else if (gWifiState == 1) wifi_reply_ex("connecting", "", true);
            else if (gWifiState == 3) wifi_reply_ex("failed", gWifiFailReason[0] ? gWifiFailReason : "timeout", true);
            else wifi_reply_ex("idle", gWifiSsid[0] ? "" : "no-ssid", true);
            return true;
        }
        strncpy(gWifiSsid, ssid, sizeof(gWifiSsid) - 1); gWifiSsid[sizeof(gWifiSsid) - 1] = 0;
        strncpy(gWifiPass, pass, sizeof(gWifiPass) - 1); gWifiPass[sizeof(gWifiPass) - 1] = 0;
        wifi_save_settings();
        if (centen_cloud_window_open()) {
            wifi_start_connect();
        } else {
            gWifiState = 0;
            gWifiBootPending = false;
            gWifiNtpStarted = 0;
            gWifiNtpConfirmed = 0;
            wifi_reply_ex("idle", "window-off", true);
        }
        centen_debug_printf("[CMD] wifi changed ssid=%s\r\n", gWifiSsid);
        return true;
    }
    if (strcmp(cmd, "wifistatus") == 0) {
        /* 查询当前 WiFi 状态（蓝牙连上随时可查，用于补取开机自连结果） */
        if (gWifiState == 2) wifi_reply_ex("connected", gWifiIp, true);
        else if (gWifiState == 1) wifi_reply_ex("connecting", "", true);
        else if (gWifiState == 3) wifi_reply_ex("failed", gWifiFailReason[0] ? gWifiFailReason : "timeout", true);
        else wifi_reply_ex("idle", gWifiSsid[0] ? "" : "no-ssid", true);
        return true;
    }
    if (strcmp(cmd, "walert") == 0) {
        /* 小程序设置是否通过蓝牙提醒 WiFi 状态变化（0=静默，1=提醒） */
        char v[8] = "";
        uint32_t on = 1;
        if (json_get_string(buf, "value", v, sizeof(v)) == 1 && parse_uint(v, 0, 1, &on)) {
            gWifiAlert = (uint8_t)on;
            centen_save_settings();
            centen_debug_printf("[CMD] walert %u\r\n", (unsigned)gWifiAlert);
        } else {
            centen_debug_printf("[CMD] walert bad\r\n");
        }
        return true;
    }
    return false;
}

/* ------------------------- Aliyun IoT triple (BLE) ---------------------
 * BLE JSON consumed locally (never forwarded over LoRa):
 *   {"cmd":"aliyun","ProductKey":"...","DeviceName":"...",
 *    "DeviceSecret":"...","region":"cn-shanghai"}
 * Lowercase aliases productKey/deviceName/deviceSecret/pk/dn/ds are also
 * accepted, as is the raw triple JSON without "cmd". DeviceName may be
 * omitted to use the relay's own name; region defaults to cn-shanghai.
 * Credentials are persisted in NVS namespace "centen" (apk/adn/ads/areg).
 */
static int aliyun_get_alias(const char *json, const char *a, const char *b,
                            const char *c, char *out, size_t size) {
    const char *keys[3] = { a, b, c };
    for (size_t i = 0; i < 3; ++i) {
        if (!keys[i]) continue;
        int r = json_get_string(json, keys[i], out, size);
        if (r != 0) return r;
    }
    out[0] = 0;
    return 0;
}

static bool aliyun_ident_valid(const char *s, size_t cap) {
    size_t n = strlen(s);
    if (!n || n >= cap) return false;
    for (size_t i = 0; i < n; ++i) {
        unsigned char c = (unsigned char)s[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.' || c == '@'))
            return false;
    }
    return true;
}

static bool aliyun_secret_valid(const char *s, size_t cap) {
    size_t n = strlen(s);
    if (!n || n >= cap) return false;
    for (size_t i = 0; i < n; ++i) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x21u || c > 0x7eu || c == '"' || c == '\\' || c == '|' || c == '&')
            return false;
    }
    return true;
}

static bool aliyun_region_valid(const char *s, size_t cap) {
    size_t n = strlen(s);
    if (!n || n >= cap) return false;
    for (size_t i = 0; i < n; ++i) {
        unsigned char c = (unsigned char)s[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '-'))
            return false;
    }
    return true;
}

static void aliyun_reply(const char *state, const char *detail) {
    char line[192];
    snprintf(line, sizeof(line), "[ALIYUN] %s|%s|%s", state, gAliyunDn, detail ? detail : "");
    queue_ble_reply(line);
    centen_debug_printf("%s\r\n", line);
}

static void aliyun_save_settings(void) {
    prefs.begin("centen", false);
    prefs.putString("apk", gAliyunPk);
    prefs.putString("adn", gAliyunDn);
    prefs.putString("ads", gAliyunDs);
    prefs.putString("areg", gAliyunRegion);
    prefs.end();
}

static void aliyun_load_settings(void) {
    prefs.begin("centen", false);
    String pk = prefs.getString("apk", "");
    String dn = prefs.getString("adn", "");
    String ds = prefs.getString("ads", "");
    String rg = prefs.getString("areg", "");
    prefs.end();
    if (!pk.length() || !dn.length() || !ds.length()) {
        gAliyunCfgGen = 0;
        return;
    }
    pk.toCharArray(gAliyunPk, sizeof(gAliyunPk));
    dn.toCharArray(gAliyunDn, sizeof(gAliyunDn));
    ds.toCharArray(gAliyunDs, sizeof(gAliyunDs));
    if (!rg.length()) rg = "cn-shanghai";
    rg.toCharArray(gAliyunRegion, sizeof(gAliyunRegion));
    gAliyunCfgGen = 1;
    centen_debug_printf("[ALIYUN] stored triple loaded pk=%s dev=%s region=%s\r\n",
                        gAliyunPk, gAliyunDn, gAliyunRegion);
}

static bool aliyun_handle_command(const char *buf) {
    char cmd[16] = "";
    int rc = json_get_string(buf, "cmd", cmd, sizeof(cmd));
    if (rc < 0) return false;
    if (rc == 1) {
        if (strcmp(cmd, "aliyun") != 0) return false;
    } else if (!strstr(buf, "\"ProductKey\"") && !strstr(buf, "\"productKey\"") &&
               !strstr(buf, "\"pk\"")) {
        return false;
    }

    char pk[24] = "", dn[48] = "", ds[96] = "", reg[24] = "";
    int r = aliyun_get_alias(buf, "productKey", "ProductKey", "pk", pk, sizeof(pk));
    if (r != 1 || !aliyun_ident_valid(pk, sizeof(pk))) {
        aliyun_reply("failed", "bad-productKey");
        return true;
    }
    r = aliyun_get_alias(buf, "deviceName", "DeviceName", "dn", dn, sizeof(dn));
    if (r < 0) {
        aliyun_reply("failed", "bad-deviceName");
        return true;
    }
    if (r == 0) {
        strncpy(dn, gName, sizeof(dn) - 1);
        dn[sizeof(dn) - 1] = 0;
    }
    if (!aliyun_ident_valid(dn, sizeof(dn))) {
        aliyun_reply("failed", "bad-deviceName");
        return true;
    }
    r = aliyun_get_alias(buf, "deviceSecret", "DeviceSecret", "ds", ds, sizeof(ds));
    if (r != 1 || !aliyun_secret_valid(ds, sizeof(ds))) {
        aliyun_reply("failed", "bad-deviceSecret");
        return true;
    }
    r = aliyun_get_alias(buf, "region", "RegionId", "regionId", reg, sizeof(reg));
    if (r < 0) {
        aliyun_reply("failed", "bad-region");
        return true;
    }
    if (r == 0 || !reg[0]) strcpy(reg, "cn-shanghai");
    if (!aliyun_region_valid(reg, sizeof(reg))) {
        aliyun_reply("failed", "bad-region");
        return true;
    }

    bool changed = strcmp(gAliyunPk, pk) != 0 || strcmp(gAliyunDn, dn) != 0 ||
                   strcmp(gAliyunDs, ds) != 0 || strcmp(gAliyunRegion, reg) != 0;
    char detail[48];
    snprintf(detail, sizeof(detail), "%s@%s", pk, reg);
    if (!changed) {
        /* Mini-program may resend the same triple on every BLE connect:
         * acknowledge without touching NVS or reconnecting MQTT. */
        aliyun_reply("saved", detail);
        return true;
    }

    strncpy(gAliyunPk, pk, sizeof(gAliyunPk) - 1); gAliyunPk[sizeof(gAliyunPk) - 1] = 0;
    strncpy(gAliyunDn, dn, sizeof(gAliyunDn) - 1); gAliyunDn[sizeof(gAliyunDn) - 1] = 0;
    strncpy(gAliyunDs, ds, sizeof(gAliyunDs) - 1); gAliyunDs[sizeof(gAliyunDs) - 1] = 0;
    strncpy(gAliyunRegion, reg, sizeof(gAliyunRegion) - 1);
    gAliyunRegion[sizeof(gAliyunRegion) - 1] = 0;
    aliyun_save_settings();
    if (!++gAliyunCfgGen) gAliyunCfgGen = 1;
    aliyun_reply("saved", detail);
    return true;
}

uint32_t centen_aliyun_config_generation(void) { return gAliyunCfgGen; }

bool centen_aliyun_get_config(char *pk, size_t pk_size, char *dn, size_t dn_size,
                              char *ds, size_t ds_size, char *region, size_t region_size) {
    if (!gAliyunPk[0] || !gAliyunDn[0] || !gAliyunDs[0]) return false;
    if (pk && pk_size) snprintf(pk, pk_size, "%s", gAliyunPk);
    if (dn && dn_size) snprintf(dn, dn_size, "%s", gAliyunDn);
    if (ds && ds_size) snprintf(ds, ds_size, "%s", gAliyunDs);
    if (region && region_size) snprintf(region, region_size, "%s",
                                       gAliyunRegion[0] ? gAliyunRegion : "cn-shanghai");
    return true;
}

/* Start Arduino/ESP-IDF SNTP once per WiFi connection and fold its UTC time
 * into the same clock used by BLE/app/LoRa time sync. No network just means
 * no NTP here; it never resets the relay or the DTU code path. */
static void wifi_ntp_service(uint32_t now) {
    if (!gWifiNtpStarted) {
        gWifiNtpConfirmed = 0;
        configTime(0, 0, "ntp.aliyun.com", "ntp.tencent.com", "pool.ntp.org");
        gWifiNtpStarted = 1;
        gWifiNtpPollTick = now;
        centen_debug_printf("[WIFI] ntp start\r\n");
        return;
    }
    if (now - gWifiNtpPollTick < 1000UL) return;
    gWifiNtpPollTick = now;
    /* Do not treat a BLE/app-synced system clock as network time: wait for
     * the actual SNTP exchange to complete on WiFi. */
    if (sntp_get_sync_status() != SNTP_SYNC_STATUS_COMPLETED) return;
    struct timeval tv;
    if (gettimeofday(&tv, NULL) != 0 || tv.tv_sec < 1577836800) return; /* 2020 */
    /* SNTP/gettimeofday gives true UTC; relay protocol uses local wall-clock
     * (same as DTU nettime and STM32 getCurrentTimestamp). */
    uint32_t ts = (uint32_t)tv.tv_sec + CENTEN_LOCAL_TIME_OFFSET_SEC;
    uint32_t cur = centen_now_sec();
    bool firstNetwork = !gWifiNtpConfirmed;
    gWifiNtpConfirmed = 1;
    bool needApply = firstNetwork || !gTimeValid || !cur;
    uint32_t diff = 0;
    if (gTimeValid && cur) {
        diff = ts > cur ? ts - cur : cur - ts;
        if (diff > 5u) needApply = true;
    }
    if (!needApply) return;
    bool hadTime = gTimeValid;
    apply_nettime(ts);
    schedule_network_sync_report();
    if (!hadTime)
        centen_debug_printf("[TIME] sync from wifi ntp -> %lu\r\n", (unsigned long)ts);
    else
        centen_debug_printf("[TIME] resync from wifi ntp -> %lu\r\n", (unsigned long)ts);
}

static void wifi_service(void) {
    uint32_t now = millis();
    if (!gWifiSsid[0]) return;
    bool allowed = centen_cloud_window_open();
    if (!allowed) {
        if (gWifiGateOpen || gWifiState != 0 || gWifiBootPending) {
            WiFi.disconnect(true);
            WiFi.mode(WIFI_OFF);
            gWifiGateOpen = false;
            gWifiState = 0;
            gWifiBootPending = false;
            gWifiIp[0] = 0;
            gWifiFailReason[0] = 0;
            gWifiNtpStarted = 0;
            gWifiNtpConfirmed = 0;
            gWifiNtpPollTick = 0;
            gSyncReportPending = 0;
            centen_debug_printf("[WIFI] window off\r\n");
        }
        return;
    }
    if (!gWifiGateOpen) {
        gWifiGateOpen = true;
        gWifiBootPending = false;
        if (gWifiState == 0) {
            wifi_start_connect(false);
            return;
        }
    }
    if (gWifiBootPending) {
        gWifiBootPending = false;
        wifi_start_connect();
        return;
    }
    wl_status_t st = WiFi.status();
    if (st != WL_CONNECTED) {
        gWifiNtpStarted = 0;
        gWifiNtpConfirmed = 0;
    }
    if (st == WL_CONNECTED) {
        if (gWifiState != 2) {
            gWifiState = 2;
            gWifiFailReason[0] = 0;
            IPAddress ip = WiFi.localIP();
            snprintf(gWifiIp, sizeof(gWifiIp), "%u.%u.%u.%u", ip[0], ip[1], ip[2], ip[3]);
            wifi_reply("connected", gWifiIp);
        }
        wifi_ntp_service(now);
        return;
    }
    if (gWifiState == 2) {
        /* 已连接后掉线：回报断开并尝试重连 */
        gWifiState = 0;
        gWifiRetryTick = now;
        wifi_reply("disconnected", "");
        return;
    }
    if (gWifiState == 1) {
        if (st == WL_NO_SSID_AVAIL) {
            gWifiState = 3;
            gWifiRetryTick = now;
            strncpy(gWifiFailReason, "no-ap", sizeof(gWifiFailReason) - 1);
            gWifiFailReason[sizeof(gWifiFailReason) - 1] = 0;
            wifi_reply("failed", "no-ap");
            return;
        }
        if (st == WL_CONNECT_FAILED || st == WL_CONNECTION_LOST) {
            gWifiState = 3;
            gWifiRetryTick = now;
            strncpy(gWifiFailReason, "auth", sizeof(gWifiFailReason) - 1);
            gWifiFailReason[sizeof(gWifiFailReason) - 1] = 0;
            wifi_reply("failed", "auth");
            return;
        }
        if (now - gWifiConnectStart > 20000UL) {
            gWifiState = 3;
            gWifiRetryTick = now;
            strncpy(gWifiFailReason, "timeout", sizeof(gWifiFailReason) - 1);
            gWifiFailReason[sizeof(gWifiFailReason) - 1] = 0;
            wifi_reply("failed", "timeout");
            return;
        }
        return;
    }
    /* 失败/断开后每 10s 自动重连一次 */
    if (now - gWifiRetryTick >= 10000UL) {
        gWifiFailReason[0] = 0;
        WiFi.begin(gWifiSsid, gWifiPass);
        gWifiState = 1;
        gWifiConnectStart = now;
        wifi_reply("connecting", "");
    }
}

/* ---------------------------- time / reports --------------------------- */

uint32_t centen_now_sec(void) {
    if (!gTimeValid) return 0;
    return gNetTime + (uint32_t)((esp_timer_get_time() - gNetUs)/1000000LL);
}

bool centen_time_valid(void) { return gTimeValid; }
bool centen_wifi_connected(void) { return gWifiState == 2u; }
void centen_set_cloud_ready(bool ready) { gCloudReady = ready; }
const char *centen_device_name(void) { return gName; }
void centen_set_ble_alias(const char *alias) {
    gBleAlias[0] = 0;
    gBleAliasWire[0] = 0;
    if (!alias) return;
    strncpy(gBleAlias, alias, sizeof(gBleAlias) - 1);
    gBleAlias[sizeof(gBleAlias) - 1] = 0;

    /* 旧版小程序 textToAb 逐 UTF-16 字符取低 8 位，全角括号会变成
     * 0x08/0x09；这里生成同形别名，便于新旧小程序都能下发命令。 */
    size_t j = 0;
    const unsigned char *p = (const unsigned char *)gBleAlias;
    while (*p && j + 1u < sizeof(gBleAliasWire)) {
        uint32_t cp = *p++;
        if (cp < 0x80u) {
            /* ASCII */
        } else if ((cp & 0xE0u) == 0xC0u && (p[0] & 0xC0u) == 0x80u) {
            cp = ((cp & 0x1Fu) << 6) | (p[0] & 0x3Fu);
            p += 1;
        } else if ((cp & 0xF0u) == 0xE0u && (p[0] & 0xC0u) == 0x80u &&
                   (p[1] & 0xC0u) == 0x80u) {
            cp = ((cp & 0x0Fu) << 12) | ((p[0] & 0x3Fu) << 6) | (p[1] & 0x3Fu);
            p += 2;
        } else if ((cp & 0xF8u) == 0xF0u && (p[0] & 0xC0u) == 0x80u &&
                   (p[1] & 0xC0u) == 0x80u && (p[2] & 0xC0u) == 0x80u) {
            cp = ((cp & 0x07u) << 18) | ((p[0] & 0x3Fu) << 12) |
                 ((p[1] & 0x3Fu) << 6) | (p[2] & 0x3Fu);
            p += 3;
        } else {
            cp = '?';
        }
        char lb = (char)(cp & 0xFFu);
        if (lb) gBleAliasWire[j++] = lb;
    }
    gBleAliasWire[j] = 0;
}
uint32_t centen_freq_hz(void) { return gFreqHz; }
uint8_t centen_tx_power(void) { return gPower; }
bool centen_lora_enabled(void) { return gLoraSw != 0 && in_lora_window(); }
uint32_t centen_report_interval_ms(void) {
    int p = config_period(gConfig);
    return p > 0 ? (uint32_t)p * 60000UL : 0UL;
}

static void apply_nettime(uint32_t ts) {
    uint32_t nowMs = millis();
    gNetTime = ts;
    gNetUs = esp_timer_get_time();
    if (!gTimeValid && gConfigBootSent) schedule_network_sync_report();
    gTimeValid = true;
    if (gCacheTimeSync) gCacheTimeSync(ts, nowMs);
    /* Do not overwrite the ESP32 system clock: SNTP owns it in true UTC and
     * wifi_ntp_service reads it back via gettimeofday() to detect resync. */
}

/* ------------------------------- DTU out ------------------------------- */

static void queue_dtu(const char *text) {
    if (!CENTEN_DTU_ENABLE || !gDtu || !centen_cloud_window_open()) return;
    size_t len = strlen(text);
    if (!len || len >= CENTEN_DTU_MSG_MAX) return;
    /* Same semantics as STM32 enqueueDtuMsg(): full queue overwrites oldest. */
    if (gDtuQueueCount >= CENTEN_DTU_QUEUE) {
        ++relayStats.dropped;
        gDtuQueueHead = (uint8_t)((gDtuQueueHead + 1) % CENTEN_DTU_QUEUE);
        --gDtuQueueCount;
    }
    memcpy(gDtuQueue[gDtuQueueTail], text, len);
    gDtuQueue[gDtuQueueTail][len] = 0;
    gDtuQueueLen[gDtuQueueTail] = (uint8_t)len;
    gDtuQueueTail = (uint8_t)((gDtuQueueTail + 1) % CENTEN_DTU_QUEUE);
    ++gDtuQueueCount;
}

static void send_to_dtu(const char *lora, int rssi, int snr) {
    char esc[CENTEN_FRAME_SIZE * 2u];
    char params[512];
    char out[768];
    int elen = json_escape(lora, esc, sizeof(esc) - 1u);
    if (elen < 0) return;
    /* Every relay uplink lorastr must end with '|', whether sent over DTU
     * or published through Aliyun. Avoid duplicating an existing delimiter. */
    if (elen == 0 || esc[elen - 1] != '|') {
        esc[elen++] = '|';
        esc[elen] = '\0';
    }
    int plen = snprintf(params, sizeof(params),
                        "{\"lorainfo\":\"%s\",\"upDateDevice\":\"%s\","
                        "\"tm\":%lu,\"rssi\":%d,\"snr\":%d}",
                        esc, gName, (unsigned long)centen_now_sec(), rssi, snr);
    if (plen <= 0 || (size_t)plen >= sizeof(params)) return;
    snprintf(out, sizeof(out),
             "{\"version\":\"1.0\",\"method\":\"thing.event.property.post\","
             "\"params\":%s}",
             params);
    bool iot = gAliyunSink && gAliyunSink(params);
    if (iot) {
        centen_debug_printf("[ALIYUN Q TX] %s\r\n", out);
    } else {
        queue_dtu(out);
        centen_debug_printf("[DTU Q TX] %s\r\n", out);
    }
    /* 指令执行期间产生的输出属于命令回包：走不受 syncing 门控的独立队列。 */
    if (gCommandReplyDepth) queue_ble_reply(out);
    else queue_ble(out);
}

static void service_dtu_queue(void) {
    if (!CENTEN_DTU_ENABLE || !gDtu || !centen_cloud_window_open() || gDtuQueueCount == 0) return;
    if (millis() - gDtuLastSend < DTU_SEND_GAP_MS) return;
    if (gQueryPending && millis() - gQueryTick < 800UL) return;
    gDtu->write(gDtuQueue[gDtuQueueHead]);
    gDtu->write("\r\n");
    gDtu->flush();
    gDtuLastSend = millis();
    gDtuQueueHead = (uint8_t)((gDtuQueueHead + 1) % CENTEN_DTU_QUEUE);
    --gDtuQueueCount;
}

static void dtu_query(const char *cmd, uint8_t stage) {
    if (!CENTEN_DTU_ENABLE || !gDtu) return;
    gDtu->print(cmd);
    gDtu->print("\r\n");
    gQueryStage = stage;
    gQueryPending = 1;
    gQueryTick = millis();
    centen_debug_printf("[DTU QUERY] %s\r\n", cmd);
}

static void service_dtu_queries(void) {
    /* ESP32 中继无 DTU：不发 config,get,nettime/iccid/csq 查询，
     * 也不做 netFail 网络检查/重启判断，避免无意义的轮询和重启。
     * 原逻辑保留在 #if 0 中供以后需要 DTU 时恢复。 */
#if 0
    uint32_t now = millis();
    if (!CENTEN_DTU_ENABLE || !gDtu) return;
    if (gQueryPending && now - gQueryTick >= 5000UL) {
        /* Time-query failure is a service condition, never a reboot cause:
         * count it for diagnostics and keep running offline. */
        uint8_t netFail = (gQueryStage == 2 && !gTimeValid && !gBleQueryPause);
        gQueryPending = 0;
        gQueryTick = now;
        if (netFail && gNetTimeFailCount < 7u) ++gNetTimeFailCount;
    }
    if (gQueryPending) return;
    if (gQueryStage == 1 && now - gQueryTick >= DTU_QUERY_GAP_MS) {
        dtu_query("config,get,nettime", 2);
        return;
    }
    if (gQueryStage == 2 && now - gQueryTick >= 500UL) {
        if (gBleQueryPause && !gTimeValid) {
            gQueryStage = 0;
            return;
        }
        if (!gIccid[0]) { dtu_query("config,get,iccid", 3); return; }
        if (!gImsi[0]) { dtu_query("config,get,imsi", 3); return; }
        gQueryStage = 0;
        return;
    }
    if (gQueryStage == 3 && now - gQueryTick >= 500UL) {
        gQueryStage = 0;
        return;
    }
    if (gBleQueryPause && !gTimeValid) return;
    uint32_t interval = gTimeValid ? (uint32_t)config_period(gConfig) * 60000UL : DTU_FIRST_QUERY_MS;
    if (gQueryStage == 0 && now - gCsqTick >= interval && now - gDtuLastSend > 1000UL) {
        gCsqTick = now;
        dtu_query("config,get,csq", 1);
    }
#endif
}

/* ---------------------------- LoRa frames ------------------------------ */

static void clear_pending_slot(int i) {
    if (i < 0 || i >= CENTEN_PENDING_MAX) return;
    memset(&gPending[i], 0, sizeof(gPending[i]));
}

static bool pending_valid(PendingCmd *p) {
    if (!p || !p->used) return false;
    if (p->hasExpiry && (int32_t)(millis() - p->expire) >= 0) {
        centen_debug_printf("[PND] exp %s\r\n", p->cmd);
        memset(p, 0, sizeof(*p));
        return false;
    }
    return true;
}

static int find_pending_slot(const char *dev) {
    for (int i = 0; i < CENTEN_PENDING_MAX; ++i)
        if (pending_valid(&gPending[i]) && strcmp(gPending[i].dev, dev) == 0) return i;
    return -1;
}

static PendingCmd *find_pending(const char *dev) {
    int i = find_pending_slot(dev);
    return (i < 0) ? NULL : &gPending[i];
}

static void service_pending_cleanup(void) {
    uint32_t now = millis();
    if (now - gPendingCleanTick < 30000UL) return;
    batch_active(&gBatch, now);
    fwd_cleanup(&gSeen, now);
    gPendingCleanTick = now;
    for (int i = 0; i < CENTEN_PENDING_MAX; ++i) pending_valid(&gPending[i]);
}

static bool cache_pending(const char *dev, const char *cmd, const char *val, uint32_t timeMin) {
    if (!frame_field_valid(dev, true) || !frame_field_valid(cmd, true) ||
        !frame_field_valid(val, false)) return false;
    if (strlen(dev) >= sizeof(gPending[0].dev) ||
        strlen(cmd) >= sizeof(gPending[0].cmd) ||
        strlen(val) >= sizeof(gPending[0].val)) return false;
    char pendingFrame[104];
    uint8_t encoded[CENTEN_LORA_TX_MAX];
    int count = snprintf(pendingFrame,sizeof(pendingFrame),"9|%s|%s|%s",dev,cmd,val);
    if (count<=0 || (size_t)count>=sizeof(pendingFrame) ||
        lora_bin_encode_capped(pendingFrame,encoded,sizeof(encoded))<=0) return false;
    if (timeMin > 120u) timeMin = 120u;
    // Superseding a local command also invalidates an unsent BLE copy.
    for (RelayFwd &old : gRelayFwd)
        if (old.used && !strcmp(old.dev, dev)) old.used = false;
    int slot = find_pending_slot(dev);
    if (slot < 0) {
        slot = -1;
        for (int i = 0; i < CENTEN_PENDING_MAX; ++i)
            if (!gPending[i].used) { slot = i; break; }
        if (slot < 0) {
            slot = 0;
            for (int i = 1; i < CENTEN_PENDING_MAX; ++i)
                if (gPending[i].gen < gPending[slot].gen) slot = i;
        }
    }
    strncpy(gPending[slot].dev, dev, sizeof(gPending[slot].dev) - 1);
    gPending[slot].dev[sizeof(gPending[slot].dev) - 1] = 0;
    strncpy(gPending[slot].cmd, cmd, sizeof(gPending[slot].cmd) - 1);
    gPending[slot].cmd[sizeof(gPending[slot].cmd) - 1] = 0;
    strncpy(gPending[slot].val, val, sizeof(gPending[slot].val) - 1);
    gPending[slot].val[sizeof(gPending[slot].val) - 1] = 0;
    gPending[slot].hasExpiry = (timeMin != 0);
    gPending[slot].expire = timeMin ? millis() + timeMin * 60000UL : 0;
    gPending[slot].stamp = millis();
    gPending[slot].gen = gPendingGen++;
    gPending[slot].used = true;
    return true;
}

static void schedule_relay_cmd_forward(const char *dev, const char *cmd,
                                       const char *val, uint32_t timeMin) {
    if (timeMin > 120u) timeMin = 120u;
    int slot = -1;
    for (uint8_t i = 0; i < CENTEN_FWD_QUEUE; ++i) {
        if (gRelayFwd[i].used && strcmp(gRelayFwd[i].dev, dev) == 0) {
            slot = (int)i;
            break;
        }
        if (!gRelayFwd[i].used && slot < 0) slot = (int)i;
    }
    if (slot < 0) {
        slot = 0;
        for (uint8_t i = 1; i < CENTEN_FWD_QUEUE; ++i)
            if ((int32_t)(gRelayFwd[i].seq - gRelayFwd[slot].seq) < 0) slot = (int)i;
        centen_debug_printf("[FWD] full, replace %s\r\n", gRelayFwd[slot].dev);
    }
    RelayFwd *f = &gRelayFwd[slot];
    memset(f, 0, sizeof(*f));
    strncpy(f->dev, dev, sizeof(f->dev) - 1);
    strncpy(f->cmd, cmd, sizeof(f->cmd) - 1);
    strncpy(f->val, val, sizeof(f->val) - 1);
    f->timed = timeMin != 0;
    f->expire = timeMin ? millis() + timeMin * 60000UL : 0;
    f->seq = gRelayFwdSeq++;
    f->used = true;
}

static void fwd_error(const char *msg) {
    centen_debug_printf("[FWD] %s\r\n", msg);
    if (gBleLinked) {
        char buf[142];
        snprintf(buf, sizeof(buf), "{\"cmd\":\"tip\",\"info\":\"%s\"}", msg);
        queue_ble_reply(buf);
    }
}

static void accept_single(const char *dev, const char *cmd, const char *val,
                          uint32_t minutes, bool ble, bool forward) {
    if (ble) {
        if (!ident_valid(dev) || !ident_valid(cmd)) {
            fwd_error("设备名或指令名无效");
            return;
        }
        char frame[FWD_TEXT_MAX + 1u];
        if (forward && !fwd_single(frame,sizeof(frame),dev,cmd,val,minutes)) {
            fwd_error("指令超过 LoRa 单帧上限，未缓存");
            return;
        }
    }
    if (!cache_pending(dev,cmd,val,minutes)) {
        if (ble) fwd_error("指令参数无效，未缓存");
        return;
    }
    if (ble && forward) schedule_relay_cmd_forward(dev,cmd,val,minutes);
}

static void accept_batch(const char *spec, uint32_t minutes, bool ble, bool forward) {
    const uint32_t now = millis();
    if (!batch_set(&gBatch,spec,minutes,now)) {
        centen_debug_printf("[BATCH] rejected\r\n");
        if (ble) fwd_error("批量指令无效，未执行");
        return;
    }
    // This is a single replaceable slot, including a pending stop.
    gBatchFwd.attempts = 0;
    if (ble && forward) {
        if (!gBatchIdReady) {
            gBatchId = (uint8_t)(esp_random() % 62u);
            gBatchIdReady = true;
        }
        gBatchId = (uint8_t)((gBatchId+1u)%62u);
        strcpy(gBatchFwd.spec,spec);
        gBatchFwd.start = gBatchFwd.due = now;
        gBatchFwd.duration = gBatch.duration;
        gBatchFwd.id = gBatchId;
        gBatchFwd.attempts = 2;
    }
    centen_debug_printf("[BATCH] %s %lu min fwd=%u\r\n", spec,
                        (unsigned long)minutes,(unsigned)(ble && forward));
}

static void schedule_reply(const char *dev, bool hasCommand, uint16_t batchGeneration) {
    int slot = -1;
    for (int i = 0; i < CENTEN_REPLY_JOBS; ++i) {
        if (gJobs[i].used && strcmp(gJobs[i].dev, dev) == 0) { slot = i; break; }
        if (!gJobs[i].used && slot < 0) slot = i;
    }
    if (slot < 0) return;
    strncpy(gJobs[slot].dev, dev, sizeof(gJobs[slot].dev) - 1);
    gJobs[slot].dev[sizeof(gJobs[slot].dev) - 1] = 0;
    gJobs[slot].batchGeneration = batchGeneration;
    gJobs[slot].due = millis() + (hasCommand ? CENTEN_CMD_DELAY_MS : CENTEN_SYNCTIME_DELAY_MS);
    gJobs[slot].used = true;
}

static bool send_lora_now(const char *text, int pendingSlot = -1) {
#if CENTEN_RX_ONLY_TEST
    (void)text;
    (void)pendingSlot;
    return false;
#endif
    uint8_t frame[CENTEN_LORA_TX_MAX + 4u];
    int wireLen = lora_bin_encode_capped(text, frame, CENTEN_LORA_TX_MAX);
    if (wireLen <= 0) { centen_debug_printf("[TX] invalid or oversized\r\n"); return false; }
    if (gRadioTxActive || !centen_lora_enabled()) return false;
    gRadioTxPendingSlot = pendingSlot;
    gRadioTxGeneration = (pendingSlot >= 0) ? gPending[pendingSlot].gen : 0;
    centen_debug_printf("[TX] %s\r\n", text);
    if (!centenRadioSend(frame,(uint16_t)wireLen)) { gRadioTxPendingSlot = -1; return false; }
    gRadioTxActive = 1;
    gRadioTxTick = millis();
    return true;
}

static void service_replies(void) {
    if (gRadioTxActive || gOneByOneActive || !centen_lora_enabled()) return;
    uint32_t now = millis();
    int selected = -1;
    for (int i = 0; i < CENTEN_REPLY_JOBS; ++i) {
        ReplyJob *j = &gJobs[i];
        if (!j->used || (int32_t)(now - j->due) < 0) continue;
        if (selected < 0 || (int32_t)(j->due - gJobs[selected].due) < 0) selected = i;
    }
    if (selected < 0) return;
    ReplyJob *j = &gJobs[selected];
    if ((int32_t)(now - j->due) > 1000) {
        j->used = false;
        return;
    }
    char out[104];
    int batchLen;
    int slot = find_pending_slot(j->dev);
    if (slot >= 0) {
        snprintf(out, sizeof(out), "%d|%s|%s|%s", CENTEN_MSG_COM,
                 gPending[slot].dev, gPending[slot].cmd, gPending[slot].val);
        send_lora_now(out, slot);
    } else if ((batchLen = batch_reply(&gBatch, j->batchGeneration, now, j->dev,
                                        CENTEN_LORA_TX_MAX, out, sizeof(out))) > 0) {
        send_lora_now(out);
    } else if (gTimeValid) {
        uint32_t ts = centen_now_sec();
        snprintf(out, sizeof(out), "%d|%lu|%s|", CENTEN_MSG_SYN_TIME,
                 (unsigned long)ts, gName);
        send_lora_now(out);
    } else {
        /* Relay clock never synchronised: refuse to hand down a bogus "4". */
        static uint32_t lastWarn = 0;
        if (now - lastWarn > 5000UL) {
            lastWarn = now;
            centen_debug_printf("[SYN] relay time invalid, skip 4|ts|%s\r\n", j->dev);
        }
    }
    j->used = false;
}

// All scans open the receive interval at TXDONE, never at enqueue time.
static void service_callname(void) {
    if (gRadioTxActive || gOneByOneActive) return;
    if (gCallnameSendPending) {
        if (!centen_lora_enabled() || millis()-gCallnameQueuedAt >= 30000UL) {
            gCallnameSendPending = 0;
            queue_ble_reply("[SCAN] expired");
            return;
        }
        if (gProtectRx) return;
        uint8_t kind=gCallnameSendPending;
        gCallnameSendPending=0;
        if (!send_lora_now(kind==2 ? gCallnameSendText : "find")) {
            queue_ble_reply("[SCAN] tx failed");
            return;
        }
        if (kind==1) gFindTx=true;
        else {
            char name[16];
            size_t n=strcspn(gCallnameSendText,"|");
            if (n<sizeof(name)) { memcpy(name,gCallnameSendText,n); name[n]=0; expect_relay(name); }
        }
        return;
    }
    if (!gCallnamePending || (int32_t)(millis()-gCallnameDue)<0) return;
    gCallnamePending=0;
    char out[40];
    snprintf(out,sizeof(out),"name|%s",gName);
    gNameTx=send_lora_now(out);
    if (!gNameTx) gCallnameLeft=0;
}

/* A type 7 can consume the first RX packet of a locator. Protect all
 * observed type 1/2 windows, including ones where we have no local reply. */
static void service_relay_fwd(void) {
    uint32_t now = millis();
    if (gProtectRx && now - gUplinkMs >= 4000u) gProtectRx = false;
    BatchForward &b = gBatchFwd;
    if (b.attempts && ((b.duration && now-b.start >= b.duration) ||
        (b.attempts==1 && now-b.first >= FWD_REPEAT_LIMIT) ||
        (!b.duration && now-b.start >= 30000u))) {
        if (b.attempts==2) fwd_error("广播等待超时，未分发");
        b.attempts = 0;
    }
    if (gRadioTxActive || gOneByOneActive || !centen_lora_enabled() || gProtectRx) return;
    if (b.attempts && (int32_t)(now-b.due)>=0) {
        // Reserve a whole second. Never round an expiring task into a stop.
        uint32_t left = b.duration ? (b.duration-(now-b.start))/1000u : 0;
        char frame[FWD_TEXT_MAX+1u];
        if ((!b.duration || left) && fwd_batch(frame,sizeof(frame),b.id,left,b.spec)) {
            centen_debug_printf("[FWD] %s (%s)\r\n",frame,b.spec);
            send_lora_now(frame);
            if (--b.attempts) {
                b.first = now;
                b.due = now + 5000u + esp_random()%5001u;
            }
            return;
        }
        b.attempts = 0;
    }
    int selected = -1;
    for (uint8_t i = 0; i < CENTEN_FWD_QUEUE; ++i) {
        RelayFwd *f = &gRelayFwd[i];
        if (!f->used) continue;
        if (f->timed && (int32_t)(now - f->expire) >= 0) {
            f->used = false;
            centen_debug_printf("[FWD] exp %s\r\n", f->dev);
            continue;
        }
        if (selected < 0 || (int32_t)(f->seq - gRelayFwd[selected].seq) < 0)
            selected = (int)i;
    }
    if (selected < 0) return;
    RelayFwd *f = &gRelayFwd[selected];
    uint32_t remainMin = 0;
    if (f->timed) {
        int32_t left = (int32_t)(f->expire - now);
        if (left <= 0) { f->used = false; return; }
        remainMin = (uint32_t)((left + 59999L) / 60000L);
        if (remainMin > 120u) remainMin = 120u;
        if (remainMin == 0u) remainMin = 1u;
    }
    char out[80];
    f->used = false;
    if (!fwd_single(out,sizeof(out),f->dev,f->cmd,f->val,(unsigned)remainMin)) {
        fwd_error("指令超过 LoRa 单帧上限，未转发");
        return;
    }
    centen_debug_printf("[FWD] %s\r\n", out);
    send_lora_now(out);
}

/* 数字 0..35 映射到单字符 0-9A-Z，作为 sid/rec 编码 */
static char relay_code(uint8_t v) { return v < 10u ? (char)('0' + v) : (char)('A' + (v - 10u)); }
static int  relay_decode(char c)  { return (c >= '0' && c <= '9') ? (c - '0') :
                                          (c >= 'A' && c <= 'Z') ? (c - 'A' + 10) : -1; }

/* 被点名后逐条转发缓存：每条记录组装 "<帧本体> dev=<本机> t=<接收时刻>"，
 * 按 RELAY_CHUNK_MAX 切片，逐片发 "3|sid|rec|idx/cnt|payload"，片间隔 250ms。
 * 发送期间 gOneByOneActive=1 让 radio 的 OnTxDone 不自动恢复接收，
 * 最新记录先出，逐条消费，结束后恢复接收。 */
static void service_onebyone(void) {
    if (!gOneByOneActive || gRadioTxActive) return;
    if (!centen_lora_enabled()) { stop_replay(); return; }
    if ((int32_t)(millis()-gOneByOneDue)<0) return;
    if (!gRelaySendIdx) {
        char body[RELAY_TEXT_MAX];
        uint32_t epoch=0;
        int16_t rssi,snr;
        for (;;) {
            if (!gCachePop || !gCachePop(body,sizeof(body),&epoch,&rssi,&snr)) {
                stop_replay();
                centenRadioWake();
                return;
            }
            if (gPullImportant && !(body[1]=='|' && strchr("125",body[0]))) {
                centen_replay_confirm();
                continue;
            }
            int len=snprintf(gRelaySendBuf,sizeof(gRelaySendBuf),"%s dev=%s t=%lu",
                             body,gName,(unsigned long)epoch);
            if (len<=0 || (size_t)len>=sizeof(gRelaySendBuf)) {
                centen_debug_printf("[ONE] oversized record retained\r\n");
                continue;
            }
            if (rssi!=CENTEN_CACHE_NO_SIGNAL) {
                char sig[32];
                int n=snprintf(sig,sizeof(sig)," rrssi=%d rsnr=%d",(int)rssi,
                               snr==CENTEN_CACHE_NO_SIGNAL ? 0 : (int)snr);
                if (n>0 && (size_t)n<sizeof(sig) && (size_t)(len+n)<sizeof(gRelaySendBuf)) {
                    memcpy(gRelaySendBuf+len,sig,n+1); len+=n;
                }
            }
            gRelaySendLen=(uint8_t)len;
            gRelaySendCnt=(len+RELAY_CHUNK_MAX-1)/RELAY_CHUNK_MAX;
            gRelaySendIdx=1;
            break;
        }
    }
    const size_t off=(gRelaySendIdx-1u)*RELAY_CHUNK_MAX;
    size_t n=gRelaySendLen-off;
    if (n>RELAY_CHUNK_MAX) n=RELAY_CHUNK_MAX;
    char out[40];
    int header=snprintf(out,sizeof(out),"3|%c|%c|%u/%u|",relay_code(gRelaySid),
                        relay_code(gRelaySendRec),gRelaySendIdx,gRelaySendCnt);
    if (header!=10 || !n || header+n>=sizeof(out)) { stop_replay(); centenRadioWake(); return; }
    memcpy(out+header,gRelaySendBuf+off,n);
    out[header+n]=0;
    if (!send_lora_now(out)) { stop_replay(); centenRadioWake(); return; }
    gFragmentTx=true;
    gOneByOneDue=millis()+RELAY_SEND_GAP_MS;
}

/* 回放帧可选携带 rrssi/rsnr（发端收到原始帧时的首跳信号强度）。 */
static bool relay_field_int(const char *text, const char *key, int *out) {
    const char *p = strstr(text, key);
    if (!p) return false;
    p += strlen(key);
    if (*p != '-' && (*p < '0' || *p > '9')) return false;
    char *end = NULL;
    long v = strtol(p, &end, 10);
    if (end == p) return false;
    if (*end && *end != ' ' && *end != '\r' && *end != '\n') return false;
    *out = (int)v;
    return true;
}

static void relay_strip_field(char *text, const char *key) {
    char *p = strstr(text, key);
    if (!p) return;
    char *end = p + strlen(key);
    while (*end && *end != ' ') ++end;
    memmove(p, end, strlen(end) + 1u);
}

static void service_relay_reasm(void);
static void relay_reasm_feed(const char *frame, int16_t rssi, int8_t snr) {
    if (strlen(frame)<11u || frame[0]!='3' || frame[1]!='|' ||
        relay_decode(frame[2])<0 || frame[3]!='|' || relay_decode(frame[4])<0 ||
        frame[5]!='|' || frame[6]<'1' || frame[6]>frame[8] || frame[7]!='/' ||
        frame[8]>'8' || frame[9]!='|') return;
    uint8_t sid=frame[2], rec=frame[4], idx=frame[6]-'0', cnt=frame[8]-'0';
    const char *payload=frame+10;
    size_t plen=strlen(payload);
    if (!plen || plen>RELAY_CHUNK_MAX) return;
    service_relay_reasm();
    if (gExpectedRelay[0]) gExpectedTick=millis();

    /* 找 (sid,rec) 槽，没有则占用一个空闲槽 */
    RelayReasm *slot = NULL;
    for (uint8_t i = 0; i < RELAY_SLOTS; ++i) {
        RelayReasm *r = &gRelayReasm[i];
        if (r->active && r->sid == sid && r->rec == rec) { slot = r; break; }
    }
    if (!slot) {
        for (uint8_t i = 0; i < RELAY_SLOTS; ++i) {
            if (!gRelayReasm[i].active) { slot = &gRelayReasm[i]; break; }
        }
        if (!slot) {
            /* 表满：淘汰 stamp 最旧的半截记录给新记录腾位，避免中间漏片的
             * 记录占满槽后把后续完整记录全挤掉（卡在转发节奏）。 */
            uint8_t oldest = 0;
            for (uint8_t i = 1; i < RELAY_SLOTS; ++i)
                if ((int32_t)(gRelayReasm[i].stamp - gRelayReasm[oldest].stamp) < 0) oldest = i;
            centen_debug_printf("[RELAY DROP] slot-full evict rec=%c\r\n",
                                (char)gRelayReasm[oldest].rec);
            slot = &gRelayReasm[oldest];
        }
        memset(slot, 0, sizeof(*slot));
        slot->active = 1;
        slot->sid = sid;
        slot->rec = rec;
        slot->cnt = (uint8_t)cnt;
    }
    size_t off = (size_t)(idx - 1) * RELAY_CHUNK_MAX;
    uint8_t prev=slot->lens[idx-1];
    if (slot->cnt!=cnt || (prev && (prev!=plen || memcmp(slot->text+off,payload,plen)))) {
        memset(slot,0,sizeof(*slot));
        return;
    }
    if (prev) return; /* identical duplicate never extends the deadline */
    memcpy(slot->text + off, payload, plen);
    slot->lens[idx - 1] = (uint8_t)plen;
    slot->stamp = millis();

    /* 检查是否集齐所有 cnt 片 */
    size_t total = 0;
    for (uint8_t i = 0; i < slot->cnt; ++i) {
        if (slot->lens[i] == 0) return;
        total += slot->lens[i];
    }
    if (total >= RELAY_TEXT_MAX) { memset(slot,0,sizeof(*slot)); return; }
    /* 按各片实际长度压紧拼接（兼容 22/28 不同分片长度） */
    size_t w = 0;
    for (uint8_t i = 0; i < slot->cnt; ++i) {
        size_t src = (size_t)i * RELAY_CHUNK_MAX;
        if (w != src) memmove(slot->text + w, slot->text + src, slot->lens[i]);
        w += slot->lens[i];
    }
    slot->text[total] = 0;
    if (gExpectedRelay[0]) {
        const char *dev=strstr(slot->text," dev=");
        const size_t n=strlen(gExpectedRelay);
        if (!dev || strncmp(dev+5,gExpectedRelay,n) || (dev[5+n] && dev[5+n]!=' ')) {
            memset(slot,0,sizeof(*slot));
            return;
        }
    }
    int out_rssi = (int)rssi;
    int out_snr = (int)snr;
    relay_field_int(slot->text, " rrssi=", &out_rssi);
    relay_field_int(slot->text, " rsnr=", &out_snr);
    relay_strip_field(slot->text, " rrssi=");
    relay_strip_field(slot->text, " rsnr=");
    centen_debug_printf("[RELAY] %s rssi=%d snr=%d\r\n", slot->text, out_rssi, out_snr);
    memset(slot, 0, sizeof(*slot));
}

/* 重组超时扫描：定期清理未完成且超时的记录。 */
static void service_relay_reasm(void) {
    uint32_t now = millis();
    if (gExpectedRelay[0] && now-gExpectedTick>=RELAY_TIMEOUT_MS) expect_relay("");
    for (uint8_t i = 0; i < RELAY_SLOTS; ++i) {
        RelayReasm *r = &gRelayReasm[i];
        if (r->active && (int32_t)(now - r->stamp) >= (int32_t)RELAY_TIMEOUT_MS) {
            /* 中间漏片、超时未集齐：丢弃整条，继续后续记录，不卡节奏。 */
            centen_debug_printf("[RELAY DROP] rec=%c timeout\r\n", (char)r->rec);
            memset(r, 0, sizeof(*r));
        }
    }
}

/* getallinfo 收集窗口到点自动关闭：
 * 无论发现 1 个还是多个，都把列表(含信号强度)经蓝牙发给小程序显示，
 * 由用户选择目标后再下发 onebyone 指令点名。 */
static void service_getallinfo(void) {
    if (!gGetAllInfoActive) return;
    if ((int32_t)(millis() - gGetAllInfoUntil) >= 0) {
        gGetAllInfoActive = 0;
        centen_debug_printf("[ALLINFO] window closed, found=%u\r\n", (unsigned)gFoundCount);
        // Emit complete JSON pages; the existing BLE consumer merges the incremental name events.
        const char *prefix="{\"cmd\":\"rlist\",\"info\":[";
        char line[152], row[44];
        size_t pos=strlen(prefix);
        strcpy(line,prefix);
        for (uint8_t i=0;i<gFoundCount;++i) {
            int n=snprintf(row,sizeof(row),"[\"%s\",%d,%d]",gFoundNames[i],(int)gFoundRssi[i],(int)gFoundSnr[i]);
            if (n<0 || (size_t)n>=sizeof(row)) continue;
            if (pos+1u+n+3u>sizeof(line)) {
                strcpy(line+pos,"]}");
                centen_debug_printf("%s\r\n",line);
                strcpy(line,prefix); pos=strlen(prefix);
            }
            if (pos>strlen(prefix)) line[pos++]=',';
            memcpy(line+pos,row,n); pos+=n;
        }
        strcpy(line+pos,"]}");
        centen_debug_printf("%s\r\n",line);

    }
}

static void split_pipe(const char *s, char seg[][96], int *count, int max) {
    int n = 0;
    const char *p = s;
    /* do/while, not while: a trailing '|' yields a final empty field, so
     * rebuilding the frame keeps it ("2|dev|0|99|1|" must not become
     * "2|dev|0|99|1" when reported to the DTU). */
    do {
        const char *q = strchr(p, '|');
        size_t len = q ? (size_t)(q - p) : strlen(p);
        if (len >= 96) len = 95;
        memcpy(seg[n], p, len);
        seg[n][len] = 0;
        ++n;
        if (!q) break;
        p = q + 1;
    } while (n < max);
    *count = n;
}

static void restore_rel_coord(char seg[][96], int count) {
    if (!gCenterValid || count < 3 || strchr(seg[2], '.')) return;
    const char *comma = strchr(seg[2], ',');
    if (!comma) return;
    char *end = NULL;
    long dlat = strtol(seg[2], &end, 10);
    if (end == seg[2] || end != comma || dlat < -18000000L || dlat > 18000000L) return;
    const char *lngStart = comma + 1;
    long dlng = strtol(lngStart, &end, 10);
    if (end == lngStart || *end || dlng < -36000000L || dlng > 36000000L) return;
    int32_t lat = gCenterLatI + (int32_t)dlat;
    int32_t lng = gCenterLngI + (int32_t)dlng;
    if (lat < -9000000 || lat > 9000000 || lng < -18000000 || lng > 18000000) return;
    char latBuf[16], lngBuf[16];
    coord1e5_str(lat, latBuf, sizeof(latBuf));
    coord1e5_str(lng, lngBuf, sizeof(lngBuf));
    snprintf(seg[2], 96, "%s,%s", latBuf, lngBuf);
}

static void replace_time_segment(char seg[][96], int count) {
    if (count < 3 || !seg[2][0]) return;
    const char *p = seg[2];
    size_t len = strlen(p);
    for (size_t i = 0; i < len; ++i)
        if (p[i] < '0' || p[i] > '9') return;
    uint32_t field = (uint32_t)strtoul(p, NULL, 10);
    if (len >= 10) {
        snprintf(seg[2], 96, "%lu", (unsigned long)field);
        return;
    }
    /* Turning "seconds of today" into an absolute timestamp needs a valid
     * relay clock; without one the raw field is forwarded as-is. */
    uint32_t nowSec = centen_now_sec();
    if (!nowSec) return;
    uint32_t days = nowSec / 86400UL;
    uint32_t year = 1970, month = 1, day = 1;
    while (true) {
        uint32_t leap = (year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)) ? 1u : 0u;
        uint32_t diy = 365u + leap;
        if (days < diy) break;
        days -= diy;
        ++year;
    }
    static const uint8_t dim[] = {31,28,31,30,31,30,31,31,30,31,30,31};
    for (month = 1; month <= 12; ++month) {
        uint8_t md = dim[month - 1];
        if (month == 2 && year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)) md = 29;
        if (days < (uint32_t)md) break;
        days -= md;
    }
    day = days + 1;
    uint32_t ts = 0;
    if (!centen_datetime_utc((int)year, (int)month, (int)day,
                             (int)(field / 3600u), (int)((field % 3600u) / 60u),
                             (int)(field % 60u), &ts)) return;
    snprintf(seg[2], 96, "%lu", (unsigned long)ts);
}

static void rebuild_frame(char seg[][96], int count, char *out, size_t size) {
    size_t n = 0;
    for (int i = 0; i < count; ++i) {
        int w = snprintf(out + n, size - n, "%s%s", i ? "|" : "", seg[i]);
        if (w < 0 || (size_t)w >= size - n) break;
        n += (size_t)w;
    }
}

/* Type 7 relay-to-relay command: cache only; never re-forward, report to DTU
 * or enter the normal uplink path. */
static void handle_relay_cmd_frame(const char *frame, int16_t rssi, int8_t snr) {
    char seg[12][96];
    int count = 0;
    uint32_t timeMin = 0;
    if (strlen(frame) > FWD_TEXT_MAX) return;
    int result = fwd_receive_batch(&gBatch,&gSeen,frame,millis());
    if (result) {
        if (result == 1) gBatchFwd.attempts = 0;
        centen_debug_printf("[FWD RX] batch=%d %s\r\n",result,frame);
        return;
    }
    split_pipe(frame, seg, &count, 12);
    if (count != 5 || strcmp(seg[0], "7") != 0 ||
        !frame_field_valid(seg[1], true) ||
        !frame_field_valid(seg[2], true) ||
        !frame_field_valid(seg[3], false) ||
        strlen(seg[1]) >= sizeof(gPending[0].dev) ||
        strlen(seg[2]) >= sizeof(gPending[0].cmd) ||
        strlen(seg[3]) >= sizeof(gPending[0].val) ||
        !fwd_minutes(seg[4], &timeMin)) {
        centen_debug_printf("[RELAY CMD] bad %s\r\n", frame);
        return;
    }
    if (!strcmp(seg[2], "batch") || !cache_pending(seg[1], seg[2], seg[3], timeMin)) {
        centen_debug_printf("[RELAY CMD] reject %s\r\n", frame);
        return;
    }
    centen_debug_printf("[RELAY CMD] %s rssi=%d snr=%d\r\n", frame, (int)rssi, (int)snr);
}

// BLE management uses an explicit envelope. An older gateway will ignore
// "rc" instead of applying a remote reset/power change to itself.
static char manageTx[34];
static uint32_t manageDue;
static bool manageSending, manageLocal;

/* raw 明文广播发射队列：把小程序写好的明文单帧发到 LoRa，本机不执行。
 * 忙互斥与 TXDONE/超时清理复用本队列。 */
static char dtuCmdTx[34];
static uint32_t dtuCmdDue;
static bool dtuCmdSending;
static void execute_command(CentenCommand *, bool, bool);
static void report_relay_item(unsigned item, bool cache);
static void process_command_frame(char *buf, bool from_ble);
static bool valid_management(char *line, RelayMgmt *m) {
    if (!rm_parse(line, m, max_tx_power())) return false;
    if (!strcmp(m->op, "cfg")) return config_valid(m->value) && config_windows_valid(m->value);
    if (!strcmp(m->op, "cent")) {
        double lat, lon;
        return center_parse(m->value, &lat, &lon);
    }
    return true;
}

static void manage_received(char *frame) {
    RelayMgmt m;
    if (!valid_management(frame, &m) || (!m.all && strcmp(m.target, gName))) return;
    centen_debug_printf("[RM RX] %s %s %s\r\n", m.target, m.op, m.value);
    if (!strcmp(m.op,"read8")) {
        if (gOneByOneActive || gGetAllInfoActive || replay_busy() || !centen_peek_status(gRelaySendBuf, sizeof(gRelaySendBuf))) return;
        gCallnamePending=gCallnameLeft=0;
        gOneByOneActive = 1;
        gOneByOneDue = millis();
        gRelaySid = (gRelaySid + 1u) % 36u;
        gRelaySendRec = 0;
        gRelaySendIdx = 1;
        gRelaySendLen = strlen(gRelaySendBuf);
        gRelaySendCnt = (gRelaySendLen + RELAY_CHUNK_MAX - 1u) / RELAY_CHUNK_MAX;
        gStatusOnly = true;
        return;
    }
    if (strcmp(m.op,"info")) {
        CentenCommand req = {};
        strcpy(req.deviceId, gName);
        strcpy(req.cmd, m.op);
        if (!strcmp(m.op,"ren")) snprintf(req.value, sizeof(req.value), "%s=%s", gName, m.value);
        else strcpy(req.value, m.value);
        execute_command(&req, false, false);
    }
    if (m.item) report_relay_item(m.item, true);
}

static void manage_from_ble(const char *json, const CentenCommand *cmd) {
    char target[16], op[10], check[34];
    RelayMgmt m;
    if ((strcmp(cmd->deviceId, gName) && !ble_alias_match(cmd->deviceId)) ||

        json_get_string(json, "relay", target, sizeof(target)) != 1 ||
        json_get_string(json, "op", op, sizeof(op)) != 1 ||
        !strcmp(target,gName) || strchr(target,'|') || strchr(op,'|')) {
        queue_ble_reply("[RM] invalid"); return;
    }
    int n = snprintf(check, sizeof(check), "R|%s|%s|%s", target, op, cmd->value);
    if (n <= 0 || n > (int)CENTEN_LORA_TX_MAX-4 || n >= (int)sizeof(check) || !valid_management(check, &m)) {
        queue_ble_reply("[RM] invalid"); return;
    }
    if (!centen_lora_enabled()) { queue_ble_reply("[RM] off"); return; }
    if (manageTx[0] || dtuCmdTx[0] || gOneByOneActive || gCallnameSendPending || gGetAllInfoActive || gFindTx || replay_busy()) {
        queue_ble_reply("[RM] busy"); return;
    }
    snprintf(manageTx, sizeof(manageTx), "R|%s|%s|%s", target, op, cmd->value);
    manageDue = millis();
    queue_ble_reply("[RM] queued");
}
static void service_management(void) {
    if (!manageTx[0] || manageSending) return;
    if (manageLocal) {
        // The origin applies a broadcast only after TXDONE, notably before reboot.
        char copy[sizeof(manageTx)];
        strcpy(copy,manageTx);
        manageTx[0] = 0;
        manageLocal = false;
        manage_received(copy);
        return;
    }
    uint32_t now = millis();
    if (!centen_lora_enabled() || now - manageDue >= 30000u) {
        manageTx[0] = 0;
        queue_ble_reply("[RM] expired");
        return;
    }
    if (gRadioTxActive || gOneByOneActive || (gProtectRx && now - gUplinkMs < 4000u)) return;
    manageSending = send_lora_now(manageTx);
    if (!manageSending) { manageTx[0]=0; queue_ble_reply("[RM] tx failed"); return; }
    if (strstr(manageTx,"|read8|")) {
        char nm[16];
        size_t n=strcspn(manageTx+2,"|");
        if (n<sizeof(nm)) { memcpy(nm,manageTx+2,n); nm[n]=0; expect_relay(nm); }
    }
}

/* raw: 把小程序写好的明文原样单帧广播到 LoRa，本机不执行、接收端解析以后再定。
 * 复用 dtuCmdTx 的忙互斥与 TXDONE/超时清理。 */
static void schedule_raw_broadcast(const char *text) {
    if (!centen_lora_enabled()) {
        centen_debug_printf("[RAW] off\r\n");
        queue_ble_reply("[RAW] off");
        return;
    }
    size_t len = text ? strlen(text) : 0;
    if (!len || len > CENTEN_LORA_TX_MAX-4u || len >= sizeof(dtuCmdTx)) {
        centen_debug_printf("[RAW] bad len %u\r\n", (unsigned)len);
        queue_ble_reply("[RAW] invalid");
        return;
    }
    if (manageTx[0] || dtuCmdTx[0] || gOneByOneActive || gCallnameSendPending || gGetAllInfoActive || gFindTx || replay_busy()) {
        queue_ble_reply("[RAW] busy");
        return;
    }
    strcpy(dtuCmdTx, text);
    dtuCmdDue = millis();
    if (!strcmp(text,"find")) {
        gFoundCount=0;
    }
    centen_debug_printf("[RAW] queued %s\r\n", dtuCmdTx);
    queue_ble_reply("[RAW] queued");
}

static void service_raw_broadcast(void) {
    if (!dtuCmdTx[0] || dtuCmdSending) return;
    uint32_t now = millis();
    if (!centen_lora_enabled() || now - dtuCmdDue >= 30000u) {
        dtuCmdTx[0] = 0;
        centen_debug_printf("[RAW] expired\r\n");
        return;
    }
    if (gRadioTxActive || gOneByOneActive || (gProtectRx && now - gUplinkMs < 4000u)) return;
    dtuCmdSending = send_lora_now(dtuCmdTx);
    if (!dtuCmdSending) { dtuCmdTx[0]=0; queue_ble_reply("[RAW] tx failed"); return; }
    if (!strcmp(dtuCmdTx,"find")) gFindTx=true;
    else if (strstr(dtuCmdTx,"|pull")) {
        char nm[16];
        size_t n=strcspn(dtuCmdTx,"|");
        if (n<sizeof(nm)) { memcpy(nm,dtuCmdTx,n); nm[n]=0; expect_relay(nm); }
    }
}

/* 空口明文帧统一分派入口：以后扩展协议只在此处按帧格式追加分支。
 * 非 "<1..9>|..." / "R|" / "3|" 的明文帧都进这里，本机不执行、不缓存、不转发。
 * 当前识别：
 *   "find"        -> 3~6s 后回 "name|<本机名>"，再隔 1~3s 重发一次
 *   "name|<dev>"  -> gGetAllInfoActive 窗口内去重收集，窗口关闭回传 rlist
 * 其余明文仅 [RAW RX] 留痕。 */
static void handle_raw_rx_frame(const char *frame, int16_t rssi, int8_t snr) {
    centen_debug_printf("[RAW RX] %s rssi=%d snr=%d\r\n", frame, (int)rssi, (int)snr);
    if (!strcmp(frame, "find")) {
        if (gOneByOneActive || gNameTx || gCallnamePending) return;
        gCallnamePending = 1;
        gCallnameLeft = 2;
        gCallnameDue = millis() + 3000UL + (esp_random() % 3001UL);
        centen_debug_printf("[RXDBG] find -> reply x2 in %lus\r\n",
                            (unsigned long)((gCallnameDue - millis()) / 1000UL));
        return;
    }
    if (gGetAllInfoActive && !strncmp(frame, "name|", 5)) {
        const char *nm = frame + 5;
        if (!device_name_valid(nm) || (int32_t)(millis()-gGetAllInfoUntil)>=0) return;
        int16_t slot = -1;
        for (uint8_t i = 0; i < gFoundCount; ++i) {
            if (strcmp(gFoundNames[i], nm) == 0) { slot = (int16_t)i; break; }
        }
        if (slot < 0 && gFoundCount < FOUND_NAME_MAX) {
            slot = (int16_t)gFoundCount;
            strncpy(gFoundNames[gFoundCount], nm, sizeof(gFoundNames[0]) - 1);
            gFoundNames[gFoundCount][sizeof(gFoundNames[0]) - 1] = 0;
            gFoundRssi[slot] = (int16_t)rssi;
            gFoundSnr[slot] = (int8_t)snr;
            ++gFoundCount;
        } else if (slot >= 0 && (int16_t)rssi > gFoundRssi[slot]) {
            /* 同一中继双发：保留最强那次信号，不被较弱回包覆盖。 */
            gFoundRssi[slot] = (int16_t)rssi;
            gFoundSnr[slot] = (int8_t)snr;
        }
        if (slot >= 0) centen_debug_printf("[ALLINFO] name|%s rssi=%d snr=%d\r\n", nm, (int)gFoundRssi[slot],(int)gFoundSnr[slot]);
        return;
    }
    /* "<本机名>|pull[|125]"：点名回放本中继缓存（明文广播点名帧）。
     * 只认本机名，命中后启动 ONEBYONE 逐条回放，不再转发。 */
    const char *pullBar = strchr(frame, '|');
    if (pullBar && (size_t)(pullBar - frame) == strlen(gName) &&
        !strncmp(frame, gName, (size_t)(pullBar - frame)) &&
        (!strcmp(pullBar, "|pull") || !strcmp(pullBar, "|pull|125") || !strcmp(pullBar, "|pull|2"))) {
        if (!gOneByOneActive && !gGetAllInfoActive && !replay_busy()) {
            gCallnamePending=gCallnameLeft=0;
            gPullImportant = !strcmp(pullBar, "|pull|125");
            gPullPair = !strcmp(pullBar, "|pull|2");
            centen_pair_begin(gPullPair);
            gOneByOneActive = 1;
            gOneByOneDue = millis();
            gRelaySid = (uint8_t)((gRelaySid + 1u) % 36u);
            gRelaySendRec = gRelaySendIdx = 0;
            centen_debug_printf("[ONE] newest first sid=%c filter=%s\r\n",
                                (char)relay_code(gRelaySid), gPullPair ? "2" : gPullImportant ? "125" : "all");
        }
        return;
    }
}

void centen_on_lora_rx(uint8_t *payload, uint16_t size, int16_t rssi, int8_t snr) {
    if (!centen_lora_enabled() || !size || size >= CENTEN_LORA_RX_MAX) return;
    /* Binary HEX wire frame (0xA5) with CRC16; legacy text frames accepted
     * for mixed-firmware grayscale. Decode back to internal text frame so
     * cache / DTU / batch / ONEBYONE reassembly logic is unchanged. */
    char frame[CENTEN_LORA_RX_MAX];
    int isBin = 0;
    int dlen = lora_bin_decode(payload, size, frame, sizeof(frame), &isBin);
    if (dlen <= 0) {
        ++relayStats.rejected;
        centen_debug_printf("[RF] bin/crc drop n=%u\r\n", (unsigned)size);
        return;
    }
    size = (uint16_t)dlen;
    (void)isBin;
    if (!strncmp(frame,"R|",2)) {
        if (size <= CENTEN_LORA_TX_MAX)
            manage_received(frame);
        return;
    }
    if (frame[0] == (char)('0' + CENTEN_MSG_RELAY_CMD) && frame[1] == '|') {
        gLastLoraRxTick = millis();
        if (strlen(frame) > FWD_TEXT_MAX) return;
        handle_relay_cmd_frame(frame, rssi, snr);
        return;
    }
    /* "3|..." 是其它中继转发的缓存帧分片：不进入标准解析、不缓存，
     * 交给重组器；集齐一条完整记录后才用 [RELAY] 上报给蓝牙。 */
    if (frame[0] == CACHE_REPLAY_TAG && frame[1] == '|') {
        relay_reasm_feed(frame, rssi, snr);
        return;
    }
#if CENTEN_RX_ONLY_TEST
    {
        char hex[CENTEN_LORA_RX_MAX * 3u + 1u];
        size_t hp = 0;
        for (uint16_t i = 0; i < size; ++i) {
            int w = snprintf(hex + hp, sizeof(hex) - hp, "%02x ", (unsigned int)payload[i]);
            if (w <= 0) break;
            hp += (size_t)w;
        }
        centen_debug_printf("[RX TEST] len=%u rssi=%d snr=%d str=%s hex=%s\r\n",
                            (unsigned int)size, (int)rssi, (int)snr, frame, hex);
    }
    return;
#endif
    /* 空口明文帧统一分派（find / name| / 其它留痕），见 handle_raw_rx_frame。 */
    if (!(frame[0] >= '1' && frame[0] <= '9' && frame[1] == '|')) {
        handle_raw_rx_frame(frame, rssi, snr);
        return;
    }
    char seg[12][96];
    int count = 0;
    split_pipe(frame, seg, &count, 12);
    if (count < 2) return;
    /* Same gate as STM32_LORA_CENTEN OnSlave(): "<1..9>|<dev>|..." only,
     * and the device id must be non-empty and fit the job slot. */
    if (frame[0] < '1' || frame[0] > '9' || frame[1] != '|') return;
    if (!seg[1][0] || strlen(seg[1]) >= sizeof(gJobs[0].dev)) return;
    int type = frame[0] - '0';
    /* 4 类型(SYN_TIME)对时帧：本机无有效时间时，用帧里的时间设置本机。
     * 只在 !gTimeValid 时学，避免本机已有正确时间时被别的设备对时覆盖。
     * 帧格式 "4|<ts>|<dev>|"，seg[1] 为 Unix 秒。 */
    if (type == CENTEN_MSG_SYN_TIME && !gTimeValid && seg[1][0]) {
        uint32_t ts = (uint32_t)strtoul(seg[1], NULL, 10);
        if (ts > 1577836800UL) {   /* 晚于 2020-01-01，滤掉 0/非法值 */
            apply_nettime(ts);
            centen_debug_printf("[TIME] sync from lora %s -> %lu\r\n",
                                frame, (unsigned long)ts);
        }
    }
    if (type == CENTEN_MSG_GPS || type == CENTEN_MSG_UP_GPS) restore_rel_coord(seg, count);
    if (type == CENTEN_MSG_TIME) replace_time_segment(seg, count);
    char rebuilt[CENTEN_LORA_RX_MAX];
    rebuild_frame(seg, count, rebuilt, sizeof(rebuilt));
    gLastLoraRxTick = millis(); /* silent-watchdog baseline (STM32 loraLastRxTick) */
    bool reportAllowed = uplink_filter_accept(rebuilt);
    /* dev= 用本机名（缓存的 LoRa 是本中继接收的，归属设备即本机）；
     * t= 为接收时刻。两者放在 rssi 前，保持 snr 在行尾不破坏 _parseLoraRxLine 解析。
     * 实时直发与缓存回放发的是同一段原文，格式一致。 */
    if (reportAllowed) {
        centen_debug_printf("[LORA RX] %s dev=%s t=%lu rssi=%d snr=%d\r\n",
                            rebuilt, gName, (unsigned long)centen_now_sec(), (int)rssi, (int)snr);
    }

    if (reportAllowed &&
        (type == CENTEN_MSG_GPS || type == CENTEN_MSG_TIME ||
        type == CENTEN_MSG_UP_GPS || type == CENTEN_MSG_CONFIG ||
        type == CENTEN_MSG_READINFO)) {
        ++relayStats.uplinks;
        relayStats.lastRx = millis();
        relayStats.rssi = rssi;
        relayStats.snr = snr;
        send_to_dtu(rebuilt, (int)rssi, (int)snr);
    }
    if (type == CENTEN_MSG_GPS || type == CENTEN_MSG_TIME) {
        uint32_t now = millis();
        gProtectRx = true;
        gUplinkMs = now;
        uint16_t batch = batch_for_uplink(&gBatch, now, seg[1], CENTEN_LORA_TX_MAX);
        bool hasCommand = find_pending(seg[1]) || batch;
        if (hasCommand || gTimeValid) {
            schedule_reply(seg[1], hasCommand, batch);
        } else {
            /* No pending or batch command and no valid relay clock:
             * the STM32 relay stays silent here too, but say why instead of
             * looking like the uplink was ignored. */
            static uint32_t lastWarn = 0;
            if (now - lastWarn > 5000UL) {
                lastWarn = now;
                centen_debug_printf("[SYN] relay time invalid, skip 4|ts|%s\r\n", seg[1]);
            }
        }
    }
}

void centen_on_lora_tx_done(void) {
    if (!gRadioTxActive) return;
    if (gFindTx) {
        gFindTx=false;
        gGetAllInfoActive=1;
        gGetAllInfoUntil=millis()+FIND_COLLECT_MS;
    }
    if (gNameTx) {
        gNameTx=false;
        if (gCallnameLeft && --gCallnameLeft) {
            gCallnameDue=millis()+1000UL+esp_random()%2001UL;
            gCallnamePending=1;
        }
    }
    if (gFragmentTx) {
        gFragmentTx=false;
        if (gRelaySendIdx < gRelaySendCnt) ++gRelaySendIdx;
        else if (gStatusOnly) stop_replay();
        else {
            centen_replay_confirm();
            gRelaySendIdx=0;
            gRelaySendRec=(gRelaySendRec+1u)%36u;
        }
    }
    if (manageSending) {
        manageSending = false;
        manageLocal = !strncmp(manageTx,"R|*|",4);
        if (!manageLocal) manageTx[0] = 0;
        queue_ble_reply("[RM] sent");
    }
    if (dtuCmdSending) {
        dtuCmdSending = false;
        dtuCmdTx[0] = 0;
        centen_debug_printf("[RAW] sent\r\n");
    }
    if (gRadioTxActive) ++relayStats.txDone;
    if (gRadioTxPendingSlot >= 0 && gPending[gRadioTxPendingSlot].used &&
        gPending[gRadioTxPendingSlot].gen == gRadioTxGeneration) {
        centen_debug_printf("[PND] tx\r\n");
        clear_pending_slot(gRadioTxPendingSlot);
    }
    gRadioTxPendingSlot = -1;
    gRadioTxGeneration = 0;
    gRadioTxActive = 0;
}
void centen_on_lora_tx_timeout(void) {
    if (gFindTx) queue_ble_reply("[SCAN] timeout");
    gFindTx=gNameTx=false;
    if (gFragmentTx) stop_replay();
    if (manageSending) {
        manageSending = false;
        manageTx[0] = 0;
        queue_ble_reply("[RM] timeout");
    }
    if (dtuCmdSending) {
        dtuCmdSending = false;
        dtuCmdTx[0] = 0;
        centen_debug_printf("[RAW] timeout\r\n");
    }
    if (gRadioTxActive) ++relayStats.timeouts;
    gRadioTxPendingSlot = -1;
    gRadioTxGeneration = 0;
    gRadioTxActive = 0;
    centen_debug_printf("[RF] tx timeout\r\n");
}

/* ----------------------------- commands -------------------------------- */

static void send_frame_to_dtu(const char *s, int rssi = gCsq) {
    send_to_dtu(s, rssi, 0);
    /* 本机上报帧（含周期 2|）同样以 [LORA RX] 业务行推蓝牙，格式与定位器
     * 数据一致，小程序 syncing 时进 loraRxList 缓存；不进 ESP32 onebyone 缓存。 */
    if (!gCommandReplyDepth) {
        char line[256];
        snprintf(line, sizeof(line), "[LORA RX] %s dev=%s t=%lu rssi=%d snr=0\r\n",
                 s, gName, (unsigned long)centen_now_sec(), rssi);
        centen_queue_ble_text(line);
    }
}

static void send_center(void) {
    char s[64];
    snprintf(s, sizeof(s), "%d|%s|%s|", CENTEN_MSG_GPS, gName, gCenter[0] ? gCenter : "0,0");
    send_frame_to_dtu(s);
}

static void send_config(void) {
    char s[80];
    uint32_t count = gSendCount++;
    /* Format: 6|deviceName|config|count; send_to_dtu appends trailing '|'. */
    snprintf(s, sizeof(s), "%d|%s|%s|%lu", CENTEN_MSG_CONFIG, gName, gConfig,
             (unsigned long)count);
    send_frame_to_dtu(s);
}

// Heltec WiFi LoRa 32 V3/V4 共用。只采样本机对时的 Wi-Fi dBm，
// 不覆盖定位器的 LoRa RSSI，也不把断网或驱动无效值当作有效信号。
static int relay_wifi_rssi(void) {
    if (WiFi.status() != WL_CONNECTED) return 0;
    const int dbm = WiFi.RSSI();
    return dbm >= -127 && dbm < 0 ? dbm : 0;
}

static void send_time_sync_to_dtu(void) {
    char s[80];
    uint32_t count = gSendCount++;
    /* Format: 2|deviceName|timestamp|battery|count; send_to_dtu appends
     * the trailing '|'. ESP32 board has no battery ADC measurement wired in
     * this firmware, so keep the existing 99 sentinel for battery. */
    snprintf(s, sizeof(s), "%d|%s|%lu|99|%lu", CENTEN_MSG_TIME, gName,
             (unsigned long)centen_now_sec(), (unsigned long)count);
    send_frame_to_dtu(s, relay_wifi_rssi());
}

static void service_relay_info(void) {
    if (!relayInfo.item) return;
    uint32_t now = millis();
    unsigned queued = gDtuQueueCount;
    bool dtu = CENTEN_DTU_ENABLE && gDtu && in_dtu_window();
    // Keep space for uplinks. BLE-only operation must not wait on a missing modem.
    // Same threshold as STM32 serviceRelayInfo(): count < DTU_QUEUE_SIZE - 1.
    bool ready = !dtu || queued < CENTEN_DTU_QUEUE - 1u;
    if (gBleLinked && (gBleReplyHead + 1u) % 8u == gBleReplyTail) ready = false;
    unsigned item = relay_query_next(&relayInfo,now,ready,dtu ? DTU_SEND_GAP_MS : 120u);
    if (!item) return;
    report_relay_item(item, false);
}

static void report_relay_item(unsigned item, bool cache) {
    uint32_t now = millis();
    unsigned queued = gDtuQueueCount;
    RelayView v = {};
    v.name = gName; v.version = RELAY_VERSION;
#if defined(WIFI_LORA_32_V4) || defined(ARDUINO_HELTEC_WIFI_LORA_32_V4)
    v.board = "ESP32-V4";
#elif defined(WIFI_LORA_32_V3) || defined(ARDUINO_HELTEC_WIFI_LORA_32_V3)
    v.board = "ESP32-V3";
#else
    v.board = "ESP32";
#endif
    v.iccid = gIccid; v.imsi = gImsi; v.cfg = gConfig; v.center = gCenter; v.filt = gUplinkFilter;
    v.freqHz = gFreqHz; v.power = gPower; v.count = gSendCount;
    v.rfOn = gLoraSw; v.synced = gTimeValid; v.now = now;
    v.uptimeSec = (uint32_t)(esp_timer_get_time()/1000000ULL);
    v.csq = gCsq; v.queued = queued;
    if (item == 10) {
        v.cached = centen_cache_count(); v.limit = gCacheLimit;
        for (unsigned i = 0; i < CENTEN_PENDING_MAX; ++i)
            if (pending_valid(&gPending[i])) ++v.pending;
    }
    if (item == 11 && batch_active(&gBatch, now)) {
        v.batch = gBatch.tail;
        v.remainingSec = (gBatch.duration - (now - gBatch.start) + 999u) / 1000u;
    }
    char text[96];
    if (!relay_info_frame(text,sizeof(text),item,&v,&relayStats)) return;
    if (cache) centen_store_status(text);
    // Delayed replies must use the ungated command path even if syncing is off.
    ++gCommandReplyDepth;
    send_frame_to_dtu(text);
    --gCommandReplyDepth;
}

static void report_boot_reason(void) {
    if (!gBootReportPending && !gRebootReason &&
        !gResetIwdgPending && !gResetPorPending && !gRstDtuPending) return;
    char s[80];
    /* STM32 order after sendTimeSyncToDtu(): recovery RECBOOT, then IWDG,
     * then POR, then rst_dtu. Caller sends time sync first and config last. */
    if (gRebootReason) {
        if (gRebootReason == CENTEN_RST_REASON_RELAY) {
            snprintf(s, sizeof(s), "%d|%s|RECBOOT|%u|", CENTEN_MSG_READINFO, gName,
                     (unsigned int)gRebootReason);
            send_frame_to_dtu(s);
        } else if (gRebootReason == CENTEN_RST_REASON_PING) {
            snprintf(s, sizeof(s), "%d|%s|DTURST|PING%lu|", CENTEN_MSG_READINFO, gName,
                     (unsigned long)(gPingWinMs / 1000UL));
            send_frame_to_dtu(s);
        } else {
            snprintf(s, sizeof(s), "%d|%s|RECBOOT|%u|", CENTEN_MSG_READINFO, gName,
                     (unsigned int)gRebootReason);
            send_frame_to_dtu(s);
        }
        gRebootReason = 0;
    }
    if (gResetIwdgPending) {
        snprintf(s, sizeof(s), "%d|%s|rst_iwdg", CENTEN_MSG_READINFO, gName);
        send_frame_to_dtu(s);
        gResetIwdgPending = 0;
    }
    if (gResetPorPending) {
        snprintf(s, sizeof(s), "%d|%s|rst_por", CENTEN_MSG_READINFO, gName);
        send_frame_to_dtu(s);
        gResetPorPending = 0;
    }
    if (gRstDtuPending) {
        snprintf(s, sizeof(s), "%d|%s|rst_dtu", CENTEN_MSG_READINFO, gName);
        send_frame_to_dtu(s);
        gRstDtuPending = 0;
    }
    gBootReportPending = 0;
}

static void service_sync_report(void) {
    if (!gSyncReportPending || !gTimeValid) return;
    if (!centen_cloud_window_open()) { gSyncReportPending=0; return; }
    /* STM32 waits for DTU PING (cloud link proof) or 10s fallback. Here the
     * connected Aliyun MQTT session is the equivalent proof. */
    if (!gPingGot && !gCloudReady && (int32_t)(millis() - gSyncReportDue)<0) return;
    gSyncReportPending = 0;
    send_time_sync_to_dtu();
    report_boot_reason();
    if (gTimerWake && !actual_in_dtu_window() && actual_pulse_window())
        gConfigBootSent = 0;
    if (gConfigBootSent) {
        gConfigBootSent = 0;
        send_config();
    }
}

/* STM32 polls nettime every config period and reports
 * 2|deviceName|timestamp|battery|count on each reply. ESP32 replaces the DTU
 * nettime query with SNTP, but keeps the same periodic 2| reporting cadence. */
static void service_periodic_report(void) {
    if (!gTimeValid) return;
    if (!in_dtu_window()) {
        gPeriodicReportArmed = 0;
        return;
    }
    uint32_t now = millis();
    if (!gPeriodicReportArmed) {
        gPeriodicReportTick = now;
        gPeriodicReportArmed = 1;
        return;
    }
    uint32_t interval = centen_report_interval_ms();
    if (interval < 60000UL || interval > 3600000UL) return;
    if ((uint32_t)(now - gPeriodicReportTick) < interval) return;
    /* WiFi 可能长期连不上，但本机已通过 LoRa/蓝牙对时，周期上报照常产生：
     * send_to_dtu 会同时入阿里云待发队列（持久化/重连补发）并推蓝牙缓存，
     * 不再依赖 gCloudReady，避免离线时完全没有自己的周期上报。 */
    send_time_sync_to_dtu();
    gPeriodicReportTick = now;
    centen_debug_printf("[REPORT] periodic time sync\r\n");
}

static void service_ping_watchdog(void) {
    /* ESP32 has no DTU and may legitimately run offline: missing PING or
     * network time is never a reason to restart the relay. */
}

static void execute_command_impl(CentenCommand *cmd, bool from_ble, bool forward) {
    const char *c = cmd->cmd;
    char *v = cmd->value;
    if (strcmp(c, "bind") == 0) {
        const char *status = "invalid";
        if (!device_name_valid(v)) {
            status = "invalid";
        } else if (strcmp(v, gName) == 0) {
            status = "unchanged";
        } else {
            strncpy(gName, v, sizeof(gName) - 1); gName[sizeof(gName) - 1] = 0;
            centen_save_settings();
            status = "saved";
        }
        centen_debug_printf("[CMD] bindid %s %s\r\n", v, status);
        char ack[48]; snprintf(ack, sizeof(ack), "%d|%s|bindid", CENTEN_MSG_READINFO, gName);
        send_frame_to_dtu(ack);
        return;
    }
    if (strcmp(c, "reset") == 0) {
        centen_debug_printf("[CMD] boot\r\n");
        save_reboot_reason(CENTEN_RST_REASON_RELAY);
        delay(500);
        esp_restart();
    } else if (strcmp(c, "cent") == 0) {
        double la = 0, lo = 0;
        if (center_parse(v, &la, &lo)) {
            int32_t laI = (int32_t)(la * 100000.0 + (la >= 0 ? 0.5 : -0.5));
            int32_t loI = (int32_t)(lo * 100000.0 + (lo >= 0 ? 0.5 : -0.5));
            char latText[16], lngText[16];
            coord1e5_str(laI, latText, sizeof(latText));
            coord1e5_str(loI, lngText, sizeof(lngText));
            snprintf(gCenter, sizeof(gCenter), "%s,%s", latText, lngText);
            sync_relay_center();
            centen_save_settings();
            centen_debug_printf("[CMD] center %s\r\n", gCenter);
        } else {
            centen_debug_printf("[CMD] center bad\r\n");
        }
        send_center();
    } else if (strcmp(c, "cfg") == 0) {
        if (config_valid(v) && config_windows_valid(v)) {
            strncpy(gConfig, v, sizeof(gConfig) - 1); gConfig[sizeof(gConfig) - 1] = 0;
            centen_save_settings();
            send_config();
            centen_debug_printf("[CMD] cfg %s pulse=%umin\r\n", gConfig,
                                (unsigned)config_pulse_min(gConfig));
        } else {
            centen_debug_printf("[CMD] badwin %s\r\n", v);
        }
    } else if (strcmp(c, "batch") == 0) {
        accept_batch(v, cmd->timeMin, from_ble, forward);
    } else if (strcmp(c, "rfsw") == 0) {
        uint32_t on = 0;
        if (parse_uint(v, 0, 1, &on)) {
            if (on && !in_lora_window()) {
                centen_debug_printf("[CMD] rfsw no\r\n");
            } else {
                if (!on && gRadioTxActive) { centenRadioSleep(); centen_on_lora_tx_timeout(); }
                if (!on && gOneByOneActive) stop_replay();
                gLoraSw = (uint8_t)on;
                if (on) centenRadioWake(); else centenRadioSleep();
                centen_debug_printf("[CMD] rf %s\r\n", on ? "on" : "off");
            }
        }
    } else if (strcmp(c, "pwr") == 0) {
        uint32_t p = 0;
        if (parse_uint(v, 1, max_tx_power(), &p)) {
            gPower = (uint8_t)p;
            gPowerDirty = 1;
            centen_save_settings();
            centen_debug_printf("[CMD] txp %u\r\n", (unsigned int)p);
        }
    } else if (strcmp(c, "freq") == 0) {
        uint32_t mhz = 0;
        if (parse_uint(v, 400, 960, &mhz)) {
            gFreqHz = mhz * 1000000UL;
            centen_save_settings();
            centen_debug_printf("[CMD] freq %luMHz, boot\r\n", (unsigned long)mhz);
            save_reboot_reason(CENTEN_RST_REASON_RELAY);
            Serial.flush();
            delay(300);
            esp_restart();
        } else {
            centen_debug_printf("[CMD] freq bad %s (400-960MHz)\r\n", v);
        }
    } else if (strcmp(c, "cache") == 0) {
        uint32_t lim = 0;
        if (parse_uint(v, CENTEN_CACHE_LIMIT_MIN, CENTEN_CACHE_LIMIT_MAX, &lim)) {
            if (gOneByOneActive) { queue_ble_reply("[ONE] busy"); return; }
            gCacheLimit = (uint16_t)lim;
            if (gCacheClear) gCacheClear();
            centen_save_settings();
            centen_debug_printf("[CMD] cache limit %u\r\n", (unsigned int)lim);
        } else {
            centen_debug_printf("[CMD] cache bad %s (10-100)\r\n", v);
        }
    } else if (strcmp(c, "filt") == 0) {
        /* value = device-name prefix (V3/V4/..., case-insensitive), "" = all.
         * Applies only to received LoRa uplinks; this relay's own reports pass. */
        const char *p = v ? v : "";
        if (uplink_filter_valid(p)) {
            strncpy(gUplinkFilter, p, sizeof(gUplinkFilter) - 1);
            gUplinkFilter[sizeof(gUplinkFilter) - 1] = 0;
            centen_save_settings();
            centen_debug_printf("[CMD] filt %s\r\n", gUplinkFilter[0] ? gUplinkFilter : "(all)");
            {
                /* Type 8 ACK: uplink to cloud (Aliyun/DTU) for DB visibility,
                 * and via the command-reply BLE queue to the mini program. */
                char ack[64];
                snprintf(ack, sizeof(ack), "%d|%s|filt|%s|", CENTEN_MSG_READINFO,
                         gName, gUplinkFilter[0] ? gUplinkFilter : "");
                send_frame_to_dtu(ack);
            }
        } else {
            centen_debug_printf("[CMD] filt bad\r\n");
        }
    } else if (strcmp(c, "info") == 0) {
        if (relay_query_start(&relayInfo, v, millis())) service_relay_info();
        else centen_debug_printf("[INFO] expected 0..12\r\n");
    } else if (strcmp(c, "scan") == 0) {
        if (!centen_lora_enabled() || manageTx[0] || dtuCmdTx[0] || gOneByOneActive ||
            gCallnameSendPending || gGetAllInfoActive || gFindTx || replay_busy()) {
            queue_ble_reply("[SCAN] busy/off"); return;
        }
        gCallnameQueuedAt=millis();
        gCallnameSendPending=1;
        gFoundCount=0;
    } else if (strcmp(c, "pull") == 0) {
        /* 小程序在多个中继名中选择后下发：value=选中的中继名。
         * 校验该名字确实在最近一次发现列表里，再借用 callname 槽发点名帧。 */
        uint8_t found = 0;
        if (v[0]) {
            for (uint8_t i = 0; i < gFoundCount; ++i) {
                if (strcmp(gFoundNames[i], v) == 0) { found = 1; break; }
            }
        }
        if (!found) {
            centen_debug_printf("[CMD] pull bad name: %s\r\n", v);
        } else {
            const char *suffix = cmd->pullPair ? "|pull|2" : cmd->pullImportant ? "|pull|125" : "|pull";
            if (strlen(v) + strlen(suffix) > FWD_TEXT_MAX) {
                centen_debug_printf("[CMD] pull name too long\r\n");
                return;
            }
            if (!centen_lora_enabled() || manageTx[0] || dtuCmdTx[0] || gOneByOneActive ||
                gCallnameSendPending || gGetAllInfoActive || gFindTx || replay_busy()) {
                queue_ble_reply("[ONE] busy/off"); return;
            }
            gCallnameQueuedAt=millis();
            strcpy(gCallnameSendText, v);
            strcat(gCallnameSendText, suffix);
            gCallnameSendPending = 2;
            centen_debug_printf("[CMD] pull -> %s\r\n", gCallnameSendText);
        }
    } else if (strcmp(c, "dbg") == 0) {
        uint32_t d = 0;
        if (parse_uint(v, 0, 2, &d)) {
            if (d == 2) soft_reset_dtu(CENTEN_RST_REASON_DTU_CMD);
            else centen_debug_printf("[CMD] dbg %lu\r\n", (unsigned long)d);
        }
    } else if (strcmp(c, "ren") == 0) {
        /* value: "<targetDevId>=<newName>". If the target is the relay's own
         * name, rename ourselves (gName) instead of queueing a useless
         * downlink addressed to ourselves. */
        char *eq = strchr(v, '=');
        if (eq && eq != v && eq[1]) {
            *eq = 0;
            const char *target = v;
            const char *newName = eq + 1;
            centen_debug_printf("[CMD] rn %s=%s\r\n", target, newName);
            if (strcmp(target, gName) == 0) {
                if (strcmp(newName, gName) == 0) {
                    centen_debug_printf("[CMD] rn unchanged\r\n");
                } else if (!device_name_valid(newName)) {
                    centen_debug_printf("[CMD] rn bad name\r\n");
                } else {
                    strncpy(gName, newName, sizeof(gName) - 1);
                    gName[sizeof(gName) - 1] = 0;
                    centen_save_settings();
                    centen_debug_printf("[CMD] relay renamed -> %s, boot\r\n", gName);
                    /* BLE advertised name is fixed at init(); restart so it
                     * comes back up advertising the new device name. */
                    Serial.flush();
                    delay(300);
                    esp_restart();
                }
            } else {
                accept_single(target,"ren",newName,cmd->timeMin,from_ble,forward);
            }
        } else {
            centen_debug_printf("[CMD] ren bad\r\n");
        }
    } else {
        centen_debug_printf("[CMD] ? %s\r\n", c);
    }
}

/* 指令执行期间 send_to_dtu 的输出属于“命令回包”，走不受 syncing 门控的
 * 独立 BLE 队列；由 wrapper 统一维护 gCommandReplyDepth。 */
static void execute_command(CentenCommand *cmd, bool from_ble, bool forward) {
    if (gCommandReplyDepth < 255u) gCommandReplyDepth++;
    execute_command_impl(cmd, from_ble, forward);
    if (gCommandReplyDepth) gCommandReplyDepth--;
}

static void process_command_frame(char *buf, bool from_ble) {
    CentenCommand cmd;

    /* WiFi 配网 / 状态查询只走蓝牙本机，value 存不下 SSID+密码，直接解析原始帧。 */
    if (from_ble && buf[0] == '{' && wifi_handle_command(buf)) return;
    if (from_ble && buf[0] == '{' && aliyun_handle_command(buf)) return;

    /* App/BLE time stamp JSON: {"syncing":..,"time":"2026/12/12 15:18:14"}
     * A "time" holding a full datetime (contains ':') is a clock source, not a
     * command; apply it so gTimeValid turns on and the relay hands SYN_TIME
     * (4|ts|name) down to the MCU on its next uplink. */
    {
        char dt[32];
        if (json_get_string(buf, "time", dt, sizeof(dt)) == 1 && strchr(dt, ':')) {
            uint32_t ts = 0;
            if (parse_datetime_string(dt, &ts)) {
                apply_nettime(ts);
                centen_debug_printf("[TIME] sync from app %s -> %lu\r\n",
                                    dt, (unsigned long)ts);
                return;
            }
        }
    }

    int scope = -1;
    /* fwd 仅用于类型 7 定位器分发（accept_single 的 forward 参数）。 */
    if (!parse_command(buf, &cmd, &scope)) {
        centen_debug_printf("[CMD] bad cmd\r\n");
        return;
    }
    debug_log_redacted("[DBG CMD]", buf);
    if (!strcmp(cmd.cmd,"rc")) {
        if (from_ble) manage_from_ble(buf, &cmd);
        return;
    }
    if (strcmp(cmd.deviceId, gName) != 0 &&
        !ble_alias_match(cmd.deviceId) &&
        strcmp(cmd.cmd, "bind") != 0) {
        if (!strcmp(cmd.cmd, "batch")) return; /* relay-local only */
        accept_single(cmd.deviceId,cmd.cmd,cmd.value,cmd.timeMin,from_ble,scope != 0);
        return;
    }
    /* raw: 本机收到后把 value 明文原样广播到 LoRa，不执行、不解析 fwd。 */
    if (!strcmp(cmd.cmd, "raw")) {
        schedule_raw_broadcast(cmd.value);
        return;
    }
    bool forward = from_ble && (scope == 1 || (scope < 0 && strcmp(cmd.cmd,"batch")));
    execute_command(&cmd, from_ble, forward);
}

/* ------------------------------ DTU in -------------------------------- */

void centen_feed_aliyun(const char *payload) {
    if (!payload || payload[0] != '{') return;
    size_t len = strlen(payload);
    if (len >= CENTEN_FRAME_SIZE) {
        centen_debug_printf("[ALIYUN CMD] drop long len=%u\r\n", (unsigned)len);
        return;
    }
    char buf[CENTEN_FRAME_SIZE];
    memcpy(buf, payload, len + 1u);
    process_command_frame(buf, false);
}

static void process_dtu_frame(char *buf) {
    debug_log_redacted("[DTU RX]", buf);
    if (buf[0] == '{') { process_command_frame(buf, false); return; }
    bool handled = false;
    if (strncmp(buf, "PING", 4) == 0) {
        uint32_t w = 0;
        bool valid = parse_uint(buf + 4, 60, 86400, &w);
        if (valid) gPingWinMs = w * 1000UL;
        gPingGot = 1;
        gLastPingTick = millis();
        gPingGraceStart = millis();
        gNetTimeFailCount = 0;
        centen_debug_printf("[DTU PING] w=%lu%s\r\n", (unsigned long)(gPingWinMs / 1000UL),
                            valid ? "" : " (def)");
        handled = true;
    }
    char *p = strstr(buf, "config,csq,ok,");
    if (p) {
        int csq = -1;
        if (sscanf(p, "config,csq,ok,%d", &csq) == 1 &&
            ((csq >= 0 && csq <= 31) || csq == 99)) {
            gCsq = csq;
            relayStats.csqKnown = 1;
            gQueryPending = 0;
            gQueryTick = millis();
            gQueryAnswered = 1;
            gNetTimeFailCount = 0;
        }
        handled = true;
    }
    p = strstr(buf, "config,nettime,ok,");
    if (p) {
        int y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0, ms = 0;
        uint32_t ts = 0;
        if (sscanf(p, "config,nettime,ok,%d,%d,%d,%d,%d,%d,%d", &y, &mo, &d, &h, &mi, &s, &ms) >= 6 &&
            centen_datetime_utc(y, mo, d, h, mi, s, &ts)) {
            apply_nettime(ts);
            gBleQueryPause = 0;
            gQueryPending = 0;
            gQueryStage = 0;
            gQueryTick = millis();
            gQueryAnswered = 1;
            gNetTimeFailCount = 0;
            gSyncReportPending = 1;
            gSyncReportDue = millis() + 10000UL;
            centen_debug_printf("[DTU TIME] %lu\r\n", (unsigned long)gNetTime);
        }
        handled = true;
    }
    p = strstr(buf, "config,iccid,ok,");
    if (p) {
        char tmp[24] = "";
        if (sscanf(p, "config,iccid,ok,%23s", tmp) == 1 && tmp[0]) {
            strncpy(gIccid, tmp, sizeof(gIccid) - 1); gIccid[sizeof(gIccid) - 1] = 0;
            gQueryPending = 0; gQueryStage = 3; gQueryTick = millis();
        }
        handled = true;
    }
    p = strstr(buf, "config,imsi,ok,");
    if (p) {
        char tmp[24] = "";
        if (sscanf(p, "config,imsi,ok,%23s", tmp) == 1 && tmp[0]) {
            strncpy(gImsi, tmp, sizeof(gImsi) - 1); gImsi[sizeof(gImsi) - 1] = 0;
            gQueryPending = 0; gQueryStage = 3; gQueryTick = millis();
        }
        handled = true;
    }
    if (!handled && !strstr(buf, "config,get,")) process_command_frame(buf, false);
}

void centen_feed_dtu(uint8_t b) {
    gDtuLastByte = millis();
    if (frame_feed(&gDtuFrame, b)) process_dtu_frame(gDtuFrame.data);
}

void centen_feed_debug(uint8_t b) {
    if (frame_feed(&gDbgFrame, b)) {
        debug_log_redacted("[DBG RX]", gDbgFrame.data);
        process_command_frame(gDbgFrame.data, false);
    }
}

/* BLE (FFE0/FFE1) writes: same command/time parser as USB debug, but a
 * dedicated framer buffer so BLE and serial frames never interleave. */
void centen_feed_ble(uint8_t b) {
    if (frame_feed(&gBleFrame, b)) {
        debug_log_redacted("[BLE RX]", gBleFrame.data);
        process_command_frame(gBleFrame.data, true);
    }
}

/* ------------------------------- lifecycle ----------------------------- */

static uint32_t next_dtu_window_start(void) {
    uint8_t s = 0, e = 0;
    if (!index_window(config_code(gConfig, 1), &s, &e)) return centen_now_sec() + 60UL;
    uint32_t now = centen_now_sec();
    uint32_t hour = (now % 86400UL) / 3600UL;
    uint32_t today0 = now - now % 86400UL;
    if (hour < s) return today0 + (uint32_t)s * 3600UL;
    return today0 + 86400UL + (uint32_t)s * 3600UL;
}

static void service_windows(void) {
    uint32_t now = millis();
    if (now - gLastSecCheck < 1000UL) return;
    gLastSecCheck = now;
    bool lora = in_lora_window();
    bool dtu = in_dtu_window();
    uint8_t pm = config_pulse_min(gConfig);
    bool pulseNow = false;
    if (pm && gTimeValid && !dtu) {
        uint32_t secDay = centen_now_sec() % 86400UL;
        pulseNow = (secDay % 3600UL) < (uint32_t)pm * 60UL;
    }
    if (gPulseActive && dtu) {
        gPulseActive = 0;
        centen_debug_printf("[PULSE] to window\r\n");
    } else if (pulseNow && !gPulseActive) {
        gPulseActive = 1;
        centen_debug_printf("[PULSE] start %umin\r\n", (unsigned)pm);
    } else if (!pulseNow && gPulseActive) {
        gPulseActive = 0;
        centen_debug_printf("[PULSE] end\r\n");
    }
    gPrevLoraWin = lora;
    gPrevDtuWin = dtu;
    /* WiFi/Aliyun and LoRa are gated by the work window. Outside it the radio
     * sleeps; an enabled pulse window only brings WiFi/Aliyun back for its
     * short receive slot (LoRa stays off, matching STM32 DTU pulse). */
    if (!lora || !gLoraSw) {
        gCallnamePending = gCallnameLeft = gGetAllInfoActive = 0;
        if (gExpectedRelay[0]) expect_relay("");
        if (!gRadioTxActive && gOneByOneActive) stop_replay();
        if (!gRadioWindowAsleep && !gRadioTxActive) {
            centenRadioSleep();
            gRadioWindowAsleep = true;
        }
    } else if (gRadioWindowAsleep) {
        gRadioWindowAsleep = false;
        if (gLoraSw) centenRadioWake();
    }
    /* LoRa silent watchdog (STM32 parity): radio on but no valid uplink for
     * 10 min -> report 8|dev|DTUSILENT|Ns| and re-arm RX so a wedged
     * receiver recovers without a reboot. */
    if (lora && gLoraSw && !gRadioTxActive && !gOneByOneActive) {
        if (gLastLoraRxTick == 0u) {
            gLastLoraRxTick = now;
        } else if (now - gLastLoraRxTick >= LORA_SILENT_REPORT_MS) {
            char silentStr[48];
            snprintf(silentStr, sizeof(silentStr), "8|%s|DTUSILENT|%lus|",
                     gName, (unsigned long)((now - gLastLoraRxTick) / 1000u));
            send_to_dtu(silentStr, 0, 0);
            centen_debug_printf("[DTU SILENT] %lus no lora frame, re-arm rx\r\n",
                                (unsigned long)((now - gLastLoraRxTick) / 1000u));
            centenRadioWake();
            gLastLoraRxTick = now;
        }
    } else {
        gLastLoraRxTick = now; /* window closed / radio off: do not accumulate */
    }
    if (!gRadioTxActive) gLastHealthy = now;

#if CENTEN_ENABLE_DEEP_SLEEP
    if (esp_timer_get_time() > (int64_t)BOOT_GRACE_MS*1000LL && gTimeValid && !lora && !dtu && !gPulseActive &&
        !gSyncReportPending && !gOneByOneActive && !gRadioTxActive && !gQueryStage) {
        if (gOledSleepSink) gOledSleepSink();
        centenRadioSleep();
        gRadioWindowAsleep = true;
        uint32_t nowSec = centen_now_sec();
        uint32_t start = next_dtu_window_start();
        bool pulseEvent = false;
        if (pm) {
            uint32_t nextPulse = nowSec + (3600UL - (nowSec % 3600UL));
            if (nextPulse < start) { start = nextPulse; pulseEvent = true; }
        }
        uint32_t margin = pulseEvent ? 5UL : 60UL;
        uint32_t wake = (start > margin) ? (start - margin) : nowSec + 5UL;
        if (wake <= nowSec) wake = nowSec + 5UL;
        uint64_t us = (uint64_t)(wake - nowSec) * 1000000ULL;
        esp_sleep_enable_timer_wakeup(us);
        esp_deep_sleep_start();
    }
#endif
}

void centen_init(HardwareSerial *dtu) {
    gDtu = dtu;
    gRelaySid = (uint8_t)(esp_random()%36u);
    gTimerWake = (esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_TIMER);
    load_settings();
    wifi_load_settings();
    aliyun_load_settings();
    esp_task_wdt_config_t wdtCfg;
    wdtCfg.timeout_ms = 10000;
    wdtCfg.idle_core_mask = 0;
    wdtCfg.trigger_panic = true;
    esp_task_wdt_init(&wdtCfg);
    esp_task_wdt_add(NULL);
    centen_debug_printf("[BOOT] " RELAY_VERSION " %s cfg=%s p=%u f=%luMHz\r\n",
                        gName, gConfig, gPower, (unsigned long)(gFreqHz / 1000000UL));
}

void centen_loop(void) {
    esp_task_wdt_reset();
    if (gDtu && centen_cloud_window_open()) {
        while (gDtu->available()) {
            centen_feed_dtu((uint8_t)gDtu->read());
            yield();
        }
    }
    while (Serial.available()) {
        centen_feed_debug((uint8_t)Serial.read());
        yield();
    }
    if (gDtuFrame.len && millis() - gDtuLastByte > 500UL && frame_feed(&gDtuFrame, '\n'))
        process_dtu_frame(gDtuFrame.data);
    service_dtu_queries();
    service_ping_watchdog();
    service_sync_report();
    service_periodic_report();
    service_pending_cleanup();
    service_dtu_queue();
    service_relay_info();
    if (gPowerDirty && !gRadioTxActive) {
        centenRadioSetPower(gPower);
        gPowerDirty = 0;
        if (centen_lora_enabled() && !gOneByOneActive) centenRadioWake();
    }
    service_replies();
    service_management();
    service_raw_broadcast();
    service_relay_fwd();
    service_callname();
    service_getallinfo();
    service_onebyone();
    service_relay_reasm();
    service_windows();
    wifi_service();
    if (gRadioTxActive && millis() - gRadioTxTick > 3000UL) { centen_on_lora_tx_timeout(); centenRadioWake(); }
}
