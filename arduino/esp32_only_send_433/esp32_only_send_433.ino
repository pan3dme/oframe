/*
 * Heltec ESP32 (SX1262) LoRa 定时上报节点
 * 与 STM32_ONLY_SEND 共用定位业务和指令格式，ESP32-S3 / SX1262 适配。
 *
 * 与中继/云端保持完全相同的空口协议：
 *   帧文本 + '\0' + CRC16(lo) + CRC16(hi)
 *   CRC16 = CCITT 0x1021，初值 0xFFFF，覆盖 "帧文本 + '\0'"
 *   帧类型: 1=GPS上报 2=定时对时 4=下发对时 5=upgps上报 6=配置 8=信息/确认 9=指令
 *
 * 功能清单（与 STM32 一致）:
 *   - 定时上报 + 时隙调度（deviceIndex/deviceCount）+ 开机前 3 轮快速上报
 *   - 对时（4|ts|relay）+ 晶振偏差采样/收敛/EMA 补偿
 *   - GPS 自动时段上报、提前搜星、连续跟踪（gps|N）、卫星授时兜底
 *   - 下发指令: ren / gps / mode / dbg / dcnt / info / stat / pwr /
 *     cent / cfg / reset / srch / extm / pre5 / brief / freq / txlen
 *   - info 1~11，另用 info|12 查询预搜早报开关、info|13 查询简报开关
 *   - 配置/中心坐标/复位原因/发送超时 回帧；指令确认帧
 *   - 深睡省电（ESP32 deep sleep，RTC 内存保持状态）
 *   - 下行静默按工作区间分两级恢复，4 小时无 TXDONE 独立保护
 *   - 电池电量 ADC（Heltec 分压）+ 低电禁 GPS（通信不受限）
 *
 * 硬件（Heltec WiFi LoRa 32 V3 / V4，SX1262 默认915MHz，lorahz 可切 400~960MHz，
 *      SF11 BW125 CR4/8）:
 *   GPS  : UART2 9600（V3 RX17/TX18，V4 RX39/TX38），电源 VGNSS_CTRL=34(低开)，
 *          V4 GPIO40=GNSS_WAKEUP，41=PPS，42=GNSS_RESET_N（高电平释放）
 *   VBAT : 控制 37，采样 1（Heltec 5.2 倍分压）
 *   射频 : 由 Heltec 板包 Mcu + SX126x Radio 驱动
 */

#include <Arduino.h>
#include "LoRaWan_APP.h"
#include "driver/timer.h"  // Heltec radio timers must be unlinked before Radio.Init
extern "C" {
  extern TimerEvent_t TxTimeoutTimer;
  extern TimerEvent_t RxTimeoutTimer;
}
#include <Preferences.h>
#include <esp_sleep.h>
#include <esp_system.h>
#include <esp_task_wdt.h>
#include <sys/time.h>
#include <time.h>
#include <math.h>
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include "gps_signal.h"

/* ============================== 版本/常量 ============================== */
#define DEMO_VER            "V2.31-ESP"
#define APP_VERSION         40u

#define TX_LEN              128
#define LORA_TX_MAX         56     /* 空口硬上限(含NUL+CRC2)：数组按此固定分配，运行时不可超过 */
#define LORA_TX_CFG_MIN     24     /* 运行时可设下限：正文21字节；仅够对时帧，定位帧会被截断(用户按需取前面部分) */
#define LORA_TX_CFG_MAX     48     /* 运行时可设上限：留足空口余量，仍小于硬上限56 */
#define RX_LEN              64
#define TX_DONE_WAIT_MS     5500u
#define RX_WINDOW_MS        4000u
#define RX_IRQ_GUARD_MS     (RX_WINDOW_MS + 1500u)

/* 消息类型（与 STM32/中继一致） */
#define MSG_TYPE_GPS        1
#define MSG_TYPE_TIME       2
#define MSG_TYPE_CONFIG     6
#define MSG_TYPE_SYN_TIME   4
#define MSG_TYPE_UP_GPS     5
#define MSG_TYPE_READINFO   8
#define MSG_TYPE_COM        9

#define DEFAULT_DEVICE_NAME "v0-0"
#define DEFAULT_CONFIG_STR  "1,0M,3t,6"
#define DEFAULT_FREQ_HZ     915000000UL   /* freq 指令可改，value 单位 MHz */
#define BATTERY_VAL         99

/* GPS / 电池 */
#define GPS_SEARCH_MIN_MIN      2
#define GPS_SEARCH_MAX_MIN      10
#define GPS_SEARCH_DEFAULT_MIN  4
#define GPS_WAIT_MIN_MS         5000u
#define GPS_FIX_TTL_MS          60000u
#define GPS_CONT_MAX_MIN        60
#define GPS_CONT_WAKE_LEAD_MS   3000u
#define GPS_PWR_ON_DELAY_MS     1000u
#define GPS_ZERO_RETRY_MS       30000u  /* 上电后连续0字节多久判定模块没起来（给足冷启动时间） */
#define GPS_ZERO_RETRY_MAX      1       /* 单轮最多断电重上电次数 */
#define GPS_RESTART_OFF_MS      1000u   /* 重试时让模块真正断电，计入原搜星期限 */
#define GPS_UART_BAUD           9600u
#define GPS_MIN_BATTERY_PCT     30u

/* 调度 */
#define RADIO_WAKE_LEAD_SEC     3u
#define TX_SILENCE_SEC          (4u * 3600u)
#define TX_RECOVERY_ATTEMPTS    3u
#define LINK_SILENCE_REBOOT_SEC (2u * 3600u)
#define DRIFT_CONVERGE_TOL      30
#define DRIFT_SAMPLE_MAX        300
#define TX_COUNT_MAX            999
#define TX_COUNT_ENABLE         1

#define MY_RTC_MAGIC            0xA5B6C7DBu

/* 硬件引脚 */
#define VEXT_CTRL    36   /* Vext 板载外设总电源（低电平开），与参考项目 initOLED() 一致 */
#define VGNSS_CTRL   34
#define GPS_ENABLE_PIN 42  /* V4 GNSS_RESET_N, preserve V3 enable polarity */
#if defined(WIFI_LORA_32_V4)
  #define GPS_WAKE_PIN 40
  #define GPS_PPS_PIN  41
  #define GPS_RX_PIN 39
  #define GPS_TX_PIN 38
#else
  #define GPS_RX_PIN 17
  #define GPS_TX_PIN 18
#endif
#define VBAT_CTRL_PIN 37
#define VBAT_READ_PIN 1

#define TIME_HOUR_END 23

/* ============================== 全局状态 ============================== */
char deviceName[32] = DEFAULT_DEVICE_NAME;
char configStr[64]   = DEFAULT_CONFIG_STR;
char centerStr[64]   = "";

static int32_t centerLat1e5 = 0;
static int32_t centerLng1e5 = 0;
static uint8_t centerValid  = 0;

static uint8_t sendModeVal   = 0;
static uint8_t debugEnabled  = 1;
static uint8_t currentTxPower = 10;      /* STM32 DEFAULT_PWR */
static uint32_t currentFreqHz = DEFAULT_FREQ_HZ;
static uint8_t deviceCount    = 30;
static uint8_t cachedBatteryPercent = BATTERY_VAL;

static uint32_t tx_count = 0;
static uint8_t  loraTxMax = LORA_TX_MAX;  /* 运行时单帧空口上限，默认56；txlen 指令可设24~48 */
static uint32_t bootTxRounds = 0;
static uint32_t gpsExtendMin = GPS_EXT_DEFAULT_MIN;
static uint8_t gpsPre5Enabled = 0u; /* persisted opt-in, never written by a fix */
static uint8_t briefEnabled = 0u;   /* 0=full coords + full timestamp (default), 1=compact report */
static uint32_t gpsSearchMaxMs = (uint32_t)GPS_SEARCH_DEFAULT_MIN * 60000UL;

/* 对时锚点 */
static uint8_t  timeSyncedFlag = 0;
static uint32_t syncedTimestamp = 0;
static uint32_t syncedRtcSec = 0;
static uint32_t anchorRtcSec = 0;
static uint32_t anchorTimestamp = 0;
static int32_t  rtcDriftPerHour = 0;
static uint8_t  driftConverged = 0;
static int32_t  lastDriftSample = 0;

static char     lastSyncRelay[8] = "";
static uint8_t  lastSyncRelaySeen = 0;

/* 待上报标志 */
static uint8_t configNeedReport = 0;
static uint8_t centerNeedReport = 0;
static uint8_t readInfoNeedReport = 0;
static uint8_t readInfoValue = 0;
static uint8_t rxStatBothNeeded = 0;
static uint8_t comAckNeedReport = 0;
static char    comAckCmd[16] = "";
static char    comAckVal[sizeof(deviceName)] = "";

static uint8_t  lastRxRssi = 0;
static uint8_t  lastRxSnr  = 0;
static uint8_t  lastRxSeen = 0;
static uint8_t  gpsWaitReport = 0;
static uint16_t gpsContTotalMin = 0;

static uint32_t rxWinCount = 0;
static uint32_t rxOkCount = 0;
static uint32_t rxCrcErrCount = 0;
static uint32_t txFailCount = 0;

static uint8_t  txFailSkipWindow = 0;
static uint8_t  txTimeoutNeedReport = 0;
static uint32_t txTimeoutSourceCount = 0;

static uint32_t linkLastRtc = 0;
static uint32_t linkSilentSec = 0;
static uint8_t  linkPollReady = 0;
static uint8_t  linkWasEnabled = 0;
static uint8_t  linkRecoveryStep = 0;

/* gpsExtLimit != 0 keeps GNSS alive through the scheduled TX and RX.
 * A latched fix belongs only to this power cycle. Deadlines use elapsed ticks. */
static GpsSignal gpsSignal;
static char gpsPreStatus[GPS_STATUS_SIZE];
static uint8_t gpsNoSignalStop;
static uint32_t gpsSearchStart, gpsExtStart, gpsExtLimit, gpsLatchedSec;
static uint8_t gpsLatched;
static uint8_t  gpsPreSearched = 0;
static uint8_t  gpsPreFixOk = 0;
static uint32_t gpsPreSec = 0;
static uint32_t gpsPreBytes = 0;

static uint32_t periodicLastRtc = 0;
static uint8_t  periodicSeen = 0;

static uint8_t  fastStartRounds = 3;
static uint8_t  loraInitialized = 0;
static uint8_t  windowPrintOff = 0;

static char     bootRstCause[8] = "POR";
static uint8_t  bootRstPending = 0;

/* ============================== RTC 保持量 ============================== */
RTC_DATA_ATTR uint32_t rtcMagic = 0;
/* Deep sleep retains this raw RTC anchor; downlink time corrections never touch it. */
RTC_DATA_ATTR uint32_t lastTxDoneRtc = 0;
RTC_DATA_ATTR uint32_t rtcSecAcc = 0;      /* 冷启动以来累计秒（含深睡） */
RTC_DATA_ATTR uint32_t rtcSyncedTs = 0;
RTC_DATA_ATTR uint32_t rtcSyncedSec = 0;
RTC_DATA_ATTR uint8_t  rtcTimeSynced = 0;
RTC_DATA_ATTR uint32_t rtcAnchorSec = 0;
RTC_DATA_ATTR uint32_t rtcAnchorTs = 0;
RTC_DATA_ATTR int32_t  rtcDrift = 0;
RTC_DATA_ATTR uint8_t  rtcDriftConv = 0;
RTC_DATA_ATTR int32_t  rtcLastDrift = 0;
RTC_DATA_ATTR uint32_t rtcTxCount = 0;
RTC_DATA_ATTR uint32_t rtcBootRounds = 0;
RTC_DATA_ATTR uint8_t  rtcFastRounds = 3;
RTC_DATA_ATTR uint32_t rtcNextTx = 0;
RTC_DATA_ATTR uint32_t rtcPeriodicLast = 0;
RTC_DATA_ATTR uint8_t  rtcPeriodicSeen = 0;
RTC_DATA_ATTR uint32_t rtcLinkLast = 0;
RTC_DATA_ATTR uint32_t rtcLinkSilent = 0;
RTC_DATA_ATTR uint8_t  rtcLinkPoll = 0;
RTC_DATA_ATTR uint8_t  rtcLinkWasEn = 0;
RTC_DATA_ATTR uint8_t  rtcLinkStep = 0;
RTC_DATA_ATTR char     rtcLastRelay[8] = "";
RTC_DATA_ATTR uint8_t  rtcLastRelaySeen = 0;
RTC_DATA_ATTR uint32_t rtcRxWin = 0;
RTC_DATA_ATTR uint32_t rtcRxOk = 0;
RTC_DATA_ATTR uint32_t rtcRxCrc = 0;
RTC_DATA_ATTR uint32_t rtcTxFail = 0;
RTC_DATA_ATTR int32_t rtcPreLat = 0, rtcPreLng = 0;
RTC_DATA_ATTR uint8_t  rtcPreSearched = 0;
RTC_DATA_ATTR uint8_t  rtcPreFixOk = 0;
RTC_DATA_ATTR uint32_t rtcPreSec = 0;
RTC_DATA_ATTR uint32_t rtcPreBytes = 0;
RTC_DATA_ATTR char rtcPreStatus[GPS_STATUS_SIZE] = "";
RTC_DATA_ATTR uint8_t  rtcBootRstPending = 0;
RTC_DATA_ATTR uint32_t rtcDaySearchMs = 0;   /* 当天累计搜星毫秒（跨深睡保持） */
RTC_DATA_ATTR uint32_t rtcDaySearchDay = 0;  /* 累计所属天序号（Unix秒/86400） */

/* ============================== 前向声明 ============================== */
static void OnMaster(void);
static void parse_rx_message(uint8_t *buf, uint8_t len);
static void openRxWindow(void);
static void reportPendingMessages(void);
static bool loraTx(const char *msg, uint8_t txMode);
static void loraInit(void);
static void loraSleep(void);
static void calcNextTxTime(void);
static void scheduleAfterSync(void);
static void gpsTask(void);
static void sendGpsPositionMessage(uint8_t hasFix, uint8_t txMode,
                                   uint32_t searchSec, uint32_t rxBytes,
                                   const char *status);
static void gpsPumpRadio(void);
static void gpsRadioDelay(uint32_t ms);
static uint8_t gpsFinishExtension(uint8_t periodic);
static void gpsPowerOn(void);
static void gpsPowerOff(void);
static uint8_t gpsWaitForFix(uint32_t minMs, uint32_t timeoutMs);
static void gpsAddSearchTime(uint32_t ms);
static uint8_t gpsSearchAndReport(uint8_t useGpsType);
static void gpsPreSearch(void);
static uint8_t gpsRunContinuous(uint16_t totalMin, uint8_t useGpsType);
static uint8_t getBatteryPercent(void);
static void enterSleepUntil(uint32_t wakeRtc);
static uint8_t gpsBatteryOk(void);

