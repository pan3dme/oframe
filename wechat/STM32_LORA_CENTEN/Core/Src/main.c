/* USER CODE BEGIN Header */
/**
 * CENTEN LoRa/4G gateway, STM32F103C8T6 + PAN3029.
 * UART IRQs only receive bytes; RF IRQs only record events.
 * Packet parsing, RF operations and downlink scheduling run in main.
 * See README_CENTEN.md for protocol limits and validation.
 * Copyright (c) 2025 STMicroelectronics. All rights reserved.
 * Licensed under LICENSE when supplied; otherwise provided AS-IS.
 */
/* USER CODE END Header */
/* Includes ------------------------------------------------------------------*/
// STM32 HAL 库主头文件，包含所??HAL 驱动接口
#include "main.h"

/* Private includes ----------------------------------------------------------*/
/* USER CODE BEGIN Includes */
#include "centen_forward.h"
#include "centen_info.h"
#include "centen_manage.h"
#include "centen_support.h"
#include "centen_uart.h"
#include "centen_recovery.h"
#include "centen_relay.h"
  #include "common_test.h"  /* device-name/msg-type helpers (project-local Common/) */
#include "pan3029_port.h" // PAN3029 硬件端口适配层头文件
#include "pan3029_rf.h"   // PAN3029 LoRa 射频驱动头文??
#include "radio.h"        // LoRa 射频参数配置 (DEFAULT_FREQ/DEFAULT_SF ??
#include "crc.h"          // CRC16-CCITT (SW frame check)
#include "lora_bin_codec.h"

#if defined(CENTEN_CODEC_TEST)
/* External ABI for the emulator: internal static functions may be specialized by the compiler. */
__attribute__((used)) int test_encode(const char *s, uint8_t *b, unsigned cap) {
  return lora_bin_encode_capped(s,b,cap);
}
__attribute__((used)) int test_decode(const uint8_t *b, unsigned n, char *s, unsigned cap) {
  return lora_bin_decode(b,n,s,cap,NULL);
}
#endif
#include "stdio.h"        // 标准输入输出库，用于 printf 调试输出
#include "stdlib.h"       // 标准库函数，提供 atoi() 等工具函??
#include "string.h"       // 字符串处理库，提??memcpy/strncmp/memset 等函??

/* USER CODE END Includes */

/* Private typedef -----------------------------------------------------------*/
/* USER CODE BEGIN PTD */

/* DTU 发送队列：环形缓冲区，每条消息最??256 字节，最??5 ??*/
#define DTU_QUEUE_SIZE 3
#define DTU_MSG_MAX_LEN 384

/* --- DTU platform PING heartbeat (server->4G->DTU->uart end-to-end link
 * proof). Platform polls e.g. "PING1200"; the number in the frame IS the
 * timeout window in seconds. Lost heartbeat -> link broken -> RST DTU,
 * then report "8|dev|DTURST|PING<win>| once the link recovers */
#define DTU_PING_WIN_DEFAULT_MS 3600000u /* 平台未发 PING<N> 前的默认看门狗窗口 1 小时
                                          *（首条带数字 PING 到达后精确覆盖） */
static uint32_t dtuPingWinMs      = DTU_PING_WIN_DEFAULT_MS;
static uint32_t dtuLastPingTick   = 0;       /* HAL_GetTick() of last PING */
static uint8_t  dtuPingGot        = 0;       /* 1 = at least one PING seen */
static uint32_t dtuPingGraceStart = 0;       /* grace start (boot / post-RST) */
static uint8_t  configBootSent = 1;  /* 配置帧待上报：开机置 1（每次重启待发），休眠唤醒重置 1，首次对时后清 0 */
/* IWDG: nominal 10s; budget against the fastest LSI, not an exact ten seconds. */
#define WDG_IWDG_RELOAD 1561u        /* LSI 40kHz/256 ≈ 156Hz → 1561 计数 ≈ 10s */
#define WDG_STREAK_MAGIC CENTEN_BOOT_COOKIE   /* BKP DR1 魔术字：DR2 = 连续咬狗计数（跨复位保持） */
static uint32_t wdgStreak = 0;       /* Clear only after 60s of stable local services. */
static uint8_t  wdgIwdgBoot = 0;     /* 1=本次复位由 IWDG 咬狗引起，联网后上报 rst_iwdg */
static uint8_t  wdgPorBoot = 0;      /* 1=本次复位由断电重启引起，联网后上报 rst_por */
#define RF_CHK_INTERVAL_MS 30000u   /* RF 健康探针周期：30s 一次 */
#define RF_CHK_FAIL_LIMIT  3u       /* 连续 3 次回读异常 → 重初始化射频 */
static uint32_t rfChkTick = 0;       /* 探针节流时间戳 */
static uint32_t bootResetFlags, bootBackoffMs;
static uint16_t recoveryBootReason;
static uint8_t recoveryBootReportPending;
static CentenRecovery bootHealth, rfRecovery, uartRecovery;
static uint8_t radioProbeGood, radioTxFailStreak;
static uint32_t radioProbeTick, radioRecoveryReportTick;
static uint8_t uartRecoveryPending, uartRebuildCount;
static uint32_t uartRebuildTick, uartErrorSeen;
static uint8_t dtuAutoResets, dtuNoReplyResets, dtuLocalReplySeen;
static uint32_t dtuNextAutoReset, dtuLastLocalReplyTick, dtuLastAutoResetTick;
static uint32_t dtuTimeQueryTick = 0; /* last nettime attempt (independent backoff) */
static uint8_t  rfChkFails = 0;      /* 连续回读异常计数（成功清零） */

typedef struct {
  char buf[DTU_MSG_MAX_LEN]; // 消息内容
  uint16_t len;              // 消息长度
} DtuQueueItem_t;

/* USER CODE END PTD */

/* Private define ------------------------------------------------------------*/
/* USER CODE BEGIN PD */
#define DEMO_VER "V1.18"                // 演示版本??

#define RX_LEN 96             // LoRa 接收缓冲区最大长度（字节??
#define LORA_SILENT_REPORT_MS 600000u  // LoRa 静默看门狗阈值（工作区间内连续 10 分钟无帧即上报）
#define CENTEN_LORA_TX_MAX 36 /* complete wire frame including CRC */
#define CENTEN_MSG_RELAY_CMD 7 /* relay-to-relay command forward (legacy type 7 unused on air) */
/* LoRa 接收后延时下发时间（ms）：指令??upgps ??1000，对时帧??1500 */
#define LORA_CMD_DELAY_MS      800 // Individual and batch downlinks share the same delay.
#define LORA_SYNCTIME_DELAY_MS 2300 // after uplink: wait past cmd frame air time (~1.0s @SF11) before timesync reply

/* Work mode - 工作模式定义 */
#define MODE_RX 1   // 接收模式
/* MODE_TX 已删除：进入该模式的唯一途径是按??K2，K2 移除后无触发源，
 * 连同 do_tx_send() / txMsg / lastTxTick 一并移除??
 * 恢复定时发射时把 #define MODE_TX 2 补回即可 */
/* USER CODE END PD */

/* Private macro -------------------------------------------------------------*/
/* USER CODE BEGIN PM */

/* USER CODE END PM */

/* Private variables ---------------------------------------------------------*/
/* hcan(CAN) / hi2c1(I2C) 已删除：
 * 两者的 MX_xxx_Init() 在整个工程里从未定义也从未调用，
 * ??CAN / I2C 外设从未被初始化过，属于死代码，
 * 连同 MSP 初始化函数、CAN 的两??ISR、HAL 驱动??.ioc 引脚一并移??*/
SPI_HandleTypeDef hspi1; // SPI1 用于 LoRa PAN3029（硬??SPI??
UART_HandleTypeDef huart1;
UART_HandleTypeDef huart3; // USART3 用于 DTU 通信

static char deviceName[16] = "v0-100"; /* default; bindDeviceId renames+persists */
 
/* USER CODE BEGIN PV */


// 工作模式相关

static uint8_t workMode = MODE_RX;     // 当前工作模式（RX/TX/IDLE??
                                       // （txMsg/lastTxTick 已随 do_tx_send 移除??
                                       //   原按键消抖时间戳已随 K1/K2 移除??

/* LoRa receive buffers - LoRa 接收缓冲??*/

extern struct RxDoneMsg
    RxDoneParams; // 外部声明：接收完成时的消息结构体（在驱动中定义）

/* DTU (USART3) 接收缓冲??*/
static CentenFramer dtuFrame;
static uint32_t dtuOverflowSeen;
static uint32_t dtuRecoveryStart;
static uint32_t dtuQueryTick;
static uint8_t dtuQueryStage;
static uint8_t dtuQueryPending;
static uint8_t dtuQueryAnswered;
static uint32_t dtuResetCount;
static uint32_t dtuParseRejected;
static uint32_t dtuTxFailures;
static uint32_t dtuQueueDropped;
static uint8_t syncReportPending;
/* Non-work-time hourly receive pulse window state */
static uint8_t dtuLinkOn = 1;
static uint8_t pulseActive = 0;
static uint32_t pulseEndTick = 0;
static uint8_t pulseNeedTimeSync = 0;
static uint8_t pulseTimeSyncDone = 0;
static uint32_t configActiveAddr;
static uint32_t configSequence;

/* ISR only records events. All PAN3029/SPI operations run in main context. */
static volatile uint8_t radioIrqPending;
static uint8_t radioTxActive;
static uint8_t radioPowerDirty;
static uint32_t radioTxStart;
static int radioTxPendingSlot = -1;
static uint32_t radioTxGeneration;
static uint32_t pendingGeneration;
static uint8_t radioRecoverPending;
static uint32_t radioRecoverTick;
static RelayQuery relayInfo;
static RelayStats relayStats;
static uint32_t uptimeTick, uptimeSeconds;
static uint32_t radioTxTimeouts;
/* raw plaintext broadcast queue: text from mini program sent verbatim to LoRa,
 * never executed locally. */
static char dtuCmdBroadcast[36];
static uint32_t dtuCmdDue;
static uint8_t dtuCmdSending;
static uint32_t radioRxRejected;
static uint32_t radioJobsDropped;
#define DTU_RECOVERY_GRACE_MS 180000u
#if DTU_WIN_GATE
#define DTU_LINK_ON() (dtuLinkOn) /* 工作区间内才视为 DTU 链路活跃 */
#else
#define DTU_LINK_ON() (1u)
#endif
#define DTU_QUERY_WAIT_MS 5000u
#define DTU_FIRST_QUERY_MS 3000u /* 开机首查 DTU 前最短延时：只给 DTU 上电稳定，
                                  * 之后全部事件驱动（查询无应答自动重试） */
#define DTU_CSQ_PROBE_MS 60000u  /* local liveness probe while network time is missing */
#define DTU_RESET_BACKOFF_MAX_MS 3600000u /* cap local-silence DTU reset backoff at 1h */
#define DTU_RESET_HEALTHY_MS 600000u      /* 10min healthy local replies clear reset backoff */
#define CONFIG_PAGE_A 0x0800F800u
#define CONFIG_PAGE_B 0x0800FC00u
#define LORA_JOB_COUNT 8
typedef struct {
  uint8_t used;
  char deviceId[32];
  uint16_t batchGeneration;
  uint32_t due;
} LoraJob;
static CentenBatch gBatch;
static FwdHistory relayHistory;
static LoraJob loraJobs[LORA_JOB_COUNT];
extern int centen_radio_spi_failed(void);
extern void centen_radio_spi_clear(void);

static uint32_t dtuCsqTick = 0;      // nettime 查询定时器：记录上次发送时??
static char     dtuIccidStr[24] = ""; // SIM ??ICCID??0 位，续费/换卡核对用）
static uint8_t  dtuIccidGot = 0;     // 1=已获取到 ICCID，不再重复查??
static char     dtuImsiStr[24] = ""; // SIM ??IMSI??5 位，用户识别码）
static uint8_t  dtuImsiGot = 0;      // 1=已获取到 IMSI，不再重复查??
static uint32_t dtuIccidTick = 0;    // ICCID/IMSI 查询独立定时器（拿到网络时间后才启动??
static uint32_t dtuCsqAnswerTick = 0; // 最近一次收??CSQ 应答的时刻（0=还没收到过）
static uint8_t  dtuRstByCsq = 0;     // 1=??CSQ 死机复位??DTU，恢复联网后上报一次告知服务器
static uint32_t syncReportDue = 0;   // 上报到期时刻（nettime 成功后延??10 秒，0=无待报）
static uint32_t dtuTimestamp = 0;    // DTU 网络时间 Unix 时间戳（秒）
static uint32_t dtuSyncTick = 0;     // 对时时的 HAL_GetTick() 值，用于实时计算
static uint8_t dtuTimeValid = 0;     // 网络时间是否已获取成??
static int dtuCsqRssi = 0;           // DTU CSQ 信号强度??
static uint8_t dtuNetTimeFailCount = 0;  // DTU 网络时间连续失败计数器（达到 3 次复??DTU??
static uint32_t rtcSendCount = 0;    // 对时上报计数??
static uint8_t localTxPower = DEFAULT_PWR; /* Persisted with the complete settings snapshot. */
static uint32_t currentFreqHz = DEFAULT_FREQ; /* lorahz: saved separately, applied on RF wake */
static uint16_t cacheLimit = 100u;  /* LoRa replay cache limit (10~100), persisted separately */
static char loraFilter[8] = ""; /* uplink device-name prefix filter (case-insensitive, ""=all) */
static int batteryValue = 85;    /* 电量(%): 每次对时上报前 ADC 实测刷新，初值 85 */
static char configStr[32] = "30,0M,0M"; // 默认配置: 30分钟上报周期,开机时间0M,接收时间0M（可通过DTU修改）??
static char centerStr[32] = "";      // 农场中心坐标 "lat,lng"（空=未设置）
/* 中心坐标数值缓存（1e-5 度）：还原子设备"相对偏移"上报用??
 * ??centerStr ??加载Flash / MAPCT 设置 两处同步 */
static int32_t relayCenterLat = 0;
static int32_t relayCenterLng = 0;
static uint8_t relayCenterValid = 0;

/* DTU 发送队列变??*/
static DtuQueueItem_t dtuQueue[DTU_QUEUE_SIZE];
static uint8_t dtuQueueHead = 0;     // 出队索引
static uint8_t dtuQueueTail = 0;     // 入队索引
static uint8_t dtuQueueCount = 0;    // 当前队列中的消息数量
static uint32_t dtuWinDropped = 0; /* 工作区间外丢弃的上报条数统计 */
static uint32_t dtuLastSendTick = 0; // 上次发送时间戳（用??100ms 间隔控制??

/* Flash 配置存储
 * 同一页内分区存放（Flash 擦除以页为单位，任何一项写入都要整页重写）??
 *   +0  : CONFIG_MAGIC(4B) + 对时配置字符??32B)
 *   +64 : CENTER_MAGIC(4B) + 农场中心坐标字符??32B) */
#define CONFIG_FLASH_ADDR 0x0800FC00 // Flash 最后一页（STM32F103C8T6 64KB??
#define CONFIG_MAGIC 0xA5A5A5A5      // 有效数据标志
#define CENTER_FLASH_OFF 64          // 农场中心坐标区在配置页内的偏??
#define CENTER_MAGIC 0x5A5A5A5A      // 中心坐标有效数据标志

/* Legacy V1.2 name/power formats: read-only migration support. */
#define NAME_RECORD_OFF 256
#define NAME_MAGIC      0x4E414D45u /* "NAME" */
#define NAME_COMMIT     0x4E414D31u /* "NAM1" */

/* txpower persistence: 16-byte record at +320 inside the config page
 * (magic, power, ~power, commit) ?? inverse check instead of CRC. */
#define POWER_REC_OFF   320u
#define POWER_MAGIC     0x52574F50u /* "POWR" */
#define POWER_COMMIT    0x52573031u /* "POW1" */

/* lorahz frequency record: 16 bytes at +336 in the config page. Kept separate
 * from the V2 settings record so existing snapshots stay valid after upgrade. */
#define FREQ_REC_OFF    336u
#define FREQ_MAGIC      0x51524546u /* "FREQ" */
#define FREQ_COMMIT     0x51524531u /* "FRE1" */

/* LoRa cache count record: 16 bytes at +352, same page as lorahz. */
#define CACHE_REC_OFF   352u
#define CACHE_MAGIC     0x48434143u /* "CACH" */
#define CACHE_COMMIT    0x4B434143u /* "CACK" */

/* uplink device-name prefix record: 16 bytes at +368 in the config page.
 * Layout: magic(4) + prefix(8, NUL-terminated) + commit(4). */
#define FILT_REC_OFF    368u
#define FILT_MAGIC      0x544C4946u /* "FILT" */
#define FILT_COMMIT     0x544C4631u /* "FIL1" */

typedef struct {
  uint32_t magic;    /* NAME_MAGIC */
  char     name[16]; /* device name, NUL terminated */
  uint32_t crc;      /* CRC32 over magic+name fields */
  uint32_t commit;   /* NAME_COMMIT, written last */
} CentenNameRecord;

/* 工作时间 62 进制字典
 * 配置串格?? "<周期分钟>,<工作时间2字符>"，如 "30,0M"
 * @note 顺序必须严格?? 数字 + 大写字母 + 小写字母（共 62 个）
 *       已用实配值核?? "00"=00:00~01:00, "0G"=00:00~17:00, "38"=10:00~20:00
 *       其中 "0G" 是唯一能区分大小写块顺序的判例，一旦对调结果就变成 01:00~21:00
 * @warning 顺序若与云端不一致，解码值会整体偏移，务必保持三块次序不??*/
#define TIME_DICT "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

/* 待执行指令缓存：每个设备最多缓存一??DTU 下发的指??*/
#define PENDING_CMD_MAX_SLOTS 16 // max pending devices (16*108B=1728B); freed RAM reserved for stack

typedef struct {
  uint8_t used;      // 该槽位是否被占用
  char deviceId[32]; // 目标设备 ID
  char cmd[32];      // 指令内容
  char val[32];      // 指令参数
  uint8_t hasExpiry;
  uint32_t generation;
  uint32_t expireTick; // 0=永久缓存；非0=到期时刻（JSON "time" 分钟数，超时不再下发??
} PendingCmd_t;

static PendingCmd_t pendingCmdCache[PENDING_CMD_MAX_SLOTS];

/* lorasw 指令状态：LoRa 射频开??
 *   1 = 射频工作，正常收??
 *   0 = 射频深度休眠（rf_deepsleep），不再收发
 * @note 休眠只关 LoRa 芯片，MCU ??4G/DTU 继续运行??
 *       所以云端仍可经 4G 下发 lorasw|1 远程唤醒
 * @warning 该状态只??RAM，刻意不落盘：默认和重启后都??可收????
 *          掉电或复位即自动恢复收发，不会出??关掉后醒不过??的死状??
 *          若要??lorasw|0 跨重启保持，必须落盘，但那会引入上述风险 */
static uint8_t loraSwOn = 1;         // LoRa 射频开关（1=开, 0=关）

/* 工作区间自动控制状??
 * @note 边沿触发：只??进出工作区间"的那一刻自动开关射频，
 *       区间内部不强制，这样区间内手??lorasw|0 关掉后会一直保持关闭，
 *       直到区间结束再进入才自动重开 —??手动关在区间内才有效
 * @warning 工作区间优先级高??lorasw 指令??
 *          区间外一律休眠，且拒??lorasw|1 开??*/
static uint8_t prevInWorkWindow = 1;   // 上次是否在 DTU 开机时间窗内（边沿检测，第 2 段控制）
static uint8_t prevLoraWin = 1;        // 上次是否在 LoRa 开启时间窗内（边沿检测，第 3 段控制）
static uint32_t loraLastRxTick = 0;    // 最近一次收到有效 LoRa 帧的时刻（静默看门狗基准，0=开机未初始化）
static uint32_t workWinCheckTick = 0;  // 工作区间检测节流时间戳

/* ---- RTC/深度休眠：备份域 RTC 走时（STOP 休眠期间持续），窗外出窗休眠用 ---- */
static uint8_t rtcTimeValid = 0;       /* 1 = RTC 计数已是真实 unix 时间（nettime 同步过） */
static volatile uint8_t rtcAlarmFired = 0; /* RTC 报警 IRQ 置位（WFI 唤醒来源标记） */

/* 按键 K1/K2 相关代码已整体移除：本板未焊??K1/K2，只保留复位??
 * 移除原因??MX_GPIO_Init ??K1/K2 引脚配置处的说明（悬空会伪造中断） */

/* USER CODE END PV */
/* Private function prototypes -----------------------------------------------*/
// 系统函数声明
void SystemClock_Config(void);         // 系统时钟配置函数
static void MX_GPIO_Init(void);        // GPIO 初始化函??
static void MX_SPI1_Init(void);        // SPI1 初始化（LoRa 硬件 SPI??
static void MX_USART1_UART_Init(void); // USART1 初始化（调试串口??
static void MX_USART3_UART_Init(void); // USART3 初始化（DTU 通信??
static void MX_ADC1_Init(void);           /* ADC1 电量采样（PA0 分压） */
static uint16_t ADC1_Read(void);
static uint8_t GetBatteryPercent(void);
static void MX_NVIC_Init(void);        // NVIC 中断控制器初始化

/* USER CODE BEGIN PFP */
// 用户自定义函数声??
static void printf_logo(void);   // 打印工程信息 Logo
static int device_name_valid(const char *name); /* bindDeviceId value check */
static void loadNameFromFlash(void);            /* bound name from Flash */
static void OnSlave(void);       // LoRa 从机接收处理函数
static uint8_t lora_filter_accept(const char *frame); /* uplink device-name prefix gate */
static void lora_rf_sleep(void);   // 关闭 LoRa 射频（深度休眠）
static uint8_t lora_rf_wake(void); // 唤醒 LoRa 射频并恢复接??
/* do_tx_send() 已随 MODE_TX 一并删除（无触发源??*/
static void sendToDtu(const char *loraStr, int rssi,
                      int snr); // 统一上报DTU（JSON格式，入队）
static void enqueueDtuMsg(const char *msg, int len); // 将消息加??DTU 发送队??
static void processDtuQueue(void);     // 处理 DTU 发送队列（每秒发一条）
static void loadConfigFromFlash(void); // ??Flash 加载配置 + 农场中心坐标
static uint8_t flash_save_all(void);   // 整页重写：对时配??+ 农场中心坐标
static void sendCenterToDtu(void);  // 上报农场中心坐标 1|name|lat,lng|
static int center_coord_valid(double lat, double lng); // 经纬度合法性校??
static void syncRelayCenter(void);      // 中心坐标字符??>数值缓??1e-5??
static uint8_t restoreRelCoord(const char *in, char *out,
                               int outSize); // 相对偏移帧还原成绝对坐标
static void applyRelayCommand(char *cmd, char *val, uint32_t timeMin, const char *devId);
static void receiveManagement(char *frame);
static void reportRelayItem(unsigned item, uint8_t cache);
static void parseDtuCommand(char *buf);         // JSON 解析 DTU 下发指令
static uint32_t getCurrentTimestamp(void);      // 获取当前实时时间??
static uint32_t dateTimeToTimestamp(int year, int month, int day, int hour,
                                    int min, int sec); // 日期转Unix时间??