/* ============================== 通用工具 ============================== */
static uint16_t loraCrc16(const uint8_t *data, uint16_t len) {
  uint16_t crc = 0xFFFFu;
  for (uint16_t i = 0; i < len; ++i) {
    crc ^= (uint16_t)data[i] << 8;
    for (uint8_t b = 0; b < 8u; ++b)
      crc = (crc & 0x8000u) ? (uint16_t)((crc << 1) ^ 0x1021u) : (uint16_t)(crc << 1);
  }
  return crc;
}

/* 本地单调秒（深睡期间连续，等价 STM32 RTC 秒计数器） */
static uint32_t rtcRead(void) {
  return rtcSecAcc + millis() / 1000u;
}

static bool txGuardDue(uint32_t now) {
  return now - lastTxDoneRtc >= TX_SILENCE_SEC;
}

static uint32_t txBoundWake(uint32_t now, uint32_t target) {
  uint32_t elapsed = now - lastTxDoneRtc;
  if (elapsed >= TX_SILENCE_SEC) return now;
  if ((int32_t)(target - now) <= 0) return target;
  uint32_t left = TX_SILENCE_SEC - elapsed;
  return target - now > left ? now + left : target;
}

/* Use the existing hardware-backed task watchdog. Only the loop task feeds
 * itself; no extra timer, polling task or wake from deep sleep is required. */
static bool loopWatchActive = false;
static void startLoopWatch(void) {
  if (esp_task_wdt_status(NULL) == ESP_ERR_INVALID_STATE) {
    esp_task_wdt_config_t config = {};
    config.timeout_ms = 10000u;
    config.trigger_panic = true;
    esp_task_wdt_init(&config);
  }
  if (esp_task_wdt_status(NULL) != ESP_OK) enableLoopWDT();
  loopWatchActive = esp_task_wdt_status(NULL) == ESP_OK;
  if (!loopWatchActive) Serial.printf("[WDT] loop not subscribed\r\n");
}

static void serviceLoopWatch(void) {
  static uint32_t last = 0;
  if (!loopWatchActive) return;
  uint32_t now = millis();
  if (now - last >= 750u) {
    last = now;
    esp_task_wdt_reset();
  }
}

static uint32_t getCurrentTimestamp(void) {
  uint32_t nowRtc = rtcRead();
  if (!timeSyncedFlag) return nowRtc;
  uint32_t localDelta = nowRtc - syncedRtcSec;
  if (driftConverged && rtcDriftPerHour)
    return syncedTimestamp + (uint32_t)((uint64_t)localDelta * 3600u /
                                       (uint32_t)(3600 + rtcDriftPerHour));
  return syncedTimestamp + localDelta;
}

/* 绝对时间戳 -> 本地 RTC 秒（深睡唤醒目标） */
static uint32_t rtcForTimestamp(uint32_t ts) {
  if (!timeSyncedFlag) return ts;
  uint32_t realDelta = ts - syncedTimestamp;
  uint32_t localDelta = realDelta;
  if (driftConverged && rtcDriftPerHour && realDelta < 0x80000000u)
    localDelta = (uint32_t)((uint64_t)realDelta *
                            (uint32_t)(3600 + rtcDriftPerHour) / 3600u);
  return syncedRtcSec + localDelta;
}

static uint32_t getTodaySecond(void) {
  return getCurrentTimestamp() % 86400u;
}

static uint8_t isLeapYear(uint16_t year) {
  return ((year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)) ? 1 : 0;
}