static uint32_t getConfigIntervalMs(void); // ??configStr 解析对时间隔（毫秒）
static int twoCharToIndex(const char *str); // 2 字符??TIME_DICT 解成 62 进制??
static int getWorkTimeFromConfig(void);    // 取配置第 2 段（开机时间）字段并解码 → DTU 开关窗
static int getLoraTimeFromConfig(void);    // 取配置第 3 段（LoRa 开启时间）字段并解码 → LoRa 开关窗??
static uint8_t indexToTimeWindow(int idx, uint8_t *outStart,
                                uint8_t *outEnd); // idx 转工作时间窗??
static uint8_t workWindowEndAdj(uint8_t end); // 工作窗口结束小时修正（方案C??
static uint8_t getWorkClockHour(void);        // 工作时钟：取当天小时(0~23)
static uint8_t isInDtuWindow(void);           // 当前是否处于 DTU 开机时间窗内（第 2 段控制）
static uint8_t isInLoraWindow(void);          // 当前是否处于 LoRa 开启时间窗内（第 3 段控制）??
static void cachePendingCommand(const char *deviceId, const char *cmd,
                                const char *val, uint32_t timeMin); // 缓存待执行指??
static uint8_t
checkPendingCommand(const char *deviceId); // 检查是否有缓存指令，返??=??0=??
static uint8_t sendPendingCommand(
    const char *deviceId); // 发送缓存指令并清除，返??=已发??0=??

static void serviceRadio(void);
static void scheduleLoraReply(const char *deviceId, uint8_t hasCommand, uint16_t batchGeneration);
static int startLoraTx(const uint8_t *data, int len, int pendingSlot);
static void processDtuInput(void);
static void processDtuFrame(char *frame);
static void processDtuQueries(void);
static void dtuHardwareReset(void);
static int radioEnterRx(void);
static void scheduleRadioRecovery(void);
static void noteUartFailure(void);
static void serviceUartRecovery(void);
static void serviceRecovery(void);
static void noteDtuReply(void);
static uint8_t dtuAutomaticReset(void);
static uint32_t dtuTimeRetryPeriodMs(void);
static void recoveryReboot(uint16_t reason);
static void wdg_feed(void);
static void wdg_capture_boot(void);
static void wdg_boot_backoff(void);
static void rtc_hw_start(void);              /* 备份域 RTC 启动（幂等）+ 恢复跨复位时间 */
static uint32_t rtc_read_counter(void);      /* 读 RTC 秒计数（unix 秒） */
static void rtc_sync_from_unix(uint32_t ts); /* nettime 同步 → 写 RTC + 置有效标志 */
static uint8_t rtc_alarm_set(uint32_t ts);   /* 设 RTC 报警时刻（并清挂起），0=写失败 */
static void enter_stop_wfi(void);            /* 进 STOP 深度休眠（RTC/EXTI 唤醒） */
static uint8_t deepSleepUntilWorkWindow(void);  /* 窗外 STOP 休眠：周期喂狗，下窗唤醒 */
static void parkUnusedPins(void);            /* 未用引脚全部置模拟输入（最低漏电） */
static void dtuUartPinsOff(void);            /* DTU 断电时 PB10 TX 置模拟（防倒灌） */
static void dtuUartPinsOn(void);             /* DTU 上电时恢复 PB10 TX 复用推挽 */
/* USER CODE END PFP */

/* Private user code ---------------------------------------------------------*/
/* USER CODE BEGIN 0 */
/* bindDeviceId value check: 1..15 chars, alnum plus '-' and '_'. */
static int device_name_valid(const char *name) {
  return centen_device_name_valid(name);
}

/* armclang defines __GNUC__ for GCC compatibility, but MicroLIB's printf()
 * calls fputc(), not the GCC/newlib __io_putchar() hook.  Plain #ifdef
 * __GNUC__ sends every AC6 printf into a black hole (silent boot). */
#if defined(__GNUC__) && !defined(__ARMCC_VERSION)
#define PUTCHAR_PROTOTYPE int __io_putchar(int ch)
#else
#define PUTCHAR_PROTOTYPE int fputc(int ch, FILE *f)
#endif


/**
 * @brief  printf 底层输出函数重定??
 * @note   ??printf 输出的每个字符通过 USART1 发送出??
 * @param  ch: 要输出的字符
 * @retval 返回输出的字??
 */
PUTCHAR_PROTOTYPE {
  // 通过 USART1 发送单个字符，超时时间 0xFFFF
  (void)f;
  HAL_UART_Transmit(&huart1, (uint8_t *)&ch, 1, 2);
  return ch;
}

/**
 * @brief  打印工程信息 Logo
 * @note   在系统启动时调用，显示工程名称、版本、日期、硬件配置等信息
 */
static void printf_logo(void) {
  printf("CENTEN %s %luMHz\r\n", DEMO_VER,
         (unsigned long)(currentFreqHz / 1000000u));
}

/**
 * @brief  LoRa 从机接收处理函数
 * @note   功能说明??
 *         1. 检查接收完成标志，若收到数据则读取 RSSI/SNR/数据内容
 *         2. 与上次接收的数据对比，标记为 [SAME] ??[DIFF]
 *         3. 打印接收信息（信号强度、信噪比、长度、内容）
 *         4. 处理接收错误（CRC 错误、超时）
 *         5. 重新进入单次超时接收模式（超时时??5-15 秒）
 */
static int radioEnterRx(void) {
  return rf_enter_continous_rx() == RF_OK && !centen_radio_spi_failed();
}

static int startLoraTx(const uint8_t *data, int len, int pendingSlot) {
  uint32_t txTime = 0;
  uint8_t frame[CENTEN_LORA_TX_MAX + 4u];
  char text[CENTEN_COMMAND_FRAME_SIZE];
  int wireLen;
  if (!loraSwOn || radioTxActive || len <= 0)
    return 0;
  if (len >= (int)sizeof(text)) return 0;
  memcpy(text, data, (size_t)len);
  text[len] = 0;
  wireLen = lora_bin_encode_capped(text, frame, CENTEN_LORA_TX_MAX);
  if (wireLen <= 0) { printf("[TX] invalid or oversized frame\r\n"); return 0; }
  rf_set_transmit_flag(RADIO_FLAG_IDLE);
  if (rf_single_tx_data(frame, (uint8_t)wireLen, &txTime) != RF_OK ||
      centen_radio_spi_failed()) {
    scheduleRadioRecovery();
    return 0;
  }
  radioTxActive = 1;
  radioTxStart = HAL_GetTick();
  radioTxPendingSlot = pendingSlot;
  if (pendingSlot >= 0) radioTxGeneration = pendingCmdCache[pendingSlot].generation;
  printf("[TX] %s\r\n", (const char *)data);
  return 1;
}

static void scheduleLoraReply(const char *deviceId, uint8_t hasCommand, uint16_t batchGeneration) {
  int i, slot = -1;
  for (i = 0; i < LORA_JOB_COUNT; i++) {
    if (loraJobs[i].used && strcmp(loraJobs[i].deviceId, deviceId) == 0) { slot = i; break; }
    if (!loraJobs[i].used && slot < 0) slot = i;
  }
  if (slot < 0) { radioJobsDropped++; return; }
  loraJobs[slot].used = 1;
  loraJobs[slot].batchGeneration = batchGeneration;
  strcpy(loraJobs[slot].deviceId, deviceId);
  loraJobs[slot].due = HAL_GetTick() +
      (hasCommand ? LORA_CMD_DELAY_MS : LORA_SYNCTIME_DELAY_MS);
}

static void serviceRadio(void) {
  uint32_t now = HAL_GetTick();
  int i, selected = -1;
  char txData[CENTEN_COMMAND_FRAME_SIZE];
  int len;
  if (radioIrqPending && loraSwOn) {
    /* Clearing before processing preserves a newly arriving edge. */
    radioIrqPending = 0;
    rf_irq_process();
  }
  if (centen_radio_spi_failed() && !radioRecoverPending) scheduleRadioRecovery();
  if (radioRecoverPending) {
    if (isInLoraWindow()) {
      if (rfRecovery.failures >= CENTEN_RF_RECOVERY_LIMIT) recoveryReboot(CENTEN_FAULT_RF);
      if (now - radioRecoveryReportTick >= 60000u) {
        char report[48];
        radioRecoveryReportTick = now;
        snprintf(report, sizeof(report), "8|%s|RFREC|%u|", deviceName, rfRecovery.failures);
        sendToDtu(report, dtuCsqRssi, 0);
      }
      if (now - radioRecoverTick >= 5000u) lora_rf_wake();
    }
    return;
  }

  if (!loraSwOn) return;
  if (radioTxActive) {
    if (rf_get_transmit_flag() == RADIO_FLAG_TXDONE) {
      centen_relay_tx_done(now);
      ++relayStats.txDone;
      radioTxFailStreak = 0;
      if (dtuCmdSending) {
        dtuCmdSending = 0;
        dtuCmdBroadcast[0] = 0;
        printf("[RAW] sent\r\n");
      }
      if (radioTxPendingSlot >= 0 && pendingCmdCache[radioTxPendingSlot].used &&
          pendingCmdCache[radioTxPendingSlot].generation == radioTxGeneration) {
        memset(&pendingCmdCache[radioTxPendingSlot], 0, sizeof(PendingCmd_t));
        printf("[PND] tx\r\n");
      }
    } else if (now - radioTxStart < 3000u) return;
    else {
      centen_relay_cancel();
      radioTxTimeouts++;
      centen_recovery_failed(&rfRecovery, now);
      bootHealth.stable = 0;
      if (++radioTxFailStreak >= 3u) {
        scheduleRadioRecovery();
        return;
      }
      printf("[LoRa] tmo\r\n");
    }
    if (dtuCmdSending) {
      dtuCmdSending = 0;
      dtuCmdBroadcast[0] = 0;
      printf("[RAW] tmo\r\n");
    }
    radioTxActive = 0;
    radioTxPendingSlot = -1;
    rf_set_transmit_flag(RADIO_FLAG_IDLE);
    /* Yield to UART/DTU work between fragments without rearming RX mid-batch. */
    if (centen_relay_active()) return;
    radioEnterRx();
  }
  if (!isInLoraWindow()) return;
  if (radioPowerDirty) {
    if (rf_set_tx_power(localTxPower) != RF_OK || centen_radio_spi_failed()) return;
    radioPowerDirty = 0;
  }
  if (rf_get_recv_flag() == RADIO_FLAG_RXDONE) return;
  for (i = 0; i < LORA_JOB_COUNT; i++) {
    if (!loraJobs[i].used || !centen_due(now, loraJobs[i].due)) continue;
    if (selected < 0 || (int32_t)(loraJobs[i].due - loraJobs[selected].due) < 0)
      selected = i;
  }
  if (dtuCmdBroadcast[0] && !dtuCmdSending && selected < 0 && !centen_relay_active() &&
      !(now - loraLastRxTick < LORA_CMD_DELAY_MS)) {
    if (now - dtuCmdDue >= 30000u) {
      dtuCmdBroadcast[0] = 0;
      printf("[RAW] expired\r\n");
    } else {
      dtuCmdSending = 1;
      if (!startLoraTx((uint8_t *)dtuCmdBroadcast, (int)strlen(dtuCmdBroadcast), -1)) {
        dtuCmdSending = 0;
        dtuCmdBroadcast[0] = 0;
      }
      return;
    }
  }
  if (centen_relay_active() || selected < 0) {
    int replaying = centen_relay_active();
    len = centen_relay_next(txData, deviceName, now);
    if (len > 0 && len < (int)CENTEN_RELAY_FRAME_SIZE) {
      if (!startLoraTx((uint8_t *)txData, len, -1)) {
        centen_relay_cancel();
        if (loraSwOn && !radioRecoverPending) radioEnterRx();
      }
    } else if (replaying && !centen_relay_active()) {
      radioEnterRx(); /* Last record filtered or oversized. */
    }
    return;
  }
  /* An old wake window must never produce a late reply to the wrong uplink. */
  if (now - loraJobs[selected].due > 1000u) {
    loraJobs[selected].used = 0;
    radioJobsDropped++;
    return;
  }
  if (checkPendingCommand(loraJobs[selected].deviceId)) {
    sendPendingCommand(loraJobs[selected].deviceId);
  } else if ((len = batch_reply(&gBatch, loraJobs[selected].batchGeneration, now,
                                loraJobs[selected].deviceId, CENTEN_LORA_TX_MAX,
                                txData, sizeof(txData))) > 0) {
    startLoraTx((uint8_t *)txData, len, -1);
  } else if (dtuTimeValid) {
    uint32_t ts = getCurrentTimestamp();
    len = snprintf(txData, sizeof(txData), "%d|%lu|%s|", MSG_TYPE_SYN_TIME,
        (unsigned long)ts, deviceName);
    if (len > 0 && len < (int)sizeof(txData)) startLoraTx((uint8_t *)txData, len, -1);
  }
  loraJobs[selected].used = 0;
}

/* 空口明文帧统一分派入口：以后扩展协议只在此处按帧格式追加分支。
 * 非 "<1..9>|..." / "R|" 的明文帧都进这里，本机不执行、不缓存、不转发。
 * "find" -> 延迟 2~5s 回 "name|<本机名>"；"<name>|pull" -> 开启缓存回放，
 * 均由 centen_relay_control 处理；其余明文仅 [RAW RX] 留痕。 */
static void handle_raw_rx_frame(const char *frame, int rssi, int snr) {
  printf("[RAW RX] %s rssi=%d snr=%d\r\n", frame, rssi, snr);
  if (centen_relay_control(frame, deviceName, HAL_GetTick())) {
    loraLastRxTick = HAL_GetTick();
    return;
  }
  radioRxRejected++;
  /* 其余明文仅留痕；以后扩展协议在此追加分支 */
}

static void OnSlave(void) {
  uint8_t local_buf[RX_LEN + 1u];
  uint8_t local_size, local_rssi;
  float local_snr;
  int msgType;
  char loraDevId[32];
  char reportBuf[RX_LEN + 32u];
  const char *p1, *p2;
  const char *report = (const char *)local_buf;
  size_t idLen;
  if (!loraSwOn || radioTxActive) return;
  if (rf_get_recv_flag() == RADIO_FLAG_RXDONE) {
    rf_set_recv_flag(RADIO_FLAG_IDLE);
    /* Binary HEX wire frame (0xA5) with CRC16; legacy text frames accepted
     * for mixed-firmware grayscale. Decode back to internal text frame so
     * cache / DTU / batch / ONEBYONE logic is unchanged. */
    if (RxDoneParams.Size < 6u) {
      ++relayStats.rejected;
      radioRxRejected++;
      radioEnterRx();
      return;
    }
    {
      char decoded[RX_LEN + 32u];
      int isBin = 0;
      int dlen = lora_bin_decode(RxDoneParams.Payload, (size_t)RxDoneParams.Size,
                                 decoded, sizeof(decoded), &isBin);
      if (dlen <= 0 || dlen > RX_LEN) {
        ++relayStats.rejected;
        radioRxRejected++;
        printf("[RF] bin/crc drop n=%u\r\n", (unsigned)RxDoneParams.Size);
        radioEnterRx();
        return;
      }
      local_size = (uint8_t)dlen;
      local_rssi = RxDoneParams.Rssi;
      local_snr = RxDoneParams.Snr;
      memcpy(local_buf, decoded, local_size);
      local_buf[local_size] = 0;
      (void)isBin;
    }
    if (!strncmp(report, "R|", 2)) {
      if (RxDoneParams.Size <= 48u)
        receiveManagement((char *)local_buf);
      return;
    }
    if (local_buf[0] < '1' || local_buf[0] > '9' || local_buf[1] != '|') {
      handle_raw_rx_frame((const char *)local_buf, local_rssi - 256, (int)local_snr);
      return;
    }
    msgType = local_buf[0] - '0';
    if (msgType == CENTEN_MSG_RELAY_CMD) {
      /* No type 7 frame is queued as DTU data, acknowledged or relayed again. */
      if (local_size > FWD_TEXT_MAX) { radioRxRejected++; return; }
      int batchResult = fwd_receive_batch(&gBatch, &relayHistory, report, HAL_GetTick());
      if (batchResult) {
        if (batchResult < 0) radioRxRejected++;
        else loraLastRxTick = HAL_GetTick();
        printf("[FWD RX] batch=%d\r\n", batchResult);
        return;
      }
      CentenCommand relayCmd;
      loraLastRxTick = HAL_GetTick();
      if (centen_parse_relay_command((const char *)local_buf, &relayCmd) && strcmp(relayCmd.cmd, "batch")) {
        cachePendingCommand(relayCmd.deviceId, relayCmd.cmd, relayCmd.value,
                            relayCmd.timeMin);
        printf("[RELAY CMD] %s\r\n", local_buf);
      } else {
        radioRxRejected++;
        printf("[RELAY CMD] bad\r\n");
      }
      return;
    }
    p1 = (const char *)local_buf + 2;
    p2 = strchr(p1, '|');
    idLen = p2 ? (size_t)(p2 - p1) : 0;
    if (!idLen || idLen >= sizeof(loraDevId)) { radioRxRejected++; return; }
    memcpy(loraDevId, p1, idLen); loraDevId[idLen] = 0;
    printf("[LoRa RX] rssi=%d snr=%d len=%u %s\r\n",
           local_rssi - 256, (int)local_snr, local_size, local_buf);
    loraLastRxTick = HAL_GetTick();  // 静默看门狗：收到有效 LoRa 帧，刷新基准
    if (!lora_filter_accept(report)) return;
    /* Cache only real uplinks. Never echo type 3 relay fragments or downlinks. */
    if (msgType == MSG_TYPE_TIME || msgType == MSG_TYPE_GPS ||
        msgType == MSG_TYPE_UP_GPS || msgType == MSG_TYPE_CONFIG ||
        msgType == MSG_TYPE_READINFO) {
      uint32_t epoch = getCurrentTimestamp();
      uint8_t timePending = dtuTimeValid ? 0u : 1u;
      uint32_t cacheTime = timePending ? (HAL_GetTick() / 1000u) : epoch;
      if (msgType == MSG_TYPE_TIME &&
          common_replaceTimeSegment(report, reportBuf, sizeof(reportBuf), epoch, NULL) == 0)
        report = reportBuf;
      else if ((msgType == MSG_TYPE_GPS || msgType == MSG_TYPE_UP_GPS) &&
               restoreRelCoord(report, reportBuf, sizeof(reportBuf)))
        report = reportBuf;
      ++relayStats.uplinks;
      relayStats.lastRx = HAL_GetTick();
      relayStats.rssi = (int16_t)(local_rssi - 256);
      relayStats.snr = (int16_t)local_snr;
      centen_relay_cache(report, cacheTime, timePending,
                         (int16_t)(local_rssi - 256), (int16_t)(int)local_snr);
      sendToDtu(report, local_rssi - 256, (int)local_snr);
    }
    if (msgType == MSG_TYPE_GPS || msgType == MSG_TYPE_TIME) {
      uint16_t batch = batch_for_uplink(&gBatch, HAL_GetTick(), loraDevId, CENTEN_LORA_TX_MAX);
      uint8_t hasCommand = checkPendingCommand(loraDevId) || batch;
      if (hasCommand || dtuTimeValid) scheduleLoraReply(loraDevId, hasCommand, batch);
    }
    /* Continuous RX is already active; do not stop it while waiting to reply. */
  } else if (rf_get_recv_flag() == RADIO_FLAG_RXERR ||
             rf_get_recv_flag() == RADIO_FLAG_RXTIMEOUT) {
    rf_set_recv_flag(RADIO_FLAG_IDLE);
    radioEnterRx();
  }
}

/**
 * @brief  切换到接收模??
 * @note   功能说明??
 *         1. 设置工作模式??MODE_RX
 *         3. 打印模式切换信息
 *         4. 进入单次超时接收模式，超时时??5 ??
 */
/* =====================================================================
 * @brief  关闭 LoRa 射频，进入深度休??
 * @note   只关 LoRa 芯片，MCU ??4G/DTU 继续运行??
 *         因此云端仍可??4G 下发 lorasw|1 远程唤醒
 * @warning 4G/DTU 必须始终保持工作，不得在此加入任??4G 休眠/断电动作??
 *          否则中继一旦被 lorasw|0 关掉，就再也收不到唤醒指令，只能现场断电
 *          4G 的周期任务（CSQ/nettime 查询、processDtuQueue、parseDtuCommand??
 *          都跑在主循环里，不在被门禁挡住的 OnSlave() 内，休眠期间照常运行
 * ===================================================================== */
static void lora_rf_sleep(void) {
  centen_relay_cancel();
  memset(loraJobs, 0, sizeof(loraJobs));
  radioTxActive = 0;
  radioTxPendingSlot = -1;
  radioIrqPending = 0;
  rf_deepsleep();
  rf_set_transmit_flag(RADIO_FLAG_IDLE);
  loraSwOn = 0;
  printf("[RF] off\r\n");
}

/* =====================================================================
 * @brief  唤醒 LoRa 射频，恢复接??
 * @note   PAN3029 深度休眠后寄存器掉电，必须重??rf_init + 恢复参数??
 *         不能直接 rf_enter_single_timeout_rx
 * @retval 1=唤醒成功, 0=唤醒失败
 * ===================================================================== */
static void scheduleRadioRecovery(void) {
  centen_recovery_failed(&rfRecovery, HAL_GetTick());
  bootHealth.stable = 0;
  radioRecoverPending = 1;
  radioRecoverTick = HAL_GetTick();
  radioProbeGood = loraSwOn = radioTxActive = radioIrqPending = 0;
  radioTxPendingSlot = -1;
  centen_relay_cancel();
  memset(loraJobs, 0, sizeof(loraJobs));
}

static uint8_t lora_rf_wake(void) {
  int retry;
  radioTxActive = radioIrqPending = radioProbeGood = 0;
  radioTxPendingSlot = -1;
  centen_relay_cancel();
  memset(loraJobs, 0, sizeof(loraJobs));
  HAL_GPIO_WritePin(LORA_CSN_GPIO_Port, LORA_CSN_Pin, GPIO_PIN_SET);
  /* Rebuild the MCU peripheral too, not just the RF driver's error latch. */
  if (centen_radio_spi_failed() || rfRecovery.failures >= 3u ||
      hspi1.State != HAL_SPI_STATE_READY) {
    HAL_SPI_DeInit(&hspi1);
    __HAL_RCC_SPI1_FORCE_RESET();
    __HAL_RCC_SPI1_RELEASE_RESET();
    MX_SPI1_Init();
  }
  for (retry = 0; retry < 3; ++retry) {
    centen_radio_spi_clear();
    HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_RESET);
    HAL_Delay(100);
    HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_SET);
    HAL_Delay(100);
    if (rf_init() == RF_OK) break;
  }
  if (retry == 3 || rf_set_default_para() != RF_OK ||
      rf_set_freq(currentFreqHz) != RF_OK ||
      rf_set_tx_power(localTxPower) != RF_OK || centen_radio_spi_failed()) goto failed;
  rf_set_recv_flag(RADIO_FLAG_IDLE);
  rf_set_transmit_flag(RADIO_FLAG_IDLE);
  radioIrqPending = 0;
  if (!radioEnterRx() || rf_read_freq() != currentFreqHz ||
      rf_get_mode() != RF_MODE_RX || centen_radio_spi_failed()) goto failed;
  loraSwOn = radioProbeGood = 1;
  radioProbeTick = HAL_GetTick();
  radioPowerDirty = radioRecoverPending = 0;
  rfChkFails = 0;
  loraLastRxTick = HAL_GetTick();
  printf("[RF] on; verify stable before clearing failures\r\n");
  return 1;
failed:
  scheduleRadioRecovery();
  printf("[RF] recovery failed=%u\r\n", rfRecovery.failures);
  return 0;
}

/* do_tx_send()（每 3 秒发 "I LOVE YOU" 的测试发射）已删??
 * 原因：它只由 MODE_TX 触发，而进??MODE_TX 的唯一途径是按??K2??
 *       K2 移除后该模式再无任何入口，整个函数与 txMsg / lastTxTick /
 *       MODE_TX 均成死代码，一并移??
 * 恢复方法：补回本函数??txMsg / lastTxTick，在主循??switch 里补
 *       case MODE_TX，并另给一个切换到 MODE_TX 的触发源 */

/**
 * @brief  将日期时间转换为 Unix 时间戳（秒）
 * @note   基于 1970-01-01 00:00:00 UTC，不考虑时区
 */
static uint32_t dateTimeToTimestamp(int year, int month, int day, int hour,
                                    int min, int sec) {
  uint32_t timestamp = 0;
  centen_datetime(year, month, day, hour, min, sec, &timestamp);
  return timestamp;
}

/**
 * @brief  ??configStr 解析对时间隔（毫秒）
 * @note   configStr 格式如 "30,0M,0M"（三段），取首段数字作为分钟??
 *         限制范围??~60 分钟，超出则按边界值处??
 * @retval 间隔时间（毫秒）
 */
static uint32_t getConfigIntervalMs(void) {
  int minutes = atoi(configStr);
  if (minutes < 5)
    minutes = 5;
  if (minutes > 60)
    minutes = 60;
  return (uint32_t)minutes * 60 * 1000;
}

/* =====================================================================
 * @brief  ??2 个字符按 TIME_DICT 解成 62 进制数??
 * @note   与云??twoCharToIndex() 算法一致：高位 * 62 + 低位
 * @param  str: 恰好 2 个字符的字符串（长度不是 2 直接返回 -1??
 * @retval 0 ~ 3843 = 解码结果, -1 = 参数非法或字符不在字典内
 * ===================================================================== */
static int twoCharToIndex(const char *str) {
  const char *p0;
  const char *p1;
  int h, l;

  if (str == NULL || strlen(str) != 2)
    return -1;

  p0 = strchr(TIME_DICT, str[0]);
  p1 = strchr(TIME_DICT, str[1]);
  if (p0 == NULL || p1 == NULL)
    return -1;

  h = (int)(p0 - TIME_DICT);
  l = (int)(p1 - TIME_DICT);
  return h * 62 + l;
}

/* =====================================================================
 * @brief  ??idx 换算成一天里的工作时间窗口（小时级，最小间??1 小时??
 * @note   枚举规则：起始小??s = 0~22，每??s 对应 (23-s) 个窗口，
 *         总计 23+22+...+1 = 276 个，??idx 合法范围??0~275
 *         映射: outStart = s, outEnd = s + 1 + (idx - ??s 之前的累??
 * @warning 不支持跨零点（如 22:00~06:00），因为算法保证 outEnd > outStart
 * @param  idx:      0~275
 * @param  outStart: 传出起始小时 0~22
 * @param  outEnd:   传出结束小时 1~23（区间为 [start, end) ??
 * @retval 1=换算成功, 0=idx 非法??0 ??>275??
 * ===================================================================== */
static uint8_t indexToTimeWindow(int idx, uint8_t *outStart, uint8_t *outEnd) {
  int sum = 0;

  if (idx < 0)
    return 0;

  for (int s = 0; s <= 23; s++) {
    int valid = 23 - (s + 1) + 1; /* = 23 - s */
    int off;

    if (valid <= 0)
      continue;

    if (idx < sum + valid) {
      off = idx - sum;
      *outStart = (uint8_t)s;
      *outEnd = (uint8_t)(s + 1 + off);
      return 1;
    }
    sum += valid;
  }
  return 0;
}

/* =====================================================================
 * @brief  工作窗口结束小时的修正（方案 C??
 * @note   窗口统一按左闭右开 [start, end) 理解??
 *         但编码能表达的最??end 只有 23，那??[0,23] 只覆盖到 22:59??
 *         故特例：end==23 时按 24 算，??[0,23] 表示整天 00:00~23:59
 *         其余窗口不受影响，[0,17] 仍是 00:00~17:00
 * @warning 显示??将来判断是否工作"必须共用这一个函数，
 *          否则串口看到的和实际行为会对不上
 * ===================================================================== */
static uint8_t workWindowEndAdj(uint8_t end) {
  return (end == 23) ? 24u : end;
}

/* =====================================================================
 * @brief  工作时钟：取当天小时??~23??
 * @note   与日期无??—??timestamp % 86400 / 3600??970 / 2026 都能??
 * @warning 刻意不校??dtuTimeValid??
 *          未对上时 dtuTimestamp ??dtuSyncTick 初值均??0??
 *          本式退化为"开机经过的秒数"，即??1970-01-01 00:00 为起点递增??
 *          对上 4G 后自动切到真实时??
 *          单独写一份是为了不污??getCurrentTimestamp()（它仍返??0??
 *          避免未对上时把假 1970 时间戳上报给云端??
 * ===================================================================== */
static uint8_t getWorkClockHour(void) {
  uint32_t ts = getCurrentTimestamp();
  return (uint8_t)((ts % 86400UL) / 3600UL);
}

/* =====================================================================
 * @brief  当前是否处于工作区间??
 * @note   以下三种情况一??视为在区间内"（射频常开），
 *         目的是任何异常都不能让中继睡死（宁可白耗电也不能丢数据）：
 *           ??4G 尚未对时 —??没有可信时间，按 1970 基准判断会误??
 *           ??配置里解析不出工作时间字??
 *           ??idx 越界??275，无对应窗口??
 * @retval 1=在区间内(可工??, 0=在区间外(应休??
 * ===================================================================== */
static uint8_t boot_grace(uint32_t duration, uint8_t *finished) {
  if (!*finished && HAL_GetTick() >= duration) *finished = 1;
  return !*finished;
}

static uint8_t isInDtuWindow(void) {
  static uint8_t finished;
  uint8_t ws = 0;
  uint8_t we = 0;
  uint8_t hour;
  uint8_t end;
  int wt;

#if DTU_WIN_GATE
  if (boot_grace(DTU_BOOT_GRACE_MS, &finished))
    return 1; /* 开机/复位后前 1 小时强制视为在区间内：重启必能通信对时 */
#endif
  if (!dtuTimeValid)
    return 1; /* 未拿到网络对时：不做窗口判断，保持常开（窗口判断必须
               * 以 nettime 为准，RTC 恢复时间有 LSI 漂移不参与判断） */

  wt = getWorkTimeFromConfig();
  if (wt < 0)
    return 1; /* ??配置无开机时间字段 */

  if (!indexToTimeWindow(wt, &ws, &we))
    return 1; /* ??idx 越界 */

  hour = getWorkClockHour();
  end = workWindowEndAdj(we);

  return (hour >= ws && hour < end) ? 1 : 0;
}

/* =====================================================================
 * @brief  当前是否处于 LoRa 开启时间窗内（配置第 3 段控制）
 * @note   开机/复位后前 1 小时强制视为在窗内（LoRa 必开，不受配置影响）；
 *         未对时/无第 3 段字段/idx 越界时保持常开
 * ===================================================================== */
static uint8_t isInLoraWindow(void) {
  static uint8_t finished;
  uint8_t ws = 0;
  uint8_t we = 0;
  uint8_t hour;
  uint8_t end;
  int wt;

  if (boot_grace(LORA_BOOT_GRACE_MS, &finished))
    return 1; /* 开机后前 1 小时 LoRa 强制开启 */
  if (!dtuTimeValid)
    return 1; /* 未拿到网络对时：不做窗口判断，保持常开（窗口判断必须
               * 以 nettime 为准，RTC 恢复时间有 LSI 漂移不参与判断） */

  wt = getLoraTimeFromConfig();
  if (wt < 0)
    return 1; /* 配置无 LoRa 开启时间字段 */

  if (!indexToTimeWindow(wt, &ws, &we))
    return 1; /* idx 越界 */

  hour = getWorkClockHour();
  end = workWindowEndAdj(we);

  return (hour >= ws && hour < end) ? 1 : 0;
}

/* =====================================================================
 * @brief  ??configStr ??周期后面的那个参??并解码成工作时间
 * @note   configStr 三段格式 "<上报周期分钟>,<开机时间2字符>,<接收时间2字符>"，如 "30,0M,0M"
 *         本函数取**第一个逗号之后**的两个字符（第 2 段开机时间）→ DTU 开关窗
 *         ??*第一个逗号之后**的两个字??
 * @retval >=0 = 工作时间(原始??, -1 = 配置里没有该字段或解码失??
 * ===================================================================== */
static int getWorkTimeFromConfig(void) {
  const char *comma;
  char field[3];

  comma = strchr(configStr, ',');
  if (comma == NULL)
    return -1;

  if (comma[1] == '\0' || comma[2] == '\0')
    return -1;

  field[0] = comma[1];
  field[1] = comma[2];
  field[2] = '\0';

  return twoCharToIndex(field);
}

/* =====================================================================
 * @brief  解 configStr 第 3 段（LoRa 开启时间）并解码
 * @note   三段格式 "<上报周期分钟>,<开机时间2字符>,<LoRa开启时间2字符>"
 *         本函数取**第二个逗号之后**的两个字符 → LoRa 开关窗
 * @retval >=0 = LoRa 开启时间(原始 idx), -1 = 无该字段或解码失败
 * ===================================================================== */
static int getLoraTimeFromConfig(void) {
  const char *comma1;
  const char *comma2;
  char field[3];

  comma1 = strchr(configStr, ',');
  if (comma1 == NULL)
    return -1;

  comma2 = strchr(comma1 + 1, ',');
  if (comma2 == NULL)
    return -1;

  if (comma2[1] == '\0' || comma2[2] == '\0')
    return -1;

  field[0] = comma2[1];
  field[1] = comma2[2];
  field[2] = '\0';

  return twoCharToIndex(field);
}

/* =====================================================================
 * @brief  A 指令窗口关系校验（三段格式专用，接在 centen_config_valid 之后）
 * @note   规则: ①DTU 开机时间窗（第 2 段）时长不得小于 1 小时
 *              ②LoRa 开启时间窗（第 3 段）必须完整落在 DTU 窗内
 *         编码窗无跨天（end<=24，workWindowEndAdj 特例 23→24），直接比大小
 * @retval 1=合法, 0=违反窗口关系（拒收：不写内存/Flash、不转发）
 * ===================================================================== */
static uint8_t getPulseWindowMin(void) {
  const char *c1 = strchr(configStr, ',');
  const char *c2;
  const char *c3;
  uint32_t minutes;
  if (c1 == NULL) return 0;
  c2 = strchr(c1 + 1, ',');
  if (c2 == NULL) return 0;
  c3 = strchr(c2 + 1, ',');
  if (c3 == NULL || c3[1] == '\0') return 0;
  if (!centen_parse_uint(c3 + 1, 0, 60, &minutes)) return 0;
  return (uint8_t)minutes;
}

static uint8_t configWindowsValid(const char *val) {
  const char *c1;
  const char *c2;
  char field[3];
  int dtuIdx;
  int loraIdx;
  uint8_t dS = 0, dE = 0;
  uint8_t lS = 0, lE = 0;

  c1 = strchr(val, ',');
  if (c1 == NULL)
    return 0;
  c2 = strchr(c1 + 1, ',');
  if (c2 == NULL || c2[1] == '\0' || c2[2] == '\0')
    return 0;

  field[0] = c1[1];
  field[1] = c1[2];
  field[2] = '\0';
  dtuIdx = twoCharToIndex(field);
  field[0] = c2[1];
  field[1] = c2[2];
  loraIdx = twoCharToIndex(field);
  if (dtuIdx < 0 || loraIdx < 0)
    return 0;

  if (!indexToTimeWindow(dtuIdx, &dS, &dE) ||
      !indexToTimeWindow(loraIdx, &lS, &lE))
    return 0;

  if ((int)workWindowEndAdj(dE) - (int)dS < 1)
    return 0; /* DTU 开机窗不足 1 小时（窗口编码最小粒度 1 小时） */

  if (lS < dS || (int)workWindowEndAdj(lE) > (int)workWindowEndAdj(dE))
    return 0; /* LoRa 窗未完整落在 DTU 窗内 */

  return 1;
}

/* =====================================================================
 * @brief  打印当前配置的两个工作时间窗（解码后的可读时刻）
 * @note   在开机加载配置、A 指令写入成功后各打印一次，供串口核对
 * ===================================================================== */
static void printConfigWindows(void) {
  int wt = getWorkTimeFromConfig();
  int lt = getLoraTimeFromConfig();
  uint8_t dS = 0, dE = 0;
  uint8_t lS = 0, lE = 0;

  if (wt >= 0 && lt >= 0 &&
      indexToTimeWindow(wt, &dS, &dE) && indexToTimeWindow(lt, &lS, &lE)) {
    printf("[CFG] DTU=%02u:00~%02u:00(%uh) LORA=%02u:00~%02u:00(%uh)\r\n",
           dS, workWindowEndAdj(dE),
           (unsigned)(workWindowEndAdj(dE) - dS),
           lS, workWindowEndAdj(lE),
           (unsigned)(workWindowEndAdj(lE) - lS));
  } else {
    printf("[CFG] win decode fail\r\n");
  }
  printf("[CFG] PULSE=%umin\r\n", (unsigned)getPulseWindowMin());
}

/* =====================================================================
 *                    RTC 备份域 + STOP 深度休眠
 *  设计要点（F103 特性，勿动参数前先看这几条）：
 *  1. IWDG 在 STOP 下持续计数（LSI 不停，且无停狗指令）。IWDG 与 RTC 同用
 *     LSI，喂狗预算恒为 WDG_IWDG_RELOAD*256/40000 ≈ 10.0 个 RTC 秒，与
 *     LSI 实际频率无关 → 喂狗周期 RTC_SLEEP_FEED_SEC=5s 有 2 倍余量；
 *  2. RTC 报警（EXTI17）是 STOP 的唤醒源：每 5s 醒一次喂狗重挂报警，
 *     到下个 DTU 工作窗开始前 RTC_WAKE_MARGIN_SEC 整体唤醒；
 *  3. LSI 精度差（30-60kHz）→ RTC 走时漂移大。唤醒后用 RTC 视角判窗，
 *     醒早了就再睡（醒来重判）；DTU 上电对时后再校准 RTC，自愈；
 *  4. HAL tick 在 STOP 下冻结：醒来必须用 RTC 重挂 dtuTimestamp，否则
 *     软件时钟永远停在睡前，窗口判断卡死；
 *  5. 醒来喂狗路径不跑 HAL/printf（HSI 8MHz 直接再睡），只有整体唤醒才
 *     SystemClock_Config 恢复 72MHz。
 * ===================================================================== */
#define RTC_SLEEP_FEED_SEC  5u   /* STOP 期间喂狗唤醒周期（RTC 秒，预算 10 个） */
#define RTC_WAKE_MARGIN_SEC 60u  /* 下窗唤醒提前量（秒），吸收 RTC 漂移 */
#define RTC_VALID_MAGIC     0xA55Au /* BKP DR6：RTC 时间已同步标志（跨复位保持） */
#define RTC_RTOFF_TRIES     400000u /* RTOFF 超时上限：正常 ~2 RTCCLK(100μs)，
                                     * 超时说明 RTC 时钟丢失（写会被丢弃） */

/* 等 RTOFF（上次 RTC 写完成）。超时返回 0：RTC 时钟异常，任何后续写都会
 * 被硬件丢弃——必须放弃 RTC 操作而不是原地死等（死等 = IWDG 咬死重启） */
static uint8_t rtc_wait_rtoff(void) {
  uint32_t n = RTC_RTOFF_TRIES;

  while (!(RTC->CRL & RTC_CRL_RTOFF))
    if (--n == 0u)
      return 0;
  return 1;
}

/* 备份域 RTC 启动（幂等）：LSI→1Hz 秒计数；曾同步过则恢复软件时钟 */
static void rtc_hw_start(void) {
  RCC->APB1ENR |= RCC_APB1ENR_PWREN | RCC_APB1ENR_BKPEN;
  PWR->CR |= PWR_CR_DBP;                       /* 备份域写允许 */
  RCC->CSR |= RCC_CSR_LSION;
  while (!(RCC->CSR & RCC_CSR_LSIRDY)) { }

  if (!rtc_wait_rtoff())
    return;                                    /* RTC 接口异常：跳过，不休眠 */
  if ((RCC->BDCR & RCC_BDCR_RTCSEL) == 0u) {
    /* RTCSEL 备份域复位后仅可写一次：选 LSI（不 BDRST——会清 BKP DR1-3
     * 看门狗跨复位 cookie） */
    RCC->BDCR |= RCC_BDCR_RTCSEL_1 | RCC_BDCR_RTCEN;
    RTC->CRL |= RTC_CRL_CNF;
    RTC->PRLH = 0u;
    RTC->PRLL = 40000u - 1u;                   /* LSI 40kHz → 1Hz 秒计数 */
    RTC->CNTH = 0u;
    RTC->CNTL = 0u;
    RTC->CRL &= (uint16_t)~RTC_CRL_CNF;
    /* ★关键修复：等这次配置写完成！CNF 退出写提交需 ~2 个 RTCCLK，
     * 不等就发后续写（RSF 清除/CRH ALRIE）会被硬件丢弃——ALRIE 一旦
     * 丢失，RTC 报警无法唤醒 STOP，MCU 带狗入睡被 IWDG ~10s 咬死重启 */
    if (!rtc_wait_rtoff())
      return;
  } else if ((RCC->BDCR & RCC_BDCR_RTCEN) == 0u) {
    RCC->BDCR |= RCC_BDCR_RTCEN;
  }

  /* APB 接口与备份域同步：清 RSF 后等硬件置位（复位后读寄存器前置条件）。
   * RSF 重同步需 ~2 RTCCLK；超时非致命（只影响首次读数精度），继续 */
  RTC->CRL &= (uint16_t)~RTC_CRL_RSF;
  {
    uint32_t n = RTC_RTOFF_TRIES * 4u;

    while (!(RTC->CRL & RTC_CRL_RSF))
      if (--n == 0u)
        break;
  }

  RTC->CRH |= RTC_CRH_ALRIE;                   /* RTC 报警中断使能 */
  EXTI->IMR |= EXTI_IMR_MR17;
  EXTI->RTSR |= EXTI_RTSR_TR17;                /* EXTI17 上升沿 = RTC Alarm */
  NVIC_SetPriority(RTC_Alarm_IRQn, 2u);
  NVIC_EnableIRQ(RTC_Alarm_IRQn);

  if (BKP->DR6 == RTC_VALID_MAGIC) {
    rtcTimeValid = 1;
    dtuTimestamp = rtc_read_counter();         /* 跨复位恢复软件时钟（时间戳展示用） */
    dtuSyncTick = HAL_GetTick();
    /* 注意：不置 dtuTimeValid——RTC 时间有 LSI 漂移，不能作为工作窗
     * 判断依据；窗口门控以网络对时（nettime）为准，未对时一律常开，
     * DTU 保持上电直到拿到正确的网络时间 */
  }
}

static uint32_t rtc_read_counter(void) {
  return ((uint32_t)RTC->CNTH << 16) | RTC->CNTL;
}

static uint8_t rtc_write_counter(uint32_t ts) {
  if (!rtc_wait_rtoff())
    return 0;
  RTC->CRL |= RTC_CRL_CNF;
  RTC->CNTH = ts >> 16;
  RTC->CNTL = ts & 0xFFFFu;
  RTC->CRL &= (uint16_t)~RTC_CRL_CNF;
  return rtc_wait_rtoff();
}

/* nettime 同步成功后调用：写 RTC + 置跨复位有效标志（写失败不置标志） */
static void rtc_sync_from_unix(uint32_t ts) {
  if (!rtc_write_counter(ts))
    return;
  BKP->DR6 = RTC_VALID_MAGIC;
  rtcTimeValid = 1;
}

/* 设报警时刻并清挂起（进配置模式写 ALRH/ALRL），0=写失败（RTC 异常） */
static uint8_t rtc_alarm_set(uint32_t ts) {
  if (!rtc_wait_rtoff())
    return 0;
  RTC->CRL |= RTC_CRL_CNF;
  RTC->ALRH = ts >> 16;
  RTC->ALRL = ts & 0xFFFFu;
  RTC->CRL &= (uint16_t)~RTC_CRL_CNF;
  if (!rtc_wait_rtoff())
    return 0;
  RTC->CRL &= (uint16_t)~RTC_CRL_ALRF;         /* F1 RTC 标志写 0 清除 */
  EXTI->PR = EXTI_PR_PR17;
  return 1;
}

/* =====================================================================
 *                    省电引脚管理（参考 ONLY_SEND low_power.c 方案）
 *  引脚占用：PA0=ADC PA1=RF_RST PA2=RF_IRQ PA3=DTU_RST PA4=TNOW(代码零引用)
 *            PA5/6/7=SPI1 PA9/10=调试串口 PB0=RF_CSN PB10/11=DTU串口
 *            PB15=DTU_PWR；未用：PA4/8/11/12/15、PB3-9、PB12-14、PC13
 *            （BOOT1=PB2、SWD=PA13/14、LSE=PC14/15 不动）
 * ===================================================================== */
#define UNUSED_A (GPIO_PIN_4 | GPIO_PIN_8 | GPIO_PIN_11 | GPIO_PIN_12 | GPIO_PIN_15)
#define UNUSED_B (GPIO_PIN_3 | GPIO_PIN_4 | GPIO_PIN_5 | GPIO_PIN_6 | GPIO_PIN_7 | \
                  GPIO_PIN_8 | GPIO_PIN_9 | GPIO_PIN_12 | GPIO_PIN_13 | GPIO_PIN_14)
/* STOP 期间悬空：PA2 IRQ + PA6 MISO（射频睡眠时无输入功能），
 * PA9/PA10 调试串口（整段 STOP 期间不需要打印）。
 * 直接改 CRL/CRH 保持 EXTI 边沿选择不动，醒来原样恢复 */
#define STOP_CRL_MASK ((0xFu << 8) | (0xFu << 24)) /* PA2, PA6 的 CNF+MODE */
#define STOP_CRH_MASK ((0xFu << 4) | (0xFu << 8))  /* PA9, PA10 的 CNF+MODE */

static uint32_t stopSavedCrl;
static uint32_t stopSavedCrh;

/* 未用引脚全部置模拟输入（无上下拉）：消除输入缓冲漏电与悬空抖动 */
static void parkUnusedPins(void) {
  GPIO_InitTypeDef pin = {0};

  pin.Mode = GPIO_MODE_ANALOG;
  pin.Pull = GPIO_NOPULL;
  pin.Pin = UNUSED_A;
  HAL_GPIO_Init(GPIOA, &pin);
  pin.Pin = UNUSED_B;
  HAL_GPIO_Init(GPIOB, &pin);
  pin.Pin = GPIO_PIN_13;
  HAL_GPIO_Init(GPIOC, &pin);
}

/* DTU 断电：PB10(USART3 TX) 置模拟——UART 空闲态推高电平会给断电的 DTU
 * 倒灌（经 ESD 二极管）。PB11(RX) 本就是输入高阻，无需处理 */
static void dtuUartPinsOff(void) {
  GPIO_InitTypeDef pin = {0};

  pin.Mode = GPIO_MODE_ANALOG;
  pin.Pull = GPIO_NOPULL;
  pin.Pin = GPIO_PIN_10;
  HAL_GPIO_Init(GPIOB, &pin);
}