static void formatTimestamp(uint32_t ts, char *buf, uint8_t len) {
  uint32_t sec = ts % 60; ts /= 60;
  uint32_t min = ts % 60; ts /= 60;
  uint32_t hour = ts % 24; ts /= 24;

  uint16_t year = 1970;
  uint8_t month = 1;
  uint8_t day = 1;

  while (1) {
    uint16_t diy = isLeapYear(year) ? 366 : 365;
    if (ts < diy) break;
    ts -= diy;
    year++;
  }
  uint8_t dim[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
  if (isLeapYear(year)) dim[1] = 29;
  while (month <= 12) {
    if (ts < dim[month - 1]) break;
    ts -= dim[month - 1];
    month++;
  }
  day = (uint8_t)(ts + 1);
  snprintf(buf, len, "%04d-%02d-%02d %02d:%02d:%02d",
           year, month, day, (unsigned)hour, (unsigned)min, (unsigned)sec);
}

static uint16_t timestampYear(uint32_t ts) {
  uint32_t days = ts / 86400u;
  uint16_t year = 1970;
  while (days >= (isLeapYear(year) ? 366u : 365u)) {
    days -= isLeapYear(year) ? 366u : 365u;
    year++;
  }
  return year;
}

/* ============================== base62 时间窗 ============================== */
static const char TIME_DICT[] =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

static void getConfigFieldStrFrom(const char *src, uint8_t idx,
                                  char *out, uint8_t outLen) {
  const char *p = src;
  const char *end;
  uint8_t i;

  out[0] = '\0';
  for (i = 0; i < idx; i++) {
    p = strchr(p, ',');
    if (p == NULL) return;
    p++;
  }
  end = strchr(p, ',');
  if (end == NULL) end = p + strlen(p);
  if ((uint8_t)(end - p) >= outLen) end = p + outLen - 1;
  memcpy(out, p, (size_t)(end - p));
  out[end - p] = '\0';
}

static void getConfigFieldStr(uint8_t idx, char *out, uint8_t outLen) {
  getConfigFieldStrFrom(configStr, idx, out, outLen);
}

static int16_t twoCharToIndex(const char *s) {
  const char *p0, *p1;
  if (s == NULL || s[0] == '\0' || s[1] == '\0') return -1;
  p0 = strchr(TIME_DICT, s[0]);
  p1 = strchr(TIME_DICT, s[1]);
  if (p0 == NULL || p1 == NULL) return -1;
  return (int16_t)((p0 - TIME_DICT) * 62 + (p1 - TIME_DICT));
}

static uint8_t configTimeFieldValid(const char *f) {
  if (f == NULL) return 0;
  if (f[0] == '\0' || f[1] == '\0' || f[2] != '\0') return 0;
  if (strchr(TIME_DICT, f[0]) == NULL || strchr(TIME_DICT, f[1]) == NULL) return 0;
  return (twoCharToIndex(f) >= 0 && twoCharToIndex(f) <= 275) ? 1 : 0;
}

static uint8_t timeIdxToRange(int16_t idx, uint8_t *startHour, uint8_t *endHour) {
  int16_t base = 0;
  uint8_t s;
  if (idx < 0 || idx > 275) return 0;
  for (s = 0; s < TIME_HOUR_END; s++) {
    int16_t cnt = (int16_t)(TIME_HOUR_END - s);
    if (idx < base + cnt) {
      *startHour = s;
      *endHour   = (uint8_t)(s + 1 + (idx - base));
      return 1;
    }
    base += cnt;
  }
  return 0;
}

static int16_t getConfigWorkStartIdx(void) {
  char f[8];
  getConfigFieldStr(1, f, sizeof(f));
  return twoCharToIndex(f);
}

static int16_t getConfigGpsEndIdx(void) {
  char f[8];
  getConfigFieldStr(2, f, sizeof(f));
  return twoCharToIndex(f);
}

static uint32_t getConfigIntervalSec(void) {
  uint32_t min = (uint32_t)atoi(configStr);
  static uint8_t warned = 0;
  if (min == 0) {
    min = 1;
    if (!warned) { warned = 1; Serial.printf("[CFG] 周期无效，按1分钟\r\n"); }
  } else if (min > 60) {
    if (!warned) { warned = 1; Serial.printf("[CFG] 周期>60，按60\r\n"); }
    min = 60;
  }
  return min * 60u;
}

static uint8_t isInGpsWorkWindowAt(uint32_t ts) {
  uint8_t s, e;
  uint32_t hour;
  if (!timeSyncedFlag) return 0;
  if (!timeIdxToRange(getConfigGpsEndIdx(), &s, &e)) return 0;
  if (e == TIME_HOUR_END) e = 24;
  hour = (ts % 86400u) / 3600u;
  return ((hour >= s) && (hour < e)) ? 1u : 0u;
}

static uint8_t isInGpsWorkWindow(void) {
  return isInGpsWorkWindowAt(getCurrentTimestamp());
}

static uint8_t gpsNeededTimelyAt(uint32_t ts) {
  if (!gpsBatteryOk() || gpsWaitReport) return 0;
  return isInGpsWorkWindowAt(ts);
}

static void printTimeWindows(const char *tag) {
  uint8_t s0, e0, s1, e1;
  if (timeIdxToRange(getConfigWorkStartIdx(), &s0, &e0) &&
      timeIdxToRange(getConfigGpsEndIdx(), &s1, &e1)) {
    Serial.printf("%s 工作=%u-%u GPS=%u-%u\r\n", tag,
                  s0, (e0 == TIME_HOUR_END) ? 24u : e0,
                  s1, (e1 == TIME_HOUR_END) ? 24u : e1);
  } else {
    Serial.printf("%s 时间窗无效\r\n", tag);
  }
}

/* 设备序号/时隙 */
static uint8_t getDeviceIndex(void) {
  char *dash = strchr(deviceName, '-');
  if (dash != NULL) return (uint8_t)atoi(dash + 1);
  return 0;
}

static uint32_t getSlotOffsetSec(uint32_t intervalSec) {
  uint8_t index = getDeviceIndex();
  if (deviceCount == 0) return 0;
  index = (uint8_t)(index % deviceCount);
  return (uint32_t)index * intervalSec / deviceCount;
}

/* ============================== NVS 持久化 ============================== */
static Preferences prefs;

static void loadNvsAll(void) {
  prefs.begin("send433", true);
  String n = prefs.getString("name", "");
  if (n.length() > 0 && n.length() <= 5) snprintf(deviceName, sizeof(deviceName), "%s", n.c_str());
  String c = prefs.getString("config", "");
  if (c.length() > 0 && c.length() < (int)sizeof(configStr)) snprintf(configStr, sizeof(configStr), "%s", c.c_str());
  String ctr = prefs.getString("center", "");
  if (ctr.length() > 0 && ctr.length() < (int)sizeof(centerStr)) {
    snprintf(centerStr, sizeof(centerStr), "%s", ctr.c_str());
    const char *comma = strchr(centerStr, ',');
    if (comma != NULL) {
      centerLat1e5 = (int32_t)(atof(centerStr) * 100000.0);
      centerLng1e5 = (int32_t)(atof(comma + 1) * 100000.0);
      centerValid = 1;
    }
  }
  currentFreqHz  = prefs.getUInt("freq", DEFAULT_FREQ_HZ);
  currentTxPower = (uint8_t)prefs.getUInt("txpwr", currentTxPower);
  deviceCount    = (uint8_t)prefs.getUInt("devcnt", deviceCount);
  sendModeVal    = (uint8_t)prefs.getUInt("sendmode", sendModeVal);
  debugEnabled   = (uint8_t)prefs.getUInt("debug", debugEnabled);
  gpsSearchMaxMs = prefs.getUInt("search", gpsSearchMaxMs);
  uint32_t extra = prefs.getUInt("extendtime", GPS_EXT_DEFAULT_MIN);
  gpsExtendMin = extra <= GPS_EXT_MAX_MIN ? extra : GPS_EXT_DEFAULT_MIN;
  gpsPre5Enabled = prefs.getUInt("pre5", 0u) == 1u;
  briefEnabled = prefs.getUInt("brief", 0u) == 1u;
  prefs.end();

  if (currentFreqHz < 400000000UL || currentFreqHz > 960000000UL)
    currentFreqHz = DEFAULT_FREQ_HZ;
  if (currentTxPower < 1 || currentTxPower > 22) currentTxPower = 10;
  if (deviceCount < 1 || deviceCount > 60) deviceCount = 30;
  if (gpsSearchMaxMs < (uint32_t)GPS_SEARCH_MIN_MIN * 60000UL ||
      gpsSearchMaxMs > (uint32_t)GPS_SEARCH_MAX_MIN * 60000UL)
    gpsSearchMaxMs = (uint32_t)GPS_SEARCH_DEFAULT_MIN * 60000UL;
}

static void saveStr(const char *key, const char *val) {
  prefs.begin("send433", false);
  prefs.putString(key, val);
  prefs.end();
}

static bool saveUInt(const char *key, uint32_t val) {
  if (!prefs.begin("send433", false)) return false;
  size_t written = prefs.putUInt(key, val);
  prefs.end();
  return written == sizeof(val);
}

/* ============================== 电池 ============================== */
static uint8_t getBatteryPercent(void) {
  analogReadResolution(12);
  pinMode(VBAT_CTRL_PIN, OUTPUT);
#if defined(WIFI_LORA_32_V4)
  const int onLevel = HIGH, offLevel = LOW;
#else
  const int onLevel = LOW, offLevel = HIGH;
#endif
  digitalWrite(VBAT_CTRL_PIN, onLevel);
  delay(10);
  uint32_t sum = 0;
  for (int i = 0; i < 8; ++i) {
    sum += analogReadMilliVolts(VBAT_READ_PIN);
    delay(5);
  }
  digitalWrite(VBAT_CTRL_PIN, offLevel);
  uint32_t mv = sum / 8u;
  uint32_t bat_mv = mv * 52u / 10u;   /* Heltec 5.2 倍分压 */

  uint8_t percent;
  if (bat_mv >= 4200)      percent = 99;
  else if (bat_mv >= 4000) percent = 80 + (bat_mv - 4000) * 19 / 200;
  else if (bat_mv >= 3700) percent = 50 + (bat_mv - 3700) * 30 / 300;
  else if (bat_mv >= 3500) percent = 20 + (bat_mv - 3500) * 30 / 200;
  else if (bat_mv >= 3300) percent = (bat_mv - 3300) * 20 / 200;
  else                     percent = 0;

  if (percent > 99) percent = 99;
  Serial.printf("[BAT] %lu.%02luV %u%%\r\n", (unsigned long)(bat_mv / 1000),
                (unsigned long)((bat_mv % 1000) / 10), percent);
  return percent;
}

static uint8_t gpsBatteryOk(void) {
  if (debugEnabled) return 1u;
  return cachedBatteryPercent >= GPS_MIN_BATTERY_PCT;
}

/* ============================== 深睡 ============================== */
static void enterSleepUntil(uint32_t wakeRtc) {
  uint32_t nowRtc = rtcRead();
  wakeRtc = txBoundWake(nowRtc, wakeRtc);
  if ((int32_t)(wakeRtc - nowRtc) <= 2) return;

  uint32_t sleepSec = wakeRtc - nowRtc;
  gpsPowerOff();
  if (loraInitialized) Radio.Sleep();
  Serial.flush();

  /* 深睡期间本地秒精确推进到目标（RTC 定时器唤醒） */
  if (esp_sleep_enable_timer_wakeup((uint64_t)sleepSec * 1000000ULL) != ESP_OK) {
    Serial.printf("[SLEEP] no wake timer, restart\r\n");
    ESP.restart();
    return;
  }
  rtcSecAcc = wakeRtc;
  esp_deep_sleep_start();
}

/* ============================== 射频 ============================== */
static volatile uint8_t txDoneFlag = 0;
static volatile uint8_t rxDoneFlag = 0;
static volatile uint8_t rxTimeoutFlag = 0;
static volatile uint8_t rxErrorFlag = 0;

static uint8_t rxBuf[RX_LEN];
static volatile uint16_t rxLen = 0;
static volatile int16_t  rxRssi = 0;
static volatile int8_t   rxSnr = 0;

static void OnTxDone(void) { txDoneFlag = 1; }
static void OnTxTimeout(void) { txDoneFlag = 2; }

static void OnRxDone(uint8_t *payload, uint16_t size, int16_t rssi, int8_t snr) {
  if (size > RX_LEN) size = RX_LEN;
  memcpy(rxBuf, payload, size);
  rxLen = size;
  rxRssi = rssi;
  rxSnr = snr;
  rxDoneFlag = 1;
  Radio.Sleep();
}

static void OnRxTimeout(void) { rxTimeoutFlag = 1; Radio.Sleep(); }
static void OnRxError(void)   { rxErrorFlag = 1; Radio.Sleep(); }

static RadioEvents_t radioEvents;

/* SX126x coderate 编码：1=4/5, 2=4/6, 3=4/7, 4=4/8。
 * esp32_centen_433 用 LORA_CR_4_8(=4)，本机必须同为 4，
 * 之前写 3 是 4/7，和中继 CodingRate 不一致，会导致收到的
 * 帧头长度/CRC 解析错位（表现为 SW CRC error）。 */
#define LORA_CODING_RATE 4u

/* 每次进接收前都重设一次：SetTxConfig 会把 packet params 改成
 * payloadLen=0xFF / 发送态，接收前必须复位成接收态。 */
static void applyRxConfig(void) {
  Radio.SetRxConfig(MODEM_LORA, 0, 11, LORA_CODING_RATE, 0, 8, 0, 0, 0,
                    false, 0, 0, false, false);
}

static void applyTxConfig(void) {
  Radio.SetTxConfig(MODEM_LORA, currentTxPower, 0, 0, 11, LORA_CODING_RATE, 8,
                    false, false, 0, 0, false, 3000);
}

static void loraInit(void) {
  if (loraInitialized) return;

  radioEvents.TxDone    = OnTxDone;
  radioEvents.TxTimeout = OnTxTimeout;
  radioEvents.RxDone    = OnRxDone;
  radioEvents.RxTimeout = OnRxTimeout;
  radioEvents.RxError   = OnRxError;

  Radio.Init(&radioEvents);
  Radio.SetChannel(currentFreqHz);
  /* 私有同步字 0x1424，与 esp32_centen_433 的 SetPublicNetwork(false) 一致 */
  Radio.SetPublicNetwork(false);
  /* SF11 / BW125 / CR4-8 / 前导码8 / 硬件CRC关（软件CRC） */
  applyRxConfig();
  applyTxConfig();
  Radio.Sleep();

  loraInitialized = 1;
  Serial.printf("[LoRa] %luM SF11 BW125 CR4-8 功率=%u\r\n",
                (unsigned long)(currentFreqHz / 1000000UL), currentTxPower);
}

static void loraSleep(void) {
  if (!loraInitialized) return;
  Radio.Sleep();
  loraInitialized = 0;
}

static void txCountNext(void) {
  tx_count++;
  if (tx_count > TX_COUNT_MAX) tx_count = 1;
  bootTxRounds++;
  if (tx_count > 20) windowPrintOff = 1;
}

/* Radio.Init calls SX126xReset and reattaches DIO1. Stop any driver timers
 * left by a missed IRQ before reinitializing their linked-list entries. */
static void rebuildRadio(void) {
  serviceLoopWatch();
  if (loraInitialized) {
    TimerStop(&TxTimeoutTimer);
    TimerStop(&RxTimeoutTimer);
    loraSleep();
  }
  txDoneFlag = 0; rxDoneFlag = 0; rxTimeoutFlag = 0; rxErrorFlag = 0;
  loraInit();
}

static bool tryTx(uint8_t *data, uint8_t size) {
  txDoneFlag = 0;
  serviceLoopWatch();
  Radio.Standby();
  applyTxConfig();
  Radio.Send(data, size);
  uint32_t start = millis();
  while (!txDoneFlag) {
    gpsPumpRadio();
    Radio.IrqProcess();
    if (txDoneFlag) break;
    if (millis() - start >= TX_DONE_WAIT_MS) break;
    serviceLoopWatch();
    delay(1);
  }
  bool done = txDoneFlag == 1;
  txDoneFlag = 0;
  if (done) lastTxDoneRtc = rtcRead();
  return done;
}

/* SX1262 uses the normal cold-start TX path. The next periodic wake
 * initializes it again, so a missed IRQ needs no rebuild or warning here. */
static bool sendPreFixOnce(uint8_t *frame, uint8_t size) {
  loraInit();
  bool done = !txGuardDue(rtcRead()) && tryTx(frame, size);
  if (!done) TimerStop(&TxTimeoutTimer);
  loraSleep();
  Serial.printf("[PRE5] TX=%u, radio asleep\r\n", (unsigned)done);
  return done;
}

static bool loraTx(const char *msg, uint8_t txMode) {
  const uint8_t withRx = (txMode == TX_PERIODIC);
  char frame[TX_LEN];
  const char *out = msg;

  /* debug=0：裁掉帧尾计数段 */
  if (TX_COUNT_ENABLE && !debugEnabled) {
    size_t n;
    strncpy(frame, msg, sizeof(frame) - 1u);
    frame[sizeof(frame) - 1u] = '\0';
    n = strlen(frame);
    if (n >= 2u && frame[n - 1u] == '|') {
      char *cut;
      frame[n - 1u] = '\0';
      cut = strrchr(frame, '|');
      if (cut != NULL) *(cut + 1) = '\0';
      else frame[n - 1u] = '|';
      out = frame;
    }
  }

  uint8_t txbuf[LORA_TX_MAX + 4u];
  uint32_t len = strlen(out);
  if (len > (uint32_t)loraTxMax - 3u) len = (uint32_t)loraTxMax - 3u;
  memcpy(txbuf, out, len);
  txbuf[len] = 0;
  uint16_t crc = loraCrc16(txbuf, (uint16_t)(len + 1u));
  txbuf[len + 1u] = (uint8_t)(crc & 0xFFu);
  txbuf[len + 2u] = (uint8_t)(crc >> 8);
  if (txMode == TX_PRE_FIX) return sendPreFixOnce(txbuf, (uint8_t)(len + 3u));

  bool recovery = txGuardDue(rtcRead());
  unsigned attempts = recovery ? TX_RECOVERY_ATTEMPTS : 1u;
  if (recovery) {
    rebuildRadio();
    gpsRadioDelay(RADIO_WAKE_LEAD_SEC * 1000u);
  }
  for (;;) {
    if (tryTx(txbuf, (uint8_t)(len + 3u))) break;
    if (withRx) ++txFailCount;
    --attempts;
    Serial.printf("[RF] TX failed seq=%lu attempts-left=%u\r\n",
                  (unsigned long)tx_count, attempts);
    if (!attempts && recovery) {
      Serial.flush();
      ESP.restart();
      return false;
    }
    rebuildRadio();
    if (!attempts) {
      /* Do not turn a failed diagnostic into an endless cold boot loop. */
      if (!withRx) return false;
      txTimeoutSourceCount = tx_count;
      txTimeoutNeedReport = txFailSkipWindow = 1u;
      return false;
    }
    gpsRadioDelay(RADIO_WAKE_LEAD_SEC * 1000u + esp_random() % 701u);
  }
  if (withRx) {
    txFailSkipWindow = 0;
    rxDoneFlag = 0; rxTimeoutFlag = 0; rxErrorFlag = 0;
  }
  if (!windowPrintOff)
    Serial.printf("[TX] %luB: %s\r\n", (unsigned long)(len + 3u), out);
  return true;
}

/* 接收窗口：single 模式，最多收一帧；CRC 错误直接结束 */
static void openRxWindow(void) {
  if (txFailSkipWindow) {
    txFailSkipWindow = 0;
    Serial.printf("[TX] 上帧失败，跳过接收窗口\r\n");
    rxDoneFlag = 0; rxTimeoutFlag = 0; rxErrorFlag = 0;
    return;
  }
  rxWinCount++;
  uint32_t start = millis();

  for (;;) {
    uint32_t spent = millis() - start;
    if (spent >= RX_WINDOW_MS) break;

    if (!windowPrintOff)
      Serial.printf("[RX] 开窗(第%lu轮)\r\n", (unsigned long)bootTxRounds);

    /* 起窗前重设接收态配置（上一次发送的 Tx packet params 会残留） */
    if (rxDoneFlag == 0 && rxTimeoutFlag == 0 && rxErrorFlag == 0) {
      applyRxConfig();
      Radio.Rx(RX_WINDOW_MS - spent);
    }

    while (rxDoneFlag == 0 && rxTimeoutFlag == 0 && rxErrorFlag == 0) {
      gpsPumpRadio();
      Radio.IrqProcess();
      serviceLoopWatch();
      if ((uint32_t)(millis() - start) > RX_IRQ_GUARD_MS) {
        if (!rxDoneFlag && !rxTimeoutFlag && !rxErrorFlag) rebuildRadio();
        break;
      }
      delay(1);
    }

    if (rxDoneFlag) break;
    if (rxErrorFlag) {
      rxCrcErrCount++;
      rxErrorFlag = 0;
      if (!windowPrintOff) Serial.printf("[RX] 硬件错误，重开\r\n");
      continue;
    }
    rxTimeoutFlag = 0;
    break;
  }

  if (rxDoneFlag) {
    uint8_t local[RX_LEN];
    uint8_t size = (uint8_t)rxLen;
    uint8_t rssi = (uint8_t)rxRssi;
    int8_t  snr  = rxSnr;

    rxDoneFlag = 0;
    lastRxRssi = rssi;
    lastRxSnr  = (uint8_t)snr;
    lastRxSeen = 1;
    rxOkCount++;

    if (size > RX_LEN) size = RX_LEN;
    memcpy(local, rxBuf, size);

    if (size >= 4u) {
      uint16_t want = loraCrc16(local, (uint16_t)(size - 2u));
      uint16_t got = (uint16_t)local[size - 2u] |
                     ((uint16_t)local[size - 1u] << 8);
      if (want != got) {
        rxCrcErrCount++;
        if (!windowPrintOff) {
          char hex[3u * 16u + 1u];
          size_t hp = 0;
          for (uint8_t i = 0; i < size && i < 16u; i++) {
            int w = snprintf(hex + hp, sizeof(hex) - hp, "%02X ", local[i]);
            if (w <= 0) break;
            hp += (size_t)w;
          }
          int nulPos = -1;
          for (uint8_t i = 0; i < size; i++) {
            if (local[i] == 0u) { nulPos = (int)i; break; }
          }
          Serial.printf("[RX] SW CRC error n=%u want=%04X got=%04X rssi=%d snr=%d nul=%d: %s\r\n",
                        size, want, got, (int)rssi - 256, (int)snr, nulPos, hex);
        }
        return;
      }
      size -= 2u;
    } else {
      rxCrcErrCount++;
      if (!windowPrintOff) Serial.printf("[RX] SW CRC error (short)\r\n");
      return;
    }

    if (size < RX_LEN) local[size] = '\0';
    else local[RX_LEN - 1] = '\0';

    if (!windowPrintOff)
      Serial.printf("[RX] len=%d RSSI=%d SNR=%d: %s\r\n",
                    size, (int)rssi - 256, (int)snr, (char *)local);

    parse_rx_message(local, size);
  }
}

/* ============================== 调度相关全局 ============================== */
static uint32_t nextTxTimestamp = 0;

static void markPeriodicReport(void) {
  periodicLastRtc = rtcRead();
  periodicSeen = 1u;
}

/* ============================== 上报帧 ============================== */
static void sendConfigMessage(void) {
  char tx_msg[TX_LEN];
  txCountNext();
#if TX_COUNT_ENABLE
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|%lu|",
           MSG_TYPE_CONFIG, deviceName, configStr, (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|", MSG_TYPE_CONFIG, deviceName, configStr);
#endif
  loraTx(tx_msg, 0u);
}

static void sendComAckMessage(const char *cmd, const char *val) {
  char tx_msg[TX_LEN];
  txCountNext();
#if TX_COUNT_ENABLE
  snprintf(tx_msg, sizeof(tx_msg), "8|%s|%s|%s|%lu|",
           deviceName, cmd, val, (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "8|%s|%s|%s|", deviceName, cmd, val);
#endif
  loraTx(tx_msg, 0u);
}

static void sendCenterMessage(void) {
  char tx_msg[TX_LEN];
  const char *coord = (centerStr[0] != '\0') ? centerStr : "0,0";
  txCountNext();
#if TX_COUNT_ENABLE
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|%lu|",
           MSG_TYPE_GPS, deviceName, coord, (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|", MSG_TYPE_GPS, deviceName, coord);
#endif
  loraTx(tx_msg, 0u);
}

static void sendReadInfoMessage(void) {
  char tx_msg[TX_LEN];

  if (readInfoValue == 12u) {
    sendComAckMessage("pre5", gpsPre5Enabled ? "1" : "0");
    return;
  }
  if (readInfoValue == 13u) {
    sendComAckMessage("brief", briefEnabled ? "1" : "0");
    return;
  }
  if (readInfoValue == 10u) {
    char minutes[12];
    snprintf(minutes, sizeof(minutes), "%lu", (unsigned long)gpsExtendMin);
    sendComAckMessage("extm", minutes);
    return;
  }
  if (readInfoValue == 11u) {
    /* 当天累计搜星时间 8|dev|daytm|HH:MM|cnt|，跨天清零 */
    uint32_t day = getCurrentTimestamp() / 86400u;
    if (rtcDaySearchDay != day) {
      rtcDaySearchDay = day;
      rtcDaySearchMs = 0;
    }
    uint32_t totalSec = rtcDaySearchMs / 1000u;
    uint32_t hh = totalSec / 3600u;
    uint32_t mm = (totalSec % 3600u) / 60u;
    txCountNext();
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|daytm|%02lu:%02lu|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)hh, (unsigned long)mm, (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|daytm|%02lu:%02lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)hh, (unsigned long)mm);
#endif
    loraTx(tx_msg, 0u);
    return;
  }
  if (readInfoValue > 11u) readInfoValue = 0;

  if (readInfoValue == 0) {
    uint8_t v;
    for (v = 1; v <= 11; v++) {
      readInfoValue = v;
      sendReadInfoMessage();
      if (v < 11) gpsRadioDelay(2000);
    }
    readInfoValue = 0;
    return;
  }

  if (readInfoValue == 6) {
    sendConfigMessage();
    return;
  }

  txCountNext();
  /* 默认帧 = INFO（value 4 device overview 及任何未匹配值沿用）。
   * 下面各 value 分支会覆盖 tx_msg；value 4 走末尾显式分支并保持此默认。 */
#if TX_COUNT_ENABLE
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|info|%uT|%luHZ|%ddbm|%s|%lu|",
           MSG_TYPE_READINFO, deviceName, (unsigned int)deviceCount,
           (unsigned long)(currentFreqHz / 1000000UL),
           (int)currentTxPower, DEMO_VER, (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|info|%uT|%luHZ|%ddbm|%s|",
           MSG_TYPE_READINFO, deviceName, (unsigned int)deviceCount,
           (unsigned long)(currentFreqHz / 1000000UL),
           (int)currentTxPower, DEMO_VER);
#endif
  if (readInfoValue == 1) {
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|drift|%ds/h|%lu|",
             MSG_TYPE_READINFO, deviceName, (int)rtcDriftPerHour, (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|drift|%ds/h|",
             MSG_TYPE_READINFO, deviceName, (int)rtcDriftPerHour);
#endif
  } else if (readInfoValue == 2) {
    if (lastRxSeen) {
#if TX_COUNT_ENABLE
      snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rssi|%ddBm,%d|%lu|",
               MSG_TYPE_READINFO, deviceName, (int)lastRxRssi - 256, (int)lastRxSnr,
               (unsigned long)tx_count);
#else
      snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rssi|%ddBm,%d|",
               MSG_TYPE_READINFO, deviceName, (int)lastRxRssi - 256, (int)lastRxSnr);
#endif
    } else {
#if TX_COUNT_ENABLE
      snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rssi|noRX|%lu|",
               MSG_TYPE_READINFO, deviceName, (unsigned long)tx_count);
#else
      snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rssi|noRX|", MSG_TYPE_READINFO, deviceName);
#endif
    }
  } else if (readInfoValue == 3) {
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|cent|%s|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (centerStr[0] != '\0') ? centerStr : "0,0", (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|cent|%s|",
             MSG_TYPE_READINFO, deviceName, (centerStr[0] != '\0') ? centerStr : "0,0");
#endif
  } else if (readInfoValue == 5) {
    uint32_t uidW = (uint32_t)(ESP.getEfuseMac() & 0xFFFFFFFFULL);
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|uid|%08lX|%lu|",
             MSG_TYPE_READINFO, deviceName, (unsigned long)uidW, (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|uid|%08lX|",
             MSG_TYPE_READINFO, deviceName, (unsigned long)uidW);
#endif
  } else if (readInfoValue == 7) {
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|srch|%lus|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)(gpsSearchMaxMs / 1000u), (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|srch|%lus|",
             MSG_TYPE_READINFO, deviceName, (unsigned long)(gpsSearchMaxMs / 1000u));
#endif
  } else if (readInfoValue == 8) {
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|txrx||%lu,%lu|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxWinCount, (unsigned long)rxOkCount, (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|txrx||%lu,%lu|",
             MSG_TYPE_READINFO, deviceName, (unsigned long)rxWinCount, (unsigned long)rxOkCount);
#endif
  } else if (readInfoValue == 9) {
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|err||%lu,%lu|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxCrcErrCount, (unsigned long)txFailCount, (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|err||%lu,%lu|",
             MSG_TYPE_READINFO, deviceName, (unsigned long)rxCrcErrCount, (unsigned long)txFailCount);
#endif
  } else if (readInfoValue == 4) {
    /* device overview：沿用上面预置的 INFO 默认帧 */
  } else {
    /* 兜底：未识别 value 也按 INFO 上报（tx_msg 仍是默认帧） */
  }

  loraTx(tx_msg, 0u);

  if (rxStatBothNeeded) {
    rxStatBothNeeded = 0u;
    gpsRadioDelay(2000);
    txCountNext();
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|err||%lu,%lu|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxCrcErrCount, (unsigned long)txFailCount, (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|err||%lu,%lu|",
             MSG_TYPE_READINFO, deviceName, (unsigned long)rxCrcErrCount, (unsigned long)txFailCount);
#endif
    loraTx(tx_msg, 0u);
  }
}

static void sendResetInfoMessage(void) {
  char tx_msg[TX_LEN];
  txCountNext();
#if TX_COUNT_ENABLE
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rst|rst:%s|%lu|",
           MSG_TYPE_READINFO, deviceName, bootRstCause, (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rst|rst:%s|",
           MSG_TYPE_READINFO, deviceName, bootRstCause);
#endif
  loraTx(tx_msg, 0u);
}

static void sendTxTimeoutWarning(void) {
  char tx_msg[TX_LEN];
  txCountNext();
#if TX_COUNT_ENABLE
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|txto|%lu,%lu|%lu|",
           MSG_TYPE_READINFO, deviceName, (unsigned long)TX_DONE_WAIT_MS,
           (unsigned long)txTimeoutSourceCount, (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|txto|%lu,%lu|",
           MSG_TYPE_READINFO, deviceName, (unsigned long)TX_DONE_WAIT_MS,
           (unsigned long)txTimeoutSourceCount);
#endif
  loraTx(tx_msg, 0u);
  txTimeoutNeedReport = 0u;
}

static void reportPendingMessages(void) {
  uint32_t delayMs = 5000u;

  if (txTimeoutNeedReport) {
    gpsRadioDelay(delayMs); delayMs = 2000u;
    sendTxTimeoutWarning();
  }
  if (bootRstPending) {
    gpsRadioDelay(delayMs); delayMs = 2000u;
    sendResetInfoMessage();
    bootRstPending = 0;
  }
  if (configNeedReport) {
    gpsRadioDelay(delayMs); delayMs = 2000u;
    sendConfigMessage();
    configNeedReport = 0;
  }
  if (readInfoNeedReport) {
    gpsRadioDelay(delayMs); delayMs = 2000u;
    sendReadInfoMessage();
    readInfoNeedReport = 0;
  }
  if (centerNeedReport) {
    gpsRadioDelay(delayMs); delayMs = 2000u;
    sendCenterMessage();
    centerNeedReport = 0;
  }
  if (comAckNeedReport) {
    gpsRadioDelay(delayMs);
    sendComAckMessage(comAckCmd, comAckVal);
    comAckNeedReport = 0;
  }
}

/* ============================== GPS / NMEA ============================== */
typedef struct {
  int32_t  lat;
  int32_t  lng;
  uint8_t  sats;
  uint16_t year;
  uint8_t  month;
  uint8_t  day;
  uint8_t  hour;
  uint8_t  minute;
  uint8_t  second;
} GpsFix_t;

static GpsFix_t gpsFix;
static uint8_t  gpsFixValid = 0;
static uint8_t  gpsPowerState = 0;
static uint32_t gpsRxCount = 0;     /* 本轮 UART 实际读取字节，含未定位和校验失败数据 */
static uint32_t gpsNmeaCount = 0;   /* 本轮校验通过的 NMEA 语句 */
static uint32_t gpsUartStartMs = 0;
static uint32_t gpsFixTick = 0;
static uint8_t  gpsPrintEn = 0;
static char     gpsLine[128];
static uint16_t gpsLineLen = 0;

static const uint8_t gpsDaysInMonth[12] =
    {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};

static void gpsResetSession(void)
{
  memset(&gpsSignal, 0, sizeof(gpsSignal));
  memset(&gpsFix, 0, sizeof(gpsFix));
  gpsFixValid = gpsLatched = 0;
  gpsExtLimit = 0;
}

static void gpsPowerOn(void) {
  if (gpsPowerState) return;
  gpsResetSession();
  gpsLineLen = 0;
  pinMode(VGNSS_CTRL, OUTPUT);
  pinMode(GPS_ENABLE_PIN, OUTPUT);
#if defined(WIFI_LORA_32_V4)
  /* Release WAKEUP before enabling the rail. Never drive the PPS output. */
  pinMode(GPS_WAKE_PIN, INPUT_PULLUP);
  pinMode(GPS_PPS_PIN, INPUT);
#endif
  digitalWrite(VGNSS_CTRL, LOW);
  digitalWrite(GPS_ENABLE_PIN, HIGH);
  Serial2.end();
  delay(5);
  Serial2.setRxBufferSize(1536);  /* end 后、begin 前设置 */
  Serial2.begin(GPS_UART_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);
  gpsPowerState = 1;
  gpsUartStartMs = millis();
  Serial.printf("[GPS UART] UART2 RX=%u TX=%u baud=%u ready=%u",
                GPS_RX_PIN, GPS_TX_PIN, GPS_UART_BAUD, Serial2 ? 1u : 0u);
#if defined(WIFI_LORA_32_V4)
  Serial.printf(" WAKE40=%d", digitalRead(GPS_WAKE_PIN));
#endif
  Serial.printf("\r\n");
  /* Leave any first bytes in the UART until the normal parser runs. */
  while (millis() - gpsUartStartMs < GPS_PWR_ON_DELAY_MS && Serial2.available() == 0)
    delay(5);
}

static void gpsPowerOff(void) {
  if (gpsPowerState) Serial2.end();
  pinMode(VGNSS_CTRL, OUTPUT);
  pinMode(GPS_ENABLE_PIN, OUTPUT);
  digitalWrite(GPS_ENABLE_PIN, LOW);
#if defined(WIFI_LORA_32_V4)
  pinMode(GPS_WAKE_PIN, INPUT);  /* 断电时释放上拉，避免反向供电 */
  pinMode(GPS_PPS_PIN, INPUT);
#endif
  digitalWrite(VGNSS_CTRL, HIGH);
  gpsPowerState = 0;
  gpsFixValid = 0;
  gpsLineLen = 0;
}

static int32_t nmeaToDeg(const char *v, char dir) {
  const char *dot = strchr(v, '.');
  int32_t deg = 0;
  uint32_t minE4 = 0;
  uint32_t mul = 100000;
  int32_t d;

  if (dot == NULL || dot - v < 3) return 0;

  {
    uint8_t nd = 0;
    while (v < dot - 2) {
      if (*v < '0' || *v > '9' || ++nd > 4) return 0;
      deg = deg * 10 + (*v++ - '0');
    }
  }
  v = dot - 2;
  for (d = 0; d < 2; d++) {
    if (*v < '0' || *v > '9') return 0;
    minE4 += (uint32_t)(*v++ - '0') * mul;
    mul /= 10;
  }
  if (*v == '.') v++;
  while (mul && *v >= '0' && *v <= '9') {
    minE4 += (uint32_t)(*v++ - '0') * mul;
    mul /= 10;
  }
  d = (int32_t)deg * 100000 + (int32_t)((minE4 + 3) / 6);
  if (dir == 'S' || dir == 'W') d = -d;
  return d;
}

static void deg1e5ToStr(int32_t v, char *buf) {
  uint32_t a = (v < 0) ? (uint32_t)(-v) : (uint32_t)v;
  if (v < 0) *buf++ = '-';
  snprintf(buf, 14, "%lu.%05lu",
           (unsigned long)(a / 100000UL), (unsigned long)(a % 100000UL));
}

static uint8_t parseDeg1e5(const char *s, int32_t *out) {
  int32_t  sign = 1, deg = 0;
  uint32_t frac = 0, fracMul = 100000;
  uint8_t  seenDigit = 0;

  while (*s == ' ') s++;
  if (*s == '-') { sign = -1; s++; }
  else if (*s == '+') s++;

  while (*s >= '0' && *s <= '9') { deg = deg * 10 + (*s++ - '0'); seenDigit = 1; }
  if (*s == '.') {
    s++;
    while (*s >= '0' && *s <= '9') {
      if (fracMul) {
        frac += (uint32_t)(*s - '0') * fracMul;
        fracMul /= 10;
        if (fracMul == 0 && s[1] >= '5' && s[1] <= '9') frac++;
      }
      s++;
    }
  }
  if (!seenDigit) return 0;
  while (*s == ' ') s++;
  if (*s != '\0' && *s != ',') return 0;
  *out = sign * ((int32_t)deg * 100000 + (int32_t)frac);
  return 1;
}

static uint8_t nmeaField(const char *line, uint8_t n, char *dst, uint8_t dstLen) {
  const char *p = line;
  uint8_t i = 0;

  dst[0] = '\0';
  while (n > 0) {
    p = strchr(p, ',');
    if (p == NULL) return 0;
    p++;
    n--;
  }
  while (*p != '\0' && *p != ',' && *p != '*' && i < dstLen - 1)
    dst[i++] = *p++;
  dst[i] = '\0';
  return (i > 0) ? 1 : 0;
}

static void parseNmeaLine(char *line) {
  if (strlen(line) < 10u || line[6] != ',' || !gpsChecksum(line)) return;
  if (++gpsNmeaCount == 1u)
    Serial.printf("[GPS UART] first NMEA=%.6s\r\n", line);
  if (!strncmp(line + 3, "GSV", 3) || !strncmp(line + 3, "GSA", 3)) {
    gpsObserve(&gpsSignal, line, millis());
    return;
  }
  if (!strncmp(line, "$GPGGA", 6) || !strncmp(line, "$GNGGA", 6) ||
      !strncmp(line, "$GBGGA", 6) || !strncmp(line, "$BDGGA", 6)) {
    char utc[12], lat[16], latDir[4], lng[16], lngDir[4], qual[4], sats[4];

    nmeaField(line, 1, utc, sizeof(utc));
    nmeaField(line, 2, lat, sizeof(lat));
    nmeaField(line, 3, latDir, sizeof(latDir));
    nmeaField(line, 4, lng, sizeof(lng));
    nmeaField(line, 5, lngDir, sizeof(lngDir));
    nmeaField(line, 6, qual, sizeof(qual));
    nmeaField(line, 7, sats, sizeof(sats));

    gpsFix.sats = (uint8_t)atoi(sats);
    if (qual[0] && !qual[1] && strchr("1245", qual[0]) &&
        gpsCoordinate(lat, latDir, 0) && gpsCoordinate(lng, lngDir, 1)) {
      gpsFix.lat  = nmeaToDeg(lat, latDir[0]);
      gpsFix.lng  = nmeaToDeg(lng, lngDir[0]);
      gpsFixValid = (gpsFix.lat != 0 || gpsFix.lng != 0);
      gpsFixTick  = millis();
      (void)utc;
    } else {
      gpsFixValid = 0;
    }
  } else if (!strncmp(line, "$GPRMC", 6) || !strncmp(line, "$GNRMC", 6)) {
    char status[4], spd[12], date[8], utc[16];

    nmeaField(line, 1, utc, sizeof(utc));
    nmeaField(line, 2, status, sizeof(status));
    nmeaField(line, 7, spd, sizeof(spd));
    nmeaField(line, 9, date, sizeof(date));

    if (strlen(utc) >= 6) {
      gpsFix.hour   = (uint8_t)((utc[0] - '0') * 10 + (utc[1] - '0'));
      gpsFix.minute = (uint8_t)((utc[2] - '0') * 10 + (utc[3] - '0'));
      gpsFix.second = (uint8_t)((utc[4] - '0') * 10 + (utc[5] - '0'));
    }
    if (strlen(date) == 6) {
      gpsFix.day   = (uint8_t)((date[0] - '0') * 10 + (date[1] - '0'));
      gpsFix.month = (uint8_t)((date[2] - '0') * 10 + (date[3] - '0'));
      gpsFix.year  = (uint16_t)(2000 + (date[4] - '0') * 10 + (date[5] - '0'));
    }
    (void)status;
    (void)spd;
  }
}