/* DTU 上电：恢复 PB10 复用推挽（与 HAL_UART_MspInit 里的 USART3 配置一致） */
static void dtuUartPinsOn(void) {
  GPIO_InitTypeDef pin = {0};

  pin.Mode = GPIO_MODE_AF_PP;
  pin.Pull = GPIO_NOPULL;
  pin.Speed = GPIO_SPEED_FREQ_HIGH;
  pin.Pin = GPIO_PIN_10;
  HAL_GPIO_Init(GPIOB, &pin);
}

static void enter_stop_wfi(void) {
  /* 进 STOP 前：断开 IRQ/MISO/调试串口引脚 + 屏蔽 EXTI2（射频睡眠期间
   * PA2 悬空可能误触发，醒来清挂起再恢复） */
  stopSavedCrl = GPIOA->CRL & STOP_CRL_MASK;
  stopSavedCrh = GPIOA->CRH & STOP_CRH_MASK;
  CLEAR_BIT(EXTI->IMR, GPIO_PIN_2);
  CLEAR_BIT(GPIOA->CRL, STOP_CRL_MASK);
  CLEAR_BIT(GPIOA->CRH, STOP_CRH_MASK);

  PWR->CR |= PWR_CR_LPDS;                      /* STOP 下 1.8V 域低功耗 */
  SCB->SCR |= SCB_SCR_SLEEPDEEP_Msk;
  __DSB();
  __WFI();
  SCB->SCR &= ~SCB_SCR_SLEEPDEEP_Msk;

  /* 醒来：先恢复引脚，清掉睡眠期间的假边沿，再放开 EXTI2 */
  MODIFY_REG(GPIOA->CRL, STOP_CRL_MASK, stopSavedCrl);
  MODIFY_REG(GPIOA->CRH, STOP_CRH_MASK, stopSavedCrh);
  EXTI->PR = GPIO_PIN_2;
  NVIC_ClearPendingIRQ(EXTI2_IRQn);
  SET_BIT(EXTI->IMR, GPIO_PIN_2);
}

/* RTC 视角：当前时刻是否已到 DTU 工作窗 */
static uint8_t rtc_now_in_window(uint32_t ts, uint8_t ws, uint8_t endAdj) {
  uint8_t hour = (uint8_t)((ts % 86400UL) / 3600UL);
  return (hour >= ws && hour < endAdj) ? 1u : 0u;
}

/* 下一次 DTU 窗开始的 unix 时刻（窗起点 = 当天 ws 整点，已过则取明天） */
static uint32_t next_window_start_ts(uint32_t now, uint8_t ws) {
  uint32_t dayStart = now - (now % 86400UL);
  uint32_t cand = dayStart + (uint32_t)ws * 3600UL;
  if (cand <= now)
    cand += 86400UL;
  return cand;
}

/*
 * @brief  窗外深度休眠：STOP + RTC 周期喂狗，下个 DTU 工作窗整体唤醒
 * @note   前置条件（主循环判定）：DTU/LoRa 均在窗外、时间可信、无待发无恢复
 * @warning IWDG 在 STOP 下持续计数，休眠循环必须 ≤10 RTC 秒喂一次狗
 */
static uint8_t deepSleepUntilWorkWindow(void) {
  int wt;
  uint8_t ws = 0;
  uint8_t we = 0;
  uint8_t endAdj;
  uint32_t now;
  uint32_t wakeTs;
  uint32_t feedTs;
  uint32_t nextHour;
  uint8_t pulseMin;
  uint8_t wakeReason;

  wt = getWorkTimeFromConfig();
  if (wt < 0 || !indexToTimeWindow(wt, &ws, &we))
    return 0;                                    /* 无窗配置：保持常开不休眠 */
  endAdj = workWindowEndAdj(we);

  now = rtc_read_counter();
  wakeTs = next_window_start_ts(now, ws);
  wakeReason = 1u;
  pulseMin = getPulseWindowMin();
  if (pulseMin) {
    nextHour = (now / 3600u + 1u) * 3600u;
    if (nextHour < wakeTs) {
      wakeTs = nextHour;
      wakeReason = 2u;
    }
  }

  /* 防御性收口：正常时序下边沿块已在本秒内关过 DTU/LoRa，但这里不依赖
   * 边沿是否触发，进 STOP 前强制收口，任何中间态都不带电入睡：
   *   ① PB15 拉高 = DTU 断电（MOS 关断，STOP 期间电平保持）
   *   ② PB10 置模拟 = 断电 DTU 防倒灌
   *   ③ LoRa 若未睡（loraSwOn=1）强制 rf_deepsleep；已睡则跳过（无重复 SPI） */
  HAL_GPIO_WritePin(DTU_PWR_GPIO_Port, DTU_PWR_Pin, DTU_PWR_OFF_LEVEL);
  dtuUartPinsOff();
  if (loraSwOn)
    lora_rf_sleep();

  /* ★报警链路自检（醒着做，入睡前必须通过）：挂 now+2 的报警，等它到点。
   * rtcAlarmFired=1 证明 CNT→ALRF→ALRIE→NVIC→ISR 端到端可用——STOP 里
   * 只有这套硬件链能唤醒，任何一环坏都不能入睡（否则必然 IWDG 咬死）。
   * RTC 秒实际 0.67~2s（LSI 30-60kHz），给 4 个 tick 预算 */
  rtcAlarmFired = 0;
  if (!rtc_alarm_set(now + 2u)) {
    printf("[SLEEP] rtc write fail, stay awake\r\n");
    return 0;
  }
  {
    uint32_t t0 = HAL_GetTick();

    while (!rtcAlarmFired) {
      wdg_feed();
      if (HAL_GetTick() - t0 > 9000u) {
        printf("[SLEEP] alarm selftest fail, stay awake\r\n");
        return 0;
      }
    }
  }
  printf("[SLEEP] enter stop, DTU窗 %02u:00, wake in %lus\r\n",
         ws, (unsigned long)(wakeTs - now));
  wdg_feed();

  for (;;) {
    if (now >= wakeTs) {
      if (wakeReason == 2u)
        break;
      if (rtc_now_in_window(now, ws, endAdj))
        break;
      wakeTs = next_window_start_ts(now, ws);
      wakeReason = 1u;
      if (pulseMin) {
        nextHour = (now / 3600u + 1u) * 3600u;
        if (nextHour < wakeTs) {
          wakeTs = nextHour;
          wakeReason = 2u;
        }
      }
    }
    feedTs = now + (uint32_t)RTC_SLEEP_FEED_SEC;
    rtcAlarmFired = 0;
    if (!rtc_alarm_set(feedTs < wakeTs ? feedTs : wakeTs)) {
      /* RTC 中途异常：不能带狗入睡，恢复时钟后回主循环保持常开 */
      SystemClock_Config();
      printf("[SLEEP] rtc err mid-sleep, stay awake\r\n");
      return 0;
    }
    enter_stop_wfi();                          /* ← 主睡眠：仅 RTC 报警等唤醒 */
    wdg_feed();                                /* HSI 8MHz 直接喂狗再睡，不跑 HAL */
    now = rtc_read_counter();
  }

  SystemClock_Config();                        /* 整体唤醒：恢复 72MHz PLL */
  wdg_feed();
  /* 软件时钟从 RTC 重挂（HAL tick 冻结过，不重挂窗口判断会卡死）。
   * 不置 dtuTimeValid：醒来后未对时→窗口兜底常开→DTU 上电拿 nettime
   * 重新锚定后，窗口门控才恢复生效（RTC 漂移不参与窗口判断） */
  dtuTimestamp = now;
  dtuSyncTick = HAL_GetTick();
  configBootSent = (wakeReason == 1u) ? 1u : 0u;        /* 唤醒后首次对时也上报一次配置信息 */
  if (wakeReason == 2u)
    printf("[SLEEP] wake for pulse window\r\n");
  else
    printf("[SLEEP] wake in work window, resume\r\n");
  return wakeReason;
}

/* RTC 报警唤醒中断（EXTI17）：清标志，由休眠循环继续 */
void RTCAlarm_IRQHandler(void) {
  RTC->CRL &= (uint16_t)~RTC_CRL_ALRF;
  EXTI->PR = EXTI_PR_PR17;
  rtcAlarmFired = 1;
}

/* =====================================================================
 * @brief  打印工作时间的完整解码过程（供核对，暂不参与任何逻辑??
 * @note   把每个字符在字典里的位置也打出来，方便一眼看出字典顺序对不对
 * ===================================================================== */
/**
 * @brief  获取当前实时时间戳（基于网络对时 + HAL 计时??
 * @note   对时后以 dtuTimestamp 为基准，加上经过的秒??
 */
static uint32_t getCurrentTimestamp(void) {
  if (!dtuTimeValid)
    return 0;
  {
    uint32_t elapsed = (HAL_GetTick() - dtuSyncTick) / 1000u;
    dtuTimestamp += elapsed;
    dtuSyncTick += elapsed * 1000u;
    return dtuTimestamp;
  }
}

/* =====================================================================
 * @brief  ??Flash 读出一个以 '\0' 结尾的字符串
 * ===================================================================== */
static void flash_read_str(uint32_t addr, char *dst, int dstSize) {
  const char *p = (const char *)addr;
  int i;
  for (i = 0; i < dstSize - 1 && p[i] != '\0'; i++)
    dst[i] = p[i];
  dst[i] = '\0';
}

/* =====================================================================
 * @brief  把一个字符串（含结尾 '\0'）按半字写入 Flash
 *         STM32F1 只能半字编程；用 i+1<=len 兜底??
 *         避免读到源串 '\0' 之后的越界字??
 * ===================================================================== */
/* Read committed identity records written by V1.2. V2 uses one CRC/commit. */
static int name_record_valid_at(uint32_t addr) {
  const CentenNameRecord *r = (const CentenNameRecord *)addr;
  return r->magic == NAME_MAGIC && r->commit == NAME_COMMIT &&
      memchr(r->name, 0, sizeof(r->name)) != NULL &&
      device_name_valid(r->name) &&
      r->crc == centen_crc32(r, offsetof(CentenNameRecord, crc));
}



static int power_record_valid_at(uint32_t addr) {
  const uint32_t *p = (const uint32_t *)addr;
  return p[0] == POWER_MAGIC && p[3] == POWER_COMMIT &&
      p[2] == ~p[1] && p[1] >= 1u && p[1] <= 23u;
}

static uint32_t freq_record_read(uint32_t address) {
  const uint32_t *p = (const uint32_t *)(address + FREQ_REC_OFF);
  if (p[0] == FREQ_MAGIC && p[3] == FREQ_COMMIT && p[2] == ~p[1] &&
      p[1] >= 405000000u && p[1] <= 1080000000u) return p[1];
  return 0;
}

static uint16_t cache_record_read(uint32_t address) {
  const uint32_t *p = (const uint32_t *)(address + CACHE_REC_OFF);
  if (p[0] == CACHE_MAGIC && p[3] == CACHE_COMMIT && p[2] == ~p[1] &&
      p[1] >= 10u && p[1] <= 100u) return (uint16_t)p[1];
  return 0;
}

static uint8_t filter_record_read(uint32_t address, char *out, size_t size) {
  const uint8_t *p = (const uint8_t *)(address + FILT_REC_OFF);
  uint32_t magic = *(const uint32_t *)p;
  uint32_t commit = *(const uint32_t *)(p + 12u);
  size_t n = 0;
  if (magic != FILT_MAGIC || commit != FILT_COMMIT) return 0;
  while (n < 7u && p[4u + n]) {
    unsigned char ch = p[4u + n];
    if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
          (ch >= '0' && ch <= '9') || ch == '-' || ch == '_')) return 0;
    ++n;
  }
  if (p[4u + n] != 0 || size <= n) return 0;
  memcpy(out, p + 4u, n + 1u);
  return 1;
}

/* Case-insensitive prefix match on the device name (seg[1]) of a LoRa uplink.
 * Empty filter accepts everything. Relay's own reports bypass this gate. */
static uint8_t lora_filter_accept(const char *frame) {
  const char *dev, *p;
  size_t plen, i;
  if (!loraFilter[0]) return 1u;
  if (!frame || frame[0] < '1' || frame[0] > '9' || frame[1] != '|') return 1u;
  dev = frame + 2;
  p = dev;
  while (*p && *p != '|') ++p;
  plen = strlen(loraFilter);
  if ((size_t)(p - dev) < plen) return 0u;
  for (i = 0; i < plen; ++i) {
    char a = dev[i], b = loraFilter[i];
    if (a >= 'a' && a <= 'z') a = (char)(a - 'a' + 'A');
    if (b >= 'a' && b <= 'z') b = (char)(b - 'a' + 'A');
    if (a != b) return 0u;
  }
  return 1u;
}

static uint8_t flash_program_hwords(uint32_t addr, const uint8_t *bytes,
                                    uint32_t len) {
  uint32_t off;
  for (off = 0; off < len; off += 2u) {
    uint16_t value = (uint16_t)(bytes[off] | ((uint16_t)bytes[off + 1u] << 8));
    if (HAL_FLASH_Program(FLASH_TYPEPROGRAM_HALFWORD, addr + off, value) != HAL_OK)
      return 0;
  }
  return 1;
}

static uint8_t flash_save_all(void) {
  CentenSettingsRecord record;
  FLASH_EraseInitTypeDef eraseInit = {0};
  uint32_t pageError, address, oldFreq;
  uint16_t oldCache;
  char oldFilt[8] = "";
  const CentenSettingsRecord *old = (const CentenSettingsRecord *)configActiveAddr;
  uint8_t ok = 1;
  oldFreq = configActiveAddr ? freq_record_read(configActiveAddr) : 0;
  oldCache = configActiveAddr ? cache_record_read(configActiveAddr) : 0;
  if (configActiveAddr) (void)filter_record_read(configActiveAddr, oldFilt, sizeof(oldFilt));
  centen_settings_prepare(&record, configStr, centerStr, deviceName,
                          localTxPower, configSequence + 1u);
  if (!centen_settings_valid(&record)) return 0;
  if (configActiveAddr && centen_settings_valid(old) &&
      strcmp(old->config, configStr) == 0 && strcmp(old->center, centerStr) == 0 &&
      strcmp(old->name, deviceName) == 0 && old->power == localTxPower &&
      oldFreq == currentFreqHz && oldCache == cacheLimit &&
      strcmp(oldFilt, loraFilter) == 0) return 1;
  address = configActiveAddr == CONFIG_PAGE_A ? CONFIG_PAGE_B : CONFIG_PAGE_A;
  eraseInit.TypeErase = FLASH_TYPEERASE_PAGES;
  eraseInit.PageAddress = address;
  eraseInit.NbPages = 1;
  if (HAL_FLASH_Unlock() != HAL_OK) return 0;
  if (HAL_FLASHEx_Erase(&eraseInit, &pageError) != HAL_OK) ok = 0;
  if (ok && !flash_program_hwords(address, (const uint8_t *)&record,
                                 offsetof(CentenSettingsRecord, commit))) ok = 0;
  if (ok && memcmp((const void *)address, &record,
                   offsetof(CentenSettingsRecord, commit)) != 0) ok = 0;
  {
    uint32_t freqRec[4];
    freqRec[0] = FREQ_MAGIC;
    freqRec[1] = currentFreqHz;
    freqRec[2] = ~currentFreqHz;
    freqRec[3] = FREQ_COMMIT;
    if (ok && !flash_program_hwords(address + FREQ_REC_OFF,
                                    (const uint8_t *)freqRec, sizeof(freqRec))) ok = 0;
  }
  {
    uint32_t cacheRec[4];
    cacheRec[0] = CACHE_MAGIC;
    cacheRec[1] = cacheLimit;
    cacheRec[2] = ~cacheLimit;
    cacheRec[3] = CACHE_COMMIT;
    if (ok && !flash_program_hwords(address + CACHE_REC_OFF,
                                    (const uint8_t *)cacheRec, sizeof(cacheRec))) ok = 0;
  }
  {
    uint8_t filtRec[16];
    uint32_t magic = FILT_MAGIC, commit = FILT_COMMIT;
    memset(filtRec, 0, sizeof(filtRec));
    memcpy(filtRec, &magic, 4u);
    if (loraFilter[0]) strncpy((char *)filtRec + 4u, loraFilter, 7u);
    memcpy(filtRec + 12u, &commit, 4u);
    if (ok && !flash_program_hwords(address + FILT_REC_OFF,
                                    filtRec, sizeof(filtRec))) ok = 0;
  }
  /* Settings commit is written last; frequency/cache records have their own commits. */
  if (ok && HAL_FLASH_Program(FLASH_TYPEPROGRAM_WORD,
      address + offsetof(CentenSettingsRecord, commit), CENTEN_CONFIG_COMMIT) != HAL_OK) ok = 0;
  HAL_FLASH_Lock();
  if (!ok || !centen_settings_valid((const CentenSettingsRecord *)address)) {
    printf("[FLASH] fail; old page retained\r\n");
    return 0;
  }
  configActiveAddr = address;
  configSequence = record.sequence;
  printf("[FLASH] v2 seq=%lu\r\n", (unsigned long)configSequence);
  return 1;
}

/**
 * @brief  ??Flash 加载配置信息 + 农场中心坐标
 * @note   开机时调用，如??Flash 中有有效数据则加??
 */
/* V1.1 had no name/power records. V1.2 wrote those records separately.
 * Prefer complete V1 pages over a newer page interrupted between commits. */
static int legacy_page_complete(uint32_t address) {
  return centen_record_valid((const CentenConfigRecord *)address) &&
      (*(const uint32_t *)(address + NAME_RECORD_OFF) == 0xffffffffu ||
       name_record_valid_at(address + NAME_RECORD_OFF)) &&
      (*(const uint32_t *)(address + POWER_REC_OFF) == 0xffffffffu ||
       power_record_valid_at(address + POWER_REC_OFF));
}

static void loadConfigFromFlash(void) {
  const CentenSettingsRecord *a = (const CentenSettingsRecord *)CONFIG_PAGE_A;
  const CentenSettingsRecord *b = (const CentenSettingsRecord *)CONFIG_PAGE_B;
  const CentenSettingsRecord *selected = NULL;
  const CentenConfigRecord *legacy = NULL;
  uint32_t pages[2] = {CONFIG_PAGE_A, CONFIG_PAGE_B};
  int i, pass;
  double lat, lng;
  configActiveAddr = configSequence = 0;
  if (centen_settings_valid(a)) selected = a;
  if (centen_settings_valid(b) && (!selected ||
      (int32_t)(b->sequence - selected->sequence) > 0)) selected = b;
  if (selected) {
    strcpy(configStr, selected->config);
    strcpy(centerStr, selected->center);
    strcpy(deviceName, selected->name);
    localTxPower = (uint8_t)selected->power;
    configActiveAddr = (uint32_t)selected;
    configSequence = selected->sequence;
  } else {
    /* If no complete V1 exists, salvage a valid core. Identity fallback below
     * checks BOTH pages. No automatic write erases the remaining old copy. */
    for (pass = 0; pass < 2 && !legacy; ++pass) {
      for (i = 0; i < 2; ++i) {
        const CentenConfigRecord *r = (const CentenConfigRecord *)pages[i];
        if ((pass == 0 ? legacy_page_complete(pages[i]) : centen_record_valid(r)) &&
            (!legacy || (int32_t)(r->sequence - legacy->sequence) > 0)) legacy = r;
      }
    }
    if (legacy) {
      strcpy(configStr, legacy->config); strcpy(centerStr, legacy->center);
      configActiveAddr = (uint32_t)legacy; configSequence = legacy->sequence;
    } else {
      char text[32];
      if (*(const uint32_t *)CONFIG_FLASH_ADDR == CONFIG_MAGIC) {
        flash_read_str(CONFIG_FLASH_ADDR + 4u, text, sizeof(text));
        /* 恢复同样要求窗口关系合规（与 A 指令接收口径一致），
         * 旧固件存的不合规配置 → 回退默认 "30,0M,0M" */
        if (centen_config_valid(text) && configWindowsValid(text))
          strcpy(configStr, text);
      }
      if (*(const uint32_t *)(CONFIG_FLASH_ADDR + CENTER_FLASH_OFF) == CENTER_MAGIC) {
        flash_read_str(CONFIG_FLASH_ADDR + CENTER_FLASH_OFF + 4u, text, sizeof(text));
        if (centen_center_parse(text, &lat, &lng)) strcpy(centerStr, text);
      }
    }
  }
  {
    uint32_t savedFreq = configActiveAddr ? freq_record_read(configActiveAddr) : 0;
    if (!savedFreq) savedFreq = freq_record_read(CONFIG_PAGE_A);
    if (!savedFreq) savedFreq = freq_record_read(CONFIG_PAGE_B);
    if (savedFreq) currentFreqHz = savedFreq;
  }
  {
    uint16_t savedCache = configActiveAddr ? cache_record_read(configActiveAddr) : 0;
    if (!savedCache) savedCache = cache_record_read(CONFIG_PAGE_A);
    if (!savedCache) savedCache = cache_record_read(CONFIG_PAGE_B);
    if (savedCache) cacheLimit = savedCache;
  }
  {
    char savedFilt[8] = "";
    if (configActiveAddr && filter_record_read(configActiveAddr, savedFilt, sizeof(savedFilt))) {}
    else if (filter_record_read(CONFIG_PAGE_A, savedFilt, sizeof(savedFilt))) {}
    else if (filter_record_read(CONFIG_PAGE_B, savedFilt, sizeof(savedFilt))) {}
    strcpy(loraFilter, savedFilt);
  }
  syncRelayCenter();
  loraSwOn = 1;
  printf("[FLASH] cfg=%s center=%s sequence=%lu freq=%lu\r\n", configStr, centerStr,
         (unsigned long)configSequence, (unsigned long)currentFreqHz);
  printConfigWindows();
}

static void loadNameFromFlash(void) {
  uint32_t pages[2];
  int i, bound = 0, pset = 0;
  if (configActiveAddr &&
      centen_settings_valid((const CentenSettingsRecord *)configActiveAddr)) {
    /* V2 values have already been loaded together from this single page. */
    printf("[FLASH] v2 %s p=%u\r\n", deviceName, localTxPower);
    return;
  }
  pages[0] = configActiveAddr ? configActiveAddr : CONFIG_PAGE_B;
  pages[1] = pages[0] == CONFIG_PAGE_A ? CONFIG_PAGE_B : CONFIG_PAGE_A;
  for (i = 0; i < 2 && (!bound || !pset); ++i) {
    if (!centen_record_valid((const CentenConfigRecord *)pages[i]) &&
        !(pages[i] == CONFIG_FLASH_ADDR && *(const uint32_t *)pages[i] == CONFIG_MAGIC)) continue;
    if (!bound && name_record_valid_at(pages[i] + NAME_RECORD_OFF)) {
      strcpy(deviceName, ((const CentenNameRecord *)(pages[i] + NAME_RECORD_OFF))->name);
      bound = 1;
    }
    if (!pset && power_record_valid_at(pages[i] + POWER_REC_OFF)) {
      localTxPower = (uint8_t)*(const uint32_t *)(pages[i] + POWER_REC_OFF + 4u);
      pset = 1;
    }
  }
  printf("[FLASH] legacy %s %s p=%u\r\n", deviceName,
         bound ? "bound" : "default", localTxPower);
}

/**
 * @brief  将消息加??DTU 发送队列（环形缓冲区）
 * @param  msg: 消息数据指针
 * @param  len: 消息长度
 * @note   队列满时丢弃最早的消息（覆盖队头）
 */