static uint8_t gpsFixFresh(void) {
  if (!gpsFixValid) return 0;
  if ((uint32_t)(millis() - gpsFixTick) > GPS_FIX_TTL_MS) return 0;
  return 1;
}

static uint32_t gpsUtcToTimestamp(uint16_t year, uint8_t mon, uint8_t day,
                                  uint8_t hour, uint8_t minute, uint8_t second) {
  uint32_t days = 0;
  uint16_t y;
  uint8_t m;

  for (y = 1970; y < year; y++) days += isLeapYear(y) ? 366u : 365u;
  for (m = 1; m < mon; m++) {
    days += gpsDaysInMonth[m - 1];
    if ((m == 2) && isLeapYear(year)) days += 1;
  }
  days += (uint32_t)(day - 1);
  return days * 86400u + (uint32_t)hour * 3600u +
         (uint32_t)minute * 60u + (uint32_t)second;
}

static void gpsTrySyncFromSat(void) {
  if (timeSyncedFlag) return;
  if (!gpsFixValid) return;
  if (gpsFix.year <= 2025 || gpsFix.year > 2032) return;
  if (gpsFix.month < 1 || gpsFix.month > 12 || gpsFix.day < 1 || gpsFix.day > 31) return;

  uint32_t ts = gpsUtcToTimestamp(gpsFix.year, gpsFix.month, gpsFix.day,
                                  gpsFix.hour, gpsFix.minute, gpsFix.second);
  ts += 8u * 3600u;

  uint32_t nowRtc = rtcRead();
  anchorRtcSec = nowRtc;
  anchorTimestamp = ts;
  syncedTimestamp = ts;
  syncedRtcSec = nowRtc;
  timeSyncedFlag = 1;

  char buf[24];
  formatTimestamp(ts, buf, sizeof(buf));
  Serial.printf("[SYNC] GPS北京时间=%s\r\n", buf);

  scheduleAfterSync();
}

static void gpsTask(void) {
  if (!gpsPowerState) {
    gpsLineLen = 0;
    return;
  }
  while (Serial2.available() > 0) {
    int raw = Serial2.read();
    if (raw < 0) break;
    uint8_t b = (uint8_t)raw;
    if (++gpsRxCount == 1u)
      Serial.printf("[GPS UART] first byte=0x%02X after %lums\r\n",
                    (unsigned)b, (unsigned long)(millis() - gpsUartStartMs));
    if (b == '\n') {
      if (gpsLineLen > 0) {
        gpsLine[gpsLineLen] = '\0';
        parseNmeaLine(gpsLine);
        gpsLineLen = 0;
        if (gpsExtLimit && gpsFixValid) {
          gpsLatchedSec = (gpsFixTick - gpsSearchStart + 999u) / 1000u;
          gpsLatched = 1;
          break;
        }
      }
    } else if (b != '\r') {
      if (gpsLineLen < sizeof(gpsLine) - 1) gpsLine[gpsLineLen++] = (char)b;
      else gpsLineLen = 0;
    }
  }
  gpsTrySyncFromSat();
  gpsSample(&gpsSignal, millis());
}

static void gpsPrintSearchStatus(uint32_t elapsedMs) {
  Sky sky;
  int valid = gpsSky(&gpsSignal, millis(), &sky);
  Serial.printf("[SKY] GSV=%d view=%u track=%u cn25=%u best=%u GSA=%u\r\n",
      valid, sky.visible, sky.tracked, sky.strong, sky.best, gpsSignal.gsaMode);
  char rtcBuf[24], latBuf[16], lngBuf[16];
  formatTimestamp(getCurrentTimestamp(), rtcBuf, sizeof(rtcBuf));
  deg1e5ToStr(gpsFix.lat, latBuf);
  deg1e5ToStr(gpsFix.lng, lngBuf);
  Serial.printf("[GPS] 定位=%u %s,%s 卫星=%u 耗时=%lus 收=%lu NMEA=%lu RTC=%s\r\n",
                (unsigned)gpsFixFresh(), latBuf, lngBuf, (unsigned)gpsFix.sats,
                (unsigned long)(elapsedMs / 1000u), (unsigned long)gpsRxCount,
                (unsigned long)gpsNmeaCount, rtcBuf);
}

/* 当天累计搜星时间：预搜/upgps/连续跟踪由 gpsWaitForFix 统计，
 * 续搜由 gpsFinishExtension 统计，两段不重叠。跨自然日（北京时间）清零。 */
static void gpsAddSearchTime(uint32_t ms) {
  uint32_t day = getCurrentTimestamp() / 86400u;
  if (rtcDaySearchDay != day) {
    rtcDaySearchDay = day;
    rtcDaySearchMs = 0;
  }
  rtcDaySearchMs += ms;
}

/* No-signal early-stop threshold: half of configured search time, min 2 min. */
static uint32_t gpsEmptyLimitMs(void) {
  uint32_t half = gpsSearchMaxMs / 2u;
  return half > GPS_EMPTY_MS ? half : GPS_EMPTY_MS;
}

static uint8_t gpsWaitForFix(uint32_t minMs, uint32_t timeoutMs) {
  if (!gpsBatteryOk()) return 0u;
  gpsNoSignalStop = 0;
  uint32_t startTick = millis();
  uint32_t emptyLimit = gpsEmptyLimitMs();
  uint32_t lastStatus = 0;
  uint32_t elapsed;
  uint8_t  zeroRetries = 0;

  Serial.printf("[GPS] 搜星 最短%lus 最长%lus..\r\n",
                (unsigned long)(minMs / 1000), (unsigned long)(timeoutMs / 1000));

  if (gpsPrintEn) gpsPrintSearchStatus(0);

  while (1) {
    serviceLoopWatch();
    gpsTask();
    elapsed = millis() - startTick;
    if (txGuardDue(rtcRead())) break;
    /* Only retry a silent UART. No-fix NMEA is normal traffic. Include the
     * power cycle in the original deadline and leave time for radio prep. */
    if (!gpsRxCount && elapsed >= GPS_ZERO_RETRY_MS && zeroRetries < GPS_ZERO_RETRY_MAX) {
      const uint32_t need = GPS_RESTART_OFF_MS + GPS_PWR_ON_DELAY_MS + 1000u;
      if (elapsed < timeoutMs && timeoutMs - elapsed >= need &&
          (!gpsPreSearched || nextTxTimestamp > getCurrentTimestamp() +
           RADIO_WAKE_LEAD_SEC + need / 1000u)) {
        ++zeroRetries;
        Serial.printf("[GPS UART] no bytes, power cycle %u/%u off=%ums\r\n",
                      (unsigned)zeroRetries, (unsigned)GPS_ZERO_RETRY_MAX, GPS_RESTART_OFF_MS);
        gpsPowerOff();
        delay(GPS_RESTART_OFF_MS);
        gpsPowerOn();
        continue;
      }
    }

    if (gpsPrintEn && ((elapsed - lastStatus) >= 1000)) {
      lastStatus = elapsed;
      gpsPrintSearchStatus(elapsed);
    }
    if (elapsed >= minMs && gpsFixFresh()) {
      Serial.printf("[GPS] 定位成功@%lus\r\n", (unsigned long)(elapsed / 1000));
      gpsAddSearchTime(elapsed);
      return 1;
    }
    if (!gpsContTotalMin && gpsSignal.empty &&
        millis() - gpsSignal.emptySince >= emptyLimit) {
      gpsNoSignalStop = 1;
      Serial.printf("[GPS] no tracked satellite for %lus, stop early\r\n",
                    (unsigned long)(emptyLimit / 1000u));
      gpsAddSearchTime(millis() - startTick);
      return 0;
    }
    if (gpsPreSearched &&
        getCurrentTimestamp() + RADIO_WAKE_LEAD_SEC >= nextTxTimestamp) break;
    if (elapsed >= timeoutMs) break;
    delay(100);
  }

  Serial.printf("[GPS] 搜星结束未定位 elapsed=%lus bytes=%lu NMEA=%lu retries=%u\r\n",
                (unsigned long)(elapsed / 1000u), (unsigned long)gpsRxCount,
                (unsigned long)gpsNmeaCount, (unsigned)zeroRetries);
  gpsAddSearchTime(millis() - startTick);
  return 0;
}

/* GPS telemetry only. The C command's type-1 center echo stays unchanged. */
static void fmtRxBytes(uint32_t bytes, char *buf, size_t len)
{
  if (bytes < 1024u) {
    snprintf(buf, len, "%luB", (unsigned long)bytes);
  } else {
    uint32_t unit = bytes < 1048576u ? 1024u : 1048576u;
    snprintf(buf, len, "%lu.%02lu%c", (unsigned long)(bytes / unit),
             (unsigned long)((bytes % unit) * 100u / unit), unit == 1024u ? 'K' : 'M');
  }
}

static void sendGpsPositionMessage(uint8_t hasFix, uint8_t txMode,
                                   uint32_t searchSec, uint32_t rxBytes,
                                   const char *status)
{
  /* Worst case including count: 45 ASCII bytes for either layout.
   * Keep the count last so debug=0 strips only that field. */
  char tx_msg[LORA_TX_MAX - 2u];
  char coord[32] = "0.0,0.0";
  char bytes[12] = "";
  char counter[12] = "";
  const char *verField = hasFix ? "" : "|" GPS_VER_TAG;  /* 失败帧末尾追加固件标签 */
  int msgType = txMode == TX_PERIODIC ? MSG_TYPE_GPS : MSG_TYPE_UP_GPS;
  txCountNext();
#if TX_COUNT_ENABLE
  snprintf(counter, sizeof(counter), "%lu|", (unsigned long)tx_count);
#endif
  if (hasFix) {
    int32_t dlat = gpsFix.lat - centerLat1e5;
    int32_t dlng = gpsFix.lng - centerLng1e5;
    if (briefEnabled && centerValid && dlat >= -9000 && dlat <= 9000 &&
        dlng >= -10500 && dlng <= 10500) {
      snprintf(coord, sizeof(coord), "%ld,%ld", (long)dlat, (long)dlng);
    } else {
      char lat[16], lng[16];
      deg1e5ToStr(gpsFix.lat, lat);
      deg1e5ToStr(gpsFix.lng, lng);
      snprintf(coord, sizeof(coord), "%s,%s", lat, lng);
    }
  } else {
    fmtRxBytes(rxBytes, bytes, sizeof(bytes));
    Serial.printf("[GPS TX] type=%d bytes=%lu sec=%lu status=%s\r\n",
                  msgType, (unsigned long)rxBytes, (unsigned long)searchSec, status);
  }
  int n = snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|%u|%s%s%lu|%s%s|%s",
                   msgType, deviceName, coord, (unsigned)cachedBatteryPercent,
                   bytes, hasFix ? "" : "|", (unsigned long)searchSec, status, verField, counter);
  if (n < 0 || (size_t)n >= sizeof(tx_msg)) {
    Serial.printf("[GPS] invalid frame length %d\r\n", n);
    return;
  }
  if (loraTx(tx_msg, txMode) && txMode == TX_PERIODIC) markPeriodicReport();
}

static uint8_t gpsSearchAndReport(uint8_t useGpsType) {
  uint8_t  hasFix;
  uint8_t  savedPrint = gpsPrintEn;
  uint32_t t0, searchSec;

  gpsPrintEn = 1;
  gpsRxCount = gpsNmeaCount = 0;

  t0 = millis();
  gpsSearchStart = t0;
  char status[GPS_STATUS_SIZE];
  char reason = 0;
  hasFix = gpsWaitForFix(GPS_WAIT_MIN_MS, gpsSearchMaxMs);
  if (txGuardDue(rtcRead())) { gpsPrintEn = savedPrint; return 0; }
  if (!hasFix && !gpsContTotalMin && gpsPromising(&gpsSignal, millis())) {
    gpsExtStart = millis();
    gpsExtLimit = gpsBudget(cachedBatteryPercent, gpsExtendMin);
    if (gpsExtLimit) {
      hasFix = gpsFinishExtension(0);
      if (txGuardDue(rtcRead())) { gpsPrintEn = savedPrint; return 0; }
    }
    else if (gpsExtendMin && cachedBatteryPercent < 40u) reason = 'B';
  }
  searchSec = (millis() - t0 + 999u) / 1000u;

  if (hasFix)
    gpsSuccessStatus(status, gpsContTotalMin ? 'T' : 'U', gpsFix.sats);
  else
    gpsFailureStatus(status, &gpsSignal, millis(), gpsRxCount, gpsNoSignalStop ? 'N' : reason);
  sendGpsPositionMessage(hasFix, useGpsType, searchSec, gpsRxCount, status);

  gpsPrintEn = savedPrint;
  Serial.printf("[GPS] 完成 %s\r\n", hasFix ? "(已定位)" : "(未定位)");
  return hasFix;
}

static void gpsPumpRadio(void)
{
  if (gpsExtLimit && gpsPowerState && !gpsLatched) {
    if (millis() - gpsExtStart >= gpsExtLimit) {
      gpsPowerOff();
      return;
    }
    gpsTask();
    if (gpsLatched) gpsPowerOff(); /* lat/lng remain available until the report */
  }
}

static void gpsRadioDelay(uint32_t ms)
{
  while (ms && gpsExtLimit && gpsPowerState) {
    uint32_t part = ms > 50u ? 50u : ms;
    gpsPumpRadio();
    serviceLoopWatch();
    delay(part);
    ms -= part;
  }
  /* Long readinfo/TXTO gaps must not starve the loop watchdog. */
  while (ms) {
    serviceLoopWatch();
    uint32_t part = ms > 1000u ? 1000u : ms;
    delay(part);
    ms -= part;
  }
}

/* Budget starts at the end of normal search. Radio preparation, TX and RX
 * count toward it. Do not move the next periodic slot for a supplemental fix. */
static uint8_t gpsFinishExtension(uint8_t periodic)
{
  uint32_t limit = gpsBudget(cachedBatteryPercent, gpsExtendMin);
  uint32_t nextCheck = GPS_STEP_MS;
  uint32_t lastLog = gpsExtStart;
  if (limit > gpsExtLimit) limit = gpsExtLimit;
  while (!gpsLatched && gpsPowerState) {
    uint32_t now = millis();
    uint32_t elapsed = now - gpsExtStart;
    serviceLoopWatch();
    if (elapsed >= limit || txGuardDue(rtcRead())) break;
    if (periodic && nextTxTimestamp <= getCurrentTimestamp() + 10u) break;
    gpsPumpRadio();
    if (gpsLatched) break;
    if (gpsSignal.empty && millis() - gpsSignal.emptySince >= GPS_LOST_MS) {
      gpsNoSignalStop = 1;
      Serial.printf("[GPS] extension stopped: no signal for 30s\r\n");
      break;
    }
    if (now - lastLog >= GPS_SAMPLE_MS) {
      gpsPrintSearchStatus(now - gpsSearchStart);
      lastLog = now;
    }
    if (elapsed >= nextCheck) {
      if (!gpsPromising(&gpsSignal, millis())) break;
      nextCheck += GPS_STEP_MS;
      Serial.printf("[GPS] signal still promising, extend another 60s\r\n");
    }
    delay(50);
  }
  if (gpsPowerState) gpsPowerOff();
  gpsExtLimit = 0;
  gpsAddSearchTime(millis() - gpsExtStart);  /* 续搜时段计入当天累计 */
  Serial.printf("[GPS] extension fix=%u extra=%lums\r\n", gpsLatched,
      (unsigned long)(millis() - gpsExtStart));
  return gpsLatched;
}

static void gpsPreSearch(void)
{
  if (!gpsBatteryOk()) return;
  uint32_t now = getCurrentTimestamp();
  gpsPreSearched = 1;
  gpsPreFixOk = gpsLatched = 0;
  gpsPreSec = gpsPreBytes = gpsExtLimit = 0;
  gpsFailureStatus(gpsPreStatus, NULL, 0, 0, 'S');
  if (nextTxTimestamp <= now + RADIO_WAKE_LEAD_SEC +
      (GPS_WAIT_MIN_MS + GPS_PWR_ON_DELAY_MS - 1u) / 1000u) return;

  uint8_t saved = gpsPrintEn;
  gpsPrintEn = 1;
  gpsRxCount = gpsNmeaCount = 0;
  gpsPowerOn();
  gpsSearchStart = millis();
  uint32_t deadline = nextTxTimestamp - RADIO_WAKE_LEAD_SEC;
  now = getCurrentTimestamp();
  uint32_t available = deadline > now ? (deadline - now) * 1000u : 0;
  uint32_t limit = available < gpsSearchMaxMs ? available : gpsSearchMaxMs;
  if (limit < GPS_WAIT_MIN_MS) {
    gpsPowerOff();
    gpsPrintEn = saved;
    return;
  }
  gpsPreFixOk = gpsWaitForFix(GPS_WAIT_MIN_MS, limit);
  gpsPreSec = (millis() - gpsSearchStart + 999u) / 1000u;
  gpsPreBytes = gpsRxCount;
  gpsPrintEn = saved;
  if (!gpsPreFixOk && !txGuardDue(rtcRead()) && gpsPromising(&gpsSignal, millis())) {
    gpsExtStart = millis();
    gpsExtLimit = gpsBudget(cachedBatteryPercent, gpsExtendMin);
  }
  if (gpsPreFixOk) {
    gpsSuccessStatus(gpsPreStatus, 'A', gpsFix.sats);
  } else {
    char reason = gpsNoSignalStop ? 'N' : 0;
    if (gpsExtLimit) reason = 'E';
    else if (gpsExtendMin && cachedBatteryPercent < 40u && gpsPromising(&gpsSignal, millis()))
      reason = 'B';
    gpsFailureStatus(gpsPreStatus, &gpsSignal, millis(), gpsPreBytes, reason);
  }
  if (!gpsExtLimit) gpsPowerOff();
  /* Only here, once per scheduled presearch. Keep Axx and the actual
   * coordinates intact for the regular type 1 after STOP/deep sleep. */
  if (gpsPre5Enabled && gpsPreFixOk && !txGuardDue(rtcRead()) &&
      gpsEarlyAllowed(nextTxTimestamp, getCurrentTimestamp())) {
    char earlyStatus[GPS_STATUS_SIZE];
    gpsSuccessStatus(earlyStatus, 'P', gpsFix.sats);
    sendGpsPositionMessage(1u, TX_PRE_FIX, gpsPreSec, gpsPreBytes, earlyStatus);
  }
  Serial.printf("[GPS] pre fix=%u sec=%lu bytes=%lu status=%s extend_max=%lus\r\n",
      gpsPreFixOk, (unsigned long)gpsPreSec, (unsigned long)gpsPreBytes, gpsPreStatus,
      (unsigned long)(gpsExtLimit / 1000u));
}

static uint8_t gpsRunContinuous(uint16_t totalMin, uint8_t useGpsType) {
  if (!gpsBatteryOk()) return 0u;
  uint32_t totalSec = (uint32_t)totalMin * 60u;
  uint32_t deadlineSec = totalSec;
  uint32_t startTick = millis();
  uint32_t rounds = 0;
  uint8_t everFixed = 0;

  uint32_t intervalSec = (gpsSearchMaxMs / 1000u) > 180u ? (gpsSearchMaxMs / 1000u) : 180u;

  Serial.printf("[CONT] 连续定位开始 %u 分钟\r\n", (unsigned int)totalMin);

  while (1) {
    uint32_t slotStart = millis();
    uint32_t elapsed, remain;
    uint8_t hasFix;

    rounds++;
    hasFix = gpsSearchAndReport(useGpsType);
    if (txGuardDue(rtcRead())) break;
    if (hasFix) everFixed = 1;

    if (hasFix) {
      if (deadlineSec > totalSec) deadlineSec = totalSec;
    }
    if (!everFixed && deadlineSec < (uint32_t)GPS_CONT_MAX_MIN * 60u) {
      deadlineSec = (uint32_t)GPS_CONT_MAX_MIN * 60u;
      Serial.printf("[CONT] 无坐标，期限延至60分钟\r\n");
    }

    elapsed = (millis() - startTick) / 1000u;
    if (elapsed >= deadlineSec) break;
    remain = deadlineSec - elapsed;
    if (remain < intervalSec) break;

    uint32_t intervalMs = intervalSec * 1000u;
#if defined(GPS_WAKE_PIN)
    /* V4 only. Do not cycle the rail or disturb an unsuccessful acquisition. */
    bool standby = hasFix && millis() - slotStart + GPS_CONT_WAKE_LEAD_MS < intervalMs;
    if (standby) {
      pinMode(GPS_WAKE_PIN, OUTPUT_OPEN_DRAIN);
      digitalWrite(GPS_WAKE_PIN, LOW);
      gpsFixValid = 0;
      gpsLineLen = 0;
    }
#endif
    for (;;) {
      serviceLoopWatch();
      if (txGuardDue(rtcRead())) break;
#if defined(GPS_WAKE_PIN)
      if (standby && millis() - slotStart >= intervalMs - GPS_CONT_WAKE_LEAD_MS) {
        /* Drop old bytes BEFORE releasing WAKE, so a previous fix cannot
         * satisfy the next round. The UART stays attached during standby. */
        int pending = Serial2.available();
        while (pending-- > 0) Serial2.read();
        gpsResetSession();
        pinMode(GPS_WAKE_PIN, INPUT_PULLUP);
        standby = false;
      }
      if (!standby)
#endif
        gpsTask();
      if (millis() - slotStart >= intervalMs) break;
      delay(100);
    }
#if defined(GPS_WAKE_PIN)
    if (standby) pinMode(GPS_WAKE_PIN, INPUT_PULLUP); /* guard interrupted wait */
#endif
    if (txGuardDue(rtcRead())) break;
  }

  Serial.printf("[CONT] 结束: 共%lu轮 %s\r\n", (unsigned long)rounds,
                everFixed ? "曾定位" : "未定位");
  return everFixed;
}

/* ============================== 状态保持 ============================== */
static void syncStateToRtc(void) {
  rtcTimeSynced = timeSyncedFlag;
  rtcSyncedTs = syncedTimestamp;
  rtcSyncedSec = syncedRtcSec;
  rtcAnchorSec = anchorRtcSec;
  rtcAnchorTs = anchorTimestamp;
  rtcDrift = rtcDriftPerHour;
  rtcDriftConv = driftConverged;
  rtcLastDrift = lastDriftSample;
  rtcTxCount = tx_count;
  rtcBootRounds = bootTxRounds;
  rtcFastRounds = fastStartRounds;
  rtcNextTx = nextTxTimestamp;
  rtcPeriodicLast = periodicLastRtc;
  rtcPeriodicSeen = periodicSeen;
  rtcLinkLast = linkLastRtc;
  rtcLinkSilent = linkSilentSec;
  rtcLinkPoll = linkPollReady;
  rtcLinkWasEn = linkWasEnabled;
  rtcLinkStep = linkRecoveryStep;
  memcpy(rtcLastRelay, lastSyncRelay, sizeof(lastSyncRelay));
  rtcLastRelaySeen = lastSyncRelaySeen;
  rtcRxWin = rxWinCount;
  rtcRxOk = rxOkCount;
  rtcRxCrc = rxCrcErrCount;
  rtcTxFail = txFailCount;
  rtcPreLat = gpsFix.lat;
  rtcPreLng = gpsFix.lng;
  rtcPreSearched = gpsPreSearched;
  rtcPreFixOk = gpsPreFixOk;
  rtcPreSec = gpsPreSec;
  rtcPreBytes = gpsPreBytes;
  memcpy(rtcPreStatus, gpsPreStatus, sizeof(rtcPreStatus));
  rtcBootRstPending = bootRstPending;
}

static void restoreStateFromRtc(void) {
  timeSyncedFlag = rtcTimeSynced;
  syncedTimestamp = rtcSyncedTs;
  syncedRtcSec = rtcSyncedSec;
  anchorRtcSec = rtcAnchorSec;
  anchorTimestamp = rtcAnchorTs;
  rtcDriftPerHour = rtcDrift;
  driftConverged = rtcDriftConv;
  lastDriftSample = rtcLastDrift;
  tx_count = rtcTxCount;
  bootTxRounds = rtcBootRounds;
  fastStartRounds = rtcFastRounds;
  nextTxTimestamp = rtcNextTx;
  periodicLastRtc = rtcPeriodicLast;
  periodicSeen = rtcPeriodicSeen;
  linkLastRtc = rtcLinkLast;
  linkSilentSec = rtcLinkSilent;
  linkPollReady = rtcLinkPoll;
  linkWasEnabled = rtcLinkWasEn;
  linkRecoveryStep = rtcLinkStep;
  memcpy(lastSyncRelay, rtcLastRelay, sizeof(lastSyncRelay));
  lastSyncRelaySeen = rtcLastRelaySeen;
  rxWinCount = rtcRxWin;
  rxOkCount = rtcRxOk;
  rxCrcErrCount = rtcRxCrc;
  txFailCount = rtcTxFail;
  gpsFix.lat = rtcPreLat;
  gpsFix.lng = rtcPreLng;
  gpsPreSearched = rtcPreSearched;
  gpsPreFixOk = rtcPreFixOk;
  gpsPreSec = rtcPreSec;
  gpsPreBytes = rtcPreBytes;
  memcpy(gpsPreStatus, rtcPreStatus, sizeof(gpsPreStatus));
  bootRstPending = rtcBootRstPending;
}

/* ============================== 链路健康 ============================== */
static void linkNoteValid(void) {
  linkSilentSec = 0u;
  linkRecoveryStep = 0u;
  linkLastRtc = rtcRead();
}

static uint32_t workElapsed(uint32_t endTs, uint32_t elapsed) {
  uint8_t sh, eh;
  uint32_t beginTs, total = 0u;
  if (!timeSyncedFlag) return elapsed;
  if (!timeIdxToRange(getConfigWorkStartIdx(), &sh, &eh)) return 0u;
  if (eh == TIME_HOUR_END) eh = 24u;
  beginTs = endTs - elapsed;
  while (elapsed) {
    uint32_t tod = beginTs % 86400u;
    uint32_t part = 86400u - tod;
    uint32_t a, b;
    if (part > elapsed) part = elapsed;
    a = (tod > (uint32_t)sh * 3600u) ? tod : (uint32_t)sh * 3600u;
    b = (tod + part < (uint32_t)eh * 3600u) ? tod + part : (uint32_t)eh * 3600u;
    if (b > a) total += b - a;
    beginTs += part;
    elapsed -= part;
  }
  return total;
}

static void linkSilenceCheck(void) {
  uint32_t now = rtcRead(), elapsed;
  uint8_t enabled = !gpsContTotalMin;

  if (!linkPollReady) {
    linkPollReady = 1u;
    linkLastRtc = now;
    linkWasEnabled = enabled;
    return;
  }
  elapsed = now - linkLastRtc;
  if (!elapsed) return;
  linkLastRtc = now;
  if (enabled && linkWasEnabled)
    linkSilentSec += workElapsed(getCurrentTimestamp(), elapsed);
  linkWasEnabled = enabled;

  if (linkSilentSec < LINK_SILENCE_REBOOT_SEC) return;
  linkSilentSec = 0u;
  if (!linkRecoveryStep) {
    linkRecoveryStep = 1u;
    loraSleep();
    Serial.printf("[LINK] 工作时段静默超%lus，下个时隙重初始化射频\r\n",
                  (unsigned long)LINK_SILENCE_REBOOT_SEC);
  } else {
    Serial.printf("[LINK] 仍静默，重启\r\n");
    Serial.flush();
    syncStateToRtc();
    ESP.restart();
  }
}

/* ============================== 指令解析 ============================== */
static uint8_t cmdIsForMe(char *fields[]) {
  if (strcmp(fields[1], deviceName) != 0) {
    Serial.printf("[CMD] %s 目标=%s 非本机=%s，跳过\r\n",
                  fields[2], fields[1], deviceName);
    return 0;
  }
  linkNoteValid();
  return 1;
}

static void applyTxPower(void) {
  if (!loraInitialized) return;
  Radio.Standby();
  applyTxConfig();
}