static void enqueueDtuMsg(const char *msg, int len) {
  if (len <= 0 || len >= DTU_MSG_MAX_LEN)
    return;
#if DTU_WIN_GATE
  if (!DTU_LINK_ON()) {                       /* 工作区间外不上报：丢弃并计数 */
    dtuWinDropped++;
    printf("[DTU窗] 区间外不上报，丢弃 len=%d 累计=%lu\r\n", len,
           (unsigned long)dtuWinDropped);
    return;
  }
#endif

  if (dtuQueueCount >= DTU_QUEUE_SIZE) {
    // 队列满，丢弃最早的一条（队头前移??
    dtuQueueHead = (dtuQueueHead + 1) % DTU_QUEUE_SIZE;
    dtuQueueCount--;
    dtuQueueDropped++;
    printf("[DTU Q] full, drop old\r\n");
  }
  // 拷贝消息到队??
  memcpy(dtuQueue[dtuQueueTail].buf, msg, len);
  dtuQueue[dtuQueueTail].buf[len] = '\0';
  dtuQueue[dtuQueueTail].len = (uint16_t)len;
  dtuQueueTail = (dtuQueueTail + 1) % DTU_QUEUE_SIZE;
  dtuQueueCount++;
}

/**
 * @brief  处理 DTU 发送队列：??2 秒从队头取出一条消息发??
 * @note   在主循环中调用，非阻塞。间??2 秒：JSON 上报（对??配置/
 *         rst_dtu）相邻发出时 DTU 需要时间转发到服务器——之??500ms
 *         间隔曾把前一条挤丢（对时上报失败、配置上报成功）??
 *         csq/nettime 等短命令 2 秒间隔同样安??
 */
static void processDtuQueue(void) {
  uint32_t now = HAL_GetTick();
  HAL_StatusTypeDef status;
  DtuQueueItem_t *item;
  if (uartRecoveryPending) return;
#if DTU_WIN_GATE
  if (!DTU_LINK_ON()) return;                 /* 工作区间外不向断电的 DTU 发送 */
#endif
  if (!dtuQueueCount || now - dtuLastSendTick < 2000u) return;
  /* A deferred attempt is not a send. Do not restart the two-second throttle
   * until a UART transmission is actually attempted. */
  if (dtuQueryStage || dtuQueryPending || now - dtuQueryTick < 500u ||
      now - dtuRecoveryStart < 5000u) return;
  item = &dtuQueue[dtuQueueHead];
  dtuLastSendTick = now;
  status = HAL_UART_Transmit(&huart3, (uint8_t *)item->buf, item->len, 100);
  if (status == HAL_OK)
    status = HAL_UART_Transmit(&huart3, (uint8_t *)"\r\n", 2, 20);
  if (status != HAL_OK) {
    dtuTxFailures++;
    noteUartFailure();
    printf("[DTU TX FAIL] status=%u err=%lu q=%u; retained\r\n",
           (unsigned int)status, (unsigned long)huart3.ErrorCode, dtuQueueCount);
    return;
  }
  printf("[DTU Q TX] %s\r\n", item->buf);
  dtuQueueHead = (dtuQueueHead + 1) % DTU_QUEUE_SIZE;
  dtuQueueCount--;
}

/**
 * @brief  统一上报数据??DTU（JSON格式??
 * @note   数据先入队，??processDtuQueue() ??2 秒发送一??
 * @param  loraStr: lorainfo 字段内容
 * @param  rssi:    RSSI 信号强度
 * @param  snr:     SNR 信噪??
 */
static void sendToDtu(const char *loraStr, int rssi, int snr) {
  static char txBuf[DTU_MSG_MAX_LEN];
  static char escaped[(RX_LEN + 32u) * 6u + 1u];
  int len;
  if (centen_json_escape(loraStr, escaped, sizeof(escaped)) < 0) {
    dtuQueueDropped++; return;
  }
  len = snprintf(txBuf, sizeof(txBuf),
                     "{"
                     "\"version\":\"1.0\","
                     "\"method\":\"thing.event.property.post\","
                     "\"params\":{"
                     "\"lorainfo\":\"%s\","
                     "\"upDateDevice\":\"%s\","
                     "\"tm\":%lu,"
                     "\"rssi\":%d,"
                     "\"snr\":%d"
                     "}"
                     "}",
                     escaped, (char *)deviceName,
                     (unsigned long)getCurrentTimestamp(), rssi, snr);

  if (len > 0 && len < (int)sizeof(txBuf)) {
    enqueueDtuMsg(txBuf, len);
    printf("[DTU Q] %u/%u len=%d\r\n", dtuQueueCount, DTU_QUEUE_SIZE, len);
  } else {
    dtuQueueDropped++;
    printf("[DTU Q DROP] JSON len=%d\r\n", len);
  }
}

/**
 * @brief  获取到网络时间后，上报一次对时信息给 DTU
 * @note   数据格式: 2|deviceName|timestamp|battery|count
 */
static void sendTimeSyncToDtu(void) {
  char dataStr[64];
  snprintf(dataStr, sizeof(dataStr), "%d|%s|%lu|%d|%lu", MSG_TYPE_TIME,
           deviceName, (unsigned long)getCurrentTimestamp(), batteryValue,
           (unsigned long)rtcSendCount++);
  sendToDtu(dataStr, dtuCsqRssi, 0);
}

/**
 * @brief  开机网络正常后，上报一次配置信息给 DTU
 * @note   数据格式: 6|deviceName|config_str|count
 */
static void sendConfigToDtu(void) {
  char dataStr[64];
  snprintf(dataStr, sizeof(dataStr), "%d|%s|%s|%lu", MSG_TYPE_CONFIG,
           deviceName, configStr, (unsigned long)rtcSendCount++);
  sendToDtu(dataStr, dtuCsqRssi, 0);
}

/* =====================================================================
 * @brief  上报农场中心坐标??DTU
 * @note   数据格式: 1|deviceName|lat,lng|
 *         （MSG_TYPE_GPS = 1，与终端 GPS 上报类型一致）
 *         未设置过坐标时第 3 段上??"0,0"，保证帧结构固定??3 段，
 *         云端/小程??split('|') 不会拿到空串
 * ===================================================================== */
static void sendCenterToDtu(void) {
  char dataStr[64];
  const char *coord = (centerStr[0] != '\0') ? centerStr : "0,0";

  snprintf(dataStr, sizeof(dataStr), "%d|%s|%s|", MSG_TYPE_GPS, deviceName,
           coord);
  sendToDtu(dataStr, dtuCsqRssi, 0);
}

/* =====================================================================
 * @brief  中心坐标字符??-> 数值缓存（1e-5 度）
 * @note   加载 Flash 后、MAPCT 设置后调用；解析失败置无??
 * ===================================================================== */
static void syncRelayCenter(void) {
  double la = 0.0, lo = 0.0;

  if (centerStr[0] != '\0' && centen_center_parse(centerStr, &la, &lo)) {
    relayCenterLat = (int32_t)(la * 100000.0 + (la >= 0.0 ? 0.5 : -0.5));
    relayCenterLng = (int32_t)(lo * 100000.0 + (lo >= 0.0 ? 0.5 : -0.5));
    relayCenterValid = 1;
  } else {
    relayCenterValid = 0;
  }
}

/* =====================================================================
 * @brief  1e-5 度整??-> "xx.xxxxx" 单段字符串（与终??deg1e5ToStr 同格式）
 * ===================================================================== */
static void coord1e5ToStr(int32_t v, char *buf) {
  uint32_t a;

  if (v < 0) {
    a = (uint32_t)(-v);
    sprintf(buf, "-%lu.%05lu", (unsigned long)(a / 100000u),
            (unsigned long)(a % 100000u));
  } else {
    a = (uint32_t)v;
    sprintf(buf, "%lu.%05lu", (unsigned long)(a / 100000u),
            (unsigned long)(a % 100000u));
  }
}

/* =====================================================================
 * @brief  还原子设??相对中心偏移"上报??
 * @param  in:      收到的帧 "1|dev|dlat,dlng|sec|count|"
 * @param  out:     还原??  "1|dev|lat,lng|sec|count|"
 * @retval 1=已还?? 0=不需还原（坐标段含小数点=绝对坐标/0.0,0.0，或无中心）
 * @note   判定规则：坐标段??'.' = 相对偏移（放??1e5 的整数）??
 *         加回中心坐标还原绝对坐标后再??DTU；云端只看到绝对坐标
 * ===================================================================== */
static uint8_t restoreRelCoord(const char *in, char *out, int outSize) {
  const char *p1, *p2, *p3, *comma;
  char seg[24];
  char latBuf[16], lngBuf[16];
  int n;

  if (!relayCenterValid)
    return 0;

  p1 = strchr(in, '|');                  /* 类型段后 */
  p2 = p1 ? strchr(p1 + 1, '|') : NULL;  /* 设备名段??= 坐标段起??*/
  p3 = p2 ? strchr(p2 + 1, '|') : NULL;  /* 坐标段后 */
  if (!p3)
    return 0;

  n = (int)(p3 - (p2 + 1));
  if (n <= 0 || n >= (int)sizeof(seg))
    return 0;
  memcpy(seg, p2 + 1, n);
  seg[n] = '\0';
  if (strchr(seg, '.'))                  /* 绝对坐标/0.0,0.0：不还原 */
    return 0;
  comma = strchr(seg, ',');
  if (!comma)
    return 0;

  {
    char *end;
    long dlat = strtol(seg, &end, 10), dlng;
    int32_t lat, lng;
    if (end != comma || end == seg || dlat < -18000000L || dlat > 18000000L) return 0;
    dlng = strtol(comma + 1, &end, 10);
    if (end == comma + 1 || *end || dlng < -36000000L || dlng > 36000000L) return 0;
    lat = relayCenterLat + (int32_t)dlat;
    lng = relayCenterLng + (int32_t)dlng;
    if (lat < -9000000 || lat > 9000000 || lng < -18000000 || lng > 18000000) return 0;
    coord1e5ToStr(lat, latBuf); coord1e5ToStr(lng, lngBuf);
  }
  int result = snprintf(out, outSize, "%.*s|%.*s|%s,%s|%s",
           (int)(p1 - in), in,           /* 类型??*/
           (int)(p2 - (p1 + 1)), p1 + 1, /* 设备名段 */
           latBuf, lngBuf,
           p3 + 1);                      /* 尾段（搜星秒数|计数|??*/
  return result > 0 && result < outSize;
}

/**
 * @brief  缓存待执行指令（每个设备最多一条，新指令替换旧指令??
 * @param  deviceId: 目标设备 ID
 * @param  cmd:      指令内容
 * @param  val:      指令参数
 * @param  timeMin:  时效分钟数（JSON "time" 字段??=永久缓存??
 * @note   timeMin>0 时缓??expireTick=now+time 分钟，到期未下发则清??
 */
static void cachePendingCommand(const char *deviceId, const char *cmd,
                                const char *val, uint32_t timeMin) {
  int freeSlot = -1;
  char candidate[CENTEN_COMMAND_FRAME_SIZE];
  uint8_t wire[CENTEN_LORA_TX_MAX];
  if (centen_command_frame(candidate,sizeof(candidate),deviceId,cmd,val) <= 0 ||
      lora_bin_encode_capped(candidate,wire,sizeof(wire)) <= 0) {
    printf("[PND] invalid or oversized command\r\n");
    return;
  }

  /* 时效上限 120 分钟：云端传更大值按 120 处理??=无时效永久缓??*/
  if (timeMin > 120)
    timeMin = 120;

  uint32_t expire =
      timeMin ? (HAL_GetTick() + timeMin * 60000UL) : 0;

  /* 先查找是否已有该设备的缓存槽??*/
  for (int i = 0; i < PENDING_CMD_MAX_SLOTS; i++) {
    if (pendingCmdCache[i].used &&
        strcmp(pendingCmdCache[i].deviceId, deviceId) == 0) {
      /* 已有该设备的缓存，直接替换（时效同时刷新??*/
      strncpy(pendingCmdCache[i].cmd, cmd, sizeof(pendingCmdCache[i].cmd) - 1);
      pendingCmdCache[i].cmd[sizeof(pendingCmdCache[i].cmd) - 1] = '\0';
      strncpy(pendingCmdCache[i].val, val, sizeof(pendingCmdCache[i].val) - 1);
      pendingCmdCache[i].val[sizeof(pendingCmdCache[i].val) - 1] = '\0';
      pendingCmdCache[i].expireTick = expire;
      pendingCmdCache[i].hasExpiry = timeMin != 0;
      pendingCmdCache[i].generation = ++pendingGeneration;
      return;
    }
    if (!pendingCmdCache[i].used && freeSlot < 0)
      freeSlot = i;
  }

  /* 未找到已有槽位：优先用空闲槽位；全满时按 FIFO 驱逐最早收到的指令
   * （generation 全局递增，最小 = 接收时间最早），保留最后接收到的 DTU 指令。
   * 若被驱逐槽位的指令正在 LoRa 发送中，generation 已变化会让发送完成
   * 处理放弃清除该槽，新指令不受影响。 */
  if (freeSlot < 0) {
    int oldest = 0;
    int j;
    for (j = 1; j < PENDING_CMD_MAX_SLOTS; j++) {
      if (pendingCmdCache[j].generation < pendingCmdCache[oldest].generation)
        oldest = j;
    }
    printf("[PENDING CMD] full, evict %s for %s\r\n",
           pendingCmdCache[oldest].deviceId, deviceId);
    freeSlot = oldest;
  }

  pendingCmdCache[freeSlot].used = 1;
  pendingCmdCache[freeSlot].expireTick = expire;
  pendingCmdCache[freeSlot].hasExpiry = timeMin != 0;
  pendingCmdCache[freeSlot].generation = ++pendingGeneration;
  strncpy(pendingCmdCache[freeSlot].deviceId, deviceId,
          sizeof(pendingCmdCache[freeSlot].deviceId) - 1);
  pendingCmdCache[freeSlot]
      .deviceId[sizeof(pendingCmdCache[freeSlot].deviceId) - 1] = '\0';
  strncpy(pendingCmdCache[freeSlot].cmd, cmd,
          sizeof(pendingCmdCache[freeSlot].cmd) - 1);
  pendingCmdCache[freeSlot].cmd[sizeof(pendingCmdCache[freeSlot].cmd) - 1] =
      '\0';
  strncpy(pendingCmdCache[freeSlot].val, val,
          sizeof(pendingCmdCache[freeSlot].val) - 1);
  pendingCmdCache[freeSlot].val[sizeof(pendingCmdCache[freeSlot].val) - 1] =
      '\0';
}

/**
 * @brief  清理超时的缓存指令（??30 秒扫一遍）
 * @note   JSON ??"time" 分钟时效的指令，到期未匹配到下发对象即清除，
 *         不再下发给子设备；time=0 的永久缓存不受影??
 */
static void cleanupExpiredPendingCmds(void) {
  static uint32_t lastCleanTick = 0;
  uint32_t now = HAL_GetTick();

  if (now - lastCleanTick < 30000)
    return;
  batch_active(&gBatch, now);
  fwd_cleanup(&relayHistory, now);
  lastCleanTick = now;

  for (int i = 0; i < PENDING_CMD_MAX_SLOTS; i++) {
    if (pendingCmdCache[i].used && pendingCmdCache[i].hasExpiry &&
        (int32_t)(now - pendingCmdCache[i].expireTick) >= 0) {
      printf("[PND] exp %s\r\n", pendingCmdCache[i].cmd);
      pendingCmdCache[i].used = 0;
      memset(&pendingCmdCache[i], 0, sizeof(PendingCmd_t));
    }
  }
}

/**
 * @brief  检查并处理指定设备的待执行缓存指令
 * @note   ??LoRa 收到该设备的上报数据时调用，打印缓存指令并清除缓??
 * @param  deviceId: 上报数据的设??ID
 */
static uint8_t checkPendingCommand(const char *deviceId) {
  for (int i = 0; i < PENDING_CMD_MAX_SLOTS; i++) {
    if (pendingCmdCache[i].used &&
        strcmp(pendingCmdCache[i].deviceId, deviceId) == 0) {
      /* 时效已过：清除且不下??*/
      if (pendingCmdCache[i].hasExpiry &&
          (int32_t)(HAL_GetTick() - pendingCmdCache[i].expireTick) >= 0) {
        printf("[PND] exp %s\r\n", pendingCmdCache[i].cmd);
        pendingCmdCache[i].used = 0;
        memset(&pendingCmdCache[i], 0, sizeof(PendingCmd_t));
        continue;
      }
      return 1; /* 有缓存指??*/
    }
  }
  return 0; /* 无缓存指??*/
}

/**
 * @brief  通过 LoRa 发送缓存指令给目标设备并清除缓??
 * @param  deviceId: 目标设备 ID
 * @retval 1=已发?? 0=无缓??
 */
static uint8_t sendPendingCommand(const char *deviceId) {
  int i;
  char txData[CENTEN_COMMAND_FRAME_SIZE];
  if (!checkPendingCommand(deviceId)) return 0;
  for (i = 0; i < PENDING_CMD_MAX_SLOTS; i++) {
    int len;
    if (!pendingCmdCache[i].used || strcmp(pendingCmdCache[i].deviceId, deviceId) != 0) continue;
    len = centen_command_frame(txData, sizeof(txData), deviceId,
                               pendingCmdCache[i].cmd, pendingCmdCache[i].val);
    if (len < 0) { printf("[PND] bad frame\r\n"); return 0; }
    return (uint8_t)startLoraTx((uint8_t *)txData, len, i);
  }
  return 0;
}

/* =====================================================================
 * @brief  校验经纬度是否在合法地理范围??
 * @retval 1=合法, 0=非法
 * ===================================================================== */
static int center_coord_valid(double lat, double lng) {
  return lat >= -90.0 && lat <= 90.0 && lng >= -180.0 && lng <= 180.0;
}

/**
 * @brief  PA3 脉冲复位 DTU 模块（高电平有效：拉??100ms 后拉回低??
 * @note   实测确认极性：平时低（不复位），拉??= 复位脉冲
 */
static void dtuHardwareReset(void) {
  uint32_t now;
  printf("[DTU] RST dtu\r\n");
  HAL_GPIO_WritePin(DTU_RST_GPIO_Port, DTU_RST_Pin, GPIO_PIN_SET);
  HAL_Delay(100);
  HAL_GPIO_WritePin(DTU_RST_GPIO_Port, DTU_RST_Pin, GPIO_PIN_RESET);
  /* Keep a valid relay clock across module resets: time belongs to the MCU
   * (and RTC), not to the DTU session. Only a missing clock is re-queried. */
  now = HAL_GetTick();
  dtuNetTimeFailCount = 0;
  dtuQueryStage = dtuQueryPending = dtuQueryAnswered = 0;
  dtuRecoveryStart = dtuCsqTick = dtuTimeQueryTick = now;
  dtuPingGraceStart = now;
  dtuPingGot = 0;
  relayStats.csqKnown = 0u;
  dtuCsqAnswerTick = 0;
  dtuLocalReplySeen = 0;
  centenDtuRxRecover = 1;
  dtuResetCount++;
  /* If the clock is still valid, report the reset/time-sync/config after the
   * module has had time to reboot instead of waiting for a full period. */
  if (dtuTimeValid) {
    syncReportPending = 1;
    syncReportDue = now + DTU_RECOVERY_GRACE_MS; /* PING/nettime can report earlier */
  } else {
    syncReportPending = 0;
  }
}

/* Send at most one requested item per DTU slot. Never evict uplinks to make
 * room for diagnostics. A fresh request supersedes the outstanding list. */
static void serviceRelayInfo(void) {
  uint32_t now = HAL_GetTick();
  if (now - uptimeTick >= 1000u) {
    uint32_t elapsed = (now - uptimeTick) / 1000u;
    uptimeSeconds += elapsed;
    uptimeTick += elapsed * 1000u;
  }
  if (!relayInfo.item) return;
  unsigned item = relay_query_next(&relayInfo, now,
      DTU_LINK_ON() && dtuQueueCount < DTU_QUEUE_SIZE - 1u, 2000u);
  if (!item) return;
  reportRelayItem(item, 0);
}

static void reportRelayItem(unsigned item, uint8_t cache) {
  uint32_t now = HAL_GetTick();
  RelayView v = {0};
  v.name = deviceName; v.version = DEMO_VER; v.board = "STM32";
  v.iccid = dtuIccidStr; v.imsi = dtuImsiStr;
  v.cfg = configStr; v.center = centerStr; v.filt = loraFilter;
  v.freqHz = currentFreqHz; v.power = localTxPower; v.count = rtcSendCount;
  v.rfOn = loraSwOn; v.synced = dtuTimeValid; v.now = now;
  v.uptimeSec = uptimeSeconds; v.csq = dtuCsqRssi; v.queued = dtuQueueCount;
  relayStats.timeouts = radioTxTimeouts;
  relayStats.dropped = dtuQueueDropped;
  if (item == 10u) {
    v.cached = centen_relay_count(); v.limit = cacheLimit;
    for (unsigned i = 0; i < PENDING_CMD_MAX_SLOTS; ++i) {
      PendingCmd_t *entry = &pendingCmdCache[i];
      if (entry->used && (!entry->hasExpiry || (int32_t)(now - entry->expireTick) < 0))
        ++v.pending;
    }
  }
  if (item == 11u && batch_active(&gBatch, now)) {
    v.batch = gBatch.tail;
    v.remainingSec = (gBatch.duration - (now - gBatch.start) + 999u) / 1000u;
  }
  char text[96];
  if (!relay_info_frame(text,sizeof(text),item,&v,&relayStats)) return;
  if (cache) {
    centen_relay_cache(text, dtuTimeValid ? getCurrentTimestamp() : now/1000u, !dtuTimeValid,
                       CENTEN_RELAY_NO_SIGNAL, 0);
    if (!DTU_LINK_ON() || dtuQueueCount >= DTU_QUEUE_SIZE - 1u) return;
  }
  sendToDtu(text,dtuCsqRssi,0);
}

/* Terminal management frames do not prove DTU connectivity. Run only
 * allowlisted operations on this relay, never a locator command. */
static void receiveManagement(char *frame) {
  RelayMgmt m;
  if (!rm_parse(frame, &m, currentFreqHz < 565000000u ? 23u : 22u) ||
      (!m.all && strcmp(deviceName, m.target))) return;
  if (!strcmp(m.op, "cfg") && (!centen_config_valid(m.value) || !configWindowsValid(m.value))) return;
  if (!strcmp(m.op, "cent")) {
    double lat, lon;
    if (!centen_center_parse(m.value,&lat,&lon) || !center_coord_valid(lat,lon)) return;
  }
  loraLastRxTick = HAL_GetTick();
  printf("[RM RX] %s %s %s\r\n",m.target,m.op,m.value);
  if (!strcmp(m.op,"read8")) {
    centen_relay_read_status(deviceName, HAL_GetTick());
    return;
  }
  if (!strcmp(m.op,"ren")) {
    /* DTU ren addresses a locator. This dedicated operation renames the relay. */
    char old[sizeof(deviceName)];
    if (!device_name_valid(m.value)) return;
    strcpy(old,deviceName);
    strcpy(deviceName,m.value);
    if (!flash_save_all()) strcpy(deviceName,old);
  } else if (strcmp(m.op,"info")) {
    applyRelayCommand(m.op, m.value, 0, deviceName);
  }
  if (m.item) reportRelayItem(m.item, 1);
}

/**
 * @brief  JSON 解析 DTU 下发的指??
 * @note   从外??JSON 提取 cominfo 字段，反转义后解析内??JSON
 *         内部格式: {"cmd":"xxx","value":"xxx","deviceId":"xxx"}
 */