static void parse_rx_message(uint8_t *buf, uint8_t len) {
  char *str = (char *)buf;
  char *fields[8] = {0};
  uint8_t field_count = 0;

  fields[field_count++] = str;
  for (uint8_t i = 0; i < len && field_count < 8; i++) {
    if (str[i] == '|') {
      str[i] = '\0';
      if (i + 1 < len) fields[field_count++] = &str[i + 1];
    }
  }
  if (field_count < 2) {
    Serial.printf("[RX] 无效帧(len=%d)\r\n", len);
    return;
  }

  uint8_t msg_type = (uint8_t)atoi(fields[0]);

  switch (msg_type) {
    case MSG_TYPE_SYN_TIME:
      if (field_count >= 2) {
        uint32_t recvTs = (uint32_t)atoi(fields[1]);
        uint32_t nowRtc = rtcRead();

        if (recvTs == 0 || timestampYear(recvTs) > 2032u) {
          Serial.printf("[SYNC] 时间戳=%lu 越界，忽略\r\n", (unsigned long)recvTs);
          break;
        }

        {
          const char *rid = (field_count >= 3) ? fields[2] : "";
          if (lastSyncRelaySeen && strcmp(rid, lastSyncRelay) != 0) {
            Serial.printf("[Sync] 中继%s->%s，重新锚定\r\n",
                          lastSyncRelay[0] ? lastSyncRelay : "?",
                          rid[0] ? rid : "?");
            timeSyncedFlag = 0;
          }
          strncpy(lastSyncRelay, rid, sizeof(lastSyncRelay) - 1);
          lastSyncRelay[sizeof(lastSyncRelay) - 1] = '\0';
          lastSyncRelaySeen = 1;
        }

        if (timeSyncedFlag) {
          uint32_t localElapsedSec = nowRtc - anchorRtcSec;
          uint32_t remoteElapsedSec = recvTs - anchorTimestamp;
          int64_t  driftSec = (int64_t)localElapsedSec - (int64_t)remoteElapsedSec;
          int32_t  driftPerHour = (remoteElapsedSec > 0)
              ? (int32_t)((int64_t)driftSec * 3600 / (int64_t)remoteElapsedSec) : 0;
          Serial.printf("[DRIFT] 采样=%ds/h\r\n", (int)driftPerHour);

          if (localElapsedSec < 600u) {
            Serial.printf("[DRIFT] 区间%lus过短，不采样\r\n", (unsigned long)localElapsedSec);
          } else if (driftPerHour > DRIFT_SAMPLE_MAX || driftPerHour < -DRIFT_SAMPLE_MAX) {
            Serial.printf("[DRIFT] %ds/h异常，丢弃\r\n", (int)driftPerHour);
          } else if (!driftConverged) {
            int32_t diff = driftPerHour - lastDriftSample;
            if (diff < 0) diff = -diff;
            if (diff <= DRIFT_CONVERGE_TOL) {
              rtcDriftPerHour = driftPerHour;
              driftConverged = 1;
              Serial.printf("[DRIFT] 已收敛，补偿%ds/h\r\n", (int)rtcDriftPerHour);
            } else {
              lastDriftSample = driftPerHour;
              Serial.printf("[DRIFT] 未收敛\r\n");
            }
          } else {
            int32_t diff = driftPerHour - rtcDriftPerHour;
            if (diff < 0) diff = -diff;
            if (diff <= DRIFT_CONVERGE_TOL) {
              rtcDriftPerHour = (3 * rtcDriftPerHour + driftPerHour + 2) / 4;
              Serial.printf("[DRIFT] EMA补偿%ds/h\r\n", (int)rtcDriftPerHour);
            } else {
              lastDriftSample = driftPerHour;
            }
          }
        } else {
          anchorRtcSec = nowRtc;
          anchorTimestamp = recvTs;
          Serial.printf("[DRIFT] 锚定\r\n");
        }

        if (timeSyncedFlag) {
          int32_t syncErr = (int32_t)(getCurrentTimestamp() - recvTs);
          Serial.printf("[SYNC] 残差=%ds\r\n", (int)syncErr);
        }

        linkNoteValid();
        syncedTimestamp = recvTs;
        syncedRtcSec = nowRtc;
        timeSyncedFlag = 1;

        {
          char tsBuf[24];
          formatTimestamp(getCurrentTimestamp(), tsBuf, sizeof(tsBuf));
          Serial.printf("[SYNC] 时间戳=%lu 当天=%lu 现在=%s\r\n",
                        (unsigned long)syncedTimestamp,
                        (unsigned long)getTodaySecond(), tsBuf);
        }
        scheduleAfterSync();
      }
      break;

    case MSG_TYPE_COM:
      if (field_count >= 3) {
        Serial.printf("[CMD] 收到 %s %s %s\r\n", fields[1], fields[2],
                      field_count > 3 ? fields[3] : "");

        if (strcmp(fields[2], "ren") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            if (strlen(fields[3]) > 5) {
              Serial.printf("[CMD] ren 名字过长(%d)，上限5\r\n", (int)strlen(fields[3]));
            } else {
              strncpy(deviceName, fields[3], sizeof(deviceName) - 1);
              deviceName[sizeof(deviceName) - 1] = '\0';
              saveStr("name", deviceName);
              Serial.printf("[CMD] 新设备名: %s\r\n", deviceName);
              if (debugEnabled) {
                snprintf(comAckCmd, sizeof(comAckCmd), "ren");
                snprintf(comAckVal, sizeof(comAckVal), "%s", deviceName);
                comAckNeedReport = 1;
              }
            }
          }
        }
        else if (strcmp(fields[2], "gps") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            if (!gpsBatteryOk()) {
              Serial.printf("[GPS] 电量低(%d%%)，跳过搜索\r\n", (int)cachedBatteryPercent);
              break;
            }
            int mins = atoi(fields[3]);
            if (mins < 0) mins = 0;
            if ((unsigned)mins > (unsigned)GPS_CONT_MAX_MIN) mins = GPS_CONT_MAX_MIN;

            gpsContTotalMin = (uint16_t)mins;
            gpsWaitReport = 1;
            Serial.printf("[CMD] gps: %d 分钟\r\n", mins);

            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "gps");
              snprintf(comAckVal, sizeof(comAckVal), "%u", gpsContTotalMin);
              comAckNeedReport = 1;
            }
          }
        }
        else if (strcmp(fields[2], "mode") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int m = atoi(fields[3]);
            if (m < 0) m = 0;
            if (m > 255) m = 255;
            sendModeVal = (uint8_t)m;
            saveUInt("sendmode", sendModeVal);
            Serial.printf("[CMD] mode=%u\r\n", sendModeVal);
            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "mode");
              snprintf(comAckVal, sizeof(comAckVal), "%u", sendModeVal);
              comAckNeedReport = 1;
            }
          }
        }
        else if (strcmp(fields[2], "dbg") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int d = atoi(fields[3]);
            if (d == 0 || d == 1) {
              debugEnabled = (uint8_t)d;
              saveUInt("debug", debugEnabled);
              Serial.printf("[CMD] dbg=%u\r\n", debugEnabled);
              snprintf(comAckCmd, sizeof(comAckCmd), "dbg");
              snprintf(comAckVal, sizeof(comAckVal), "%u", debugEnabled);
              comAckNeedReport = 1;
            } else {
              Serial.printf("[CMD] dbg 非法(%s)，仅 0/1\r\n", fields[3]);
            }
          }
        }
        else if (strcmp(fields[2], "dcnt") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int cnt = atoi(fields[3]);
            if (cnt >= 1 && cnt <= 60) {
              deviceCount = (uint8_t)cnt;
              saveUInt("devcnt", deviceCount);
              Serial.printf("[CMD] 组台数=%d\r\n", deviceCount);
              if (debugEnabled) {
                snprintf(comAckCmd, sizeof(comAckCmd), "dcnt");
                snprintf(comAckVal, sizeof(comAckVal), "%u", deviceCount);
                comAckNeedReport = 1;
              }
            } else {
              Serial.printf("[CMD] dcnt 越界(%d)，1~60\r\n", cnt);
            }
          }
        }
        else if (strcmp(fields[2], "info") == 0 && field_count >= 3) {
          if (cmdIsForMe(fields)) {
            readInfoValue = (field_count >= 4) ? (uint8_t)atoi(fields[3]) : 0u;
            readInfoNeedReport = 1;
          }
        }
        else if (strcmp(fields[2], "stat") == 0) {
          if (cmdIsForMe(fields)) {
            readInfoValue = 8u;
            rxStatBothNeeded = 1u;
            readInfoNeedReport = 1;
            Serial.printf("[CMD] stat: open=%lu ok=%lu crc=%lu fail=%lu\r\n",
                          (unsigned long)rxWinCount, (unsigned long)rxOkCount,
                          (unsigned long)rxCrcErrCount, (unsigned long)txFailCount);
          }
        }
        else if (strcmp(fields[2], "pwr") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int newPwr = atoi(fields[3]);
            if (newPwr < 10 || newPwr > 20) {
              Serial.printf("[CMD] pwr 越界(%d)，10~20\r\n", newPwr);
            } else {
              currentTxPower = (uint8_t)newPwr;
              applyTxPower();
              saveUInt("txpwr", currentTxPower);
              Serial.printf("[CMD] 功率=%d dBm\r\n", newPwr);
              if (debugEnabled) {
                snprintf(comAckCmd, sizeof(comAckCmd), "pwr");
                snprintf(comAckVal, sizeof(comAckVal), "%u", currentTxPower);
                comAckNeedReport = 1;
              }
            }
          }
        }
        else if (strcmp(fields[2], "cent") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int32_t la = 0, lo = 0;
            const char *comma = strchr(fields[3], ',');
            if (comma != NULL && parseDeg1e5(fields[3], &la) &&
                parseDeg1e5(comma + 1, &lo) &&
                la >= -9000000 && la <= 9000000 &&
                lo >= -18000000 && lo <= 18000000) {
              char laBuf[16], loBuf[16];
              deg1e5ToStr(la, laBuf);
              deg1e5ToStr(lo, loBuf);
              snprintf(centerStr, sizeof(centerStr), "%s,%s", laBuf, loBuf);
              centerLat1e5 = la;
              centerLng1e5 = lo;
              centerValid = 1;
              saveStr("center", centerStr);
              Serial.printf("[CMD] 中心坐标: %s\r\n", centerStr);
            } else {
              Serial.printf("[CMD] cent 无效，保留: %s\r\n",
                            (centerStr[0] != '\0') ? centerStr : "(未设置)");
            }
            centerNeedReport = 1;
          }
        }
        else if (strcmp(fields[2], "cfg") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            char wf[8], gf[8];
            getConfigFieldStrFrom(fields[3], 1, wf, sizeof(wf));
            getConfigFieldStrFrom(fields[3], 2, gf, sizeof(gf));
            uint32_t newMin = (uint32_t)atoi(fields[3]);

            if (!configTimeFieldValid(wf) || !configTimeFieldValid(gf)) {
              Serial.printf("[CMD] A 时间窗字段无效 工作=%s GPS=%s\r\n", wf, gf);
            } else if (newMin >= 1 && newMin <= 60) {
              strncpy(configStr, fields[3], sizeof(configStr) - 1);
              configStr[sizeof(configStr) - 1] = '\0';
              saveStr("config", configStr);
              configNeedReport = 1;
              Serial.printf("[CMD] 配置更新: %s\r\n", configStr);
              printTimeWindows("[指令] 新时段: ");
            } else {
              Serial.printf("[CMD] A 周期越界(%lu)，1~60\r\n", (unsigned long)newMin);
            }
          }
        }
        else if (strcmp(fields[2], "freq") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            long mhz = (long)gpsParseMHz(fields[3]);
            if (mhz < 400 || mhz > 960 ||
                (field_count != 4 && !(field_count == 5 && !fields[4][0]))) {
              Serial.printf("[CMD] freq 越界(%ld)，400~960 MHz\r\n", mhz);
            } else {
              uint32_t hz = (uint32_t)mhz * 1000000UL;
              if (hz == currentFreqHz) break;
              if (!saveUInt("freq", hz)) {
                Serial.printf("[CMD] freq save failed\r\n");
                break;
              }
              currentFreqHz = hz;
              Serial.printf("[CMD] LORA频率=%luMHz，重启\r\n", (unsigned long)mhz);
              delay(100);
              Serial.flush();
              syncStateToRtc();
              ESP.restart();
            }
          }
        }
        else if (strcmp(fields[2], "reset") == 0) {
          if (cmdIsForMe(fields)) {
            Serial.printf("[CMD] 重启\r\n");
            delay(100);
            Serial.flush();
            syncStateToRtc();
            ESP.restart();
          }
        }
        /* 9|device|pre5|0 or 1, optional trailing delimiter. */
        else if (strcmp(fields[2], "pre5") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            if ((field_count != 4 && !(field_count == 5 && !fields[4][0])) ||
                (strcmp(fields[3], "0") && strcmp(fields[3], "1"))) break;
            uint8_t enabled = (uint8_t)(fields[3][0] == '1');
            if (enabled != gpsPre5Enabled) {
              if (!saveUInt("pre5", enabled)) {
                Serial.printf("[CMD] pre5 save failed\r\n");
                break;
              }
              gpsPre5Enabled = enabled;
            }
            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "pre5");
              snprintf(comAckVal, sizeof(comAckVal), "%u", (unsigned)gpsPre5Enabled);
              comAckNeedReport = 1u;
            }
          }
        }
        /* 9|device|brief|0 or 1: 1=compact (day-second + relay-relative
         * offset), 0=full (device Unix timestamp + absolute 5-decimal coords).
         * Persisted in NVS; always ACKs 8|dev|brief|0/1|cnt|. */
        else if (strcmp(fields[2], "brief") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            if ((field_count != 4 && !(field_count == 5 && !fields[4][0])) ||
                (strcmp(fields[3], "0") && strcmp(fields[3], "1"))) break;
            uint8_t enabled = (uint8_t)(fields[3][0] == '1');
            if (enabled != briefEnabled) {
              if (!saveUInt("brief", enabled)) {
                Serial.printf("[CMD] brief save failed\r\n");
                break;
              }
              briefEnabled = enabled;
            }
            Serial.printf("[CMD] brief=%u\r\n", (unsigned)briefEnabled);
            snprintf(comAckCmd, sizeof(comAckCmd), "brief");
            snprintf(comAckVal, sizeof(comAckVal), "%u", (unsigned)briefEnabled);
            comAckNeedReport = 1u;
          }
        }
        /* 9|device|extendtime|minutes, optional trailing delimiter. */
        else if (strcmp(fields[2], "extm") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            uint32_t minutes;
            if ((field_count != 4 && !(field_count == 5 && !fields[4][0])) ||
                !gpsParseExtension(fields[3], &minutes)) {
              Serial.printf("[CMD] extm: expected 0..%u minutes\r\n", GPS_EXT_MAX_MIN);
              break;
            }
            if (minutes != gpsExtendMin && !saveUInt("extendtime", minutes)) {
              Serial.printf("[CMD] extm save failed\r\n");
              break;
            }
            gpsExtendMin = minutes;
            /* Apply to a running search without resetting its elapsed time.
             * A completed fix remains eligible for its single supplemental TX. */
            if (gpsExtLimit && gpsPowerState && !gpsLatched) {
              gpsExtLimit = gpsBudget(cachedBatteryPercent, gpsExtendMin);
              if (!gpsExtLimit) gpsPowerOff();
            }
            Serial.printf("[CMD] extm=%lu min\r\n", (unsigned long)minutes);
            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "extm");
              snprintf(comAckVal, sizeof(comAckVal), "%lu", (unsigned long)minutes);
              comAckNeedReport = 1;
            }
          }
        }
        else if (strcmp(fields[2], "srch") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int newMin = atoi(fields[3]);
            if (newMin >= GPS_SEARCH_MIN_MIN && newMin <= GPS_SEARCH_MAX_MIN) {
              gpsSearchMaxMs = (uint32_t)newMin * 60000UL;
              saveUInt("search", gpsSearchMaxMs);
              Serial.printf("[CMD] 常规搜星时间: %d 分钟\r\n", newMin);
              if (debugEnabled) {
                snprintf(comAckCmd, sizeof(comAckCmd), "srch");
                snprintf(comAckVal, sizeof(comAckVal), "%u", newMin);
                comAckNeedReport = 1;
              }
            } else {
              Serial.printf("[CMD] srch 越界(%d)，2~10\r\n", newMin);
            }
          }
        }
        /* txlen: 9|dev|txlen|N - 单帧空口上限 N 字节，钳制到 24~48。
         * 运行时生效、不写 Flash，断电回默认56。默认56用于观察期完整帧。 */
        else if (strcmp(fields[2], "txlen") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int n = atoi(fields[3]);
            if (n < LORA_TX_CFG_MIN) n = LORA_TX_CFG_MIN;
            if (n > LORA_TX_CFG_MAX) n = LORA_TX_CFG_MAX;
            loraTxMax = (uint8_t)n;
            Serial.printf("[CMD] txlen=%u B\r\n", (unsigned)loraTxMax);
            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "txlen");
              snprintf(comAckVal, sizeof(comAckVal), "%u", (unsigned)loraTxMax);
              comAckNeedReport = 1;
            }
          }
        }
        else {
          Serial.printf("[CMD] 未知指令: %s\r\n", fields[2]);
        }
      }
      break;

    default:
      Serial.printf("[RX] 未知帧类型=%d\r\n", msg_type);
      break;
  }
}

/* ============================== 调度 ============================== */
static void calcNextTxTime(void) {
  uint32_t intervalSec = getConfigIntervalSec();
  uint32_t nowTs = getCurrentTimestamp();

  if (fastStartRounds > 0u && intervalSec > 60u) intervalSec = 60u;

  if (timeSyncedFlag) {
    uint32_t slotOffset = getSlotOffsetSec(intervalSec);
    uint32_t nowSec = nowTs % 86400u;
    uint32_t minWait = 1u, earliest, day, tod, slot;

    if (periodicSeen) {
      uint32_t elapsed = rtcRead() - periodicLastRtc;
      if (elapsed < intervalSec / 2u) minWait = intervalSec / 2u - elapsed;
    }
    earliest = nowSec + minWait;
    day = earliest / 86400u;
    tod = earliest % 86400u;
    slot = (tod / intervalSec) * intervalSec + slotOffset;
    if (slot < tod) slot += intervalSec;
    if (slot >= 86400u) { ++day; slot = slotOffset; }
    nextTxTimestamp = nowTs + day * 86400u + slot - nowSec;
  } else {
    nextTxTimestamp = nowTs + intervalSec;
  }

  Serial.printf("[SCHED] 下次=%lu 等待=%lus\r\n",
                (unsigned long)nextTxTimestamp,
                (unsigned long)(nextTxTimestamp - nowTs));
}

static void scheduleAfterSync(void) {
  linkLastRtc = rtcRead();

  if (tx_count == 0) {
    nextTxTimestamp = getCurrentTimestamp();
    Serial.printf("[SCHED] 首次对时，立即上报\r\n");
  } else {
    calcNextTxTime();
  }
}

/* ============================== 主流程 ============================== */
static void OnMaster(void)
{
  char tx_msg[TX_LEN];
  uint32_t today_sec = getTodaySecond();
  uint8_t gpsSlot = nextTxTimestamp ? isInGpsWorkWindowAt(nextTxTimestamp) : isInGpsWorkWindow();
  bool recovery = txGuardDue(rtcRead());
  if (recovery) {
    Serial.printf("[TXGUARD] 4h without TXDONE, force type 2\r\n");
    gpsSlot = gpsLatched = gpsWaitReport = txFailSkipWindow = 0;
    gpsContTotalMin = 0;
  }
  cachedBatteryPercent = getBatteryPercent();
  if (!recovery) loraInit(); // recovery initializes via rebuildRadio()
  if (gpsSlot) {
    /* The scheduled type 1 is mandatory even when battery protection,
     * a short wake interval or no signal prevented a usable presearch. */
    gpsPumpRadio();
    if (gpsLatched) {
      gpsPreFixOk = 1;
      gpsPreSec = gpsLatchedSec;
      gpsSuccessStatus(gpsPreStatus, 'A', gpsFix.sats);
      gpsExtLimit = 0;
    }
    /* Use the stored snapshot after early shutdown/deep sleep. Refresh only
     * a live extension; never reuse a previous round's sky for skipped GPS. */
    if (!gpsPreSearched) {
      gpsFailureStatus(gpsPreStatus, NULL, 0, 0, gpsBatteryOk() ? 'S' : 'B');
    } else if (gpsExtLimit && !gpsPreFixOk) {
      uint32_t now = millis();
      gpsPreSec = (now - gpsSearchStart + 999u) / 1000u;
      gpsPreBytes = gpsRxCount;
      gpsFailureStatus(gpsPreStatus, &gpsSignal, now, gpsPreBytes,
                       gpsBudget(cachedBatteryPercent, gpsExtendMin) ? 'E' : 'B');
    }
    if (!gpsBatteryOk() || !gpsBudget(cachedBatteryPercent, gpsExtendMin)) {
      gpsExtLimit = 0;
      if (gpsPowerState) gpsPowerOff();
    }
    if (gpsExtLimit) {
      uint32_t allowed = gpsBudget(cachedBatteryPercent, gpsExtendMin);
      if (allowed < gpsExtLimit) gpsExtLimit = allowed;
    }
    sendGpsPositionMessage(gpsPreSearched && gpsPreFixOk, TX_PERIODIC, gpsPreSec, gpsPreBytes, gpsPreStatus);
  } else {
    if (gpsPowerState) gpsPowerOff();
    gpsExtLimit = 0;
    /* Compact sends seconds-of-day; full sends the device's own Beijing-epoch
     * Unix timestamp so relays pass it through without adding their date. */
    uint32_t timeField = briefEnabled ? today_sec : getCurrentTimestamp();
    txCountNext();
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%lu|%d|%lu|",
             MSG_TYPE_TIME, deviceName, (unsigned long)timeField, cachedBatteryPercent,
             (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%lu|%d|",
             MSG_TYPE_TIME, deviceName, (unsigned long)timeField, cachedBatteryPercent);
#endif
    if (loraTx(tx_msg, 1u)) markPeriodicReport();
  }
  gpsPreSearched = gpsPreFixOk = 0;
  gpsPreStatus[0] = 0;
  gpsPreSec = gpsPreBytes = 0;
  openRxWindow();
  reportPendingMessages();

  if (!gpsBatteryOk()) {
    gpsWaitReport = gpsContTotalMin = 0;
    gpsExtLimit = 0;
    if (gpsPowerState) gpsPowerOff();
  }
  if (gpsWaitReport && (!gpsExtLimit || gpsContTotalMin)) {
    /* Explicit tracking takes over any ongoing acquisition without cycling power. */
    gpsWaitReport = 0;
    gpsExtLimit = 0;
    if (!gpsPowerState) gpsPowerOn();
    if (gpsContTotalMin) {
      gpsRunContinuous(gpsContTotalMin, 0u);
      linkLastRtc = rtcRead();
      gpsContTotalMin = 0;
    } else {
      gpsSearchAndReport(0u);
    }
    if (gpsPowerState) gpsPowerOff();
  }

  if (txGuardDue(rtcRead())) return;
  if (fastStartRounds > 0) fastStartRounds--;

  calcNextTxTime();
  if (gpsExtLimit) {
    /* An gps|0 received in this window shares the scheduled acquisition. */
    gpsWaitReport = 0;
    if (gpsFinishExtension(1u) && nextTxTimestamp > getCurrentTimestamp() + 8u) {
      delay(200u + esp_random() % 801u);
      char status[GPS_STATUS_SIZE];
      gpsSuccessStatus(status, 'R', gpsFix.sats);
      sendGpsPositionMessage(1u, TX_AUXILIARY, gpsLatchedSec, gpsRxCount, status);
    }
  }
  gpsLatched = 0;
  syncStateToRtc();

  /* 深睡前的提示（真正入睡在 loop 末端） */
  {
    uint32_t nowTs = getCurrentTimestamp();
    uint32_t waitSec = (nextTxTimestamp > nowTs) ? (nextTxTimestamp - nowTs) : 0;
    char nextBuf[24];
    formatTimestamp(nextTxTimestamp, nextBuf, sizeof(nextBuf));
    if (waitSec > 10) {
      Serial.printf("[SLEEP] 深睡%lum%lus %s\r\n",
                    (unsigned long)(waitSec / 60u), (unsigned long)(waitSec % 60u),
                    nextBuf + 11);
    } else {
      Serial.printf("[ACTIVE] %lum%lus后发送 %s\r\n",
                    (unsigned long)(waitSec / 60u), (unsigned long)(waitSec % 60u),
                    nextBuf + 11);
    }
  }
}

/* ============================== 启动/循环 ============================== */
static void fillBootCause(void) {
  esp_reset_reason_t r = esp_reset_reason();
  switch (r) {
    case ESP_RST_POWERON: strncpy(bootRstCause, "POR", sizeof(bootRstCause) - 1); break;
    case ESP_RST_SW:      strncpy(bootRstCause, "SW", sizeof(bootRstCause) - 1); break;
    case ESP_RST_PANIC:   strncpy(bootRstCause, "PANIC", sizeof(bootRstCause) - 1); break;
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT:     strncpy(bootRstCause, "WDT", sizeof(bootRstCause) - 1); break;
    case ESP_RST_DEEPSLEEP: strncpy(bootRstCause, "DSLP", sizeof(bootRstCause) - 1); break;
    default:              strncpy(bootRstCause, "RST", sizeof(bootRstCause) - 1); break;
  }
  bootRstCause[sizeof(bootRstCause) - 1] = '\0';
}

/* 省电：确认空闲的 GPIO 设内部下拉，避免悬空输入漏电。
 * 启动 strap / flash-PSRAM / USB / SX1262 / PA / GPS / UART / 电池等引脚不动。 */
static void pull_unused_pins_low(void) {
  /* V4 的 40/41 接 GNSS WAKEUP/PPS，不能作为空闲引脚下拉。 */
  static const uint8_t spare[] = {5, 6, 16, 22, 23, 24, 25,
#if !defined(WIFI_LORA_32_V4)
                                  40, 41,
#endif
                                  45};
  for (size_t i = 0; i < sizeof(spare) / sizeof(spare[0]); ++i) {
    pinMode(spare[i], INPUT_PULLDOWN);
  }
}

void setup(void) {
  Serial.begin(115200);
  delay(300);
  startLoopWatch();
  /* 与参考项目 OnlySendLora_v4 一致：Mcu.begin 在任何 GPS 上电/串口初始化之前完成，
   * 避免 gpsPreSearch() 里的 gpsPowerOn() 先于板级初始化执行。 */
  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);
  /* 与参考项目 initOLED()/VextON() 一致：永久打开 Vext(36) 外设总电源。
   * 消除外接到 GNSS 的供电/电平转换临界状态，避免概率性 0 字节（0B）。 */
  pinMode(VEXT_CTRL, OUTPUT);
  digitalWrite(VEXT_CTRL, LOW);

  loadNvsAll();

  if (rtcMagic != MY_RTC_MAGIC || esp_reset_reason() != ESP_RST_DEEPSLEEP) {
    /* 冷启动 */
    rtcMagic = MY_RTC_MAGIC;
    rtcSecAcc = lastTxDoneRtc = 0;
    timeSyncedFlag = 0;
    syncedTimestamp = 0;
    syncedRtcSec = 0;
    anchorRtcSec = 0;
    anchorTimestamp = 0;
    rtcDriftPerHour = 0;
    driftConverged = 0;
    lastDriftSample = 0;
    tx_count = 0;
    bootTxRounds = 0;
    fastStartRounds = 3;
    nextTxTimestamp = 0;
    periodicSeen = 0;
    linkPollReady = 0;
    linkSilentSec = 0;
    linkRecoveryStep = 0;
    lastSyncRelaySeen = 0;
    lastSyncRelay[0] = '\0';
    rxWinCount = rxOkCount = rxCrcErrCount = txFailCount = 0;
    gpsPreSearched = gpsPreFixOk = 0;
    gpsPreSec = gpsPreBytes = 0;
    gpsWaitReport = 0;
    gpsContTotalMin = 0;
    fillBootCause();
    bootRstPending = 1;
    syncStateToRtc();
  } else {
    restoreStateFromRtc();
    bootRstPending = 0;
  }

  gpsPowerOff();
  loraInitialized = 0;

  Serial.printf("\r\n[BOOT] 复位=%s 版本=%s\r\n", bootRstCause, DEMO_VER);
  Serial.printf("设备: %s 配置: %s 时隙=%u 台数=%u\r\n",
                deviceName, configStr, getDeviceIndex(), deviceCount);
  printTimeWindows("时段  : ");
  Serial.printf("[BOOT] 本地秒=%lu 对时=%u\r\n",
                (unsigned long)rtcRead(), timeSyncedFlag);

  syncStateToRtc();
  pull_unused_pins_low();
}

void loop(void) {
  if (txGuardDue(rtcRead())) {
    OnMaster();
    return;
  }
  linkSilenceCheck();
  uint32_t now = getCurrentTimestamp();
  if (now >= nextTxTimestamp) {
    OnMaster();
    return; /* recompute wake lead with the new slot and any new configuration */
  }
  uint32_t lead = RADIO_WAKE_LEAD_SEC;
  if (!gpsPreSearched && !gpsContTotalMin && gpsNeededTimelyAt(nextTxTimestamp)) {
    uint32_t interval = getConfigIntervalSec();
    if (fastStartRounds && interval > 60u) interval = 60u;
    uint32_t maxLead = interval - RADIO_WAKE_LEAD_SEC;
    uint32_t wanted = (gpsSearchMaxMs + GPS_PWR_ON_DELAY_MS) / 1000u + RADIO_WAKE_LEAD_SEC;
    lead = wanted < maxLead ? wanted : maxLead;
  }
  if (nextTxTimestamp - now > lead) {
    syncStateToRtc();
    enterSleepUntil(rtcForTimestamp(nextTxTimestamp - lead));
    delay(20);
    return;
  }
  if (lead > RADIO_WAKE_LEAD_SEC) {
    cachedBatteryPercent = getBatteryPercent();
    gpsPreSearch();
    if (txGuardDue(rtcRead())) return;
    now = getCurrentTimestamp();
    if (!gpsExtLimit && nextTxTimestamp > now + RADIO_WAKE_LEAD_SEC) {
      syncStateToRtc();
      enterSleepUntil(rtcForTimestamp(nextTxTimestamp - RADIO_WAKE_LEAD_SEC));
    }
  }
  loraInit();
  while (getCurrentTimestamp() < nextTxTimestamp) {
    serviceLoopWatch();
    if (txGuardDue(rtcRead())) break;
    gpsPumpRadio();
    delay(50);
  }
  OnMaster();
}