static void parseDtuCommand(char *buf) {
  CentenCommand parsed;
  char *cmd = parsed.cmd, *devId = parsed.deviceId, *val = parsed.value;
  uint32_t timeMin;
  if (!centen_parse_command(buf, &parsed)) {
    dtuParseRejected++;
    printf("[DTU] bad cmd\r\n");
    return;
  }
  timeMin = parsed.timeMin;
  noteDtuReply(); /* A valid platform command also proves the local UART path. */

  /* bindDeviceId renames THIS relay. Self-executed regardless of the
   * deviceId field (the cloud may not know the current/default name);
   * value = new device name, validated and persisted in Flash. */
  if (strcmp(cmd, "bind") == 0) {
    char previous[16];
    const char *status;
    if (!device_name_valid(val)) {
      status = "invalid";
    } else if (strcmp(val, deviceName) == 0) {
      status = "unchanged";
    } else {
      strcpy(previous, deviceName);
      strncpy(deviceName, val, sizeof(deviceName) - 1u);
      deviceName[sizeof(deviceName) - 1u] = '\0';
      if (flash_save_all()) status = "saved";
      else {
        strcpy(deviceName, previous);
        status = "save failed";
      }
    }
    printf("[DTU] bindid %s %s\r\n", val, status);
    {
      char ackStr[48];
      snprintf(ackStr, sizeof(ackStr), "8|%s|bindid", deviceName);
      sendToDtu(ackStr, 0, 0);
    }
    return;
  }
  /* Step 3: 目标不是本机 → 缓存待转发（节点下次上报时经 LoRa 下发）。
   * txpower 不再排除：云端对子节点的 txpower 同样缓存转发，
   * 只有 devId==本机名 时才在本机执行分支改中继自身功率 */
  if (strcmp(devId, deviceName) != 0) {
    if (!strcmp(cmd, "batch")) return; /* relay-local only */
    cachePendingCommand(devId, cmd, val, timeMin);
    return;
  }

  /* raw: 把小程序写好的明文原样单帧广播到 LoRa，本机不执行、接收端解析以后再定。
   * 复用 dtuCmdBroadcast 队列的忙互斥与 TXDONE/超时清理。 */
  if (strcmp(cmd, "raw") == 0) {
    size_t len = val ? strlen(val) : 0;
    if (!loraSwOn) {
      printf("[RAW] off\r\n");
    } else if (!len || len > CENTEN_LORA_TX_MAX - 4u || len >= sizeof(dtuCmdBroadcast)) {
      printf("[RAW] bad len %u\r\n", (unsigned)len);
    } else if (dtuCmdBroadcast[0]) {
      printf("[RAW] busy\r\n");
    } else {
      strcpy(dtuCmdBroadcast, val);
      dtuCmdDue = HAL_GetTick();
      printf("[RAW] queued %s\r\n", dtuCmdBroadcast);
    }
    return;
  }

  applyRelayCommand(cmd, val, timeMin, devId);
}

static void applyRelayCommand(char *cmd, char *val, uint32_t timeMin, const char *devId) {
  /* Step 4: 执行指令 */
  if (strcmp(cmd, "reset") == 0) {
    printf("[DTU] boot\r\n");
    HAL_Delay(500);
    recoveryReboot(CENTEN_FAULT_CMD); /* 记录重启原因，重启后上报 RECBOOT|6 */
  } else if (strcmp(cmd, "cent") == 0) {
    /* 设置农场中心坐标：先验格式和地理范围，只有合法才写内??+ Flash??
     * ??double 解析，避??109.39087 这类 8 位有效数字被 float 截断??*/
    double la = 0.0, lo = 0.0;

    if (centen_center_parse(val, &la, &lo) && center_coord_valid(la, lo)) {
      /* 归一化成 5 位小数存储：帧长固定，且天然不含 " \ | 等会破坏
       * JSON 拼接的字??*/
      char previous[32];
      strcpy(previous, centerStr);
      char latText[16], lngText[16];
      coord1e5ToStr((int32_t)(la * 100000.0 + (la >= 0.0 ? 0.5 : -0.5)), latText);
      coord1e5ToStr((int32_t)(lo * 100000.0 + (lo >= 0.0 ? 0.5 : -0.5)), lngText);
      snprintf(centerStr, sizeof(centerStr), "%s,%s", latText, lngText);
      syncRelayCenter();          /* 同步数值缓存（相对偏移还原用） */
      if (!flash_save_all()) { strcpy(centerStr, previous); syncRelayCenter(); }
      printf("[DTU] center %s\r\n", centerStr);
    } else {
      /* 非法：不写内存、不??Flash，保持上一次的合法??*/
      printf("[DTU] center bad\r\n");
    }
    /* 无论本次是否合法，都上报当前内存中的坐标??
     * 合法  -> 回新坐标；非??-> 回上一个合法值（未设过则 "0,0"??
     * 格式: 1|deviceName|lat,lng| */
    sendCenterToDtu();
  } else if (strcmp(cmd, "dbg") == 0) {
    /* debug: value=2 时复??DTU 模块（远程手动触发异常恢复） */
    uint32_t debugVal;
    if (!centen_parse_uint(val, 0, 2, &debugVal)) return;
    if (debugVal == 2) {
      dtuHardwareReset();
    } else {
      printf("[DTU] dbg=%d\r\n", debugVal);
    }
  } else if (strcmp(cmd, "act") == 0) {
    /* action|restdtu: 远程手动重启 DTU（与 debug|2 同一硬件复位动作） */
    if (strcmp(val, "restdtu") == 0) {
      printf("[DTU] act restdtu\r\n");
      dtuHardwareReset();
    } else {
      printf("[DTU] act ? %s\r\n", val);
    }
  } else if (strcmp(cmd, "cfg") == 0) {
    if (!centen_config_valid(val)) {
      printf("[DTU] badval\r\n");
    } else if (!configWindowsValid(val)) {
      /* 格式合法但窗口关系不合规：DTU 窗<1h 或 LoRa 窗不在 DTU 窗内 → 跳过 */
      printf("[DTU] badwin %s\r\n", val);
    } else {
      char previous[32];
      strcpy(previous, configStr);
      strncpy(configStr, val, sizeof(configStr) - 1);
      configStr[sizeof(configStr) - 1] = '\0';
      if (!flash_save_all()) strcpy(configStr, previous);
      printf("[DTU] cfg %s\r\n", configStr);
      printConfigWindows();
      sendConfigToDtu();
    }
  } else if (strcmp(cmd, "batch") == 0) {
    if (batch_set(&gBatch, val, timeMin, HAL_GetTick()))
      printf("[BATCH] %s %lu min\r\n", val, (unsigned long)timeMin);
    else {
      dtuParseRejected++;
      printf("[BATCH] rejected\r\n");
    }
  } else if (strcmp(cmd, "rfsw") == 0) {
    /* lorasw 中继 LoRa 射频开??
     *   value=1 ??开启射频，恢复收发
     *   value=0 ??关闭射频，进入深度休眠（MCU ??4G/DTU 仍工作）
     * 状态只存在??RAM，不??Flash：默认就是可收发??
     * 重启后同样回到可收发（掉??复位相当于自动恢复）
     * 云端可经 4G 下发 lorasw|1 远程唤醒 */
    if (strcmp(devId, (char *)deviceName) != 0) {
      printf("[DTU] lskip\r\n");
      return;
    }

    uint32_t enabled;
    if (!centen_parse_uint(val, 0, 1, &enabled)) return;
    if (enabled) {
      /* 1 ??唤醒
       * @warning 工作时间优先：不在工作区间内时一律拒绝开启，
       *          lorasw 只能在区间内生效，不能越权把区间外的射频打开 */
      if (!isInLoraWindow()) {
        printf("[DTU] rfsw no\r\n");
      } else if (loraSwOn) {
        printf("[DTU] rf on\r\n");
      } else {
        lora_rf_wake();
      }
    } else {
      /* 0 ??休眠（任何时候都允许关闭，不受工作区间限制） */
      radioRecoverPending = 0;
      centen_radio_spi_clear();
      if (!loraSwOn) {
        printf("[DTU] rf off\r\n");
      } else {
        lora_rf_sleep();
      }
    }
  } else if (strcmp(cmd, "pwr") == 0) {
    /* txpower: 走到这里必是本机（子设备目标已在 Step 3 缓存）—??
     * 只做一件事：改中继自己的发射功率。不缓存自己（避免死缓存占槽），
     * 不重??CSQ/nettime（旧逻辑遗留）；功率不落盘，重启恢复默认 */
    uint32_t p;
    if (!centen_parse_uint(val, 1, currentFreqHz < 565000000u ? 23u : 22u, &p)) return;
    localTxPower = (uint8_t)p;
    radioPowerDirty = 1;
    if (loraSwOn && !radioTxActive &&
        rf_set_tx_power((uint8_t)p) == RF_OK && !centen_radio_spi_failed())
      radioPowerDirty = 0; /* applied now; dirty retries on SPI hiccup */
    printf("[DTU] txp %d\r\n", p);
    if (!flash_save_all())
      printf("[DTU] save fail\r\n");
    return;
  } else if (strcmp(cmd, "freq") == 0) {
    /* value = frequency in MHz (405-960). Save first, then reboot so
     * lora_rf_wake() re-locks the PAN3029 PLL on the new channel.
     * Other devices are already relayed by the deviceId check above. */
    uint32_t mhz;
    if (!centen_parse_uint(val, 405, 960, &mhz)) {
      printf("[DTU] freq bad %s\r\n", val);
      return;
    }
    currentFreqHz = mhz * 1000000u;
    if (!flash_save_all()) printf("[DTU] save fail\r\n");
    printf("[DTU] freq %luMHz boot\r\n", (unsigned long)mhz);
    HAL_Delay(500);
    recoveryReboot(CENTEN_FAULT_CMD);
  } else if (strcmp(cmd, "cache") == 0) {
    uint32_t lim;
    if (!centen_parse_uint(val, 10u, 100u, &lim)) {
      printf("[DTU] cache bad %s (10-100)\r\n", val);
      return;
    }
    cacheLimit = (uint16_t)lim;
    centen_relay_set_limit(cacheLimit);
    if (!flash_save_all()) printf("[DTU] save fail\r\n");
    printf("[DTU] cache %u\r\n", (unsigned int)lim);
  } else if (strcmp(cmd, "filt") == 0) {
    /* value = device-name prefix (V3/V4/..., case-insensitive), "" = all.
     * Applies only to received LoRa uplinks; this relay's own reports pass. */
    char prefix[8];
    size_t n = val ? strlen(val) : 0;
    uint8_t ok = 1;
    size_t i;
    if (n >= sizeof(prefix)) ok = 0;
    else {
      for (i = 0; i < n; ++i) {
        unsigned char ch = (unsigned char)val[i];
        if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
              (ch >= '0' && ch <= '9') || ch == '-' || ch == '_')) { ok = 0; break; }
      }
    }
    if (!ok) {
      printf("[DTU] filt bad\r\n");
    } else {
      if (n) memcpy(prefix, val, n);
      prefix[n] = '\0';
      memcpy(loraFilter, prefix, n + 1u);
      if (!flash_save_all()) printf("[DTU] save fail\r\n");
      printf("[DTU] filt %s\r\n", loraFilter[0] ? loraFilter : "(all)");
      {
        char ack[64];
        snprintf(ack, sizeof(ack), "8|%s|filt|%s|", (char *)deviceName,
                 loraFilter[0] ? loraFilter : "");
        sendToDtu(ack, 0, 0);
      }
    }
  } else if (strcmp(cmd, "ren") == 0) {
    /* realyname 更换设备名字 */
    /* value 格式: "v3-10=v3-11"  ?? 目标设备=v3-10, 新名??v3-11 */
    char *eq = strchr(val, '=');
    if (eq != NULL && eq != val && eq[1] != 0) {
      *eq = '\0';
      char *targetDevId = val;
      char *newName = eq + 1;
      printf("[DTU] rn %s=%s\r\n", targetDevId, newName);
      cachePendingCommand(targetDevId, cmd, newName, timeMin);
    } else {
      printf("[DTU] ren bad\r\n");
    }


  } else if (strcmp(cmd, "info") == 0) {
    if (!relay_query_start(&relayInfo, val, HAL_GetTick())) {
      printf("[INFO] expected 0..12\r\n");
      return;
    }
    printf("[REC] boot=%u streak=%lu rf_fail=%u uart_rebuild=%u dtu_auto=%u\r\n",
      recoveryBootReason, (unsigned long)wdgStreak, rfRecovery.failures,
      uartRebuildCount, dtuAutoResets);
    printf("[H] uart=%lu parse=%lu tx=%lu qd=%lu rst=%lu rfto=%lu rfdr=%lu\r\n",
      (unsigned long)centenDtuRing.dropped, (unsigned long)(dtuParseRejected + dtuFrame.rejected),
      (unsigned long)dtuTxFailures, (unsigned long)dtuQueueDropped, (unsigned long)dtuResetCount,
      (unsigned long)radioTxTimeouts, (unsigned long)(radioRxRejected + radioJobsDropped));
    serviceRelayInfo();
  } else {
    printf("[DTU] ? %s\r\n", cmd);
  }
}

/* USART1 (USB-TTL from the Pi) command path.
 * The Pi sends the inner command JSON directly, e.g.
 *   {"cmd":"relayreboot","value":1,"time":0}
 * while DTU frames wrap it in a "cominfo" string. Normalise both forms here
 * and feed the existing DTU command executor, so behaviour stays identical. */
static void processDebugCommandFrame(char *pBuf) {
  static char inner[CENTEN_FRAME_SIZE];
  static char escaped[CENTEN_FRAME_SIZE * 2u];
  static char wrapped[CENTEN_FRAME_SIZE * 2u + 32u];
  const char *src = pBuf;
  int n;

  printf("[DBG CMD] %s\r\n", pBuf);
  if (src[0] != '{') return;

  /* Already a platform-wrapped frame: execute as-is. */
  if (strstr(src, "\"cominfo\"")) {
    parseDtuCommand(pBuf);
    return;
  }

  /* Direct inner JSON: inject this relay's name as deviceId when omitted,
   * then wrap into the DTU outer frame expected by parseDtuCommand(). */
  if (strstr(src, "\"deviceId\""))
    n = snprintf(inner, sizeof(inner), "%s", src);
  else
    n = snprintf(inner, sizeof(inner), "{\"deviceId\":\"%s\",%s", deviceName, src + 1);
  if (n < 0 || (size_t)n >= sizeof(inner)) {
    printf("[DBG CMD] long\r\n");
    return;
  }
  if (centen_json_escape(inner, escaped, sizeof(escaped)) < 0) {
    printf("[DBG CMD] esc fail\r\n");
    return;
  }
  n = snprintf(wrapped, sizeof(wrapped), "{\"cominfo\":\"%s\"}", escaped);
  if (n < 0 || (size_t)n >= sizeof(wrapped)) {
    printf("[DBG CMD] wrap fail\r\n");
    return;
  }
  parseDtuCommand(wrapped);
}

/* USER CODE END 0 */

/**
 * @brief  应用程序主入口函??
 * @retval int (实际不会返回)
 * @note   主函数执行流程：
 *         1. HAL 库初始化（复位所有外设、初始化 Flash ??SysTick??
 *         2. 系统时钟配置??2MHz??
 *         3. 外设初始化（GPIO、USART1、USART2、NVIC??
 *         4. LoRa 模块初始化和参数配置
 *         5. 默认进入接收模式
 *         5. 主循环：LED 心跳、模式处??
 */
static void processDtuFrame(char *pBuf) {
  printf("[DTU RX] %s\r\n", pBuf);
  /* JSON and module replies are separate frames; a JSON payload containing
   * words such as PING or config,csq must never suppress command execution. */
  if (pBuf[0] == '{') { parseDtuCommand(pBuf); return; }
      /* platform PING heartbeat: "PING1200" -> window=1200s.
       * presence of this frame proves the full server->4G->DTU link is up.
       * 裸 "PING"（不带数字/数字非法）也算心跳：窗口保持当前值
       * （默认 DTU_PING_WIN_DEFAULT_MS），不丢弃整帧 */
      {
        char *pPing = strncmp(pBuf, "PING", 4) == 0 ? pBuf : NULL;

        if (pPing) {
          uint32_t pingSec;
          if (centen_parse_uint(pPing + 4, 60, 86400, &pingSec) &&
              pingSec >= 60 && pingSec <= 86400)
            dtuPingWinMs = (uint32_t)pingSec * 1000u;
          noteDtuReply();
          dtuPingGot = 1;
          dtuLastPingTick = HAL_GetTick();
          printf("[DTU PING] ok w=%lus%s\r\n",
                 (unsigned long)(dtuPingWinMs / 1000u),
                 centen_parse_uint(pPing + 4, 60, 86400, &pingSec) ? "" : " (def)");
        }
      }

      /* 解析 CSQ 信号质量: config,csq,ok,<value> */
      char *pCsq = strstr(pBuf, "config,csq,ok,");
      if (pCsq) {
        int csqVal = 0;
        if (sscanf(pCsq, "config,csq,ok,%d", &csqVal) == 1 && ((csqVal >= 0 && csqVal <= 31) || csqVal == 99)) {
          noteDtuReply();
          relayStats.csqKnown = 1u;
          dtuCsqRssi = csqVal; // 保存 CSQ 值供对时上报使用
          dtuCsqAnswerTick = HAL_GetTick(); // CSQ 有应??= DTU 活着
        }
      }

      /* 解析网络时间: config,nettime,ok,????????????毫秒 */
      char *pNet = strstr(pBuf, "config,nettime,ok,");
      if (pNet) {
        int y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0, ms = 0;
        if (sscanf(pNet, "config,nettime,ok,%d,%d,%d,%d,%d,%d,%d", &y, &mo, &d,
                   &h, &mi, &s, &ms) >= 6 &&
            dateTimeToTimestamp(y, mo, d, h, mi, s) != 0) {
          /* 保存时间戳供 LoRa 上报使用 */
          noteDtuReply();
          dtuTimestamp = dateTimeToTimestamp(y, mo, d, h, mi, s);
          dtuSyncTick = HAL_GetTick(); // 记录对时时刻
          dtuTimeValid = 1;
          centen_relay_time_sync(dtuTimestamp, dtuSyncTick / 1000u); /* 回填缓存接收时间 */
          rtc_sync_from_unix(dtuTimestamp); /* RTC 校准（备份域走时，休眠调度用） */
          dtuQueryAnswered = 1;
          dtuQueryPending = 0;
          if (pulseActive) {
            pulseTimeSyncDone = 1u;
            pulseNeedTimeSync = 0u;
          } // 标记网络时间已获??
          dtuNetTimeFailCount = 0;
          printf("[DTU TIME] ts=%lu\r\n", (unsigned long)dtuTimestamp);  /* 重置连续失败计数??*/

          /* 对时上报事件驱动：拿到 nettime 后，首条 PING 到达（平台→4G→
           * DTU→串口端到端证据，DTU 已连上服务器）立即上报；
           * 10 秒兜底（实测 DTU 注网稳定期，与旧固定延时一致）：
           * PING 久等不到也照发，避免永不上报 */
          syncReportDue = HAL_GetTick() + 10000u;
          syncReportPending = 1;
        }
      }

      /* 解析 SIM ??ICCID: config,iccid,ok,<20位号?? —??开机查询一次即??*/
      char *pIccid = strstr(pBuf, "config,iccid,ok,");
      if (pIccid) {
        char iccid[24] = {0};
        if (sscanf(pIccid, "config,iccid,ok,%22s", iccid) == 1 && iccid[0]) {
          strncpy(dtuIccidStr, iccid, sizeof(dtuIccidStr) - 1);
          dtuIccidStr[sizeof(dtuIccidStr) - 1] = '\0';
          noteDtuReply();
          dtuIccidGot = 1;
        }
      }

      /* 解析 SIM ??IMSI: config,imsi,ok,<15?? —??开机查询一次即??*/
      char *pImsi = strstr(pBuf, "config,imsi,ok,");
      if (pImsi) {
        char imsi[24] = {0};
        if (sscanf(pImsi, "config,imsi,ok,%22s", imsi) == 1 && imsi[0]) {
          strncpy(dtuImsiStr, imsi, sizeof(dtuImsiStr) - 1);
          dtuImsiStr[sizeof(dtuImsiStr) - 1] = '\0';
          noteDtuReply();
          dtuImsiGot = 1;
        }
      }

      /* 都没匹配到，原样打印明文??
       * config,get, 开头的??DTU 对配置命令的回显（如 config,get,iccid），
       * 不是云端 JSON 指令，不能进 parseDtuCommand —??iccid/imsi 的真??
       * 应答在后续帧里由上面??pIccid/pImsi 分支处理 */
      if (!pCsq && !pNet && !pIccid && !pImsi && !strstr(pBuf, "config,get,") &&
          !strstr(pBuf, "PING")) {
        /* 收到 DTU 下发数据：先把当前生效的工作时间打出来，
         * 放在 parseDtuCommand() 之前，方便对??指令执行??/ 执行?? */

        /* JSON 解析 DTU 下发的指??*/
        parseDtuCommand(pBuf);
      }


}

static void processDtuInput(void) {
  uint8_t byte;
  uint32_t count = 0, primask;
  if (uartRecoveryPending) return;
  if (uartErrorSeen != centenDtuErrorEvents) {
    uartErrorSeen = centenDtuErrorEvents;
    noteUartFailure();
  }
  if (centenDtuRxRecover) {
    primask = __get_PRIMASK(); __disable_irq();
    HAL_UART_AbortReceive(&huart3);
    __HAL_UART_CLEAR_OREFLAG(&huart3);
    centenDtuRing.tail = centenDtuRing.head;
    memset(&dtuFrame, 0, sizeof(dtuFrame));
    centenDtuRxRecover = 0;
    centen_dtu_receive_start(&huart3);
    __set_PRIMASK(primask);
    if (centenDtuRxRecover) noteUartFailure();
  }
  if (dtuOverflowSeen != centenDtuRing.dropped) {
    primask = __get_PRIMASK(); __disable_irq();
    dtuOverflowSeen = centenDtuRing.dropped;
    centenDtuRing.tail = centenDtuRing.head;
    memset(&dtuFrame, 0, sizeof(dtuFrame));
    dtuFrame.dropping = 1;
    __set_PRIMASK(primask);
  }
  while (count++ < CENTEN_RX_RING_SIZE && centen_ring_pop(&centenDtuRing, &byte)) {
    if (centen_frame_feed(&dtuFrame, byte)) processDtuFrame(dtuFrame.data);
    if (centenDtuRxRecover) break;
  }
  if (centenDtuRing.head == centenDtuRing.tail && HAL_GetTick() - centenDtuLastRxTick > 500u &&
      centen_frame_idle(&dtuFrame)) processDtuFrame(dtuFrame.data);
}

static uint32_t dtuTimeRetryPeriodMs(void) {
  static const uint16_t retrySec[] = {3u, 10u, 30u, 60u, 120u, 300u, 600u, 1800u};
  uint8_t idx = dtuNetTimeFailCount;
  if (idx >= (uint8_t)(sizeof(retrySec) / sizeof(retrySec[0])))
    idx = (uint8_t)(sizeof(retrySec) / sizeof(retrySec[0]) - 1u);
  return (uint32_t)retrySec[idx] * 1000u;
}

static void processDtuQueries(void) {
  uint32_t now = HAL_GetTick();
  const char *cmd = NULL;
  if (radioTxActive || uartRecoveryPending) return;
#if DTU_WIN_GATE
  if (!DTU_LINK_ON()) {                       /* 工作区间外 DTU 断电：停止一切查询 */
    dtuQueryStage = 0; dtuQueryPending = 0;
    return;
  }
#endif
  if (pulseActive && pulseNeedTimeSync && !dtuQueryStage && !dtuQueryPending &&
      now - dtuQueryTick >= 1000u) {
    dtuQueryTick = now;
    dtuTimeQueryTick = now;
    dtuQueryPending = 1;
    dtuQueryAnswered = 0;
    pulseNeedTimeSync = 0;
    cmd = "config,get,nettime\r\n";
  } else if (dtuQueryStage && now - dtuQueryTick >= 300u) {
    if (dtuQueryStage == 1) {
      if (dtuTimeValid) {
        cmd = "config,get,nettime\r\n";
        dtuQueryPending = 1; dtuQueryAnswered = 0;
        dtuTimeQueryTick = now;
      }
    } else if (dtuQueryStage == 2 && !dtuImsiGot) cmd = "config,get,imsi\r\n";
    dtuQueryStage = 0;
    dtuQueryTick = now;
  } else if (dtuQueryPending && now - dtuQueryTick >= DTU_QUERY_WAIT_MS) {
    dtuQueryPending = 0;
    if (!dtuQueryAnswered && pulseActive && !pulseTimeSyncDone)
      pulseNeedTimeSync = 1u;
    if (!dtuQueryAnswered && !dtuTimeValid) {
      if (dtuNetTimeFailCount < 7u) ++dtuNetTimeFailCount;
      printf("[DTU TIME] fail=%u retry=%lus (no reset)\r\n",
             (unsigned int)dtuNetTimeFailCount,
             (unsigned long)(dtuTimeRetryPeriodMs() / 1000u));
    }
  } else if (!dtuQueryStage && !dtuQueryPending &&
      now - dtuCsqTick >= ((dtuTimeValid && dtuLocalReplySeen) ? getConfigIntervalMs() : DTU_CSQ_PROBE_MS)) {
    dtuCsqTick = now; dtuQueryTick = now; dtuQueryStage = 1;
    cmd = "config,get,csq\r\n";
  } else if (!dtuQueryStage && !dtuQueryPending && !dtuTimeValid &&
      now - dtuTimeQueryTick >= dtuTimeRetryPeriodMs()) {
    dtuQueryTick = now;
    dtuTimeQueryTick = now;
    dtuQueryPending = 1; dtuQueryAnswered = 0;
    cmd = "config,get,nettime\r\n";
  } else if (!dtuQueryStage && !dtuQueryPending && dtuTimeValid &&
      (!dtuIccidGot || !dtuImsiGot) && now - dtuIccidTick >= 5000u) {
    dtuIccidTick = now; dtuQueryTick = now;
    if (!dtuIccidGot) { cmd = "config,get,iccid\r\n"; dtuQueryStage = 2; }
    else cmd = "config,get,imsi\r\n";
  }
  if (cmd) {
    HAL_StatusTypeDef status = HAL_UART_Transmit(&huart3, (uint8_t *)cmd, (uint16_t)strlen(cmd), 100);
    printf("[DTU QUERY] %s", cmd);
    if (status != HAL_OK) {
      dtuTxFailures++;
      noteUartFailure();
      dtuQueryStage = dtuQueryPending = 0;
      printf("[DTU QUERY FAIL] status=%u\r\n", (unsigned int)status);
    }
  }

}

static void noteDtuReply(void) {
  dtuLocalReplySeen = 1;
  dtuLastLocalReplyTick = HAL_GetTick();
  dtuNoReplyResets = 0;
}

static uint8_t dtuAutomaticReset(void) {
  uint32_t now = HAL_GetTick();
  uint32_t delay = DTU_RECOVERY_GRACE_MS;
  uint8_t i;
  /* Only a locally unresponsive DTU reaches this path; network/time faults
   * never reset the module or reboot the MCU. */
  if (dtuAutoResets && !centen_due(now, dtuNextAutoReset)) return 0;
  if (dtuAutoResets < 10u) ++dtuAutoResets;
  for (i = 1; i < dtuAutoResets && delay < DTU_RESET_BACKOFF_MAX_MS; ++i) delay *= 2u;
  if (delay > DTU_RESET_BACKOFF_MAX_MS) delay = DTU_RESET_BACKOFF_MAX_MS;
  ++dtuNoReplyResets;
  dtuHardwareReset();
  now = HAL_GetTick();
  dtuLastAutoResetTick = now;
  dtuNextAutoReset = now + delay;
  printf("[DTU] automatic reset=%u no_reply=%u next=%lus\r\n",
         dtuAutoResets, dtuNoReplyResets, (unsigned long)(delay / 1000u));
  return 1;
}

static void noteUartFailure(void) {
  centen_recovery_failed(&uartRecovery, HAL_GetTick());
  bootHealth.stable = 0;
  if (!pulseActive && uartRecovery.failures >= 3u) uartRecoveryPending = 1;
}

static void serviceUartRecovery(void) {
  HAL_StatusTypeDef status;
  uint32_t now = HAL_GetTick();
#if DTU_WIN_GATE
  if (!DTU_LINK_ON()) return;                 /* 区间外暂停重建与升级软复位 */
#endif
  if (pulseActive || !uartRecoveryPending || now - uartRebuildTick < 1000u) return;
  uartRebuildTick = now;
  if (uartRebuildCount >= 3u) recoveryReboot(CENTEN_FAULT_UART);
  ++uartRebuildCount;
  HAL_NVIC_DisableIRQ(USART3_IRQn);
  HAL_UART_Abort(&huart3);
  HAL_UART_DeInit(&huart3);
  __HAL_RCC_USART3_FORCE_RESET();
  __HAL_RCC_USART3_RELEASE_RESET();
  status = HAL_UART_Init(&huart3);
  centenDtuRing.tail = centenDtuRing.head;
  memset(&dtuFrame, 0, sizeof(dtuFrame));
  dtuQueryStage = dtuQueryPending = 0;
  if (status == HAL_OK) centen_dtu_receive_start(&huart3);
  HAL_NVIC_ClearPendingIRQ(USART3_IRQn);
  HAL_NVIC_EnableIRQ(USART3_IRQn);
  uartRecoveryPending = status != HAL_OK || centenDtuRxRecover;
  uartRecovery.stable = 0;
  printf("[UART] rebuild=%u result=%u\r\n", uartRebuildCount, uartRecoveryPending);
}

static void serviceRecovery(void) {
  uint32_t now = HAL_GetTick();
  uint32_t replyWindow = dtuTimeValid ? getConfigIntervalMs() + 60000u : DTU_RECOVERY_GRACE_MS;
  int radioExpected = isInLoraWindow() && (loraSwOn || radioRecoverPending);
  int radioHealthy = !radioExpected || (loraSwOn && !radioRecoverPending &&
      radioProbeGood && now - radioProbeTick < 90000u && !centen_radio_spi_failed());
  int uartHealthy = !uartRecoveryPending && !centenDtuRxRecover &&
      huart3.gState == HAL_UART_STATE_READY && huart3.RxState == HAL_UART_STATE_BUSY_RX &&
      dtuLocalReplySeen && now - dtuLastLocalReplyTick < replyWindow;
  centen_recovery_stable(&rfRecovery, now, radioHealthy);
  if (centen_recovery_stable(&uartRecovery, now, uartHealthy)) uartRebuildCount = 0;
  if (dtuAutoResets && uartHealthy && now - dtuLastAutoResetTick >= DTU_RESET_HEALTHY_MS) {
    dtuAutoResets = 0;
    dtuNextAutoReset = 0;
    printf("[DTU] local link healthy; reset backoff cleared\r\n");
  }
  if (wdgStreak && centen_recovery_stable(&bootHealth, now, radioHealthy && uartHealthy)) {
    wdgStreak = 0;
    BKP->DR2 = 0;
    BKP->DR3 = 0xffffu;
    printf("[WDG] local services stable; streak cleared\r\n");
  }
  if (DTU_LINK_ON() && !pulseActive && !uartRecoveryPending && now - dtuRecoveryStart >= DTU_RECOVERY_GRACE_MS &&
      (!dtuLocalReplySeen || now - dtuLastLocalReplyTick >= replyWindow)) {
    if (dtuAutomaticReset()) dtuRstByCsq = 1;
  }
}

static void wdg_feed(void) { IWDG->KR = 0xAAAAu; }

/* Called by SystemInit BEFORE .data/.bss initialization. No globals, HAL,
 * printf or tick dependency is permitted in this function. */
void centen_watchdog_start_early(void) {
  uint32_t guard = 100000u;
  IWDG->KR = 0xAAAAu;
  IWDG->KR = 0xCCCCu;
  IWDG->KR = 0x5555u;
  IWDG->PR = 6u;
  IWDG->RLR = WDG_IWDG_RELOAD;
  while (IWDG->SR && --guard) { }
  if (!guard) { while (1) { } } /* IWDG resets a failed configuration. */
  IWDG->KR = 0xAAAAu;
}

static void wdg_capture_boot(void) {
  uint16_t previous, reason = CENTEN_FAULT_NONE;
  int valid, powerOn;
  bootResetFlags = RCC->CSR;
  __HAL_RCC_PWR_CLK_ENABLE();
  __HAL_RCC_BKP_CLK_ENABLE();
  SET_BIT(PWR->CR, PWR_CR_DBP);
  previous = (uint16_t)BKP->DR2;
  valid = BKP->DR1 == WDG_STREAK_MAGIC &&
          (uint16_t)BKP->DR3 == (uint16_t)~previous;
  powerOn = (bootResetFlags & RCC_CSR_PORRSTF) != 0;
  if (!powerOn && valid &&
      (uint16_t)BKP->DR5 == (uint16_t)~(uint16_t)BKP->DR4 &&
      (bootResetFlags & (RCC_CSR_SFTRSTF | RCC_CSR_IWDGRSTF)))
    reason = (uint16_t)BKP->DR4;
  wdgIwdgBoot = !powerOn && (bootResetFlags & RCC_CSR_IWDGRSTF) != 0;
  wdgPorBoot = powerOn;                /* 断电重启：联网后上报 rst_por（参考 SEND） */
  wdgStreak = centen_boot_streak(previous, valid, powerOn, wdgIwdgBoot, reason);
  recoveryBootReason = reason >= CENTEN_FAULT_RF && reason <= CENTEN_FAULT_CMD ?
      reason : (wdgIwdgBoot ? CENTEN_FAULT_IWDG : CENTEN_FAULT_NONE);
  recoveryBootReportPending = recoveryBootReason != CENTEN_FAULT_NONE;
  BKP->DR1 = WDG_STREAK_MAGIC;
  BKP->DR2 = wdgStreak;
  BKP->DR3 = (uint16_t)~(uint16_t)wdgStreak;
  BKP->DR4 = CENTEN_FAULT_NONE;
  BKP->DR5 = 0xffffu;
  RCC->CSR |= RCC_CSR_RMVF;
  bootBackoffMs = centen_boot_backoff_ms((uint16_t)wdgStreak);
}

static void wdg_boot_backoff(void) {
  /* Run on HSI after HAL_Init, BEFORE HSE/PLL or external peripherals. */
  uint32_t start = HAL_GetTick();
  while (HAL_GetTick() - start < bootBackoffMs) {
    wdg_feed();
    HAL_Delay(100);
  }
}

static void recoveryReboot(uint16_t reason) {
  /* Unlike a user reboot, this software reset must increment the streak. */
  BKP->DR4 = reason;
  BKP->DR5 = (uint16_t)~reason;
  __DSB();
  NVIC_SystemReset();
}

int main(void) {
  /* USER CODE BEGIN 1 */

  /* USER CODE END 1 */

  /* MCU 配置 --------------------------------------------------------*/

  /* 复位所有外设，初始??Flash 接口??SysTick 定时??*/
  wdg_capture_boot();
  HAL_Init();
  wdg_boot_backoff();

  /* USER CODE BEGIN Init */

  /* USER CODE END Init */

  /* 配置系统时钟 */
  SystemClock_Config();

  /* USER CODE BEGIN SysInit */

  /* USER CODE END SysInit */

  /* 初始化所有配置的外设 */
  MX_GPIO_Init();        // GPIO 初始化（LED、按键、LoRa CSN/RST/IRQ??
  MX_SPI1_Init();        // SPI1 初始化（LoRa 硬件 SPI??
  MX_USART1_UART_Init(); // USART1 初始化（调试串口??15200 波特率）
  MX_USART3_UART_Init(); // USART3 初始化（DTU 通信??15200 波特率）
  MX_ADC1_Init();      /* ADC1 初始化（PA0 电池分压采样，与 SEND 项目同方案：100K+100K 1:1） */

  /* 未用引脚置模拟输入省电（PA4/8/11/12/15、PB3-9、PB12-14、PC13，
   * 方案与 ONLY_SEND low_power.c 一致） */
  parkUnusedPins();

  /* 初始??NVIC 中断控制器（LoRa IRQ 使用 PA2 EXTI??*/
  MX_NVIC_Init();
  /* USER CODE BEGIN 2 */

  // 打印启动信息
  printf("[BOOT] flags=%08lX reason=%u streak=%lu backoff=%lums\r\n",
         (unsigned long)bootResetFlags, recoveryBootReason,
         (unsigned long)wdgStreak, (unsigned long)bootBackoffMs);

  /* Device name: default v0-100. A bound name (bindDeviceId command) is
   * loaded from Flash right after the config (printed there). */

  /* ??Flash 加载配置 */
  loadConfigFromFlash();
  loadNameFromFlash();   /* override default if a bindDeviceId was saved */
  centen_relay_set_limit(cacheLimit);
  printf_logo();         /* now prints the persisted frequency */
  centen_debug_set_cmd_handler(processDebugCommandFrame); /* Pi USB-TTL commands */

  /* RTC 备份域启动（休眠调度 + 跨复位时间恢复）；曾同步过则软件时钟立即
   * 从 RTC 恢复，避免复位后按 1970 基准误判工作窗 */
  rtc_hw_start();
  printf("[RTC] %s ts=%lu\r\n",
         rtcTimeValid ? "restored" : "not set",
         (unsigned long)rtc_read_counter());

  /* 开机打印一次工作时间解码结果，供核对字典顺序是否正??*/

  /* 测试公共模块 */


  HAL_Delay(1); // 短暂延时，等待串口输出完??

  /* LoRa PAN3029 模块初始??*/

  /* 确保 CSN ??RST 引脚为高电平（LoRa 模块空闲状态） */
  HAL_GPIO_WritePin(LORA_CSN_GPIO_Port, LORA_CSN_Pin, GPIO_PIN_SET); // CSN 拉高
  HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_SET); // RST 拉高
  HAL_Delay(100); // 等待模块电源稳定

  // 初始??LoRa 射频模块
  if (!lora_rf_wake()) {
    loraSwOn = 0;
    radioRecoverPending = 1;
    radioRecoverTick = HAL_GetTick();
    printf("[LoRa] n/a\r\n");
  }
  dtuCsqTick = HAL_GetTick();
  dtuTimeQueryTick = dtuCsqTick;
  dtuRecoveryStart = dtuPingGraceStart = dtuCsqTick;

  /* USER CODE END 2 */

  /* 无限循环 */
  /* USER CODE BEGIN WHILE */
  while (1) {
    wdg_feed();   /* 主循环喂狗：任意单圈卡死超 10s 即咬狗复位 */
    serviceUartRecovery();
    service_debug_uart_input();  /* 打印 USB 串口(USART1)收到的数据 */
    processDtuInput();
    serviceRadio();
    getCurrentTimestamp();
    /* USER CODE END WHILE */

    /* USER CODE BEGIN 3 */



    /* 对时上报触发（事件驱动）：拿到 nettime 后，首条 PING 到达（DTU 已
     * 连上服务器的端到端证据）立即上报；10 秒兜底到期也照发。
     * 统一入队 对时帧 + rst_dtu 告知（如有）+ 开机配置帧（如有） */
    if (syncReportPending && dtuTimeValid && DTU_LINK_ON() && dtuQueueCount == 0 &&
        (dtuPingGot || centen_due(HAL_GetTick(), syncReportDue))) {
      syncReportPending = 0;
      batteryValue = GetBatteryPercent();  /* 上报对时前实测一次电量（PA0 分压 ADC） */
      sendTimeSyncToDtu();
      /* CSQ 死机复位??DTU：补发一条告知帧（只发一次）
       * 格式: 8|deviceName|rst_dtu —??服务器据此知道中继曾自动恢复??*/
      /* IWDG 咬狗重启：链接恢复后上报一次告知服务器 */
      if (recoveryBootReportPending && !wdgIwdgBoot) {
        char report[48];
        snprintf(report, sizeof(report), "8|%s|RECBOOT|%u|", deviceName, recoveryBootReason);
        sendToDtu(report, dtuCsqRssi, 0);
        recoveryBootReportPending = 0;
      }
      if (wdgIwdgBoot) {
        char iwdgStr[48];
        snprintf(iwdgStr, sizeof(iwdgStr), "8|%s|rst_iwdg", (char *)deviceName);
        sendToDtu(iwdgStr, dtuCsqRssi, 0);
        wdgIwdgBoot = 0;
        recoveryBootReportPending = 0;
      }
      /* 断电重启（POR）：参考 SEND，联网后上报一次告知服务器 */
      if (wdgPorBoot) {
        char porStr[48];
        snprintf(porStr, sizeof(porStr), "8|%s|rst_por", (char *)deviceName);
        sendToDtu(porStr, dtuCsqRssi, 0);
        wdgPorBoot = 0;
      }
      if (dtuRstByCsq && dtuQueueCount + (configBootSent ? 1u : 0u) < DTU_QUEUE_SIZE) {
        char rstStr[48];
        snprintf(rstStr, sizeof(rstStr), "8|%s|rst_dtu", (char *)deviceName);
        sendToDtu(rstStr, dtuCsqRssi, 0);
        dtuRstByCsq = 0;
      }
      /* 每次重启 / 每次休眠唤醒后的首次对时：上报一次配置信息
       * （configBootSent 开机初始化为 1，休眠唤醒路径重新置 1） */
      if (configBootSent) {
        configBootSent = 0;
        sendConfigToDtu();
      }
    }

    if (!syncReportPending && dtuRstByCsq && dtuTimeValid && DTU_LINK_ON() && dtuQueueCount < DTU_QUEUE_SIZE) {
      char line[48];
      snprintf(line,sizeof(line),"8|%s|rst_dtu",(char *)deviceName);
      sendToDtu(line,dtuCsqRssi,0);
      dtuRstByCsq = 0;
    }
    /* 过期缓存指令清理（每 30 秒扫一遍，time 时效到期不再下发??*/
    /* PING heartbeat is a platform end-to-end indicator only: losing PING
     * does not prove the local DTU is dead, so it never resets the module.
     * Log it throttled; DTU resets stay tied to local UART silence. */
    {
      static uint32_t pingWarnTick = 0;
      uint32_t nowT = HAL_GetTick();
      uint8_t  pingLost = 0;

      if (DTU_LINK_ON() && nowT - dtuPingGraceStart >= 180000u) {
        if (!dtuPingGot && nowT - dtuPingGraceStart > dtuPingWinMs)
          pingLost = 1;
        else if (dtuPingGot && nowT - dtuLastPingTick > dtuPingWinMs)
          pingLost = 1;
      }
      if (pingLost && (pingWarnTick == 0u || nowT - pingWarnTick >= dtuPingWinMs)) {
        pingWarnTick = nowT;
        printf("[DTU PING] silent %lus (report only, no reset)\r\n",
               (unsigned long)(dtuPingWinMs / 1000u));
      }
    }

    cleanupExpiredPendingCmds();

    /* DTU 发送队列处理：??2 秒从队列取出一条消息发??*/
    processDtuQueue();
    serviceRelayInfo();

    /* 工作区间自动开关射频（每秒检测一次，只在进出区间的那一刻动作）
     * 边沿触发而非全程强制：区间内手动 lorasw|0 关掉后会一直保持关闭，
     * 直到区间结束再进入才自动重开，手动关在区间内因此仍然有效
     * 工作区间优先级高??lorasw 指令：区间外一律休??*/
    if (HAL_GetTick() - workWinCheckTick >= 1000) {
      uint8_t inDtuWin = isInDtuWindow();   /* 第 2 段开机时间 → DTU 开关窗 */
      uint8_t inLoraWin = isInLoraWindow(); /* 第 3 段 LoRa 开启时间 → LoRa 开关窗 */

      workWinCheckTick = HAL_GetTick();

      /* 链路静默看门狗：LoRa 窗内且接收开启时，连续 10 分钟未收到
       * 任何有效 LoRa 帧 → 经 DTU 上报识别帧 8|dev|DTUSILENT|静默秒数|，
       * 然后重新计时；再静默 10 分钟则再次上报。
       * 窗外或手动 lorasw|0 关射频期间不计时，恢复后从零重算 */
      if (inLoraWin && loraSwOn && !radioTxActive && !centen_relay_active()) {
        if (loraLastRxTick == 0u) {
          loraLastRxTick = HAL_GetTick();          /* 开机首次检查先建立基准 */
        } else {
          uint32_t silentMs = HAL_GetTick() - loraLastRxTick;
          if (silentMs >= LORA_SILENT_REPORT_MS) {
            char silentStr[48];
            snprintf(silentStr, sizeof(silentStr), "8|%s|DTUSILENT|%lus|",
                     (char *)deviceName, (unsigned long)(silentMs / 1000u));
            sendToDtu(silentStr, dtuCsqRssi, 0);
            printf("[DTU SILENT] %lus no lora frame, RST lora\r\n",
                   (unsigned long)(silentMs / 1000u));
            /* 10 分钟收不到任何 LoRa 帧：PAN3029 射频很可能挂死，
             * 硬复位重初始化并恢复连续接收（中继常开接收场景） */
            if (!lora_rf_wake()) {
              radioRecoverPending = 1;  /* 立即失败 → 5s 周期恢复机制继续重试 */
              radioRecoverTick = HAL_GetTick();
            }
            loraLastRxTick = HAL_GetTick();        /* 重新计算，再静默 10 分钟再触发 */
          }
        }
      } else {
        loraLastRxTick = HAL_GetTick();            /* 窗口外不累计，进入窗口重新计时 */
      }

      /* Check the stored frequency AND RX mode every 30s. These are local
       * register probes, not proof that an over-the-air packet can arrive. */
      if (inLoraWin && loraSwOn && !radioTxActive && !radioRecoverPending &&
          !centen_relay_active() &&
          HAL_GetTick() - rfChkTick >= RF_CHK_INTERVAL_MS) {
        uint32_t freq = rf_read_freq();
        uint8_t mode = rf_get_mode();
        rfChkTick = HAL_GetTick();
        if (freq == currentFreqHz && mode == RF_MODE_RX && !centen_radio_spi_failed()) {
          rfChkFails = 0;
          radioProbeGood = 1;
          radioProbeTick = HAL_GetTick();
        } else {
          radioProbeGood = 0;
          rfChkFails++;
          printf("[RFCHK] fail %u: read=%lu expect=%lu\r\n",
                 (unsigned)rfChkFails, (unsigned long)freq, (unsigned long)currentFreqHz);
          if (rfChkFails >= RF_CHK_FAIL_LIMIT) {
            char chkStr[56];
            /* 射频芯片异常：上报 8 类型数据给 DTU，携带回读频率值供服务器分析 */
            snprintf(chkStr, sizeof(chkStr), "8|%s|RFCHK|%lu|",
                     (char *)deviceName, (unsigned long)freq);
            sendToDtu(chkStr, dtuCsqRssi, 0);
            rfChkFails = 0;
            scheduleRadioRecovery();
          }
        }
      }

      /* LoRa 开关窗（第 3 段）：进出窗边沿自动开/关射频 */
      if (inLoraWin != prevLoraWin && !radioTxActive) {
        if (inLoraWin) {
          printf("[LORA窗] on\r\n");
          if (!loraSwOn)
            lora_rf_wake();
        } else {
          printf("[LORA窗] off\r\n");
          if (loraSwOn)
            lora_rf_sleep();
        }
        prevLoraWin = inLoraWin;
      }

#if DTU_WIN_GATE
      uint8_t dtuOn;
      uint8_t pulseEnded = 0u;
      if (pulseActive) {
        if (inDtuWin) {
          pulseActive = 0u;
          printf("[PULSE] to window\r\n");
        } else if ((int32_t)(HAL_GetTick() - pulseEndTick) >= 0) {
          pulseActive = 0u;
          pulseEnded = 1u;
          printf("[PULSE] end\r\n");
        }
      }
      dtuOn = (inDtuWin || pulseActive) ? 1u : 0u;
      /* DTU 开关窗（第 2 段开机时间）：进窗上电并重置链路状态重新握手/对时；
       * 出窗清队列后断电（RTC 时间保持；不上报、不跑 DTU 看门狗/复位链，
       * 下次进窗重新握手对时） */
      if (dtuOn != prevInWorkWindow) {
        if (dtuOn) {
          printf("[DTU窗] on\r\n");
          dtuUartPinsOn(); /* 先恢复 PB10 复用推挽，再给 DTU 上电 */
          HAL_GPIO_WritePin(DTU_PWR_GPIO_Port, DTU_PWR_Pin, DTU_PWR_ON_LEVEL);
          if (pulseActive) {
            pulseNeedTimeSync = 1u;
            pulseTimeSyncDone = 0u;
          }
          dtuCsqTick = dtuQueryTick = dtuTimeQueryTick = dtuRecoveryStart = dtuPingGraceStart =
            dtuLastPingTick = dtuCsqAnswerTick = HAL_GetTick();
          dtuQueryStage = dtuQueryPending = 0;
          dtuNetTimeFailCount = 0;
          dtuPingGot = 0;
        } else {
          printf("[DTU窗] off：清队列 %u 条，DTU 断电\r\n",
                 (unsigned)dtuQueueCount);
          syncReportPending = 0; /* next nettime will schedule a fresh report */
          dtuQueueCount = 0; dtuQueueHead = dtuQueueTail = 0;
          dtuQueryStage = dtuQueryPending = 0;
          dtuNetTimeFailCount = 0;
          if (pulseEnded) {
            uartRecoveryPending = 0;
            pulseNeedTimeSync = 0u;
            pulseTimeSyncDone = 0u;
          }
          HAL_GPIO_WritePin(DTU_PWR_GPIO_Port, DTU_PWR_Pin, DTU_PWR_OFF_LEVEL);
          dtuUartPinsOff(); /* 断电后 PB10 置模拟，UART 空闲高电平不再倒灌 DTU */
        }
        prevInWorkWindow = dtuOn;
        dtuLinkOn = dtuOn;
      }
#endif

      /* 窗外深度休眠：DTU 窗外（校验保证 LoRa 窗?DTU 窗，此时 LoRa 必然
       * 也已关）且时间可信、无待发/无恢复任务 → STOP 休眠，RTC 每 5s 喂
       * IWDG（STOP 下 IWDG 持续计数，预算 ~10 个 RTC 秒），下个 DTU 窗
       * 开始前 1 分钟整体唤醒，回主循环由边沿逻辑自动 DTU 上电 */
      if (!pulseActive && !inDtuWin && !inLoraWin && rtcTimeValid && dtuTimeValid &&
          dtuQueueCount == 0 && syncReportPending == 0 &&
          !radioTxActive && !radioRecoverPending && !uartRecoveryPending) {
        uint8_t wake = deepSleepUntilWorkWindow();
        if (wake != 0u) {
          if (wake == 2u && getPulseWindowMin() > 0u) {
            pulseActive = 1u;
            pulseEndTick = HAL_GetTick() + (uint32_t)getPulseWindowMin() * 60000u;
            pulseNeedTimeSync = 1u;
            pulseTimeSyncDone = 0u;
            printf("[PULSE] start %umin\r\n", (unsigned)getPulseWindowMin());
          }
          workWinCheckTick = HAL_GetTick() - 1000u;
        }
      }
    }

    /* 根据当前工作模式执行相应处理 */
    switch (workMode) {
    case MODE_RX: // 接收模式
      OnSlave();  // 调用接收处理函数
      break;

    default: // 空闲模式，不做任何处??
      break;
    }

    processDtuInput();
    processDtuQueries();
    serviceRadio();
    serviceRecovery();

    HAL_Delay(1); // 短延??
  }
  /* USER CODE END 3 */
}

/**
 * @brief System Clock Configuration
 * @retval None
 */
void SystemClock_Config(void) {
  RCC_OscInitTypeDef RCC_OscInitStruct = {0};
  RCC_ClkInitTypeDef RCC_ClkInitStruct = {0};

  RCC_OscInitStruct.OscillatorType = RCC_OSCILLATORTYPE_HSE;
  RCC_OscInitStruct.HSEState = RCC_HSE_ON;
  RCC_OscInitStruct.HSEPredivValue = RCC_HSE_PREDIV_DIV1;
  RCC_OscInitStruct.HSIState = RCC_HSI_ON;
  RCC_OscInitStruct.PLL.PLLState = RCC_PLL_ON;
  RCC_OscInitStruct.PLL.PLLSource = RCC_PLLSOURCE_HSE;
  RCC_OscInitStruct.PLL.PLLMUL = RCC_PLL_MUL9;
  if (HAL_RCC_OscConfig(&RCC_OscInitStruct) != HAL_OK) {
    recoveryReboot(CENTEN_FAULT_CLOCK);
  }

  RCC_ClkInitStruct.ClockType = RCC_CLOCKTYPE_HCLK | RCC_CLOCKTYPE_SYSCLK |
                                RCC_CLOCKTYPE_PCLK1 | RCC_CLOCKTYPE_PCLK2;
  RCC_ClkInitStruct.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK;
  RCC_ClkInitStruct.AHBCLKDivider = RCC_SYSCLK_DIV1;
  RCC_ClkInitStruct.APB1CLKDivider = RCC_HCLK_DIV2;
  RCC_ClkInitStruct.APB2CLKDivider = RCC_HCLK_DIV1;

  if (HAL_RCC_ClockConfig(&RCC_ClkInitStruct, FLASH_LATENCY_2) != HAL_OK) {
    recoveryReboot(CENTEN_FAULT_CLOCK);
  }
}

/**
 * @brief USART1 Initialization Function
 * @param None
 * @retval None
 */
static void MX_USART1_UART_Init(void) {
  /* USER CODE BEGIN USART1_Init 0 */

  /* USER CODE END USART1_Init 0 */

  /* USER CODE BEGIN USART1_Init 1 */

  /* USER CODE END USART1_Init 1 */
  huart1.Instance = USART1;
  huart1.Init.BaudRate = 115200;
  huart1.Init.WordLength = UART_WORDLENGTH_8B;
  huart1.Init.StopBits = UART_STOPBITS_1;
  huart1.Init.Parity = UART_PARITY_NONE;
  huart1.Init.Mode = UART_MODE_TX_RX;
  huart1.Init.HwFlowCtl = UART_HWCONTROL_NONE;
  huart1.Init.OverSampling = UART_OVERSAMPLING_16;
  if (HAL_UART_Init(&huart1) != HAL_OK) {
    Error_Handler();
  }
  /* USER CODE BEGIN USART1_Init 2 */
  /* 调试串口(USART1)接收：从 USB 串口发来的字节在中断里入队，主循环打印 */
  debug_uart_receive_start(&huart1);
  /* USER CODE END USART1_Init 2 */
}

/**
 * @brief  GPIO 初始化函??
 * @note   配置说明??
 *         1. LED 指示灯（本板仅有 1 个）??
 *                            收到 LoRa 数据时点亮，500ms 后由主循环熄灭；
 *                            LoRa 初始化失败时快速闪烁报??
 *         2. 按键输入??
 *            - 本板无按键（只有复位键）
 *            - ??K1(PB4)/K2(PB5) 的引脚定义、GPIO 配置、NVIC 使能??
 *              EXTI4/EXTI9_5 中断服务函数均已删除
 *         3. LoRa SPI 引脚（软件模??SPI）：
 *            - SCK (PA5) - 输出，推挽，高??
 *            - MOSI (PA7) - 输出，推挽，高??
 *            - MISO (PA6) - 输入，无上下??
 *         4. LoRa 控制引脚??
 *            - CSN (PB0) - 输出，推挽，高速，默认高电平（未选中??
 *            - RST (PA1) - 输出，推挽，高速，默认高电平（不复位）
 *         5. LoRa 中断引脚??
 *            - IRQ (PA2) - 外部中断，上升沿触发，下??
 *         6. DTU 复位引脚??
 *            - DTU_RST (PA3) - 输出，推挽，默认高电平（不复位）??
 *              拉低 100ms 脉冲复位 DTU 模块（debug|2 指令/注网失败恢复??
 * @param  None
 * @retval None
 */
static void MX_GPIO_Init(void) {
  GPIO_InitTypeDef GPIO_InitStruct = {0};
  /* USER CODE BEGIN MX_GPIO_Init_1 */

  /* USER CODE END MX_GPIO_Init_1 */

  /* 使能 GPIO 端口时钟 */
  __HAL_RCC_GPIOC_CLK_ENABLE(); // GPIOC 时钟
  __HAL_RCC_GPIOD_CLK_ENABLE(); // GPIOD 时钟
  __HAL_RCC_GPIOA_CLK_ENABLE(); // GPIOA 时钟
  __HAL_RCC_GPIOB_CLK_ENABLE(); // GPIOB 时钟

  /* 配置 GPIO 输出引脚初始电平 */
  HAL_GPIO_WritePin(GPIOB, DTU_PWR_Pin, DTU_PWR_ON_LEVEL); /* DTU 电源 MOS：默认通电 */

  GPIO_InitStruct.Pin = DTU_PWR_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_OUTPUT_PP;  // 推挽输出模式
  GPIO_InitStruct.Pull = GPIO_NOPULL;          // 无上下拉
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_LOW; // 低??
  HAL_GPIO_Init(GPIOB, &GPIO_InitStruct);

  /* 按键 K1(PB4)/K2(PB5) 本板已无此引脚，引脚配置??EXTI 使能整体删除 */

  /* USER CODE BEGIN MX_GPIO_Init_2 */

  /* 配置 LoRa SPI 引脚 (PA5/PA6/PA7) - 硬件 SPI1 复用推挽输出 */
  GPIO_InitStruct.Pin = LORA_SCK_Pin | LORA_MOSI_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_AF_PP;       // 复用推挽输出（硬??SPI??
  GPIO_InitStruct.Pull = GPIO_NOPULL;           // 无上下拉
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_HIGH; // 高??
  HAL_GPIO_Init(GPIOA, &GPIO_InitStruct);
  GPIO_InitStruct.Pin = LORA_MISO_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_INPUT;
  GPIO_InitStruct.Pull = GPIO_NOPULL;
  HAL_GPIO_Init(GPIOA, &GPIO_InitStruct);

  /* 配置 LoRa CSN 片选引??(PB0) - 默认高电平（未选中??*/
  GPIO_InitStruct.Pin = LORA_CSN_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_OUTPUT_PP;   // 推挽输出模式
  GPIO_InitStruct.Pull = GPIO_NOPULL;           // 无上下拉
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_HIGH; // 高??
  HAL_GPIO_Init(GPIOB, &GPIO_InitStruct);
  HAL_GPIO_WritePin(LORA_CSN_GPIO_Port, LORA_CSN_Pin, GPIO_PIN_SET); // CSN 拉高

  /* 配置 LoRa RST 复位引脚 (PA1) - 默认高电平（不复位） */
  GPIO_InitStruct.Pin = LORA_RST_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_OUTPUT_PP;   // 推挽输出模式
  GPIO_InitStruct.Pull = GPIO_NOPULL;           // 无上下拉
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_HIGH; // 高??
  HAL_GPIO_Init(GPIOA, &GPIO_InitStruct);
  HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_SET); // RST 拉高

  /* 配置 DTU RST 复位引脚 (PA3) - 高电平有效复位！
   * 实测确认：平时必须拉低（不复位），拉??= 复位脉冲??
   * （之前默认高电平曾把 DTU 摁死在复位状态导致无法联网） */
  GPIO_InitStruct.Pin = DTU_RST_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_OUTPUT_PP;
  GPIO_InitStruct.Pull = GPIO_NOPULL;
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_LOW;
  HAL_GPIO_Init(DTU_RST_GPIO_Port, &GPIO_InitStruct);
  HAL_GPIO_WritePin(DTU_RST_GPIO_Port, DTU_RST_Pin, GPIO_PIN_RESET); // 平时低（不复位）

  /* 配置 LoRa IRQ 中断引脚 (PA2) - 上升沿触发，下拉 */
  GPIO_InitStruct.Pin = GPIO_PIN_2;
  GPIO_InitStruct.Mode = GPIO_MODE_IT_RISING; // 外部中断，上升沿触发
  GPIO_InitStruct.Pull = GPIO_PULLDOWN;       // 下拉（默认低电平??
  HAL_GPIO_Init(GPIOA, &GPIO_InitStruct);

  /* USER CODE END MX_GPIO_Init_2 */
}

/**
 * @brief  SPI1 初始化函数（LoRa PAN3029 硬件 SPI??
 * @note   配置 SPI1 外设??
 *         - 主机模式，全双工??-bit 数据
 *         - CPOL=0, CPHA=0（空闲时 SCK 低电平，第一边沿采样??
 *         - MSB 优先，软??NSS，波特率分频 16??2MHz/16 = 4.5MHz??
 * @param  None
 * @retval None
 */
static void MX_SPI1_Init(void) {
  hspi1.Instance = SPI1;
  hspi1.Init.Mode = SPI_MODE_MASTER;
  hspi1.Init.Direction = SPI_DIRECTION_2LINES;
  hspi1.Init.DataSize = SPI_DATASIZE_8BIT;
  hspi1.Init.CLKPolarity = SPI_POLARITY_LOW; // CPOL=0
  hspi1.Init.CLKPhase = SPI_PHASE_1EDGE;     // CPHA=0
  hspi1.Init.NSS = SPI_NSS_SOFT;
  hspi1.Init.BaudRatePrescaler = SPI_BAUDRATEPRESCALER_16; // 72/16 = 4.5MHz
  hspi1.Init.FirstBit = SPI_FIRSTBIT_MSB;
  hspi1.Init.CRCCalculation = SPI_CRCCALCULATION_DISABLE;
  if (HAL_SPI_Init(&hspi1) != HAL_OK) {
    Error_Handler();
  }
}

/**
 * @brief  NVIC 中断控制器初始化函数（LoRa IRQ??
 * @note   配置 LoRa 模块??IRQ 引脚 (PA2) 对应的外部中??EXTI2
 *         - 中断优先?? 抢占优先??0，子优先??0（最高优先级??
 *         - 触发方式: 上升沿触发（??GPIO 初始化中配置??
 * @retval None
 */
static void MX_NVIC_Init(void) {
  /* EXTI2 中断用于 LoRa IRQ (PA2) */
  HAL_NVIC_SetPriority(EXTI2_IRQn, 0, 0); // 设置最高优先级
  HAL_NVIC_EnableIRQ(EXTI2_IRQn);         // 使能 EXTI2 中断

  /* USART3 中断用于 DTU 数据接收 */
  HAL_NVIC_SetPriority(USART3_IRQn, 1, 0);
  HAL_NVIC_EnableIRQ(USART3_IRQn);

  /* USART1 中断用于调试串口接收回显（优先级低于 DTU） */
  HAL_NVIC_SetPriority(USART1_IRQn, 2, 0);
  HAL_NVIC_EnableIRQ(USART1_IRQn);
}

/* USER CODE BEGIN 4 */

/**
 * @brief  GPIO 外部中断回调函数
 * @note   ??EXTI 中断触发时，HAL 库会调用此函??
 *         根据中断引脚判断中断源，执行相应处理
 * @param  GPIO_Pin: 触发中断的引脚号
 * @retval None
 */
void HAL_GPIO_EXTI_Callback(uint16_t GPIO_Pin) {
  /* LoRa IRQ 中断: PA2 -> 调用射频中断处理函数 */
  if (GPIO_Pin == GPIO_PIN_2) {
    radioIrqPending = 1; // 处理 LoRa 模块的中断事??
  }

  /* 本板无按键，K1(PB4)/K2(PB5) 已从工程彻底删除
   * （引脚定义、GPIO 配置、NVIC 使能、EXTI4/EXTI9_5 中断服务函数全部移除??
   * 若以后新板要加按键，需三处一起补回：
   *   1) main.h ??K1_Pin/K2_Pin 定义
   *   2) MX_GPIO_Init ??IT_FALLING + PULLUP 配置??NVIC 使能
   *   3) stm32f1xx_it.c ??EXTI4_IRQHandler / EXTI9_5_IRQHandler
   * 且射频操作必须放在主循环，绝不能在中断里调用（按??EXTI 优先??0??
   * SysTick 优先??15，中断里??HAL_Delay 会整机卡死） */
}

/* USER CODE END 4 */

/**
 * @brief USART3 Initialization Function (DTU 通信)
 * @param None
 * @retval None
 */
static void MX_USART3_UART_Init(void) {
  huart3.Instance = USART3;
  huart3.Init.BaudRate = 115200;
  huart3.Init.WordLength = UART_WORDLENGTH_8B;
  huart3.Init.StopBits = UART_STOPBITS_1;
  huart3.Init.Parity = UART_PARITY_NONE;
  huart3.Init.Mode = UART_MODE_TX_RX;
  huart3.Init.HwFlowCtl = UART_HWCONTROL_NONE;
  huart3.Init.OverSampling = UART_OVERSAMPLING_16;
  if (HAL_UART_Init(&huart3) != HAL_OK) {
    Error_Handler();
  }

  /* 启动中断接收，每个字节触发一次回??*/
  centen_dtu_receive_start(&huart3);
}

/**
 * @brief  USART3 接收完成回调（HAL 库弱函数重写??
 * @note   每收??1 字节触发一次，记录时间戳并续接缓冲??
 */
/**
 * @brief  错误处理函数
 * @note   当系统发生严重错误时调用此函??
 *         关闭所有中断，进入死循??
 * @retval None
 */
/**
  * @brief  ADC1 初始化（电池电量检测 PA0/ADC1_CH0，寄存器方式，照搬 SEND 项目）
  * @note   硬件：电池 -> 100K -> PA0 -> 100K -> GND，1:1 分压
  */
static void MX_ADC1_Init(void) {
  uint32_t timeout;
  RCC->CFGR &= ~(3u << 14);
  RCC->CFGR |=  (3u << 14);               /* ADCPRE = /8, 9MHz */
  __HAL_RCC_GPIOA_CLK_ENABLE();
  GPIOA->CRL &= ~0xFu;                    /* PA0 analog input */
  RCC->APB2ENR |= (1u << 9);              /* ADC1EN = 1 */
  (void)RCC->APB2ENR;
  RCC->APB2RSTR |=  (1u << 9);
  RCC->APB2RSTR &= ~(1u << 9);
  ADC1->CR1 = 0;
  ADC1->CR2 = 0;
  ADC1->SQR1 = 0;                         /* 1 个转换 */
  ADC1->SQR2 = 0;
  ADC1->SQR3 = 0;                         /* CH0 (PA0) */
  ADC1->SMPR2 = (7u << 0);                /* CH0 采样 239.5 周期 */
  ADC1->CR2 = ADC_CR2_ADON;
  HAL_Delay(10);
  ADC1->CR2 |= ADC_CR2_RSTCAL;
  timeout = 1000000;
  while ((ADC1->CR2 & ADC_CR2_RSTCAL) && --timeout);
  ADC1->CR2 |= ADC_CR2_CAL;
  timeout = 1000000;
  while ((ADC1->CR2 & ADC_CR2_CAL) && --timeout);
  (void)ADC1_Read();                      /* 空读一次，结果丢弃 */
  ADC1->CR2 &= ~ADC_CR2_ADON;
}

/**
  * @brief  ADC1 单次读取，返回 12 位 ADC 值（0~4095）
  */
static uint16_t ADC1_Read(void) {
  uint32_t timeout = 1000000;
  ADC1->CR2 |= ADC_CR2_ADON;              /* ADON 再次置位触发转换 */
  while (!(ADC1->SR & ADC_SR_EOC) && --timeout);
  return (uint16_t)(ADC1->DR & 0xFFF);
}

/**
  * @brief  获取电池电量百分比（0~99）
  * @note   V_bat = ADC/4096*3.3V*2（1:1 分压）；锂电映射 4.2V=99%, 3.3V=0，分段线性
  */
static uint8_t GetBatteryPercent(void) {
  uint32_t adc_sum = 0;
  uint8_t i, percent;
  uint16_t adc_val;
  uint32_t bat_mv;
  ADC1->CR2 |= ADC_CR2_ADON;
  HAL_Delay(1u);
  for (i = 0; i < 8; i++) {               /* 8 次取平均抑制噪声 */
    adc_sum += ADC1_Read();
  }
  ADC1->CR2 &= ~ADC_CR2_ADON;
  adc_val = (uint16_t)(adc_sum / 8);
  bat_mv = (uint32_t)adc_val * 6600 / 4096;
  if (bat_mv >= 4200)      percent = 99;
  else if (bat_mv >= 4000) percent = (uint8_t)(80 + (bat_mv - 4000) * 19 / 200);
  else if (bat_mv >= 3700) percent = (uint8_t)(50 + (bat_mv - 3700) * 30 / 300);
  else if (bat_mv >= 3500) percent = (uint8_t)(20 + (bat_mv - 3500) * 30 / 200);
  else if (bat_mv >= 3300) percent = (uint8_t)((bat_mv - 3300) * 20 / 200);
  else                     percent = 0;
  if (percent > 99) percent = 99;
  printf("[BAT] ADC=%d 电压=%lu.%01luV => %d%%\r\n",
         adc_val, (unsigned long)(bat_mv / 1000),
         (unsigned long)((bat_mv / 100) % 10), percent);
  return percent;
}


void Error_Handler(void) {
  /* USER CODE BEGIN Error_Handler_Debug */
  __disable_irq(); // 关闭所有中??
  while (1) {
    // 死循环，等待硬件复位
  }
  /* USER CODE END Error_Handler_Debug */
}

#ifdef USE_FULL_ASSERT
/**
 * @brief  断言失败回调函数
 * @note   ??assert_param 检查失败时调用此函??
 *         可以在此处添加调试信息，输出文件名和行号
 * @param  file: 指向源文件名的指??
 * @param  line: 断言失败的源代码行号
 * @retval None
 */
void assert_failed(uint8_t *file, uint32_t line) {
  /* USER CODE BEGIN 6 */
  /* 可以在此处添加调试输出，例如??
   * printf("Wrong parameters value: file %s on line %d\r\n", file, line);
   */
  /* USER CODE END 6 */
}
#endif /* USE_FULL_ASSERT */
