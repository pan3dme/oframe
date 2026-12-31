/* USER CODE BEGIN Header */
/**
  ******************************************************************************
  * @file           : main.c
  * @brief          : PAN3029 LoRa 定时上报节点 - STM32F103C8T6
  *                   移植自 PAN3029_F030 上报逻辑
  * @note           功能说明：
  *                 1. TX 模式：每隔一段时间上报一条 2|设备名|当天秒数|电量|计数|
                       （固定发对时帧；GPS 坐标由 gps 指令单独触发上报）
  *                 2. 发送后开启最多5秒 RX 窗口，解析对时消息（MSG_TYPE_SYN_TIME）。
  *                 3. 调试输出：通过 USART1 输出系统状态
  ******************************************************************************
  * @attention
  *
  * Copyright (c) 2025 STMicroelectronics.
  * All rights reserved.
  *
  * This software is licensed under terms that can be found in the LICENSE file
  * in the root directory of this software component.
  * If no LICENSE file comes with this software, it is provided AS-IS.
  *
  ******************************************************************************
  */
/* USER CODE END Header */
/* Includes ------------------------------------------------------------------*/
#include "main.h"

/* Private includes ----------------------------------------------------------*/
/* USER CODE BEGIN Includes */
#include <stddef.h>
#include "stdio.h"
#include "stdlib.h"
#include "string.h"
#include "pan3029_rf.h"
#include "pan3029_port.h"
#include "radio.h"
#include "reliability.h"
#include "nvstore.h"
#include "low_power.h"
#include "gps_signal.h"
/* USER CODE END Includes */

/* Private typedef -----------------------------------------------------------*/
/* USER CODE BEGIN PTD */

/* USER CODE END PTD */

/* Private define ------------------------------------------------------------*/
/* USER CODE BEGIN PD */
#define DEMO_VER     "V2.31"
#define GPS_MIN_BATTERY_PCT 30u /* below this: GPS off; LoRa remains available */

#define TX_LEN       128   /* build buffer: frames may be composed freely */
#define LORA_TX_MAX  56    /* 空口硬上限(含NUL+CRC2)：数组按此固定分配，运行时不可超过 */
#define LORA_TX_CFG_MIN 24 /* 运行时可设下限：正文21字节；仅够对时帧，定位帧会被截断(用户按需取前面部分) */
#define LORA_TX_CFG_MAX 48 /* 运行时可设上限：留足空口余量，仍小于硬上限56 */
#define RX_LEN       64
#define TX_DONE_WAIT_MS 5500u /* TX_DONE 最长等待：SF11/BW125 满帧空口~4.4s+余量；超时=发送失败 */
#define RX_WINDOW_MS 4000u /* one RX window; CRC retries share this budget */
#define RX_IRQ_GUARD_MS (RX_WINDOW_MS + 1000u) /* lost RX IRQ software guard */
#define RX_STAGE_LIMIT_MS (RX_WINDOW_MS + 2000u) /* final watchdog deadline */

/* 消息类型定义（与 PAN3029_F030 对齐??*/
#define MSG_TYPE_TIME     2   /* 定时上报（时间戳??*/
#define MSG_TYPE_GPS      1   /* GPS 上报 */
#define MSG_TYPE_COM      9   /* 指令消息 */
#define MSG_TYPE_CONFIG   6   /* 配置消息 */
#define MSG_TYPE_SYN_TIME 4   /* 下发对时信息（中继→本设备） */
#define MSG_TYPE_READINFO 8   /* 设备信息上报（readinfo 指令回复??
 * frame: 8|name|info|deviceCount|tx power(dBm)|reserved(currently count)|
                               * @note 类型 8 曾预留给告警（WARN），告警从未实现??
                               *       若将来要做告警，必须换一个类型号 */
#define MSG_TYPE_UP_GPS   5   /* GPS 上传 */

/* 设备信息 */
#define DEFAULT_DEVICE_NAME  "v0-0"
char deviceName[32] = DEFAULT_DEVICE_NAME;  /* 可变设备名，??Flash 加载 */
#define BATTERY_VAL  99   /* 电量默认值（%）：ADC 取到值前的兜底，上电即被刷新 */

/* 配置字符串（持久化到 Flash，可通过指令修改??*/
#define DEFAULT_CONFIG_STR  "1,0M,3t,6"
char configStr[64] = DEFAULT_CONFIG_STR;

/* 农场中心坐标??lat,lng"，空=未设置，??C 指令下发并持久化??*/
char centerStr[64] = "";

/* ???????? int32 ???棨1e-5 ?????GPS ???????????á??
 * centerStr ????????????Flash/??????????????????????????????????
 * ?????? "???? Flash" ?? "C ???????????" ??????????? */
static int32_t centerLat1e5 = 0;
static int32_t centerLng1e5 = 0;
static uint8_t centerValid  = 0;
static uint8_t sendModeVal  = 0;   /* sendmode 指令值（0~255，Flash 持久化，默认 0） */
static uint8_t debugEnabled = 1;   /* debug 指令值（0/1，Flash 持久化，默认 1） */

/* Flash 存储地址（STM32F103C8T6 64KB，每项独占一页，擦除互不干扰??*/
#define DEVNAME_FLASH_ADDR  0x0800F800  /* 设备名存储（倒数第二页） */
#define DEVNAME_MAGIC       0xA5A55A5B  /* 修改魔术字使??Flash 数据失效 */
#define CONFIG_FLASH_ADDR   0x0800F400  /* 配置字符串存储（倒数第三页） */
#define CONFIG_MAGIC        0x5A5AA5A6  /* 修改魔术字使??Flash 数据失效 */
#define TXPWR_FLASH_ADDR    0x0800F000  /* 发射功率存储（倒数第四页） */
#define TXPWR_MAGIC         0xA5A55A5C  /* 功率魔术??*/
#define CENTER_FLASH_ADDR   0x0800EC00  /* 农场中心坐标存储（倒数第五页） */
#define CENTER_MAGIC        0xA5A55A5D  /* 中心坐标魔术??*/
#define DEVCNT_FLASH_ADDR   0x0800E800  /* 子设备总台数存储（倒数第六页） */
#define DEVCNT_MAGIC        0xA5A55A5E  /* 设备台数魔术??*/
#define SRCHTM_FLASH_ADDR   0x0800E400  /* GPS search time storage (7th page from end) */
#define SRCHTM_MAGIC        0xA5A55A5F  /* change to invalidate flash data */
#define VER_FLASH_ADDR      0x0800E000  /* firmware version marker (8th page from end) */
#define VER_MAGIC           0xA5A55A60  /* change to invalidate version marker */
#define APP_VERSION         40u          /* bump on EVERY new program: if it differs
                                       * from the Flash marker, the first cycle
                                       * reports all readinfo items once, then
                                       * the new version is stored */
#define GPS_SEARCH_MIN_MIN  2           /* searchtime cmd: min (minutes) */
#define GPS_SEARCH_MAX_MIN  10          /* searchtime cmd: max (minutes) */
#define GPS_ZERO_RETRY_MS 30000u
#define GPS_RESTART_OFF_MS 1000u
#define GPS_SEARCH_DEFAULT_MIN 4       /* default search max (minutes) */

/* 上报间隔：由 configStr ??1 段决定（分钟），??"30,0M,3t,6" = 30 分钟
 * configStr 四段含义:
 *   ??1 ??"1"  = 工作期间的上报周??分钟)，范??1~60
 *   ??2 ??"0M" = 工作时间段起始，base62 双字符编????idx 22
 *   ??3 ??"3t" = GPS 自动上报时间段，base62 双字符编????idx 241
 *   ??4 ??"6"  = 保留 */
/* USER CODE END PD */

/* Private macro -------------------------------------------------------------*/
/* USER CODE BEGIN PM */

/* USER CODE END PM */

/* Private variables ---------------------------------------------------------*/
SPI_HandleTypeDef hspi1;    /* LoRa PAN3029 */
UART_HandleTypeDef huart1;  /* 调试打印 */
UART_HandleTypeDef huart3;  /* GPS 模块 USART3 (PB11 RX, 9600, 仅接?? */

/* USER CODE BEGIN PV */

/* 时间同步变量（时间基??= RTC 秒计数器，STOP 深度休眠期间继续走） */
static uint32_t syncedTimestamp = 0;  /* 同步到的 Unix 时间??*/
static uint32_t syncedRtcSec = 0;     /* 对时那一刻的 RTC 计数（秒??*/
static uint8_t  timeSynced = 0;       /* 是否已同步时??*/
static uint32_t anchorRtcSec = 0;
/* ???м????????????? 5 ?? Relay ID??CENTEN ?? RELAY_ID ???·?????
 * ????м???????в? ?? ?????м??????ê????????????
 * ?????????????????ê??????????????? */
static char    lastSyncRelay[8] = "";
static uint8_t lastSyncRelaySeen = 0;     /* 首次对时??RTC 基准（用于晶振偏差计算） */
static uint16_t gpsContTotalMin = 0;   /* gps 指令带的分钟数参数：
                                        *   0   = 单次搜星上报（现有逻辑??
                                        * 1~60  = 连续定位模式：这么长时间内不休眠??
                                        *         ??GPS_CONT_INTERVAL_SEC 秒上报一次坐??
                                        * 用完即清零，故失败重试时只会走单次逻辑 */
static uint32_t anchorTimestamp = 0;  /* 首次对时??Unix 时间戳基??*/
/* --- 晶振偏差补偿（收敛后才启用）---
 * 每次对时测出偏差(??小时, ??本地??；连续两次测量相????DRIFT_CONVERGE_TOL
 * 才视为收敛并启用补偿：休眠闹钟按偏差换算（准点），本机时间也回到真实轴??
 * 未收敛时两值均??0 ??所有换算退化成原行为，零风??*/
static int32_t  rtcDriftPerHour = 0;  /* 当前采用的晶振偏差（??小时??*/
static uint8_t  driftConverged = 0;   /* 1=偏差已收?? 补偿生效 */
static int32_t  lastDriftSample = 0;  /* 上一次对时测得的偏差（收敛判定用??*/
static uint8_t  configNeedReport = 0;  /* config report only after a cloud config update (C cmd sets it) */
static uint8_t  centerNeedReport = 0;  /* 中心坐标需要上报（收到 C 指令=1，上报后=0??*/
static uint8_t  readInfoNeedReport = 0;/* 设备信息需要上报（收到 readinfo 指令=1，上报后=0??*/
/* readinfo 指令??value 参数（每次只上报一??8 帧，帧长 ??2 字节）：
 *   0=设备概况(默认,无value/乱码)  1=晶振偏差  2=最近收??RSSI/SNR */
static uint8_t  readInfoValue = 0;
static uint8_t  rxStatBothNeeded = 0; /* rxstat 指令=1：txrx 帧后再补发 errstat 帧 */
static uint8_t  comAckNeedReport = 0; /* debug=1 时无回帧指令的确认帧待发标志 */
static char     comAckCmd[16] = "";   /* 确认帧 8|dev|cmd|val| 的指令名段 */
static char     comAckVal[16] = "";   /* 确认帧 8|dev|cmd|val| 的 val 段 */
/* readinfo value: 1=drift 2=last rssi/snr 3=farm center 4=device overview
 * 5=chip UID (tail word, 8 hex) 6=device settings (existing config frame)
 * 7=configured max GPS search time (SRCH, searchtime cmd);
 * 8=txrx 帧（窗口开启/成功收到计数，rxstat cmd 也用 8 并连带 9）
 * 9=errstat 帧（CRC错误/带窗上行发送失败计数）;
 * 10=extendtime in minutes, requested separately;
 * 11=DAYTM 当天累计搜星时间 HH:MM (0 点跨天清零), requested separately;
 * 0 (default/missing/garbled) or out of range = report all (1..11) back
 * to back, in order */
static uint8_t  lastRxRssi = 0;        /* 最近一次接收窗口收到的 RSSI 原??上报??-256) */
static uint8_t  lastRxSnr  = 0;        /* 最近一次接收窗口收到的 SNR */
static uint8_t  lastRxSeen = 0;        /* 1=开机至今收到过??未收到过上报 noRX) */
static uint8_t  gpsWaitReport = 0;     /* 收到 gps 指令=1，处理完自动清零 */
/* RX 窗口收发统计（开机起累计，RAM 变量，复位清零）：
 * rxWinCount=累计开启接收窗口次数；rxOkCount=窗口内成功收到帧(CRC过)次数
 * 通过 rxstat / readinfo 8 指令触发 8|dev|RXW|开窗数/收到数|cnt| 上报 */
static uint32_t rxWinCount = 0;
static uint32_t rxOkCount = 0;
static uint32_t rxCrcErrCount = 0; /* 窗口内 CRC 错误帧累计（rxstat） */
static uint32_t txFailCount = 0;    /* 带窗上行发送超时/失败累计（rxstat） */
static uint32_t rxWindowStart;
static uint8_t rxWindowArmed; /* armed by loraTx before logging/GPS cleanup */
static uint8_t txFailSkipWindow; /* TX 失败：跳过本轮接收窗口，由补发的 8 提示帧代替 */
static uint8_t txTimeoutNeedReport; /* RAM diagnostic, sent after the RX window */
static uint32_t txTimeoutSourceCount; /* wire sequence of the affected uplink */
/* gpsNeedRetry removed: a failed gps search reports once and is DONE - no automatic re-search at later slots (each retry cycle burned ~4-8min of GPS power when no satellites were visible). */
/* Link health uses monotonic RTC time, independent of wall-clock sync. */
static uint32_t linkLastRtc, linkSilentSec;
static uint8_t linkPollReady, linkWasEnabled, linkRecoveryStep;
static uint8_t clockFallback;

/* 提前搜星结果（需??GPS 的上报轮，唤醒后先搜星再等到点上报，保证时间点不后移??*/
/* gpsExtLimit != 0 keeps GNSS alive through the scheduled TX and RX.
 * A latched fix belongs only to this power cycle. Deadlines use elapsed ticks. */
static GpsSignal gpsSignal;
static char gpsPreStatus[GPS_STATUS_SIZE];
static uint8_t gpsNoSignalStop;
static uint32_t gpsSearchStart, gpsExtStart, gpsExtLimit, gpsLatchedSec;
static uint8_t gpsLatched;
static uint8_t  gpsPreSearched = 0;    /* 1=本轮已提前搜过星，OnMaster 直接取结果上??*/
static uint32_t gpsDaySearchMs = 0;    /* 当天累计搜星毫秒数（所有搜星路径求和，跨天清零） */
static uint32_t gpsDaySearchDay = 0;   /* 累计所对应的天序号 (Unix秒/86400)，变化时清零 */
static uint32_t gpsExtendMin = GPS_EXT_DEFAULT_MIN;
static uint8_t gpsPre5Enabled = 0u; /* persisted opt-in, never written by a fix */
static uint8_t briefEnabled = 0u;   /* 0=full coords + full timestamp (default), 1=compact report */
static uint32_t gpsSearchMaxMs = GPS_SEARCH_DEFAULT_MIN * 60000UL; /* GPS search max ms; searchtime cmd 2~10 min, flash-saved */
static uint8_t  gpsPreFixOk    = 0;    /* 预搜结果??=拿到有效坐标 */
static uint32_t gpsPreSec = 0;
static uint32_t gpsPreBytes = 0;
#define TX_COUNT_MAX   999             /* 上报帧计数上限：超过后回绕到 1
                                        * 好处是帧里这一字段恒为 1~3 位数字，
                                        * 帧长稳定，也不用担心 uint32 溢出(??49 天后) */
#define TX_COUNT_ENABLE 1             /* 帧尾计数段开关：1=帧尾??|计数|??=不带（省字节??
                                        * @note 0 ??tx_count 仍在内部递增（窗口静默标记靠它）??
                                        *       只是不再拼进帧里；云端解析帧时注意段数变??*/

static uint32_t tx_count = 0;          /* 上报帧计数（每发一??LoRa +1，见 txCountNext()??
                                        * 放在文件作用域：配置??中心坐标??定位??
                                        * 也都要带这个计数，便于云端判重和算丢??*/
static uint8_t  loraTxMax = LORA_TX_MAX; /* 运行时单帧空口上限，默认56；settxlen 指令可设24~48 */
#define WINDOW_PRINT_MAX_ROUNDS 20     /* 上报超过此次数后停止所有接收窗口打??*/
static uint8_t windowPrintOff = 0;     /* 一次性标记：??1 后窗口静默（回绕也不恢复??
                                        * 断电重启才复位）——长期部署减少串口日志噪??*/
/* RTC starts at zero on each boot. Only a local PAN3029 TXDONE refreshes
 * this baseline. Network sync, work windows and RX do not affect it. */
#define TX_SILENCE_SEC (4u * 3600u)
#define TX_RECOVERY_ATTEMPTS 3u
static uint32_t lastTxDoneRtc;
/* Only scheduled type 2/type 1 reports set this monotonic RTC anchor.
 * Command GPS (type 5) and auxiliary replies must not affect it. */
static uint32_t periodicLastRtc;
static uint8_t periodicSeen;
static uint32_t nextTxTimestamp = 0;   /* 下次上报的绝对时间戳（秒??*/
static uint32_t lastCountdownShown = 0u; /* ???è????????é????????????§????????????? */
/* 开机前 3 轮快速上报配额：配置周期 > 1 分钟时，??3 轮先??1 分钟
 * （让设备尽快对时、收配置、进入正常时隙节奏）?? 轮后恢复配置周期??
 * 每完成一??OnMaster 递减一次；掉电重启重新??3 ??*/
static uint32_t bootTxRounds = 0;   /* uplink frames since boot, independent of wire counter */
static uint8_t  fastStartRounds = 3;
static uint32_t currentFreqHz = DEFAULT_FREQ;
static uint8_t  currentTxPower = DEFAULT_PWR;  /* 当前发射功率（从 Flash 加载或指令修改） */
static uint8_t  deviceCount    = 30;  /* 分时隙上报的子设备总台数（默认 30，可??
                                       * devicecount 指令下发并持久化??Flash??*/
static uint8_t  loraInitialized = 0;  /* LoRa 是否已初始化（首??TX 前才初始化） */
static uint8_t  cachedBatteryPercent = BATTERY_VAL;  /* 缓存电量百分比（0~99??
                                        * 每次 LoRa 唤醒时读一??ADC 刷新??
                                        * 上报帧里带的就是这个??*/

/* --- 电池电量检测（PA0 / ADC1_CH0??--
 * @note  硬件：电????100K ??PA0 ??100K ??GND，即 1:1 分压
 *        ??V_bat = ADC电压 × 2，电池满??4.2V 时分压点??2.1V（未??3.3V 量程??
 *        用寄存器方式操作 ADC1，不依赖 stm32f1xx_hal_adc.c
 */

/* --- GPS 模块（USART3, PB11 RX, 9600??--
 * @note  电源??PB15/PB1 双脚控制（gpsPowerOn/Off），中断里只??
 *        "塞入环形缓冲"这个最轻的动作，解析和打印全放主循??
 */
#define GPS_RING_LEN   1536   /* 环形缓冲：主循环??LoRa 收发阻塞时先攒着 */
#define GPS_LINE_LEN   128   /* 单条 NMEA 语句上限 */
#define GPS_FIX_TTL_MS 60000 /* 定位有效??ms)：超过这么久没刷新就算失??*/
#define GPS_SEARCH_DEFAULT_MIN_MS (GPS_SEARCH_DEFAULT_MIN * 60000UL) /* was GPS_WAIT_TIMEOUT_MS, now runtime var gpsSearchMaxMs */
                                    /* @note 冷启动首次定位最坏要 12.5 分钟??
                                    *       天线条件差时 3 分钟不够，先放宽??4 分钟实测 */
#define GPS_WAIT_MIN_MS     5000   /* gps 最短搜星时间 = 5 秒
                                    * @note 收到指令后不能马上发 LoRa：中继此时还没准备好接收
                                    *       发太快大概率丢帧。即使立刻就有坐标，也要至少等够 5 秒 */
/* 连续定位模式：每一??*最??*占用的时间（搜星 + 等待??
 * 跟踪上报间隔 = 设置的搜星最大时??GPS_WAIT_TIMEOUT_MS)，但下限 3 分钟??
 *   - 搜星上限调大/调小时，跟踪间隔自动跟随（间隔与单轮最坏耗时一致，
 *     搜星慢的轮本轮时长自然以搜星耗时为准，不会叠加催下一轮）??
 *   - 再设 180 秒下限，防止把搜星上限改小后跟踪上报过密??
 * 跟踪期间 PB15 一直保持上电；成功轮的间隔期把 GNSS_WAKE_Pin(PB1) 拉低进
 * Standby 省电，下一轮开始前提前唤醒；失败轮保持 Full on 以争取定位。
 * 类型 5 上报不开接收窗口 */
#define GPS_CONT_INTERVAL_SEC \
    (((gpsSearchMaxMs) / 1000u) > 180u ? ((gpsSearchMaxMs) / 1000u) : 180u)
#define GPS_CONT_WAKE_LEAD_MS 3000u  /* 成功轮间隔期 Standby 后，下一轮前提前唤醒（热启动约2s） */
#define GPS_CONT_MAX_MIN      60   /* gps 分钟数参数上??= 60 分钟 */
#define GPS_CONT_MAX_SEC      ((uint32_t)GPS_CONT_MAX_MIN * 60u)   /* 60 分钟的秒数：
   * 跟踪目标就是定位成功 —??一直拿不到有效坐标时，跟踪期限自动保底延长
   * 到这里（期间每轮照常上报 0.0,0.0），拿到坐标后恢复参数设定的时长 */
/* Automatic GPS search plus the radio initialization budget. */
#define RADIO_WAKE_LEAD_SEC 3u /* wake 3s early: TCXO warm-up before TX
                                          * (fix: relay missed frames when TX
                                          * started right after cold init) */
#define GPS_PRESEARCH_LEAD_SEC ((gpsSearchMaxMs + GPS_PWR_ON_DELAY_MS) / 1000u + RADIO_WAKE_LEAD_SEC)
#define GPS_PWR_ON_DELAY_MS  1000  /* PB15 上电后等待模块输??NMEA 的时??ms)
                                    * @note 电源冷启动（不用 WAKE_UP 休眠模式），
                                    *       比Standby热唤醒慢，给??1 ??*/

/* GPS 电源控制总开??(PB15): 1=??MCU 控制电源通断, 0=不动电平（核对阶段）
 * ??1 时的行为（当前生效，极?? ??上电, ??断电??
 *   - 上电 PB15 默认????GPS 断电（完全关机，0 电流??
 *   - 搜星??gpsPowerOn() 置低 ??上电开机，搜完 gpsPowerOff() 置高 ??断电
 *   - 深度休眠等待期模块始终断电，不耗任何电??
  *   GPS power control is unconditional (formal-board flow).
 */

/* 链路沉默看门狗：工作时间内连续这么久没收到任??LoRa 信息 ??真复位自恢复
 * ?? 小时。跨 STOP 深度休眠连续计时——用 RTC 时间戳，休眠机制完全不变??
 *   连续定位跟踪期间不检查，避免打断主动任务??*/
#define LINK_SILENCE_REBOOT_SEC  (2u * 3600u)

/* 晶振偏差收敛阈值（??小时）：连续两次对时测得的偏差相????此值视为收敛??
 * 30 分钟对时区间??1 秒的测量误差 ??12 ??小时，取 15 留裕??*/
#define DRIFT_CONVERGE_TOL      30
/* @note  ? 15 s/h ?????30 ?????????? 1 ????????????2 s/h?????β???
 *        ???"?????"????????LSI ????(???????????????????????????
 *        30 s/h ?? 30 ???????????в?????15 ??????ζ????????????*/
/* 偏差样本剔除上限（秒/小时）：LSI 晶振最差约 ±5%（??80??h），
 * 超过 ±300 视为中继自身授时错误（中继时间跳变导致），样本直接丢弃—??
 * 不参与收敛、不污染补偿值，收敛结果只由可信样本决定 */
#define DRIFT_SAMPLE_MAX        300



typedef struct {
  int32_t  lat;     /* 纬度 ×1e5（北纬为正），如 26.52958 ??2652958 */
  int32_t  lng;     /* 经度 ×1e5（东经为正） */
  uint8_t  sats;    /* 参与定位的卫星数 */
  /* 以下??GPS ??UTC 日期时间（来??RMC），未收到过则全??0
   * 用于搜星状态行??年份是否可信"判断与时间显??*/
  uint16_t year;
  uint8_t  month;
  uint8_t  day;
  uint8_t  hour;
  uint8_t  minute;
  uint8_t  second;
} GpsFix_t;

static const uint8_t gpsDaysInMonth[12] =   /* 平年每月天数（闰??2 月单独修正） */
    {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};

static GpsFix_t     gpsFix;
static uint8_t      gpsFixValid = 0;   /* 最近一??GGA 是否有效定位 */
static volatile uint8_t gpsPowerState = 0; /* 当前 PB15 状态：1=上电搜星, 0=断电
                                        * （断电诊断用：断电时不该有串口数据） */
static uint32_t gpsNmeaCount;
static volatile uint32_t gpsRxCount = 0;    /* 收到的字节数（诊断用??*/
static uint32_t     gpsFixTick = 0;    /* 最近一次拿到有效定位的时刻（HAL_GetTick??*/
static uint8_t      gpsPrintEn = 0;    /* GPS 打印总开关（1=打印, 0=静默??
                                        * 默认 0：正常启??运行不打任何 GPS 日志??
                                        * 收到 gps 后临时置 1，处理完自动恢复原值；
                                        * @note  只影响打印，不影响接??解析/上报 */
static volatile uint8_t  gpsRing[GPS_RING_LEN];
static volatile uint16_t gpsWr = 0;    /* 写指针（ISR 更新??*/
static volatile uint16_t gpsRd = 0;    /* 读指针（主循环更新） */
static volatile uint8_t  gpsByte = 0;  /* HAL_UART_Receive_IT 的单字节缓冲 */
static char     gpsLine[GPS_LINE_LEN];
static uint16_t gpsLineLen = 0;

extern struct RxDoneMsg RxDoneParams;

/* USER CODE END PV */

/* Private function prototypes -----------------------------------------------*/
void SystemClock_Config(void);
static void MX_GPIO_Init(void);
static void MX_SPI1_Init(void);
static void MX_USART1_UART_Init(void);
static void MX_NVIC_Init(void);
static void MX_ADC1_Init(void);

/* USER CODE BEGIN PFP */
static uint32_t getTodaySecond(void);
static uint32_t getCurrentTimestamp(void);
static uint8_t isLeapYear(uint16_t year);
static void formatTimestamp(uint32_t ts, char *buf, uint8_t len);
static void reportPendingMessages(void);   /* 回发待上报的配置/中心坐标??*/
static void OnMaster(void);
static void parse_rx_message(uint8_t *buf, uint8_t len);
static uint8_t cmdIsForMe(char *fields[]);   /* 指令目标校验(统一跳过打印) */
static void loadDeviceNameFromFlash(void);
static void saveDeviceNameToFlash(const char *name);
static void loadConfigFromFlash(void);
static void saveConfigToFlash(const char *str);
static void loadTxPowerFromFlash(void);
static void saveTxPowerToFlash(uint8_t power);
static void saveRuntimeSettings(void);
static void loadDeviceCountFromFlash(void);  /* 子设备总台??默认30, devicecount 指令可改) */
static void saveDeviceCountToFlash(uint8_t count);
static void loadCenterFromFlash(void);
static void saveCenterToFlash(const char *str);
static uint8_t centerCoordValid(int32_t lat, int32_t lng);
static void    deg1e5ToStr(int32_t v, char *buf);
static uint8_t parseDeg1e5(const char *s, int32_t *out);
static void loraInitFirstTime(void);
static uint8_t loraTryInit(void);
static void loraSleep(void);
static void sendConfigMessage(void);
static void sendComAckMessage(const char *cmd, const char *val);  /* 8|dev|cmd|val| 指令确认帧 */
static void sendResetInfoMessage(void);   /* boot reset cause frame (type 8) */

/* boot reset cause ("POR"/"SW"/"IWDG"), reported once over LoRa after boot:
 * field deployments have no serial port, so the cloud must see reboots */
static char    bootRstCause[8] = "POR";
static uint8_t bootRstPending  = 0;       /* 1 = send the reset report frame */
static void sendCenterMessage(void);
static void sendReadInfoMessage(void);  /* 设备信息上报 8|设备|设备数量|发射功率|保留| */
static void sendGpsPositionMessage(uint8_t hasFix, uint8_t txMode,
                                   uint32_t searchSec, uint32_t rxBytes,
                                   const char *status);
static uint8_t gpsSearchAndReport(uint8_t useGpsType);
static uint8_t gpsRunContinuous(uint16_t totalMin, uint8_t useGpsType);
static uint8_t gpsWaitForFix(uint32_t minMs, uint32_t timeoutMs);
static void    gpsAddSearchTime(uint32_t ms);  /* 累计当天搜星时间，跨天自动清零 */
static void    gpsPrintSearchStatus(uint32_t elapsedMs);   /* 搜星状态行(每秒一?? */
static uint32_t getConfigIntervalSec(void);
static void    getConfigFieldStr(uint8_t idx, char *out, uint8_t outLen);
static int16_t twoCharToIndex(const char *s);    /* base62 双字????索引(0~275) */
static uint8_t timeIdxToRange(int16_t idx, uint8_t *startHour, uint8_t *endHour);
static int16_t getConfigWorkStartIdx(void);      /* 工作时间??????"0M") */
static int16_t getConfigGpsEndIdx(void);         /* GPS 上报时间??????"3t") */
static uint8_t  getDeviceIndex(void);
static uint32_t getSlotOffsetSec(uint32_t intervalSec);
static void markPeriodicReport(void);
static void calcNextTxTime(void);
static void MX_USART3_UART_Init(void);
static void gpsTask(void);
static void gpsPumpRadio(void);
static void gpsRadioDelay(uint32_t ms);
static uint8_t gpsFinishExtension(uint8_t periodic);
static void gpsTrySyncFromSat(void);        /* 卫星授时兜底（本机未对时时用一次） */
static void parseNmeaLine(char *line);
static uint8_t nmeaField(const char *line, uint8_t n, char *dst, uint8_t dstLen);
static int32_t nmeaToDeg(const char *v, char dir);
static uint8_t gpsFixFresh(void);
static void linkSilenceCheck(void);
static void linkNoteValid(void);
static uint32_t rtc_read_counter(void);
static uint8_t configTimeFieldValid(const char *f);
static void getConfigFieldStrFrom(const char *src, uint8_t idx, char *out, uint8_t outLen);
static void nvSaveOrReset(uint32_t page, uint32_t magic, const void *data, uint32_t length);
static void wdg_init(void);               /* HW watchdog: ~10s, fed in chunked sleep */
static void wdg_feed(void);       /* 链路沉默看门??2小时无LoRa→真复位) */
static void    printTimeWindows(const char *tag);   /* 打印当前生效的两个时间段 */
static uint8_t isInGpsWorkWindow(void);   /* 当前是否??GPS 工作时间段内(config ???? */
static uint8_t isInGpsWorkWindowAt(uint32_t ts);  /* 指定时刻是否??GPS 时间段内 */
static uint8_t gpsBatteryOk(void);
static uint8_t gpsNeededTimelyAt(uint32_t ts);    /* 该时刻是??必须准点"??GPS ??类型1) */
static void    gpsPreSearch(void);                /* 提前搜星（到点前必须完成??*/
static void    openRxWindow5000(void);    /* open RX window and parse (repeatable) */
void HAL_UART_RxCpltCallback(UART_HandleTypeDef *huart);
static void gpsPowerOn(void);               /* GPS 唤醒：PB1(WAKE_UP) 置高 ??Full on */
static void gpsUartOff(void);
static void gpsPowerOff(void);              /* GPS 休眠：PB1(WAKE_UP) 置低 ??Standby */
static uint16_t ADC1_Read(void);            /* ADC1 单次读取??2 位） */
static uint8_t  GetBatteryPercent(void);    /* ADC ????电池电压 ??电量百分??*/
/* USER CODE END PFP */

/* Private user code ---------------------------------------------------------*/
/* USER CODE BEGIN 0 */

/* armclang defines __GNUC__ for GCC compatibility, but MicroLIB's printf()
 * calls fputc(), not the GCC/newlib __io_putchar() hook.  Plain #ifdef
 * __GNUC__ sends every AC6 printf into a black hole (silent boot). */
#if defined(__GNUC__) && !defined(__ARMCC_VERSION)
  #define PUTCHAR_PROTOTYPE int __io_putchar(int ch)
  #define PUTCHAR_UNUSED
#else
  #define PUTCHAR_PROTOTYPE int fputc(int ch, FILE *f)
  #define PUTCHAR_UNUSED (void)f
#endif

/**
  * @brief  printf 底层输出函数重定向（USART1??
  */
PUTCHAR_PROTOTYPE
{
  PUTCHAR_UNUSED;
  HAL_UART_Transmit(&huart1, (uint8_t *)&ch, 1, 20u);
  return ch;
}

/**
  * @brief  ??Flash 加载设备??
  * @note   如果 Flash 中有有效魔术字则加载，否则使用默认名
  */
static void loadDeviceNameFromFlash(void)
{
  char value[sizeof(deviceName)];
  if (NvStore_Load(DEVNAME_FLASH_ADDR, DEVNAME_MAGIC, value, sizeof(value), 1u) &&
      value[0] && strlen(value) <= 5u)
    strcpy(deviceName, value);
}

/**
  * @brief  保存设备名到 Flash
  * @param  name: 要保存的设备名字符串
  */
static void saveDeviceNameToFlash(const char *name)
{
  nvSaveOrReset(DEVNAME_FLASH_ADDR, DEVNAME_MAGIC, name, strlen(name) + 1u);
}

/**
  * @brief  ??Flash 加载配置字符??
  */
static void loadConfigFromFlash(void)
{
  char value[sizeof(configStr)], wf[8], gf[8];
  uint32_t minutes;
  if (!NvStore_Load(CONFIG_FLASH_ADDR, CONFIG_MAGIC, value, sizeof(value), 1u)) return;
  minutes = (uint32_t)atoi(value);
  getConfigFieldStrFrom(value, 1u, wf, sizeof(wf));
  getConfigFieldStrFrom(value, 2u, gf, sizeof(gf));
  if (minutes >= 1u && minutes <= 60u && configTimeFieldValid(wf) &&
      configTimeFieldValid(gf)) strcpy(configStr, value);
}

/**
  * @brief  保存配置字符串到 Flash
  */
static void saveConfigToFlash(const char *str)
{
  nvSaveOrReset(CONFIG_FLASH_ADDR, CONFIG_MAGIC, str, strlen(str) + 1u);
}

/**
  * @brief  ??Flash 加载子设备总台数（devicecount 指令持久化的值）
  * @note   无保??/ 值超范围(1~60)时用默认 30
  */
static void loadDeviceCountFromFlash(void)
{
  uint32_t value;
  if (NvStore_Load(DEVCNT_FLASH_ADDR, DEVCNT_MAGIC, &value, sizeof(value), 0u) &&
      value >= 1u && value <= 60u) deviceCount = (uint8_t)value;
}

/**
  * @brief  保存子设备总台数到 Flash
  */
static void saveDeviceCountToFlash(uint8_t count)
{
  uint32_t value = count;
  nvSaveOrReset(DEVCNT_FLASH_ADDR, DEVCNT_MAGIC, &value, sizeof(value));
}
/**
  * @brief  Load tx power from flash (restore after damage, power funcs)
  */
static void loadTxPowerFromFlash(void)
{
  uint32_t value;
  if (NvStore_Load(TXPWR_FLASH_ADDR, TXPWR_MAGIC, &value, sizeof(value), 0u) &&
      value >= 10u && value <= 20u) currentTxPower = (uint8_t)value;
}

/**
  * @brief  Save tx power to flash
  */
static void saveTxPowerToFlash(uint8_t power)
{
  uint32_t value = power;
  nvSaveOrReset(TXPWR_FLASH_ADDR, TXPWR_MAGIC, &value, sizeof(value));
}

/* Share the existing journaled search page. V2.19 stored only the first word.
 * Legacy pages without a footer have an erased (0xffffffff) second word. */
typedef struct {
  uint32_t searchMs;
  uint32_t extendMin;
} GpsSearchSettings;

static void loadSearchTimeFromFlash(void)
{
  GpsSearchSettings cfg;
  if (!NvStore_Load(SRCHTM_FLASH_ADDR, SRCHTM_MAGIC, &cfg, sizeof(cfg), 0u)) {
    cfg.extendMin = GPS_EXT_DEFAULT_MIN;
    if (!NvStore_Load(SRCHTM_FLASH_ADDR, SRCHTM_MAGIC, &cfg.searchMs,
                      sizeof(cfg.searchMs), 0u)) return;
  }
  if (cfg.searchMs >= GPS_SEARCH_MIN_MIN * GPS_STEP_MS &&
      cfg.searchMs <= GPS_SEARCH_MAX_MIN * GPS_STEP_MS)
    gpsSearchMaxMs = cfg.searchMs;
  if (cfg.extendMin <= GPS_EXT_MAX_MIN) gpsExtendMin = cfg.extendMin;
}

static void saveGpsSearchSettings(uint32_t searchMs, uint32_t extendMin)
{
  GpsSearchSettings cfg = { searchMs, extendMin };
  nvSaveOrReset(SRCHTM_FLASH_ADDR, SRCHTM_MAGIC, &cfg, sizeof(cfg));
}

/**
 * @brief  ??Flash 读出一个以 '\0' 结尾的字符串
 */
static void nvSaveOrReset(uint32_t page, uint32_t magic,
                          const void *data, uint32_t length)
{
  if (!NvStore_Save(page, magic, data, length)) Safety_Reset(RESET_FLASH);

}

/* The linker reserves E000..FFFF only. Keep the firmware marker as the
 * first word and store both flags in the same atomic NvStore transaction.
 * V2.24 used a four-byte version record. Its flags never had valid pages. */
typedef struct {
  uint32_t version;
  uint8_t mode;
  uint8_t debug;
  uint16_t format;
  uint32_t freqHz; /* V2.28: append, do not move any V2.25-27 fields. */
  uint32_t pre5; /* V2.30: appended after the V2.28/29 channel */
  uint8_t brief; /* appended after pre5: 0=full report (default), 1=compact */
} RuntimeSettings;
#define RUNTIME_FORMAT 0x5246u

/* PAN3029 calibration and PA tables have a gap between the two bands. */
static uint8_t supportedMHz(uint32_t mhz)
{
  return (mhz >= 405u && mhz <= 565u) || (mhz >= 810u && mhz <= 960u);
}

static void saveRuntimeSettings(void)
{
  RuntimeSettings cfg = {APP_VERSION, sendModeVal, debugEnabled, RUNTIME_FORMAT,
                         currentFreqHz, gpsPre5Enabled, briefEnabled};
  nvSaveOrReset(VER_FLASH_ADDR, VER_MAGIC, &cfg, sizeof(cfg));
}

static void checkVersionReportFlag(void)
{
  RuntimeSettings cfg = {0};
  uint8_t full = NvStore_Load(VER_FLASH_ADDR, VER_MAGIC, &cfg, sizeof(cfg), 0u);
  uint8_t hasFreq = full || NvStore_Load(VER_FLASH_ADDR, VER_MAGIC, &cfg,
                                         offsetof(RuntimeSettings, pre5), 0u);
  gpsPre5Enabled = 0u;
  briefEnabled = 0u;
  if ((hasFreq || NvStore_Load(VER_FLASH_ADDR, VER_MAGIC, &cfg,
                            offsetof(RuntimeSettings, freqHz), 0u)) &&
      cfg.format == RUNTIME_FORMAT && cfg.debug <= 1u) {
    sendModeVal = cfg.mode;
    debugEnabled = cfg.debug;
    if (hasFreq && cfg.freqHz % 1000000u == 0u && supportedMHz(cfg.freqHz / 1000000u)) {
      currentFreqHz = cfg.freqHz;
      if (full && cfg.pre5 <= 1u) {
        gpsPre5Enabled = (uint8_t)cfg.pre5;
        /* Old flash records have 0xFF in the appended brief byte; migrate them. */
        if (cfg.brief <= 1u) {
          briefEnabled = cfg.brief;
          if (cfg.version == APP_VERSION) return;
        }
      }
    }
  }
  /* Unknown or version-only records keep the compiled defaults. */
  readInfoNeedReport = 1;
  readInfoValue = 0;
  printf("[VER] %s info x11\r\n", DEMO_VER);
  saveRuntimeSettings();
}

/**
 * @brief  把一个字符串（含结尾 '\0'）按半字写入 Flash
 * @note   STM32F1 只能半字编程；用 i+1<=len 兜底??
 *         避免读到源串 '\0' 之后的越界字??
 */
/* String writes are handled by the journal, including the final NUL. */

/**
 * @brief  ??Flash 加载农场中心坐标
 * @note   如果 Flash 中有有效魔术字则加载，否则保持为空（未设置）
 */
static void loadCenterFromFlash(void)
{
  char value[sizeof(centerStr)];
  int32_t la, lo;
  const char *comma;
  if (!NvStore_Load(CENTER_FLASH_ADDR, CENTER_MAGIC, value, sizeof(value), 1u)) return;
  comma = strchr(value, ',');
  if (comma && parseDeg1e5(value, &la) && parseDeg1e5(comma + 1, &lo) &&
      centerCoordValid(la, lo)) {
    strcpy(centerStr, value);
    centerLat1e5 = la;
    centerLng1e5 = lo;
    centerValid = 1u;
  }
}

/**
 * @brief  保存农场中心坐标??Flash（独立页，与其它配置项互不影响）
 * @param  str: 归一化后的坐标字符串，格??"lat,lng"
 */
static void saveCenterToFlash(const char *str)
{
  nvSaveOrReset(CENTER_FLASH_ADDR, CENTER_MAGIC, str, strlen(str) + 1u);
}

/**
 * @brief  校验经纬度是否在合法地理范围??
 * @retval 1=合法, 0=非法
 */
static uint8_t centerCoordValid(int32_t lat, int32_t lng)
{
  if (lat < -9000000 || lat > 9000000)     /* ±90 ??×1e5 */
    return 0;
  if (lng < -18000000 || lng > 18000000)   /* ±180 ??×1e5 */
    return 0;
  return 1;
}

/**
  * @brief  首次初始??LoRa 模块（从关机状态启动）
  * @note   仅在第一??TX 前或??deepsleep 唤醒后调??
  */
static uint8_t loraTryInit(void)
{
  uint8_t tries;
  HAL_NVIC_DisableIRQ(EXTI2_IRQn);
  Safety_Begin(STAGE_RADIO, 10000u);
  for (tries = 0u; tries < 3u; ++tries) {
    wdg_feed();
    HAL_GPIO_WritePin(LORA_CSN_GPIO_Port, LORA_CSN_Pin, GPIO_PIN_SET);
    HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_RESET);
    HAL_Delay(20u);
    HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_SET);
    HAL_Delay(100u);
    if (rf_init() == RF_OK && rf_set_default_para(currentFreqHz) == RF_OK &&
        rf_set_tx_power(currentTxPower) == RF_OK) break;
    HAL_Delay(200u);
  }
  loraInitialized = (tries < 3u);
  __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_2);
  HAL_NVIC_ClearPendingIRQ(EXTI2_IRQn);
  HAL_NVIC_EnableIRQ(EXTI2_IRQn);
  Safety_Begin(STAGE_MAIN, 15000u);
  return loraInitialized;
}

static void loraInitFirstTime(void)
{
  if (!loraTryInit()) Safety_Reset(RESET_RADIO);
  printf("[LoRa] %dM SF%d 功率=%d\r\n",
         (int)(currentFreqHz / 1000000u), DEFAULT_SF, currentTxPower);
}

/**
 * @brief  上报计数 +1（每发一??LoRa 都调一次）?? ~ TX_COUNT_MAX 回绕
 * @note   必须在组??snprintf)之前调用，帧里带的是递增后的??
 */
static void txCountNext(void)
{
  tx_count++;
  if (tx_count > TX_COUNT_MAX)
    tx_count = 1;
  bootTxRounds++;   /* independent of tx_count wraparound */
  /* 上报次数超过阈值：一次性置位窗口静默标??*/
  if (tx_count > WINDOW_PRINT_MAX_ROUNDS)
    windowPrintOff = 1;
}

/**
 * @brief  LoRa 单发一帧（阻塞等发送完成），所有上行帧共用
 * @param  msg: ??'\0' 结尾的帧字符串（连同结束符一起发送）
 * @note   原本 5 处上行帧各自复制同一段三行发送样板，统一收敛于此
 */
static uint16_t loraCrc16(const uint8_t *data, uint16_t len)
{
  uint16_t crc = 0xFFFFu;
  for (uint16_t i = 0; i < len; ++i) {
    crc ^= (uint16_t)data[i] << 8;
    for (uint8_t b = 0; b < 8u; ++b)
      crc = (crc & 0x8000u) ? (uint16_t)((crc << 1) ^ 0x1021u) : (uint16_t)(crc << 1);
  }
  return crc;
}

static uint8_t txGuardDue(uint32_t now)
{
  return (uint32_t)(now - lastTxDoneRtc) >= TX_SILENCE_SEC;
}

/* Use raw RTC seconds AFTER converting wall time to a wake target. */
static uint32_t txBoundWake(uint32_t now, uint32_t target)
{
  uint32_t elapsed = now - lastTxDoneRtc;
  if (elapsed >= TX_SILENCE_SEC) return now;
  if ((int32_t)(target - now) <= 0) return target;
  uint32_t left = TX_SILENCE_SEC - elapsed;
  return target - now > left ? now + left : target;
}

/* Main context only. Mask late edges until the PAN3029 has been reset and
 * loraTryInit has cleared the pending edge and re-enabled EXTI2. */
static void rebuildRadio(void)
{
  Safety_Begin(STAGE_RADIO, 10000u);
  HAL_NVIC_DisableIRQ(EXTI2_IRQn);
  rxWindowArmed = 0u;
  rf_set_transmit_flag(RADIO_FLAG_IDLE);
  rf_set_recv_flag(RADIO_FLAG_IDLE);
  HAL_GPIO_WritePin(LORA_CSN_GPIO_Port, LORA_CSN_Pin, GPIO_PIN_SET);
  HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_RESET);
  if (HAL_SPI_DeInit(&hspi1) != HAL_OK) Safety_Reset(RESET_SPI);
  __HAL_RCC_SPI1_FORCE_RESET();
  __HAL_RCC_SPI1_RELEASE_RESET();
  MX_SPI1_Init();
  loraInitFirstTime();
}

static uint8_t tryTx(uint8_t *frame, uint8_t size)
{
  uint32_t txTime = 0;
  Safety_Begin(STAGE_TX, 8000u);
  rf_set_transmit_flag(RADIO_FLAG_IDLE);
  uint32_t start = HAL_GetTick();
  if (rf_single_tx_data(frame, size, &txTime) != RF_OK) return 0u;
  while (rf_get_transmit_flag() != RADIO_FLAG_TXDONE) {
    if (HAL_GetTick() - start >= TX_DONE_WAIT_MS) return 0u;
    gpsPumpRadio();
    wdg_feed();
  }
  lastTxDoneRtc = rtc_read_counter();
  return 1u;
}

/* Best effort only. Keep the scheduled fix even on a failed optional
 * transmission. PAN3029 needs its usual warm-up before the single attempt. */
static uint8_t sendPreFixOnce(uint8_t *frame, uint8_t size)
{
  uint8_t done = 0u;
  if (loraTryInit()) {
    wdg_feed();
    gpsRadioDelay(RADIO_WAKE_LEAD_SEC * 1000u);
    if (!txGuardDue(rtc_read_counter())) done = tryTx(frame, size);
  }
  Safety_Begin(STAGE_RADIO, 10000u);
  HAL_NVIC_DisableIRQ(EXTI2_IRQn);
  /* Quiesce a late TX interrupt before putting the radio back to sleep.
   * Hold reset on a bus fault. Normal slot startup always re-arms EXTI2. */
  /* TXDONE normally shuts the PA down in the ISR. Do it here on timeout. */
  uint8_t paOff = done || (loraInitialized && rf_set_ldo_pa_off() == RF_OK);
  if (!loraInitialized || rf_deepsleep() != RF_OK || !paOff)
    HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_RESET);
  rf_set_transmit_flag(RADIO_FLAG_IDLE);
  loraInitialized = 0u;
  Safety_Begin(STAGE_MAIN, 15000u);
  printf("[PRE5] TX=%u, radio off\r\n", (unsigned)done);
  return done;
}

static uint8_t loraTx(const char *msg, uint8_t txMode)
{
  const uint8_t withRx = (txMode == TX_PERIODIC);
  char frame[TX_LEN];
  const char *out = msg;

  /* debug=0：裁掉帧尾计数段（"...|计数|" → "...|"），省空口字节。
   * 计数仍在 tx_count 内部递增，仅不上空中帧；debug=1 保持原样 */
  if (TX_COUNT_ENABLE && !debugEnabled) {
    size_t n;
    strncpy(frame, msg, sizeof(frame) - 1u);
    frame[sizeof(frame) - 1u] = '\0';
    n = strlen(frame);
    if (n >= 2u && frame[n - 1u] == '|') {
      char *cut;
      frame[n - 1u] = '\0';       /* 先去掉尾竖线 */
      cut = strrchr(frame, '|');  /* 定位计数段前的竖线 */
      if (cut != NULL)
        *(cut + 1) = '\0';        /* 保留该竖线 → "...|" */
      else
        frame[n - 1u] = '|';      /* 无计数段：原样恢复 */
      out = frame;
    }
  }

  /* HW CRC off; on air = <text><NUL><crc_lo><crc_hi>.
   * CRC16 covers <text><NUL>. Cap keeps total (len+3) <= LORA_TX_MAX. */
  uint8_t txbuf[LORA_TX_MAX + 4u];
  uint32_t len = strlen(out);
  uint16_t crc;
  uint8_t txFail = 0u;
  if (len > (uint32_t)loraTxMax - 3u)
    len = (uint32_t)loraTxMax - 3u;
  memcpy(txbuf, out, len);
  txbuf[len] = 0;
  crc = loraCrc16(txbuf, (uint16_t)(len + 1u));
  txbuf[len + 1u] = (uint8_t)(crc & 0xFFu);
  txbuf[len + 2u] = (uint8_t)(crc >> 8);
  if (txMode == TX_PRE_FIX) return sendPreFixOnce(txbuf, (uint8_t)(len + 3u));
  /* Routine reports are never duplicated. On failure rebuild before the
   * existing TXTO diagnostic. The four-hour recovery gets bounded retries. */
  uint8_t recovery = txGuardDue(rtc_read_counter());
  unsigned attempts = recovery ? TX_RECOVERY_ATTEMPTS : 1u;
  if (recovery) {
    rebuildRadio();
    wdg_feed();
    gpsRadioDelay(RADIO_WAKE_LEAD_SEC * 1000u);
  }
  for (;;) {
    if (tryTx(txbuf, (uint8_t)(len + 3u))) break;
    if (withRx) ++txFailCount;
    printf("[RF] TX failed seq=%lu attempts-left=%u\r\n",
           (unsigned long)tx_count, attempts - 1u);
    --attempts;
    if (!attempts && (recovery || !withRx)) Safety_Reset(RESET_TX);
    rebuildRadio();
    if (!attempts) {
      txFail = 1u;
      break;
    }
    wdg_feed();
    gpsRadioDelay(RADIO_WAKE_LEAD_SEC * 1000u +
                  (HAL_GetTick() ^ HAL_GetUIDw0()) % 701u);
  }
  if (txFail) {
    txTimeoutSourceCount = tx_count;
    txTimeoutNeedReport = 1u;
    txFailSkipWindow = 1u;
  } else if (withRx) {
    /* 发送成功才开窗：排除迟到 TX ISR，先清 MCU 挂起态再进 RX，
     * 紧随其后的下行指令不丢 */
    HAL_NVIC_DisableIRQ(EXTI2_IRQn);
    if (rf_set_mode(RF_MODE_STB3) != RF_OK || rf_set_ldo_pa_off() != RF_OK)
      Safety_Reset(RESET_RX);
    rf_clr_irq(0x7Fu);
    rf_set_recv_flag(RADIO_FLAG_IDLE);
    __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_2);
    HAL_NVIC_ClearPendingIRQ(EXTI2_IRQn);
    rxWindowStart = HAL_GetTick();
    if (rf_enter_single_timeout_rx(RX_WINDOW_MS) != RF_OK) Safety_Reset(RESET_RX);
    rxWindowArmed = 1u;
    HAL_NVIC_EnableIRQ(EXTI2_IRQn);
  }
  rf_set_transmit_flag(RADIO_FLAG_IDLE);
  if (withRx && !txFail) Safety_Begin(STAGE_RX, RX_STAGE_LIMIT_MS);
  else Safety_Begin(STAGE_MAIN, 15000u);
  printf("[TX%s] %luB: %s\r\n", txFail ? " FAIL" : "",
         (unsigned long)(len + 3u), out);
  return !txFail;
}

/**
  * @brief  发送配置消息（重启后只发一次）
  * @note   格式: MSG_TYPE_CONFIG|deviceName|config_str|计数|
  */
  static void sendConfigMessage(void)
  {
   char tx_msg[TX_LEN];

   txCountNext();
#if TX_COUNT_ENABLE
   snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|%lu|",
            MSG_TYPE_CONFIG, deviceName, configStr, (unsigned long)tx_count);
#else
   snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|",
            MSG_TYPE_CONFIG, deviceName, configStr);
#endif

  loraTx(tx_msg, 0u);
}

/**
 * @brief  发送指令确认帧（debug=1 专用）：8|dev|指令名|val|计数|
 * @note   仅由各指令分支置 comAckNeedReport 后，在接收窗口结束时统一发出
 */
static void sendComAckMessage(const char *cmd, const char *val)
{
  char tx_msg[TX_LEN];

  txCountNext();
#if TX_COUNT_ENABLE
  snprintf(tx_msg, sizeof(tx_msg), "8|%s|%s|%s|%lu|",
           deviceName, cmd, val, (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "8|%s|%s|%s|",
           deviceName, cmd, val);
#endif
  loraTx(tx_msg, 0u);
}

/**
 * @brief  发送设备信息消息（readinfo 指令回复，每次只发一条，帧长 ??2 字节??
 * @note   ??readInfoValue 组帧??
 *           0(default):    8|name|info|countT|freqHZ|powerdbm|version|txcnt| (26~38 bytes)
 *           1:            8|设备|偏差s/h|计数|             (19 字节, 偏差范围±300)
 *           2:            8|设备|Rssi,Snr|计数|            (20 字节; 开机未收过包报 noRX)
 * @note   INFO frame kept compact - TX_LEN=64, max ~33 bytes, safe
 */
static void sendReadInfoMessage(void)
{
  char tx_msg[TX_LEN];

  /* Keep the automatic list at 11 frames. Query pre5 explicitly. */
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
    /* 当天累计搜星时间 8|dev|daytm|HH:MM|cnt|。先做一次跨天检查，
     * 保证查询到的就是"今天"的累计值（跨天瞬间读取也不会带出昨天数据） */
    uint32_t day = getCurrentTimestamp() / 86400u;
    if (gpsDaySearchDay != day) {
      gpsDaySearchDay = day;
      gpsDaySearchMs = 0;
    }
    uint32_t totalSec = gpsDaySearchMs / 1000u;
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
  if (readInfoValue > 11u)
    readInfoValue = 0;

  /* value 0 (default/missing/garbled): report all 11 kinds back to back,
   * 2s apart so CENTEN can relay each frame to DTU; then normal sleep flow */
  if (readInfoValue == 0) {
    uint8_t v;

    /* 11 frames x (tx+2s gap) ~ 33s: re-arm the MAIN stage deadline,
     * it would otherwise fire mid-burst (Safety_Feed cannot
     * extend it - only Safety_Begin re-arms phaseTick/phaseLimit) */
    Safety_Begin(STAGE_MAIN, 50000u);
    for (v = 1; v <= 11; v++) {
      readInfoValue = v;
      wdg_feed();   /* 11 frames x (tx~1s + 2s gap) = ~33s total, must feed */
      sendReadInfoMessage();
      if (v < 11)
        gpsRadioDelay(2000);
    }
    readInfoValue = 0;
    return;
  }

  /* value 6: device settings = reuse the existing config frame
   * (6|dev|configStr|cnt|, type MSG_TYPE_CONFIG, cloud already parses it) */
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
           (unsigned long)(currentFreqHz / 1000000u), (int)currentTxPower,
           DEMO_VER, (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|info|%uT|%luHZ|%ddbm|%s|",
           MSG_TYPE_READINFO, deviceName, (unsigned int)deviceCount,
           (unsigned long)(currentFreqHz / 1000000u), (int)currentTxPower, DEMO_VER);
#endif
  if (readInfoValue == 1) {
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|drift|%ds/h|%lu|",
             MSG_TYPE_READINFO, deviceName, (int)rtcDriftPerHour,
             (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|drift|%ds/h|",
             MSG_TYPE_READINFO, deviceName, (int)rtcDriftPerHour);
#endif
  } else if (readInfoValue == 2) {
    if (lastRxSeen) {
#if TX_COUNT_ENABLE
      snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rssi|%ddBm,%d|%lu|",
               MSG_TYPE_READINFO, deviceName,
               (int)lastRxRssi - 256, (int)lastRxSnr,
               (unsigned long)tx_count);
#else
      snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rssi|%ddBm,%d|",
               MSG_TYPE_READINFO, deviceName,
               (int)lastRxRssi - 256, (int)lastRxSnr);
#endif
    } else {
#if TX_COUNT_ENABLE
      snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rssi|noRX|%lu|",
               MSG_TYPE_READINFO, deviceName, (unsigned long)tx_count);
#else
      snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rssi|noRX|",
               MSG_TYPE_READINFO, deviceName);
#endif
    }
  } else if (readInfoValue == 3) {
    /* 农场中心坐标：未设置过回 "0,0"（与 MAPCT 指令回包逻辑一致） */
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|cent|%s|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (centerStr[0] != '\0') ? centerStr : "0,0",
             (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|cent|%s|",
             MSG_TYPE_READINFO, deviceName,
             (centerStr[0] != '\0') ? centerStr : "0,0");
#endif
  } else if (readInfoValue == 5) {
    /* chip UID: 96-bit unique ID @0x1FFFF7E8, report tail word as 8 hex.
     * full 24-hex would exceed the 32-byte frame cap (8|dev|24hex|cnt| = 40) */
    uint32_t uidW = *(volatile uint32_t *)0x1FFFF7F0u;

#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|uid|%08lX|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)uidW, (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|uid|%08lX|",
             MSG_TYPE_READINFO, deviceName, (unsigned long)uidW);
#endif
  } else if (readInfoValue == 7) {
    /* configured max GPS search time (searchtime cmd, 2~10 min) */
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|srch|%lus|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)(gpsSearchMaxMs / 1000u), (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|srch|%lus|",
             MSG_TYPE_READINFO, deviceName, (unsigned long)(gpsSearchMaxMs / 1000u));
#endif
  } else if (readInfoValue == 8) {
    /* 帧A 8|dev|txrx||win,ok|cnt|   窗口开启数,窗口内成功收到数（开机起累计）
     * readinfo 8 只报这一条；rxstat 指令=8+连发标记，报完再补 errstat */
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|txrx||%lu,%lu|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxWinCount, (unsigned long)rxOkCount,
             (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|txrx||%lu,%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxWinCount, (unsigned long)rxOkCount);
#endif
  } else if (readInfoValue == 9) {
    /* 帧B 8|dev|err||crc,fail|cnt|  CRC错误数,带窗上行发送失败数（开机起累计） */
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|err||%lu,%lu|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxCrcErrCount, (unsigned long)txFailCount,
             (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|err||%lu,%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxCrcErrCount, (unsigned long)txFailCount);
#endif
  } else if (readInfoValue == 4) {
    /* device overview：沿用上面预置的 INFO 默认帧 */
  } else {
    /* 兜底：未识别 value 也按 INFO 上报（tx_msg 仍是默认帧） */
  }

  loraTx(tx_msg, 0u);

  /* rxstat 连发第二条：errstat 帧（延迟 2 秒，与 reportPendingMessages 队列间隔一致） */
  if (rxStatBothNeeded) {
    rxStatBothNeeded = 0u;
    gpsRadioDelay(2000u);
    txCountNext();
#if TX_COUNT_ENABLE
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|err||%lu,%lu|%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxCrcErrCount, (unsigned long)txFailCount,
             (unsigned long)tx_count);
#else
    snprintf(tx_msg, sizeof(tx_msg), "%d|%s|err||%lu,%lu|",
             MSG_TYPE_READINFO, deviceName,
             (unsigned long)rxCrcErrCount, (unsigned long)txFailCount);
#endif
    loraTx(tx_msg, 0u);
  }
}

/**
 * @brief  发送农场中心坐标消息（1|deviceName|lat,lng|计数|??
 * @note   本项目无 DTU，回复上报走 LoRa 回到集中器，由集中器转发云端
 *         未设置过坐标时第 3 段发 "0,0"，保证帧结构固定??
 *         云端/小程??split('|') 不会拿到空串
 */
static void sendCenterMessage(void)
{
  char tx_msg[TX_LEN];
  const char *coord = (centerStr[0] != '\0') ? centerStr : "0,0";

  txCountNext();
#if TX_COUNT_ENABLE
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|%lu|",
           MSG_TYPE_GPS, deviceName, coord, (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|",
           MSG_TYPE_GPS, deviceName, coord);
#endif

  loraTx(tx_msg, 0u);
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
  }
  int n = snprintf(tx_msg, sizeof(tx_msg), "%d|%s|%s|%u|%s%s%lu|%s%s|%s",
                   msgType, deviceName, coord, (unsigned)cachedBatteryPercent,
                   bytes, hasFix ? "" : "|", (unsigned long)searchSec, status, verField, counter);
  if (n < 0 || (size_t)n >= sizeof(tx_msg)) {
    printf("[GPS] invalid frame length %d\r\n", n);
    return;
  }
  if (loraTx(tx_msg, txMode) && txMode == TX_PERIODIC) markPeriodicReport();
}


/**
 * @brief  搜星 + 上报坐标（gps 指令 ??失败自动重试 共用同一套流程）
 * @note   搜星期间临时打开 GPS 打印，结束后恢复成进入前的状??
 * @retval 1=拿到有效坐标并已上报, 0=搜星失败已上??"0.0,0.0"
 */
static uint8_t gpsSearchAndReport(uint8_t useGpsType)
{
  uint8_t  hasFix;
  uint8_t  savedPrint = gpsPrintEn;   /* 用局部变量保存，连续模式下每轮都能独立开??*/
  uint32_t t0, searchSec;

  gpsPrintEn = 1;                    /* 搜星期间打开 GPS 打印 */
  /* gpsPowerOn resets the counter before enabling RX. Preserve startup bytes. */

  /* 搜星：最??GPS_WAIT_MIN_MS(给中继留准备时间), 上限 GPS_WAIT_TIMEOUT_MS */
  t0 = HAL_GetTick();
  gpsSearchStart = t0;
  char status[GPS_STATUS_SIZE];
  char reason = 0;
  hasFix = gpsWaitForFix(GPS_WAIT_MIN_MS, gpsSearchMaxMs);
  if (txGuardDue(rtc_read_counter())) {
    gpsPrintEn = savedPrint;
    return 0u;
  }
  if (!hasFix && !gpsContTotalMin && gpsPromising(&gpsSignal, HAL_GetTick())) {
    gpsExtStart = HAL_GetTick();
    gpsExtLimit = gpsBudget(cachedBatteryPercent, gpsExtendMin);
    if (gpsExtLimit) {
      hasFix = gpsFinishExtension(0);
      if (txGuardDue(rtc_read_counter())) {
        gpsPrintEn = savedPrint;
        return 0u;
      }
    }
    else if (gpsExtendMin && cachedBatteryPercent < 40u) reason = 'B';
  }
  searchSec = (HAL_GetTick() - t0 + 999u) / 1000u;   /* 搜星耗时，秒（向上取整） */

  /* 无论是否定位成功都上报：失败时坐标段??"0.0,0.0"，参数段填串口字节数 */
  if (hasFix)
    gpsSuccessStatus(status, gpsContTotalMin ? 'T' : 'U', gpsFix.sats);
  else
    gpsFailureStatus(status, &gpsSignal, HAL_GetTick(), gpsRxCount, gpsNoSignalStop ? 'N' : reason);
  sendGpsPositionMessage(hasFix, useGpsType, searchSec, gpsRxCount, status);

  /* 打印状态恢复成本轮进来看之前的样子（默认回到静默） */
  gpsPrintEn = savedPrint;
  printf("[GPS] 完成 %s，gpsPrint=%s\r\n",
         hasFix ? "(已定??" : "(未定??", gpsPrintEn ? "ON" : "OFF");

  return hasFix;
}

/* Keep draining the UART during TX, RX and delayed command replies. */
static void gpsPumpRadio(void)
{
  if (gpsExtLimit && gpsPowerState && !gpsLatched) {
    if (HAL_GetTick() - gpsExtStart >= gpsExtLimit) {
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
    wdg_feed();
    HAL_Delay(part);
    ms -= part;
  }
  if (ms) HAL_Delay(ms);
}

/* Budget starts at the end of normal search. Radio preparation, TX and RX
 * count toward it. Do not move the next periodic slot for a supplemental fix. */
static uint8_t gpsFinishExtension(uint8_t periodic)
{
  uint32_t limit = gpsBudget(cachedBatteryPercent, gpsExtendMin);
  uint32_t nextCheck = GPS_STEP_MS;
  uint32_t lastLog = gpsExtStart;
  if (limit > gpsExtLimit) limit = gpsExtLimit;
  Safety_Begin(STAGE_GPS, limit + 3000u);
  while (!gpsLatched && gpsPowerState) {
    uint32_t now = HAL_GetTick();
    uint32_t elapsed = now - gpsExtStart;
    if (elapsed >= limit || txGuardDue(rtc_read_counter())) break;
    if (periodic && nextTxTimestamp <= getCurrentTimestamp() + 10u) break;
    gpsPumpRadio();
    if (gpsLatched) break;
    if (gpsSignal.empty && HAL_GetTick() - gpsSignal.emptySince >= GPS_LOST_MS) {
      gpsNoSignalStop = 1;
      printf("[GPS] extension stopped: no signal for 30s\r\n");
      break;
    }
    if (now - lastLog >= GPS_SAMPLE_MS) {
      gpsPrintSearchStatus(now - gpsSearchStart);
      lastLog = now;
    }
    if (elapsed >= nextCheck) {
      if (!gpsPromising(&gpsSignal, HAL_GetTick())) break;
      nextCheck += GPS_STEP_MS;
      printf("[GPS] signal still promising, extend another 60s\r\n");
    }
    wdg_feed();
    HAL_Delay(50);
  }
  if (gpsPowerState) gpsPowerOff();
  gpsExtLimit = 0;
  gpsAddSearchTime(HAL_GetTick() - gpsExtStart);  /* 续搜时段计入当天累计 */
  Safety_Begin(STAGE_MAIN, 15000u);
  printf("[GPS] extension fix=%u extra=%lums\r\n", gpsLatched,
      (unsigned long)(HAL_GetTick() - gpsExtStart));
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
  gpsRxCount = 0;
  gpsPowerOn();
  gpsSearchStart = HAL_GetTick();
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
  gpsPreSec = (HAL_GetTick() - gpsSearchStart + 999u) / 1000u;
  gpsPreBytes = gpsRxCount;
  gpsPrintEn = saved;
  if (!gpsPreFixOk && !txGuardDue(rtc_read_counter()) && gpsPromising(&gpsSignal, HAL_GetTick())) {
    gpsExtStart = HAL_GetTick();
    gpsExtLimit = gpsBudget(cachedBatteryPercent, gpsExtendMin);
  }
  if (gpsPreFixOk) {
    gpsSuccessStatus(gpsPreStatus, 'A', gpsFix.sats);
  } else {
    char reason = gpsNoSignalStop ? 'N' : 0;
    if (gpsExtLimit) reason = 'E';
    else if (gpsExtendMin && cachedBatteryPercent < 40u && gpsPromising(&gpsSignal, HAL_GetTick()))
      reason = 'B';
    gpsFailureStatus(gpsPreStatus, &gpsSignal, HAL_GetTick(), gpsPreBytes, reason);
  }
  if (!gpsExtLimit) gpsPowerOff();
  /* Only here, once per scheduled presearch. Keep Axx and the actual
   * coordinates intact for the regular type 1 after STOP/deep sleep. */
  if (gpsPre5Enabled && gpsPreFixOk && !txGuardDue(rtc_read_counter()) &&
      gpsEarlyAllowed(nextTxTimestamp, getCurrentTimestamp())) {
    char earlyStatus[GPS_STATUS_SIZE];
    gpsSuccessStatus(earlyStatus, 'P', gpsFix.sats);
    sendGpsPositionMessage(1u, TX_PRE_FIX, gpsPreSec, gpsPreBytes, earlyStatus);
  }
  printf("[GPS] pre fix=%u sec=%lu extend_max=%lus\r\n", gpsPreFixOk,
      (unsigned long)gpsPreSec, (unsigned long)(gpsExtLimit / 1000u));
}

/**
 * @brief  连续定位上报：totalMin 分钟内不休眠，每??GPS_CONT_INTERVAL_SEC 秒上报一次坐??
 * @note   每一轮的结构??
 *           1) gpsSearchAndReport() —??最??10 秒、最??GPS_WAIT_TIMEOUT_MS 搜星后发一帧坐??
 *           2) 搜星提前结束时，把本轮补齐到 GPS_CONT_INTERVAL_SEC 秒再进下一??
 *              （期间继续跑 gpsTask() 排空环形缓冲，但**不进入休??*??
 *         轮数 = 1 + floor((总时??- 已用?? / GPS_CONT_INTERVAL_SEC)??
 *           ??1 轮收到指令就立刻执行；之后每轮开??*??*先看剩余时间??
 *           不足一轮的最短占用就提前结束，回到正常定时逻辑（该休眠就休眠）
 *         —??这样"gps 1 分钟 + 10 秒搜到星"只上??1 次，不会在剩??50 秒里连报 5 ??
 * @note   定位成功导向：跟踪的目标是拿到有效坐??—??
 *           - 只要还没拿到过坐标，期限自动保底延长??GPS_CONT_MAX_SEC(60 分钟)??
 *             期间每轮照常上报 0.0,0.0（让云端知道设备仍在跟踪中）??
 *           - 一旦拿到坐标，期限立刻收回参数设定??totalSec??
 *             若已超时则本轮（刚报出坐标的这帧）就是最后一帧，正常收工??
 *           - 参数??60 的失败场景天然就??60 分钟，无需再延??
 * @warning MCU 与射频全程全速工作，分钟数直接线性影响耗电
 * @retval 1=期间至少有一轮拿到有效坐?? 0=全程都没有有效坐??
 */
static uint8_t gpsRunContinuous(uint16_t totalMin, uint8_t useGpsType)
{
  if (!gpsBatteryOk()) return 0u;
  uint32_t totalSec    = (uint32_t)totalMin * 60u;
  uint32_t deadlineSec = totalSec;     /* 实际结束期限：无坐标时延长到 60 分钟 */
  uint32_t startTick   = HAL_GetTick();   /* 计时基准用开??tick（毫秒）??
   * 连续定位期间常会发生卫星授时/服务器对时，绝对时间戳会被整体平移，
   * 用时间戳差值会??已用??算成天文数字，导致第 1 轮后就被误判超时结束 */
  uint32_t rounds      = 0;
  uint8_t  everFixed   = 0;

  printf("[CONT] 连续定位开始 %u 分钟\r\n", (unsigned int)totalMin);

  while (1) {
    uint32_t slotStart = HAL_GetTick();
    uint32_t elapsed;
    uint32_t remain;
    uint32_t intervalMs;
    uint32_t slotElapsedMs;
    uint8_t  hasFix;
    uint8_t  standbyThisSlot = 0;  /* 本轮已定位 → 间隔期 GPS 进 Standby 省电 */

    /* ??1 轮无条件执行：收??gps 指令就是要立刻搜星上??*/
    if (rounds) gpsRxCount = 0; /* new tracking round, UART already powered */
    rounds++;
    hasFix = gpsSearchAndReport(useGpsType);
    if (txGuardDue(rtc_read_counter())) return everFixed;
    if (hasFix)
      everFixed = 1;

    if (hasFix) {
      printf("[CONT] 第%lu轮 有坐标\r\n", (unsigned long)rounds);

      /* 拿到坐标：期限收回参数设定值。若已超时，下面的判断会正常结束??
       * 刚报出坐标的这一帧就是最后一??—??参数语义保持不变 */
      if (deadlineSec > totalSec)
        deadlineSec = totalSec;
    } else {
      printf("[CONT] 第%lu轮 0.0,0.0\r\n", (unsigned long)rounds);
    }

    /* 定位成功导向：至今没有有效坐????跟踪期限保底延长??60 分钟??
     * 继续按原间隔每轮上报（每??+1 计数），直到定位成功或到上限 */
    if (!everFixed && (deadlineSec < GPS_CONT_MAX_SEC)) {
      deadlineSec = GPS_CONT_MAX_SEC;
      printf("[CONT] 无坐标，期限延至60分钟\r\n");
    }

    /* gps 跟踪不受工作时段/GPS 时段约束：云端主动指令，
     * 任何时间收到都执行到期限??进入 GPS 时段一直无坐标、离开??
     * 不强制再??只约束自动重试路??—??OnMaster 开头已放弃重试??*/

    elapsed = (HAL_GetTick() - startTick) / 1000u;   /* 毫秒 ????*/
    if (elapsed >= deadlineSec)
      break;                                   /* 期限已用??*/

    remain = deadlineSec - elapsed;
    if (remain < (uint32_t)GPS_CONT_INTERVAL_SEC) {
      /* 剩下的时间凑不满一轮（一轮最短也??GPS_CONT_INTERVAL_SEC 秒）??
       * 不再空等，直接结束连续定位，回到正常定时调度（该休眠就休眠） */
      printf("[CONT] 结束\r\n");
      break;
    }

    /* 把本轮补齐到 GPS_CONT_INTERVAL_SEC 秒：搜星只用 10 秒也要占满，
     * 搜星耗时超过它则本轮自然以搜星耗时为准，不再额外等待。
     * 成功轮：GNSS_WAKE_Pin(PB1) 拉低进 Standby 省电（PB15 仍上电，RTC 保持）；
     * 失败轮：保持 Full on，让模块继续跟踪卫星争取下轮定位。
     * 等待期间持续跑 gpsTask() 排空环形缓冲，避免丢 NMEA。 */
    intervalMs = (uint32_t)GPS_CONT_INTERVAL_SEC * 1000u;
    slotElapsedMs = HAL_GetTick() - slotStart;
    if (hasFix && (slotElapsedMs + GPS_CONT_WAKE_LEAD_MS) < intervalMs) {
      HAL_GPIO_WritePin(GNSS_WAKE_GPIO_Port, GNSS_WAKE_Pin, GPIO_PIN_RESET);
      gpsFixValid = 0;   /* 待机期间旧坐标不算新鲜，下轮必须重新定位 */
      gpsRd = gpsWr;     /* 丢弃待机前残留的 NMEA，避免下轮误判已定位 */
      gpsLineLen = 0;
      standbyThisSlot = 1;
      printf("[CONT] 有坐标，间隔期 GPS 待机\r\n");
    }

    Safety_Begin(STAGE_TRACK_WAIT, intervalMs + 2000u);
    while ((HAL_GetTick() - slotStart) < intervalMs) {
      if (standbyThisSlot &&
          (intervalMs - (HAL_GetTick() - slotStart)) <= GPS_CONT_WAKE_LEAD_MS) {
        HAL_GPIO_WritePin(GNSS_WAKE_GPIO_Port, GNSS_WAKE_Pin, GPIO_PIN_SET);
        standbyThisSlot = 0;
        printf("[CONT] 提前%lus唤醒 GPS\r\n",
               (unsigned long)(GPS_CONT_WAKE_LEAD_MS / 1000u));
      }
      if (txGuardDue(rtc_read_counter())) return everFixed;
      gpsTask();
      wdg_feed();
      HAL_Delay(100);
    }
    /* 兜底：搜索超时导致间隔循环被跳过时，下轮前也恢复 Full on */
    if (standbyThisSlot) {
      HAL_GPIO_WritePin(GNSS_WAKE_GPIO_Port, GNSS_WAKE_Pin, GPIO_PIN_SET);
      standbyThisSlot = 0;
    }
  }

  if (everFixed)
    printf("[CONT] 结束: 共%lu轮，曾定位\r\n",
           (unsigned long)rounds);
  else
    printf("[CONT] 结束: 共%lu轮，未定位\r\n",
           (unsigned long)rounds);

  return everFixed;
}

static void markPeriodicReport(void)
{
  periodicLastRtc = rtc_read_counter();
  periodicSeen = 1u;
}

/**
  * @brief  计算下次上报时间
  * @note   已对时：基于时隙调度，nextTx = 下一??slot 边界（休眠时保持??RAM??
  *         未对时：nextTx = 当前 boot seconds + 间隔（重启后重新计算??
  */
static void calcNextTxTime(void)
{
  uint32_t intervalSec = getConfigIntervalSec();
  uint32_t nowTs = getCurrentTimestamp();
  if (fastStartRounds > 0u && intervalSec > 60u) intervalSec = 60u;
  if (timeSynced) {
    uint32_t slotOffset = getSlotOffsetSec(intervalSec);
    uint32_t nowSec = nowTs % 86400u;
    uint32_t minWait = 1u, earliest, day, tod, slot;
    if (periodicSeen) {
      uint32_t elapsed = rtc_read_counter() - periodicLastRtc;
      if (elapsed < intervalSec / 2u) minWait = intervalSec / 2u - elapsed;
    }
    /* Nearest own slot at/after the minimum spacing, anchored to each day.
     * RTC elapsed is independent of forward/backward network time corrections. */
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
  printf("[SCHED] 下次=%lu 等待=%lus\r\n", (unsigned long)nextTxTimestamp,
         (unsigned long)(nextTxTimestamp - nowTs));
}

/**
 * @brief  对时成功后的调度决策（卫星授??/ SYN_TIME 两条路径共用??
 * @note   首次开机场景：本机还没发过任何 LoRa 帧（tx_count==0）时??
 *         开机的"立即上报"会被授时抢先重算掉（授时发生在首次上报之前，
 *         calcNextTxTime ??nextTxTimestamp 推到了一个周期之后）??
 *         这里补救：立即补报一次时间帧，让云端第一时间拿到本机时间状态；
 *         上报??OnMaster 末尾再正常消耗快速轮配额并计算休眠时间??
 *         非首次（tx_count>0，如等待期收到对时）??按原逻辑重算下次时间
 */
static void scheduleAfterSync(void)
{
  /* Do not charge a wall-clock jump as elapsed link time. */
  linkLastRtc = rtc_read_counter();

  if (tx_count == 0) {
    nextTxTimestamp = getCurrentTimestamp();   /* 立即 ??主循环下一圈就上报 */
    printf("[SCHED] 首次对时，立即上报\r\n");
  } else {
    calcNextTxTime();
  }
}

/**
  * @brief  ??configStr 解析上报间隔（秒??
  * @note   configStr 格式: "30,0M,3t,6" ??第一个字??30 = 30 分钟 = 1800 ??
  *         取值范?? 1~60 分钟
  */
static uint32_t getConfigIntervalSec(void)
{
  uint32_t min = (uint32_t)atoi(configStr);
  static uint8_t warned = 0;   /* 容错钳位只提示一次，避免刷屏 */

  /* 容错保护：上报周期必须在 1~60 分钟（工作时内的上报节奏不允许超??1 小时）??
   * A 指令写入端会拒绝超范围值，这里再兜底一层：
   * Flash 里的历史数据 / 手工改写 / 字段损坏都钳到合法范??*/
  if (min == 0) {
    min = 1;                    /* 非数字或 0 ????1 分钟执行 */
    if (!warned) {
      warned = 1;
      printf("[CFG] 周期无效(0/非数字)，按1分钟\r\n");
    }
  } else if (min > 60) {
    if (!warned) {
      warned = 1;
      printf("[CFG] 周期 %lu 分钟>60，按60\r\n",
             (unsigned long)min);
    }
    min = 60;
  }
  return min * 60;
}

/* ---- 时间段编码：base62 双字????索引(0~275) ??当天整点区间 ----
 * 索引枚举当天所??起点 < 终点"的整点区间：
 *   起点 0~22, 终点 起点+1 ~ 23 (23 点即代表 24 ?? ??0~23 就是全天)
 *   总数 = 23+22+...+1 = 276, ??idx 0~275
 * 编号方式(三角枚举): idx = 前面所有起点的区间数之??+ (终点 - 起点 - 1)
 * 实例(标准 base62 字典):
 *   "0M" ??idx 22  ??00:00 ~ 24:00
 *   "1M" ??idx 84  ??03:00 ~ 22:00
 *   "3t" ??idx 241 ??15:00 ~ 17:00
 *   "3u" ??idx 242 ??15:00 ~ 18:00
 * @warning 字典顺序必须与下发方完全一致，否则解出来的时间会偏 */
static const char TIME_DICT[] =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

#define TIME_HOUR_END  23   /* 终点最大取值：23 即代??24:00 */

/**
  * @brief  ??configStr ??idx 段的原始字符串（到下一??',' 为止，idx ??0 起）
  * @note   时间段字段是 "0M" 这种双字符编码，不能??atoi（会被截断成 0??
  */
static void getConfigFieldStrFrom(const char *src, uint8_t idx,
                                  char *out, uint8_t outLen)
{
  const char *p   = src;
  const char *end;
  uint8_t i;

  out[0] = '\0';
  for (i = 0; i < idx; i++) {
    p = strchr(p, ',');
    if (p == NULL)
      return;
    p++;                     /* 跳过逗号本身 */
  }
  end = strchr(p, ',');
  if (end == NULL)
    end = p + strlen(p);
  if ((uint8_t)(end - p) >= outLen)
    end = p + outLen - 1;
  memcpy(out, p, (size_t)(end - p));
  out[end - p] = '\0';
}

static void getConfigFieldStr(uint8_t idx, char *out, uint8_t outLen)
{
  getConfigFieldStrFrom(configStr, idx, out, outLen);
}

/**
  * @brief  双字????索引（base62 解码??
  * @retval 0~275；字符不在字典中或长度不??2 时返??-1
  */
static int16_t twoCharToIndex(const char *s)
{
  const char *p0, *p1;

  if (s == NULL || s[0] == '\0' || s[1] == '\0')
    return -1;
  p0 = strchr(TIME_DICT, s[0]);
  p1 = strchr(TIME_DICT, s[1]);
  if (p0 == NULL || p1 == NULL)
    return -1;
  return (int16_t)((p0 - TIME_DICT) * 62 + (p1 - TIME_DICT));
}

/**
 * @brief  校验配置里的时间段字段（工作时段 / GPS 时段）是否合??
 * @param  f: 单个字段字符串（??getConfigFieldStr 按逗号切出??
 * @retval 1=合法, 0=非法
 * @note   合法 = 恰好 2 个字符，且都??base62 字典内??
 *         LoRa 空中乱码可能??"0M" 变成 "0"??0Mx"??0?" 之类??
 *         必须在写??Flash 前拦下，否则时段判断永远失效还难以排??
 */
static uint8_t configTimeFieldValid(const char *f)
{
  if (f == NULL)
    return 0;
  if (f[0] == '\0' || f[1] == '\0' || f[2] != '\0')
    return 0;                        /* ??/ 1 ??/ 3 位以??都非??*/
  if (strchr(TIME_DICT, f[0]) == NULL || strchr(TIME_DICT, f[1]) == NULL)
    return 0;                        /* 字符不在 base62 字典??*/
  return twoCharToIndex(f) >= 0 && twoCharToIndex(f) <= 275;
}

/**
  * @brief  索引 ??当天整点区间（三角枚举的解码??
  * @param[out] startHour 起点小时 0~22
  * @param[out] endHour   终点小时 起点+1~23??3 表示 24:00??
  * @retval 1=成功, 0=索引非法
  */
static uint8_t timeIdxToRange(int16_t idx, uint8_t *startHour, uint8_t *endHour)
{
  int16_t base = 0;
  uint8_t s;

  if (idx < 0 || idx > 275)
    return 0;

  for (s = 0; s < TIME_HOUR_END; s++) {
    int16_t cnt = (int16_t)(TIME_HOUR_END - s);   /* 该起点下的区间个??*/

    if (idx < base + cnt) {
      *startHour = s;
      *endHour   = (uint8_t)(s + 1 + (idx - base));
      return 1;
    }
    base += cnt;
  }
  return 0;
}

/**
  * @brief  工作时间段索引（configStr ??2 段："0M" ??22??
  */
static int16_t getConfigWorkStartIdx(void)
{
  char f[8];
  getConfigFieldStr(1, f, sizeof(f));
  return twoCharToIndex(f);
}

/**
  * @brief  GPS 自动上报时间段索引（configStr ??3 段："3t" ??241??
  */
static int16_t getConfigGpsEndIdx(void)
{
  char f[8];
  getConfigFieldStr(2, f, sizeof(f));
  return twoCharToIndex(f);
}

/**
  * @brief  当前是否处于 GPS 工作时间段（configStr ??3 段，??"3t" ??15:00~17:00??
  * @retval 1=在时间段?? 0=不在 / 未对??/ 字段非法
  * @note   未对时直接返??0：此??getTodaySecond() 是开机秒数，
  *         拿它判小时会落到错误时段，宁可不上报也不误唤??GPS
  */
static uint8_t isInGpsWorkWindow(void)
{
  return isInGpsWorkWindowAt(getCurrentTimestamp());
}

/**
 * @brief  指定时刻是否处于 GPS 工作时间段（configStr ??3 段）
 * @param  ts: Unix 时间戳（秒）；用于提前判??下次上报时刻"是否要搜??
 * @retval 1=在时间段?? 0=不在 / 未对??/ 字段非法
 * @note   未对时时返回 0（时间基准是开机秒数，判断无意义）
 */
static uint8_t isInGpsWorkWindowAt(uint32_t ts)
{
  uint8_t  s, e;
  uint32_t hour;

  if (!timeSynced)
    return 0;
  if (!timeIdxToRange(getConfigGpsEndIdx(), &s, &e))
    return 0;
  if (e == TIME_HOUR_END)
    e = 24;                          /* 23 表示 24:00 */

  hour = (ts % 86400u) / 3600u;
  return ((hour >= s) && (hour < e)) ? 1U : 0U;
}

/**
 * @brief  指定上报时刻是否??必须准点"??GPS 轮（类型 1??
 * @param  ts: 下次上报??Unix 时间??
 * @retval 1=准点 GPS 轮（上轮失败重试 / 该时刻在 GPS 时间段内??
 * @note   两类 GPS 轮的定位不同??
 *         1) 类型 1（本函数返回 1）：定时上报??*必须准点** —??提前搜星??
 *            到点无论有无坐标都发帧，时间点绝不允许后移；
 *         2) 类型 5（gpsWaitReport，gps 指令触发）：**不受时间约束** —??
 *            醒后现场搜星，搜多久算多久，上报时间可以后移到搜星结束，
 *            所以不参与提前量计算（返回 0??
 */
/* Low battery only restricts GPS; communication is always allowed. */
static uint8_t gpsBatteryOk(void)
{
  /* debug=1（默认）：调试模式忽略电量门槛，低电量也照常搜星；
   * debug=0：电量 < GPS_MIN_BATTERY_PCT 时禁止搜星（LoRa 通信不受影响） */
  if (debugEnabled)
    return 1u;
  return cachedBatteryPercent >= GPS_MIN_BATTERY_PCT;
}

static uint8_t gpsNeededTimelyAt(uint32_t ts)
{
  if (!gpsBatteryOk() || gpsWaitReport)
    return 0;                        /* 类型5：gps 不受约束，现场搜 */
  return isInGpsWorkWindowAt(ts);
}

/* Deep-sleep preparation is bounded; a failed preparation must not be silent. */
static void loraSleep(void)
{
  if (!loraInitialized) return; /* Already asleep, or held in reset at boot. */
  if (rf_deepsleep() != RF_OK) Safety_Reset(RESET_RADIO);
  loraInitialized = 0u;
}

/* Link health: valid protocol traffic, monotonic work-time accumulation. */
#define WDG_SEG_SEC 3u

static void wdg_init(void) { Safety_Init(); }

static void wdg_feed(void) { Safety_Feed(); }


static void linkNoteValid(void)
{
  linkSilentSec = 0u;
  linkRecoveryStep = 0u;
  linkLastRtc = rtc_read_counter();
  Safety_MarkLinkHealthy();
}

/* Count only the overlap with the configured work window, including sleep. */
static uint32_t workElapsed(uint32_t endTs, uint32_t elapsed)
{
  uint8_t sh, eh;
  uint32_t beginTs, total = 0u;
  if (!timeSynced) return elapsed;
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

static void linkSilenceCheck(void)
{
  uint32_t now = rtc_read_counter(), elapsed;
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
  if (elapsed > 86400u) Safety_Reset(RESET_RTC);
  if (enabled && linkWasEnabled)
    linkSilentSec += workElapsed(getCurrentTimestamp(), elapsed);
  linkWasEnabled = enabled;
  if (linkSilentSec < LINK_SILENCE_REBOOT_SEC) return;
  linkSilentSec = 0u;
  if (!linkRecoveryStep) {
    /* First recover just the radio; retry at the existing scheduled slot. */
    linkRecoveryStep = 1u;
    if (loraInitialized) loraSleep();
    loraInitialized = 0u;
    printf("[LINK] 工作时段静默超%lus，下个时隙重初始化射频\r\n", (unsigned long)LINK_SILENCE_REBOOT_SEC);
  } else {
    Safety_Reset(RESET_LINK);
  }
}

/**
  * @brief  打印当前生效的两个时间段（工作时??/ GPS 上报时间??
  * @param  tag: 行首前缀，用于区分场景（启动??/ 收到新配置时??
  * @note   时段判断每次都是??configStr 实时解析的，所以收??A 指令更新配置??
  *         **立即生效**，不存在"要重新加??的问题，这里只是把结果打出来核对
  */
static void printTimeWindows(const char *tag)
{
  uint8_t s0, e0, s1, e1;
  if (timeIdxToRange(getConfigWorkStartIdx(), &s0, &e0) &&
      timeIdxToRange(getConfigGpsEndIdx(), &s1, &e1)) {
    printf("%s 工作=%u-%u GPS=%u-%u\r\n", tag,
           s0, (e0 == TIME_HOUR_END) ? 24u : e0,
           s1, (e1 == TIME_HOUR_END) ? 24u : e1);
  } else {
    printf("%s 时间窗无效\r\n", tag);
  }
}

/**
  * @brief  ??deviceName 解析设备序号
  * @note   "v0-0" ??0, "v0-1" ??1, "v0-27" ??27
  *         格式: "vX-Y" ??'-' 后面的数??
  */
static uint8_t getDeviceIndex(void)
{
  char *dash = strchr(deviceName, '-');
  if (dash != NULL) {
    return (uint8_t)atoi(dash + 1);
  }
  return 0;
}

/**
  * @brief  计算本设备在上报周期中的时隙偏移（秒??
  * @note   公式: deviceIndex / deviceCount * intervalSec
  *         总台??deviceCount 默认 30，可??devicecount 指令下发??~60，持久化??
  *         ?? v0-27, 30 ?? 30 分钟周期 ??27/30*1800 = 1740 ??
  * @note   序号超出总台数时??deviceCount 取模绕回，保证偏移仍落在本周期内??
  *         否则 offset 会超??intervalSec，时隙滑到下一个周期去
  */
static uint32_t getSlotOffsetSec(uint32_t intervalSec)
{
  uint8_t  index = getDeviceIndex();

  if (deviceCount == 0)          /* 防御：不会发生（加载/指令都已保证 >=1??*/
    return 0;

  index = (uint8_t)(index % deviceCount);
  return (uint32_t)index * intervalSec / deviceCount;
}

/* ================= RTC：STOP 深度休眠的时间基??=================
 * F1 ??RTC ??32 位秒计数器，STOP 模式下继续走，替??HAL_GetTick 做系统时钟??
 * 时钟源优??LSE(32.768k, ±20ppm)；板上无晶振则退 LSI(40k, 误差~1%)??
 * LSI 的偏差靠每轮上报后的 nettime 对时重新校准，不跨轮累计??
 * STOP 唤醒??= RTC 闹钟中断(EXTI line 17)；唤醒后系统时钟回落 HSI 8MHz??
 * 必须重新 SystemClock_Config() 才能恢复 72MHz 和外设波特率 */
static uint32_t rtcPrl = 32767;  /* 预分??1：LSE=32767，LSI=39999 */

/* wait (real ms, dog-fed) for flag bit(s) in an RCC reg to set.
 * REAL time base, not loop counts: loop counts scale with CPU speed
 * (288M loops ~= 28s @72MHz, far past the 10s IWDG - bit us hard) */
static uint8_t rcc_wait_flag(volatile uint32_t *reg, uint32_t mask, uint32_t ms)
{
  uint32_t start = HAL_GetTick();
  while (!(*reg & mask)) {
    if ((uint32_t)(HAL_GetTick() - start) >= ms) return 0u;
    wdg_feed();
  }
  return 1u;
}

/* ??RTC 写操作完成（RTOFF=1??*/
static void rtc_wait_rtoff(void)
{
  uint32_t guard = 500000u;
  while (!(RTC->CRL & RTC_CRL_RTOFF) && --guard) { }
  if (!guard) Safety_Reset(RESET_RTC);
}

/* ??APB1 ??RTC 接口重新同步（RSF 置位??
 * @note  系统复位??STOP 唤醒后必须先??RSF，否则读 RTC 计数得到 0??*/
static void rtc_wait_rsf(void)
{
  uint32_t guard = 500000u;
  while (!(RTC->CRL & RTC_CRL_RSF) && --guard) { }
  if (!guard) Safety_Reset(RESET_RTC);
}

/* Re-sync APB shadow after STOP; high/low/high handles the carry race. */
static uint32_t rtc_read_counter(void)
{
  uint32_t high, low, high2;
  rtc_wait_rtoff();
  RTC->CRL &= (uint16_t)~RTC_CRL_RSF;
  (void)RTC->CRL;
  rtc_wait_rsf();
  high = RTC->CNTH;
  low = RTC->CNTL;
  high2 = RTC->CNTH;
  if (high != high2) low = RTC->CNTL;
  low |= high2 << 16;
  Safety_CheckRtc(low);
  return low;
}

/* ??RTC 标志（ALRF/SECF??
 * @note  RM0008 要求：写 0 清标志后必须紧跟一次读操作??
 *        且写前必须等 RTOFF=1（实测缺失尾读会导致 ALRF 后续无法置位??*/
static void rtc_clear_alarm_flag(void)
{
  rtc_wait_rtoff();
  RTC->CRL &= (uint16_t)~(RTC_CRL_ALRF | RTC_CRL_SECF);
  (void)RTC->CRL;
}

/* 设置闹钟（绝??RTC 秒）
 * @note  20+ 轮硬件实测结论（本芯片批次）??
 *        1) ALRIE=1 会抑??ALRF 置位??EXTI17 事件，ALRIE 必须保持 0??
 *           （ALRIE=0 ??ALRF 置位本身就能产生 EXTI17 事件??
 *        2) 清标志必????RTOFF ????0 ??尾读"，见 rtc_clear_alarm_flag
 *        3) STOP 唤醒不用 WFI+NVIC（实测不醒），用 WFE+EXTI17 事件，见
 *           enterStopUntil */
static void rtc_set_alarm(uint32_t alarmSec)
{
  rtc_wait_rtoff();
  RTC->CRL |= RTC_CRL_CNF;              /* 进入配置模式 */
  RTC->ALRH = (uint16_t)(alarmSec >> 16);
  RTC->ALRL = (uint16_t)(alarmSec & 0xFFFFU);
  RTC->CRL &= (uint16_t)~RTC_CRL_CNF;   /* 退出配置模??*/
  (void)RTC->CRL;                       /* 尾读 */
  rtc_wait_rtoff();
  RTC->CRH &= (uint16_t)~RTC_CRH_ALRIE; /* 确保 ALRIE=0（见函数头注释） */
}

/* 确保所??RTC 时钟源正在运行：
 * RTCSEL 在备份域（掉电保持），但 LSI 使能位在主电源域、每次上??0??
 * 若备份域已??LSI 而本不上电没重开 LSI，RTC 将无时钟、计数恒 0 */
static void rtc_ensure_clock_running(void)
{
  if ((RCC->BDCR & RCC_BDCR_RTCSEL) == RCC_BDCR_RTCSEL_LSE) {
    if (!rcc_wait_flag(&RCC->BDCR, RCC_BDCR_LSERDY, 500u)) Safety_Reset(RESET_RTC);
  } else {
    RCC->CSR |= RCC_CSR_LSION;
    if (!rcc_wait_flag(&RCC->CSR, RCC_CSR_LSIRDY, 500u)) Safety_Reset(RESET_RTC);
  }
}

/* RTC 初始化：备份??+ 时钟??+ 预分??+ 闹钟中断
 * 备份域已配置过（软件复位/唤醒）则保留计数，不破坏时间 */
static void rtc_init(void)
{
  uint32_t before, start;
  Safety_Begin(STAGE_RTC, 8000u);
  /* RAM sync anchors are lost at reset; always rebuild RTC, keep diagnostics. */
  Safety_ResetBackupDomain();
  if (!Safety_UseLsi()) {
    RCC->BDCR |= RCC_BDCR_LSEON;
    if (rcc_wait_flag(&RCC->BDCR, RCC_BDCR_LSERDY, 4000u)) {
      rtcPrl = 32767u;
      RCC->BDCR |= RCC_BDCR_RTCSEL_LSE;
    }
  }
  if (!(RCC->BDCR & RCC_BDCR_RTCSEL)) {
    RCC->BDCR &= ~RCC_BDCR_LSEON;
    RCC->CSR |= RCC_CSR_LSION;
    if (!rcc_wait_flag(&RCC->CSR, RCC_CSR_LSIRDY, 500u)) Safety_Reset(RESET_RTC);
    rtcPrl = 39999u;
    RCC->BDCR |= RCC_BDCR_RTCSEL_LSI;
  }
  RCC->BDCR |= RCC_BDCR_RTCEN;
  rtc_ensure_clock_running();
  RTC->CRL &= (uint16_t)~RTC_CRL_RSF;
  rtc_wait_rsf();
  rtc_wait_rtoff();
  RTC->CRL |= RTC_CRL_CNF;
  RTC->PRLH = (uint16_t)(rtcPrl >> 16);
  RTC->PRLL = (uint16_t)rtcPrl;
  RTC->CNTH = 0u;
  RTC->CNTL = 0u;
  RTC->CRL &= (uint16_t)~RTC_CRL_CNF;
  (void)RTC->CRL;
  rtc_wait_rtoff();
  RTC->CRH = 0u; /* Keep the board-tested ALRIE=0 WFE event path. */
  rtc_clear_alarm_flag();
  EXTI->PR = EXTI_PR_PR17;
  EXTI->RTSR |= EXTI_RTSR_TR17;
  EXTI->EMR |= EXTI_EMR_MR17;
  EXTI->IMR &= ~EXTI_IMR_MR17;
  /* An asserted RDY bit alone is insufficient: verify actual counter motion. */
  before = rtc_read_counter();
  start = HAL_GetTick();
  while (rtc_read_counter() == before) {
    if ((uint32_t)(HAL_GetTick() - start) >= 1600u) Safety_Reset(RESET_RTC);
    wdg_feed();
  }
  Safety_Begin(STAGE_MAIN, 15000u);
}

/* 进入 STOP 深度休眠，直到时间到??wakeTs
 * @param wakeTs: Unix 时间戳；未对时时??RTC 计数秒（两者此时同域）
 * @note  已对时后必须先把 Unix 时间戳换算回 RTC 计数??
 *        （RTC 计数 ??Unix 时间戳，直接比较会把闹钟设到几十年后！）??
 *        唤醒机制 = WFE + EXTI17 事件（实测本芯片 WFI+NVIC 唤醒不醒）；
 *        唤醒后时钟回??HSI 8MHz、SysTick 停走??
 *        由调用方判断到点??SystemClock_Config() 恢复 */
static void enterStopUntil(uint32_t wakeTs)
{
  static uint8_t firstWindowDone = 0;
  uint32_t rtcNow, wakeRtc = wakeTs;

  /* Post-reset flashing window: hold awake 10s right before the FIRST
   * STOP entry so SWD can attach and re-flash (debug port is dead in
   * STOP). One-shot: later STOPs (and STOP wakes) skip it. Runs on every
   * entry path including the boot-fault backoff sleep. Two hard rules:
   *   1. feed the 10s IWDG throughout the wait (blind 10s delay = bite);
   *   2. finish BEFORE rtcNow is sampled below - a stale baseline makes
   *      the first STOP segment look like an RTC overrun (V2.2.6 bug:
   *      reset=RTC at stage=STOP, exactly 10s after the backoff print). */
  if (!firstWindowDone && !Safety_HadFault()) {
    uint32_t i;

    firstWindowDone = 1;
    Safety_Begin(STAGE_MAIN, 30000u);   /* re-arm deadline for the window */
    for (i = 0u; i < 100u; i++) {       /* 100 x 100ms = 10s, IWDG fed */
      wdg_feed();
      HAL_Delay(100u);
    }
  }
  rtcNow = rtc_read_counter();
  uint32_t savedCtrl, savedRadioIrq, savedGpsIrq;
  if (timeSynced) {
    uint32_t realDelta = wakeTs - syncedTimestamp;
    uint32_t localDelta = realDelta;
    if (driftConverged && rtcDriftPerHour && realDelta < 0x80000000u)
      localDelta = (uint32_t)((uint64_t)realDelta *
                   (uint32_t)(3600 + rtcDriftPerHour) / 3600u);
    wakeRtc = syncedRtcSec + localDelta;
  }
  wakeRtc = txBoundWake(rtcNow, wakeRtc);
  if ((int32_t)(wakeRtc - rtcNow) <= 1) return;
  /* GPS is off and radio is asleep here. Noise must not keep waking the CPU. */
  savedRadioIrq = NVIC_GetEnableIRQ(EXTI2_IRQn);
  savedGpsIrq = NVIC_GetEnableIRQ(USART3_IRQn);
  HAL_NVIC_DisableIRQ(EXTI2_IRQn);
  HAL_NVIC_DisableIRQ(USART3_IRQn);
  savedCtrl = SysTick->CTRL;
  SysTick->CTRL = 0u;
  SCB->ICSR = SCB_ICSR_PENDSTCLR_Msk;
  LowPower_PrepareStop();
  while ((int32_t)(wakeRtc - rtcNow) > 0) {
    uint32_t target = ((uint32_t)(wakeRtc - rtcNow) > WDG_SEG_SEC) ?
                       rtcNow + WDG_SEG_SEC : wakeRtc;
    uint32_t after;
    rtc_clear_alarm_flag();
    EXTI->PR = EXTI_PR_PR17;
    /* Drain stale events BEFORE arming, so an arriving alarm cannot be lost
     * by HAL's SEV/WFE/WFE sequence after the last deadline check. */
    __SEV();
    __WFE();
    rtc_set_alarm(target);
    Safety_PrepareStop();
    for (;;) {
      after = rtc_read_counter();
      if ((int32_t)(after - target) >= 0) break;
      MODIFY_REG(PWR->CR, PWR_CR_PDDS | PWR_CR_LPDS, PWR_CR_LPDS | PWR_CR_CWUF);
      SCB->SCR |= SCB_SCR_SLEEPDEEP_Msk;
      __DSB();
      __WFE();
      __ISB();
      SCB->SCR &= ~SCB_SCR_SLEEPDEEP_Msk;
      /* Spurious wake: no feed; RTC must reach the armed deadline first. */
    }
    if ((uint32_t)(after - rtcNow) > WDG_SEG_SEC + 2u) Safety_Reset(RESET_RTC);
    rtcNow = after;
    rtc_clear_alarm_flag();
    EXTI->PR = EXTI_PR_PR17;
    Safety_AfterStop();
  }
  LowPower_AfterStop();
  SystemCoreClockUpdate(); /* STOP wakes on HSI; make SysTick valid at 8 MHz. */
  if (HAL_InitTick(TICK_INT_PRIORITY) != HAL_OK) Safety_Reset(RESET_INIT);
  if (!(savedCtrl & SysTick_CTRL_TICKINT_Msk)) HAL_SuspendTick();
  __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_2);
  HAL_NVIC_ClearPendingIRQ(EXTI2_IRQn);
  if (savedRadioIrq) HAL_NVIC_EnableIRQ(EXTI2_IRQn);
  if (savedGpsIrq) HAL_NVIC_EnableIRQ(USART3_IRQn);
  Safety_Begin(STAGE_MAIN, 15000u);
}

/**
  * @brief  获取当前"当天秒数"
  * @note   未同步时：把开机当??00:00，返回开机秒??
  *         已同步后：返回真实时间戳 % 86400
  */
static uint32_t getTodaySecond(void)
{
  return getCurrentTimestamp() % 86400;
}

/**
  * @brief  获取当前完整时间戳（基准 = RTC 秒计数器??
  * @note   未同步时返回 RTC 计数本身（开机秒数）??
  *         已同步后 = 对时时间??+ RTC 走过的秒数（STOP 期间也连续）??
  *         偏差收敛后（driftConverged）再做晶振补偿：本地走了 L 秒??
  *         偏差 d ??小时时真实过??L*3600/(3600+d) ??—??本机时间
  *         回到真实轴，帧内时间??时段判定/网格计算全部自动正确??
  *         int64 中间量：RTC 累计可达数百万秒，??600 会超 uint32
  */
static uint32_t getCurrentTimestamp(void)
{
  uint32_t localDelta, rtcNow = rtc_read_counter();
  if (!timeSynced) return rtcNow;
  localDelta = rtcNow - syncedRtcSec;
  if (driftConverged && rtcDriftPerHour)
    return syncedTimestamp + (uint32_t)((uint64_t)localDelta * 3600u /
                             (uint32_t)(3600 + rtcDriftPerHour));
  return syncedTimestamp + localDelta;
}

/**
  * @brief  判断闰年
  */
static uint8_t isLeapYear(uint16_t year)
{
  return ((year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)) ? 1 : 0;
}

/**
  * @brief  ??Unix 时间戳格式化??"YYYY-MM-DD HH:MM:SS"
  */
static void formatTimestamp(uint32_t ts, char *buf, uint8_t len)
{
  uint32_t sec = ts % 60; ts /= 60;
  uint32_t min = ts % 60; ts /= 60;
  uint32_t hour = ts % 24; ts /= 24;

  uint16_t year = 1970;
  uint8_t month = 1;
  uint8_t day = 1;

  while (1) {
    uint16_t days_in_year = isLeapYear(year) ? 366 : 365;
    if (ts < days_in_year) break;
    ts -= days_in_year;
    year++;
  }

  uint8_t days_in_month[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
  if (isLeapYear(year)) days_in_month[1] = 29;

  while (month <= 12) {
    if (ts < days_in_month[month - 1]) break;
    ts -= days_in_month[month - 1];
    month++;
  }
  day = ts + 1;

  snprintf(buf, len, "%04d-%02d-%02d %02d:%02d:%02d",
           year, month, day, hour, min, sec);
}

/**
 * @brief  Unix 时间????年份（用于对时有效性校验）
 * @note   ts=0 ??1970；uint32 最大值约对应 2106 年，循环不会??
 */
static uint16_t timestampYear(uint32_t ts)
{
  uint32_t days = ts / 86400u;
  uint16_t year = 1970;

  while (days >= (isLeapYear(year) ? 366u : 365u)) {
    days -= isLeapYear(year) ? 366u : 365u;
    year++;
  }
  return year;
}

/**
 * @brief  NMEA 坐标 ddmm.mmmm / dddmm.mmmm ??十进制度 ×1e5
 * @param  v:   原始字段，如 "2629.5800"
 * @param  dir: 'N'/'S'/'E'/'W'，南纬和西经取负
 * @retval ??×1e5（如 26.493 ??264930）；格式异常返回 0
 * @note   纯整数实现，避免拉入浮点解析库：度??e5 = deg×1e5 + 分??e4/6
 */
static int32_t nmeaToDeg(const char *v, char dir)
{
  const char *dot = strchr(v, '.');
  int32_t    deg = 0;
  uint32_t   minE4 = 0;   /* ??×1e4，如 29.58 ????295800 */
  uint32_t   mul = 100000;
  int32_t    d;

  if (dot == NULL || dot - v < 3)
    return 0;

  /* 整数部分去掉??2 位即??*/
  {
    uint8_t nd = 0;

    while (v < dot - 2) {
      /* >4 integer digits = garbled line: lat/lng max is 3 (180 deg),
       * reject to avoid int32 overflow on absurd EMI-noise input */
      if (*v < '0' || *v > '9' || ++nd > 4)
        return 0;
      deg = deg * 10 + (*v++ - '0');
    }
  }
  v = dot - 2;          /* 分钟整数部分 2 ??*/
  for (d = 0; d < 2; d++) {
    if (*v < '0' || *v > '9')
      return 0;
    minE4 += (uint32_t)(*v++ - '0') * mul;
    mul /= 10;
  }
  if (*v == '.')
    v++;
  while (mul && *v >= '0' && *v <= '9') {  /* 分钟小数部分 */
    minE4 += (uint32_t)(*v++ - '0') * mul;
    mul /= 10;
  }

  d = (int32_t)deg * 100000 + (int32_t)((minE4 + 3) / 6);  /* +3 四舍五入 */
  if (dir == 'S' || dir == 'W')
    d = -d;
  return d;
}

/**
 * @brief  把 ×1e5 定点整数转成 "[-]dd.ddddd" 字符串（等价 %.5f，固定 5 位小数）
 */
static void deg1e5ToStr(int32_t v, char *buf)
{
  uint32_t a = (v < 0) ? (uint32_t)(-v) : (uint32_t)v;

  if (v < 0)
    *buf++ = '-';
  snprintf(buf, 14, "%lu.%05lu",
           (unsigned long)(a / 100000UL), (unsigned long)(a % 100000UL));
}

/**
 * @brief  解析 "26.52958" / " -26.52958" 为 ×1e5 定点整数（跳过前导空格，四舍五入）
 * @retval 1=成功, 0=格式非法
 */
static uint8_t parseDeg1e5(const char *s, int32_t *out)
{
  int32_t  sign = 1, deg = 0;
  uint32_t frac = 0, fracMul = 10000;
  uint8_t  seenDigit = 0;

  while (*s == ' ')
    s++;
  if (*s == '-') { sign = -1; s++; }
  else if (*s == '+') s++;

  while (*s >= '0' && *s <= '9') {
    deg = deg * 10 + (*s++ - '0');
    seenDigit = 1;
  }
  if (*s == '.') {
    s++;
    while (*s >= '0' && *s <= '9') {
      if (fracMul) {
        frac += (uint32_t)(*s - '0') * fracMul;
        fracMul /= 10;
        if (fracMul == 0 && s[1] >= '5' && s[1] <= '9')
          frac++;   /* ??6 位小数四舍五??*/
      }
      s++;
    }
  }
  if (!seenDigit)
    return 0;
  while (*s == ' ')
    s++;
  if (*s != '\0' && *s != ',')
    return 0;

  *out = sign * ((int32_t)deg * 100000 + (int32_t)frac);
  return 1;
}

/**
 * @brief  取 NMEA 语句里第 n 个逗号分隔字段（n 从 1 开始，即第 1 个逗号之后）
 * @note   字段尾遇 ',' 或 '*'（校验和起始）即结束
 */
static uint8_t nmeaField(const char *line, uint8_t n, char *dst, uint8_t dstLen)
{
  const char *p = line;
  uint8_t i = 0;

  dst[0] = '\0';
  while (n > 0) {
    p = strchr(p, ',');
    if (p == NULL)
      return 0;
    p++;
    n--;
  }
  while (*p != '\0' && *p != ',' && *p != '*' && i < dstLen - 1)
    dst[i++] = *p++;
  dst[i] = '\0';

  return (i > 0);
}

/**
 * @brief  解析一??NMEA 语句并打??
 * @note   支持 GGA（定位质??经纬??海拔/卫星数）??RMC（日??速度??
 *         $GPxxx / $GNxxx / $GBxxx 三种前缀都认，兼??GPS/北斗/多模合一模块
 */
static void parseNmeaLine(char *line)
{
  if (strlen(line) < 10u || line[6] != ',' || !gpsChecksum(line)) return;
  ++gpsNmeaCount;
  if (!strncmp(line + 3, "GSV", 3) || !strncmp(line + 3, "GSA", 3)) {
    gpsObserve(&gpsSignal, line, HAL_GetTick());
    return;
  }
  /* @note 不再打印 NMEA 原始语句：搜星期间的观察改由 gpsPrintSearchStatus()
   *       每秒输出一行状态（坐标/年份/可靠??卫星??已搜时长/时间??*/

  /* ---- GGA: 时间、定位质量、经纬度、海拔、卫星数 ---- */
  if (!strncmp(line, "$GPGGA", 6) || !strncmp(line, "$GNGGA", 6) ||
      !strncmp(line, "$GBGGA", 6) || !strncmp(line, "$BDGGA", 6)) {
    char utc[12], lat[16], latDir[4], lng[16], lngDir[4];
    char qual[4], sats[4];

    nmeaField(line, 1, utc, sizeof(utc));
    nmeaField(line, 2, lat, sizeof(lat));
    nmeaField(line, 3, latDir, sizeof(latDir));
    nmeaField(line, 4, lng, sizeof(lng));
    nmeaField(line, 5, lngDir, sizeof(lngDir));
    nmeaField(line, 6, qual, sizeof(qual));
    nmeaField(line, 7, sats, sizeof(sats));

    /* qual: 0=无效, 1=单点定位, 2=差分, 4=RTK固定, 5=RTK浮点 */
    gpsFix.sats = (uint8_t)atoi(sats);
    if (qual[0] && !qual[1] && strchr("1245", qual[0]) &&
        gpsCoordinate(lat, latDir, 0) && gpsCoordinate(lng, lngDir, 1)) {
      gpsFix.lat   = nmeaToDeg(lat, latDir[0]);
      gpsFix.lng   = nmeaToDeg(lng, lngDir[0]);
      gpsFixValid = (gpsFix.lat != 0 || gpsFix.lng != 0);
      gpsFixTick   = HAL_GetTick();   /* 刷新定位时间戳，供新鲜度判断 */
      (void)utc;                      /* 时间统一??RMC 的，这里不用 */
    } else {
      gpsFixValid  = 0;
    }
  }
  /* ---- RMC: 日期、地面速度（GGA 里没有） ---- */
  else if (!strncmp(line, "$GPRMC", 6) || !strncmp(line, "$GNRMC", 6)) {
    char status[4], spd[12], date[8], utc[16];

    nmeaField(line, 1, utc, sizeof(utc));     /* HHMMSS.sss */
    nmeaField(line, 2, status, sizeof(status));
    nmeaField(line, 7, spd, sizeof(spd));
    nmeaField(line, 9, date, sizeof(date));   /* DDMMYY */

    /* 时间/日期无论定位与否都更新：未定位时 RMC 仍带 UTC 时间??
     * "年份是否可信"这个判断就靠??*/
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
    (void)status;   /* 速度/海拔不再解析（未使用），避免拉入 atof 浮点??*/
    (void)spd;
  }
}

/**
 * @brief  当前是否持有"新鲜"的有效定位（供周期上报判断）
 * @note   光有 gpsFixValid 不够：若模块掉电或天线被遮挡导致不再输出 NMEA??
 *         gpsFixValid 会一直停??1，从而反复上报过期坐标??
 *         故要求最??GPS_FIX_TTL_MS 内刷新过一次??
 * @retval 1=可上报定?? 0=应回退到原时间??
 */
static uint8_t gpsFixFresh(void)
{
  if (!gpsFixValid)
    return 0;
  if (HAL_GetTick() - gpsFixTick > GPS_FIX_TTL_MS)
    return 0;
  return 1;
}

/**
 * @brief  GPS 任务：把环形缓冲里的字节拼成完整语句后解??
 * @note   在主循环里调用；ISR 只负责往环形缓冲塞字节??
 *         语句??'\n' 结尾，遇??'\r' 直接丢弃（NMEA ??CRLF）??
 *         若语句超??GPS_LINE_LEN 视为异常，丢弃并等待下一??'\n' 重新同步??
 */
static void gpsTask(void)
{
  /* 只在搜星(上电)期间处理 GPS 串口数据??
   * 断电状态下模块本应静默；当前硬件存在人为上拉常供电??
   * 这里统一丢弃字节，保证授??定位解析只发生在搜星窗口??
   * （之??PB15 电源通路接好，断电即真静默，此逻辑天然兼容??*/
  if (!gpsPowerState) {
    gpsRd = gpsWr;        /* 丢弃断电期间收到的所有字??*/
    gpsLineLen = 0;
    return;
  }

  while (gpsRd != gpsWr) {
    uint8_t b = gpsRing[gpsRd];
    gpsRd = (gpsRd + 1u) % GPS_RING_LEN;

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
      if (gpsLineLen < GPS_LINE_LEN - 1)
        gpsLine[gpsLineLen++] = (char)b;
      else
        gpsLineLen = 0;  /* 超长异常，丢弃重??*/
    }
  }

  /* 未定位时的心跳提示已取消：搜星期间的观察统一??gpsPrintSearchStatus()
   * 每秒一行状态取代，不再??等待定位...已收 xxx 字节" */

  /* 卫星授时兜底：本机还没对时且 GPS 给出可信日期 ??用一次卫星时??
   * （能走到这里必然处于搜星窗口，授时天然只发生在搜星过程中??*/
  gpsTrySyncFromSat();
  gpsSample(&gpsSignal, HAL_GetTick());
}

/**
 * @brief  GPS 日期时间(UTC) ??Unix 时间戳（秒）
 * @note   仅用??GPS 授时??970-01-01 起算；年范围限制??2026~2099 内无需优化
 */
static uint32_t gpsUtcToTimestamp(uint16_t year, uint8_t mon, uint8_t day,
                                  uint8_t hour, uint8_t minute, uint8_t second)
{
  uint32_t days = 0;
  uint16_t y;
  uint8_t  m;

  for (y = 1970; y < year; y++)
    days += isLeapYear(y) ? 366u : 365u;

  for (m = 1; m < mon; m++) {
    days += gpsDaysInMonth[m - 1];
    if ((m == 2) && isLeapYear(year))
      days += 1;                    /* 闰年 2 ??+1 ??*/
  }
  days += (uint32_t)(day - 1);

  return days * 86400u + (uint32_t)hour * 3600u
         + (uint32_t)minute * 60u + (uint32_t)second;
}

/**
 * @brief  GPS 卫星授时兜底（只??本机从未对时"时用一次）
 * @note   适用场景：设备上电后一直收不到集中??云端下发对时（SYN_TIME），
 *         但这次搜到了??—??卫星时间就是可信源，直接拿来对一次时??
 *         条件（全部满足才授时，任何一条不满足都直接返回）??
 *           1) timeSynced == 0  —??本机还没对过时；已对时后永不覆盖
 *              （服务器/微信端授时优先，卫星授时只是兜底??
 *           2) gpsFixValid == 1 —??本次已成功定位（避免拿无定位的乱日期??
 *           3) year > 2025      —??日期可信（模块冷启动默认日期??2000 左右??
 *         时区：RMC 输出 UTC??8 小时得北京时间，??SYN_TIME 时间戳同基准
 */
static void gpsTrySyncFromSat(void)
{
  uint32_t ts, nowTick;

  if (timeSynced)
    return;                         /* 已对时：不接收卫星授??*/
  if (!gpsFixValid)
    return;                         /* 没定位：日期不可??*/
  if (gpsFix.year <= 2025)
    return;                         /* 年份不对：模块日期未同步 */
  if (gpsFix.year > 2032)
    return;                         /* 年份越界：与对时校验规则一致，视为无效 */
  if (gpsFix.month < 1 || gpsFix.month > 12 || gpsFix.day < 1 || gpsFix.day > 31)
    return;                         /* 日期非法 */

  ts = gpsUtcToTimestamp(gpsFix.year, gpsFix.month, gpsFix.day,
                         gpsFix.hour, gpsFix.minute, gpsFix.second);
  ts += 8u * 3600u;                 /* UTC ??北京时间 */

  nowTick = rtc_read_counter();     /* RTC 秒（STOP 期间连续走） */

  /* ??SYN_TIME 首次对时一致：记录锚点，供后续晶振偏差计算 */
  anchorRtcSec    = nowTick;
  anchorTimestamp = ts;
  syncedTimestamp = ts;
  syncedRtcSec    = nowTick;
  timeSynced      = 1;

  {
    char cstBuf[20];

    /* Log the local time actually used for scheduling. */
    formatTimestamp(ts, cstBuf, sizeof(cstBuf));
    printf("[SYNC] GPS北京时间=%s\r\n", cstBuf);
  }

  /* 对时成功后按真实时间重算下次上报时间（首次开机则立即补报一次） */
  scheduleAfterSync();
}

/**
 * @brief  阻塞等待"新鲜的有效定??（用??gps 指令??
 * @note   此函数运行期间主循环不跑，必须自己反复调??gpsTask() 排空环形缓冲??
 *         否则永远拿不到新解析结果 —??这是本函数的核心，不能省
 * @param  minMs:     最短等待时间；即使一进来就有坐标也必须等够这么久
 *                    （给中继留够准备接收的时间，避免发太快丢帧）
 * @param  timeoutMs: 最长等待时间；HAL_GetTick 差值用无符号运算，
 *                    49 天回绕也能正确计??
 * @retval 1=拿到有效定位, 0=超时仍未定位
 */
static void gpsPrintSearchStatus(uint32_t elapsedMs)
{
  Sky sky;
  int valid = gpsSky(&gpsSignal, HAL_GetTick(), &sky);
  printf("[SKY] GSV=%d view=%u track=%u cn25=%u best=%u GSA=%u\r\n",
      valid, sky.visible, sky.tracked, sky.strong, sky.best, gpsSignal.gsaMode);
  char rtcBuf[24], latBuf[16], lngBuf[16];
  formatTimestamp(getCurrentTimestamp(), rtcBuf, sizeof(rtcBuf));
  deg1e5ToStr(gpsFix.lat, latBuf);
  deg1e5ToStr(gpsFix.lng, lngBuf);
  printf("[GPS] 定位=%u %s,%s 卫星=%u 耗时=%lus 收=%lu NMEA=%lu RTC=%s\r\n",
         (unsigned)gpsFixFresh(), latBuf, lngBuf, (unsigned)gpsFix.sats,
         (unsigned long)(elapsedMs / 1000u), (unsigned long)gpsRxCount,
         (unsigned long)gpsNmeaCount, rtcBuf);
}

/* 把一段搜星耗时计入"当天累计"。以 Unix 自然日分界，跨天自动清零。
 * 预搜、gps、连续跟踪的等待都由 gpsWaitForFix 统计，续搜由
 * gpsFinishExtension 统计，两者时间段不重叠，直接相加即可。 */
static void gpsAddSearchTime(uint32_t ms)
{
  uint32_t day = getCurrentTimestamp() / 86400u;
  if (gpsDaySearchDay != day) {
    gpsDaySearchDay = day;
    gpsDaySearchMs = 0;
  }
  gpsDaySearchMs += ms;
}

/* No-signal early-stop threshold: half of configured search time, min 2 min. */
static uint32_t gpsEmptyLimitMs(void)
{
  uint32_t half = gpsSearchMaxMs / 2u;
  return half > GPS_EMPTY_MS ? half : GPS_EMPTY_MS;
}

static uint8_t gpsWaitForFix(uint32_t minMs, uint32_t timeoutMs)
{
  if (!gpsBatteryOk()) return 0u;
  gpsNoSignalStop = 0;
  uint32_t startTick  = HAL_GetTick();
  uint32_t emptyLimit = gpsEmptyLimitMs();
  uint8_t retried = 0u;
  gpsNmeaCount = 0u;
  Safety_Begin(STAGE_GPS, timeoutMs + 3000u);
  uint32_t elapsed;
  uint32_t lastStatus = 0;   /* 上次打印状态行的时刻（相对 startTick 的毫秒数??*/

  printf("[GPS] 开始搜星，最短%lus 最长%lus..\r\n",
         (unsigned long)(minMs / 1000), (unsigned long)(timeoutMs / 1000));

  if (gpsPrintEn)
    gpsPrintSearchStatus(0);   /* 进入就先给一行，之后每秒刷新 */

  while (1) {
    gpsTask();                    /* 排空环形缓冲并解??NMEA */

    elapsed = HAL_GetTick() - startTick;

    /* ??1 秒刷新一行状态行（不再打??NMEA 原始语句??*/
    if (gpsPrintEn && ((elapsed - lastStatus) >= 1000)) {
      lastStatus = elapsed;
      gpsPrintSearchStatus(elapsed);
    }

    /* 先判"是否已满足上报条??，再判超??—??
     * 否则最后一刻刚好定上位，会被超时分支覆盖成失败 */
    if (elapsed >= minMs && gpsFixFresh()) {
      printf("[GPS] 定位成功@%lus(最短%lus)，上报\r\n",
             (unsigned long)(elapsed / 1000), (unsigned long)(minMs / 1000));
      gpsAddSearchTime(elapsed);
      return 1;
    }

    if (!gpsContTotalMin && gpsSignal.empty &&
        HAL_GetTick() - gpsSignal.emptySince >= emptyLimit) {
      gpsNoSignalStop = 1;
      printf("[GPS] no tracked satellite for %lus, stop early\r\n",
             (unsigned long)(emptyLimit / 1000u));
      gpsAddSearchTime(HAL_GetTick() - startTick);
      return 0;
    }
    if (gpsPreSearched &&
        getCurrentTimestamp() + RADIO_WAKE_LEAD_SEC >= nextTxTimestamp) break;
    if (elapsed >= timeoutMs || txGuardDue(rtc_read_counter()))
      break;

    /* No fix is not a UART fault. Retry only a completely silent module,
     * inside this round's original time and watchdog budgets. */
    if (!retried && !gpsRxCount && elapsed >= GPS_ZERO_RETRY_MS) {
      const uint32_t need = GPS_RESTART_OFF_MS + GPS_PWR_ON_DELAY_MS + 1000u;
      if (timeoutMs - elapsed >= need &&
          (!gpsPreSearched || nextTxTimestamp > getCurrentTimestamp() +
           RADIO_WAKE_LEAD_SEC + need / 1000u)) {
        retried = 1u;
        printf("[GPS UART] no bytes, power cycle 1/1\r\n");
        gpsPowerOff();
        wdg_feed();
        HAL_Delay(GPS_RESTART_OFF_MS);
        gpsPowerOn();
        continue;
      }
    }

    wdg_feed();
    HAL_Delay(100);
  }

  printf("[GPS] 搜星超时(%lus)，未定位\r\n",
         (unsigned long)(timeoutMs / 1000));
  gpsAddSearchTime(HAL_GetTick() - startTick);
  return 0;
}

/**
  * @brief  指令目标校验：fields[1] 是否本机设备??
  * @param  fields: 已按 '|' 切好的字段数组（fields[1]=目标, fields[2]=命令名）
  * @retval 1=是本机（执行指令?? 0=不是本机（已打印跳过原因??
  * @note   统一替代每个指令分支里重复的
  *         if (strcmp(fields[1], deviceName) == 0) { ... }
  *         else { printf("[CMD] xx: dst=... != me=..., skip"); }
  */
static uint8_t cmdIsForMe(char *fields[])
{
  if (strcmp(fields[1], deviceName) != 0) {
    printf("[CMD] %s: 目标=%s 非本机=%s，跳过",
           fields[2], fields[1], deviceName);
    return 0;
  }
  linkNoteValid();
  return 1;
}

/**
  * @brief  解析接收到的消息（按 '|' 分割字段??
  * @note   格式：MSG_TYPE|字段1|字段2|...|
  */
static void parse_rx_message(uint8_t *buf, uint8_t len)
{
  char *str = (char *)buf;
  char *fields[8] = {0};
  uint8_t field_count = 0;

  /* 收到任何 LoRa 数据（含乱码）都刷新链路活??—??哪怕解析失败，
   * 也说明中??信道在工作，链路沉默看门狗不应对这种情况重启 */
  /* Health is refreshed only after protocol/target validation below. */

  fields[field_count++] = str;
  for (uint8_t i = 0; i < len && field_count < 8; i++) {
    if (str[i] == '|') {
      str[i] = '\0';
      if (i + 1 < len)
        fields[field_count++] = &str[i + 1];
    }
  }

  if (field_count < 2) {
    printf("[RX] 无效帧(len=%d): %s\r\n", len, str);
    return;
  }

  uint8_t msg_type = atoi(fields[0]);

  switch (msg_type) {
    case MSG_TYPE_SYN_TIME:
      /* 4|timestamp|relayName  (verify-code field removed; SW CRC16 already
       * guarantees integrity, so no digit-sum check is needed) */
      if (field_count >= 2) {
        uint32_t recvTs = (uint32_t)atoi(fields[1]);
        uint32_t nowTick = rtc_read_counter();

        /* Invalid time guard: accept only year 1970..2032 */
        if (recvTs == 0 || timestampYear(recvTs) > 2032u) {
          printf("[SYNC] 时间戳=%lu 年份越界，忽略\r\n",
                 (unsigned long)recvTs);
          break;   /* 丢弃这条对时，锚??晶振偏差都不??*/
        }

        /* 晶振偏差计算（首次对时设为锚点，后续每次对时输出偏差）??
         * 本地间隔??RTC 秒：STOP 休眠期间 RTC 继续走，测的才是真实钟差 */
        /* ???м???????飺???????4 ?? = ?·??м???м?????CENTEN ??
         * deviceName???? UID ??????????????????ζ?????????м? ??
         * ????????????????? timeSynced ??"??ζ??"·??????ê??
         * ????????????????м???????в??????????????????*/
        {
          const char *rid = (field_count >= 3) ? fields[2] : "";
          if (lastSyncRelaySeen && strcmp(rid, lastSyncRelay) != 0) {
            printf("[Sync] 中继%s->%s，重新锚定\r\n",
                   lastSyncRelay[0] ? lastSyncRelay : "?",
                   rid[0] ? rid : "?");
            timeSynced = 0;
          }
          strncpy(lastSyncRelay, rid, sizeof(lastSyncRelay) - 1);
          lastSyncRelay[sizeof(lastSyncRelay) - 1] = '\0';
          lastSyncRelaySeen = 1;
        }

        if (timeSynced) {
          uint32_t localElapsedSec = nowTick - anchorRtcSec;
          uint32_t remoteElapsedSec = recvTs - anchorTimestamp;
          /* 直接用间隔差值计算偏差，避免绝对时间戳整数截??*/
          int64_t  driftSec = (int64_t)localElapsedSec - (int64_t)remoteElapsedSec;
          int32_t  driftPerHour = (remoteElapsedSec > 0)
              ? (int32_t)((int64_t)driftSec * 3600 / (int64_t)remoteElapsedSec)
              : 0;
          printf("[DRIFT] 采样=%ds/h\r\n", (int)driftPerHour);

          /* 收敛判定（含异常剔除）：
           * ??区间过短(<10分钟)不采??—??上报周期可设（含 1 分钟快速轮），
           *   区间越短测量噪声越大?? 秒对时抖动在 1 分钟区间=360??h??
           *   会淹??15??h 收敛阈并误触剔除线；且短周期漂移累积本来就小
           *   ?? 分钟??3.6 秒），无需补偿。短区间对时仍校准时间轴??
           *   刷新锚点，只是不产生偏差样本、不动补偿值；
           * ??偏差绝对值超 DRIFT_SAMPLE_MAX 视为中继自身授时错误，剔除；
           * ??连续两次可信样本????DRIFT_CONVERGE_TOL 才启用补偿；
           * ??收敛后：小变化静默更新，大变化暂不采用、等下次对时确认 */
          if (localElapsedSec < 600u) {
            printf("[DRIFT] 区间%lus过短，不采样\r\n",
                   (unsigned long)localElapsedSec);
          } else if (driftPerHour > DRIFT_SAMPLE_MAX ||
                     driftPerHour < -DRIFT_SAMPLE_MAX) {
            printf("[DRIFT] %ds/h异常，丢弃\r\n", (int)driftPerHour);
          } else if (!driftConverged) {
            int32_t diff = driftPerHour - lastDriftSample;

            if (diff < 0) diff = -diff;
            if (diff <= DRIFT_CONVERGE_TOL) {
              rtcDriftPerHour = driftPerHour;
              driftConverged  = 1;
              printf("[DRIFT] 已收敛，补偿%ds/h\r\n", (int)rtcDriftPerHour);
            } else {
              lastDriftSample = driftPerHour;
              printf("[DRIFT] 采样=%ds/h 未收敛\r\n", (int)driftPerHour);
            }
          } else {
            int32_t diff = driftPerHour - rtcDriftPerHour;

            if (diff < 0) diff = -diff;
            if (diff <= DRIFT_CONVERGE_TOL) {
              /* EMA smoothing: new=(3*cur+sample+2)/4, noise var /7,
               * no per-round alarm jump, tracking tau=4 syncs (2h) */
              rtcDriftPerHour = (3 * rtcDriftPerHour + driftPerHour + 2) / 4;
              printf("[DRIFT] EMA补偿%ds/h\r\n", (int)rtcDriftPerHour);
            } else
              lastDriftSample = driftPerHour;   /* 变化?? 暂不采用, 等下次确??*/
          }
        } else {
          /* 首次对时：记录锚??*/
          anchorRtcSec = nowTick;
          anchorTimestamp = recvTs;
          printf("[DRIFT] 锚定\r\n");
        }

        /* 补偿残差验证：本??含补??时间 vs 中绷新下发对时的差值??
         * 补偿正确时应接近 0~2 秒（链路延迟）——这就是补偿值的实时体检??
         * 且每次对时（含类??1 GPS 轮接收窗里的对时）都会用锚点间隔
         * 重测偏差并更新补偿值，补偿值随每次对时持续趋向正确 */
        if (timeSynced) {
          int32_t syncErr = (int32_t)(getCurrentTimestamp() - recvTs);
          printf("[SYNC] 残差=%ds\r\n", (int)syncErr);
        }

        linkNoteValid();
        syncedTimestamp = recvTs;
        syncedRtcSec = nowTick;
        timeSynced = 1;

        {
          char tsBuf[24];

          /* 本机此刻的时间（含日期），对时完成后立即生效 */
          formatTimestamp(getCurrentTimestamp(), tsBuf, sizeof(tsBuf));
          printf("[SYNC] 时间戳=%lu 当天=%lu 现在=%s\r\n",
                 (unsigned long)syncedTimestamp,
                 (unsigned long)getTodaySecond(), tsBuf);
        }
        /* 对时成功后重新计算下次上报时间（首次开机则立即补报一次） */
        scheduleAfterSync();
      }
      break;
    case MSG_TYPE_COM: /* 9: 指令  9|deviceId|cmd|value */
      if (field_count >= 3) {
        printf("[CMD] 收到 %s %s %s\r\n",
               fields[1], fields[2], field_count > 3 ? fields[3] : "");
        /* realyname: 9|v3-10|realyname|v3-11  ?? 本机改名
         * @note 新名最??5 字符（前缀2字符 + '-' + 2位序号，??v3-23）：
         *       设备名嵌在所有上报帧里，长了会把帧推??32 字节 */
        if (strcmp(fields[2], "ren") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            if (strlen(fields[3]) > 5) {
              printf("[CMD] ren 名字过长(%d字符)，上限5\r\n",
                     (int)strlen(fields[3]));
            } else {
              strncpy(deviceName, fields[3], sizeof(deviceName) - 1);
              deviceName[sizeof(deviceName) - 1] = '\0';
              saveDeviceNameToFlash(deviceName);
              printf("[CMD] 新设备名: %s\r\n", deviceName);
              if (debugEnabled) {
                snprintf(comAckCmd, sizeof(comAckCmd), "ren");
                snprintf(comAckVal, sizeof(comAckVal), "%s", deviceName);
                comAckNeedReport = 1;
              }
            }
          }
        }
        /* gps: 9|v0-0|gps|N  ?? 等待有效定位后上??GPS 坐标
         *   N=0（或参数非数字）：单次搜星上报一次就结束
         *   N>0                ：连续定??N 分钟，每轮至??GPS_CONT_INTERVAL_SEC ??
         * @note  这里只置标志，真正的等待/上报??OnMaster() 末尾执行??
         *        1) 阻塞搜星：最短 GPS_WAIT_MIN_MS(5秒 给中继留准备时间),
         *                    上限 GPS_WAIT_TIMEOUT_MS(4分钟)
         *        2) 首次??5|deviceName|lat,lng|（MSG_TYPE_UP_GPS，定位失败发 "0.0,0.0"）；
         *           之后没拿到坐标的重试轮改??1|...|（MSG_TYPE_GPS??
         *        3) calcNextTxTime() 重新算下次时????再进深度休眠
         *        不能在中??解析上下文里长时间等待，否则会堵死整个流??*/
        else if (strcmp(fields[2], "gps") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            if (!gpsBatteryOk()) {
              printf("[GPS] 电量低(%d%%)，跳过搜星\r\n", (int)cachedBatteryPercent);
              break;
            }
            int mins = atoi(fields[3]);        /* atoi 自动跳过前导空格 */

            if (mins < 0)
              mins = 0;
            if ((unsigned int)mins > (unsigned int)GPS_CONT_MAX_MIN) {
              mins = GPS_CONT_MAX_MIN;
              printf("[CMD] gps: 分钟越界，钳到%d\r\n",
                     GPS_CONT_MAX_MIN);
            }

            gpsContTotalMin = (uint16_t)mins;
            gpsWaitReport = 1;

            if (mins > 0)
              printf("[CMD] gps: 连续%d分钟，每轮>=%us\r\n",
                     mins, (unsigned int)GPS_CONT_INTERVAL_SEC);
            else
              printf("[CMD] gps: 单次(0，常规%lus)\r\n",
                     (unsigned long)(gpsSearchMaxMs / 1000u));

            /* debug=1：收到即回 8|dev|gps|N|计数|，不必等搜完星的类型5 */
            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "gps");
              snprintf(comAckVal, sizeof(comAckVal), "%u", gpsContTotalMin);
              comAckNeedReport = 1;
            }
          }
        }
        /* sendmode: 9|v0-0|sendmode|1  ?? 预留：原??GPS 工作模式控制逻辑已移??
         * （GPS 电源现在??PB15 在搜星流程里自动控制??
         * 保留本分支占位，后续在此追加新功??*/
        /* sendmode: 9|v0-0|sendmode|N  → 模式值存 Flash（0~255），掉电保持，
         * 上电默认 0。当前仅存储（供后续功能读取），不触发其他动作 */
        else if (strcmp(fields[2], "mode") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int m = atoi(fields[3]);

            if (m < 0)
              m = 0;
            if (m > 255)
              m = 255;
            sendModeVal = (uint8_t)m;
            saveRuntimeSettings();
            printf("[CMD] mode=%u (saved flash)\r\n", sendModeVal);
            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "mode");
              snprintf(comAckVal, sizeof(comAckVal), "%u", sendModeVal);
              comAckNeedReport = 1;
            }
          }
        }
        /* debug: 9|v0-0|debug|0|1 → debug 标志写入 Flash（默认 0），掉电保持。
         * 仅接受 0/1，其他值拒收且不写 Flash */
        else if (strcmp(fields[2], "dbg") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int d = atoi(fields[3]);
            if (d == 0 || d == 1) {
              debugEnabled = (uint8_t)d;
              saveRuntimeSettings();
              printf("[CMD] dbg=%u (saved flash)\r\n", debugEnabled);
              /* debug|0 也回确认帧：用执行后的值，云端可确认已切出 debug 模式 */
              snprintf(comAckCmd, sizeof(comAckCmd), "dbg");
              snprintf(comAckVal, sizeof(comAckVal), "%u", debugEnabled);
              comAckNeedReport = 1;
            } else {
              printf("[CMD] dbg 参数非法(%s)，仅接受 0/1\r\n", fields[3]);
            }
          }
        }
        /* devicecount: 9|v0-0|devicecount|30  ?? 设置分时隙上报的子设备总台??
         * 时隙偏移 = 序号 / 总台??* 上报周期，默??30 ??
         * @note 范围 1~60：周期最??1 分钟(60????0 台刚好每??1 秒时??
         * @note 改了台数后时隙立刻重排（每台设备各自收到指令才改），
         *       要在所有设备上广播同一条指令，否则各台的时隙划分会不一??*/
        else if (strcmp(fields[2], "dcnt") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int cnt = atoi(fields[3]);   /* atoi 会自动跳过前导空??*/

            if (cnt >= 1 && cnt <= 60) {
              deviceCount = (uint8_t)cnt;
              saveDeviceCountToFlash(deviceCount);
              printf("[CMD] 组台数=%d，时隙偏移->%lus\r\n",
                     deviceCount,
                     (unsigned long)getSlotOffsetSec(
                         ((fastStartRounds > 0) && (getConfigIntervalSec() > 60u))
                             ? 60u : getConfigIntervalSec()));
              if (debugEnabled) {
                snprintf(comAckCmd, sizeof(comAckCmd), "dcnt");
                snprintf(comAckVal, sizeof(comAckVal), "%u", deviceCount);
                comAckNeedReport = 1;
              }
            } else {
              printf("[CMD] dcnt 越界(%d)，范围1~60\r\n", cnt);
            }
          }
        }
        /* readinfo: 9|v0-0|readinfo|[value]  ?? 上报设备信息帧（每次一条，帧长??2字节??
         * value: 0/缺省/乱码=设备概况  1=晶振偏差  2=最近收??RSSI/SNR */
        else if (strcmp(fields[2], "info") == 0 && field_count >= 3) {
          if (cmdIsForMe(fields)) {
            readInfoValue = (field_count >= 4) ? (uint8_t)atoi(fields[3]) : 0u;
            readInfoNeedReport = 1;   /* 触发确认??[设备信息] 发送日??*/
          }
        }
        /* txpower: 9|v3-3|txpower|15  ?? 动态修改发射功??
         * @note 范围 10~20 dBm（保证接收范围下??模块上限）；乱码 atoi=0 也被??*/
        /* rxstat: 9|v0-0|rxstat  → 上报 RX 收发统计两条 8 帧（间隔 1 秒）
         * 帧A 8|dev|txrx||win,ok|cnt|  帧B 8|dev|err||crc,fail|cnt|
         * readinfo 8=只报 txrx，readinfo 9=只报 errstat（可单独点播）；
         * 收到指令后同轮窗口结束即回包 */
        else if (strcmp(fields[2], "stat") == 0) {
          if (cmdIsForMe(fields)) {
            readInfoValue = 8u;
            rxStatBothNeeded = 1u;
            readInfoNeedReport = 1;
            printf("[CMD] stat: open=%lu ok=%lu crcErr=%lu txFail=%lu\r\n",
                   (unsigned long)rxWinCount, (unsigned long)rxOkCount,
                   (unsigned long)rxCrcErrCount, (unsigned long)txFailCount);
          }
        }
        else if (strcmp(fields[2], "pwr") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int newPwr = atoi(fields[3]);

            if (newPwr < 10 || newPwr > 20) {
              printf("[CMD] pwr 越界(%d)，范围10~20\r\n", newPwr);
            } else {
              currentTxPower = (uint8_t)newPwr;
              rf_set_tx_power((uint8_t)newPwr);
              saveTxPowerToFlash((uint8_t)newPwr);
              printf("[CMD] 功率设置: %d dBm\r\n", newPwr);
              if (debugEnabled) {
                snprintf(comAckCmd, sizeof(comAckCmd), "pwr");
                snprintf(comAckVal, sizeof(comAckVal), "%u", currentTxPower);
                comAckNeedReport = 1;
              }
            }
          }
        }
        /* C: 9|v0-0|C|26.52958,109.39087  ?? 设置农场中心坐标并持久化 */
        else if (strcmp(fields[2], "cent") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int32_t la = 0, lo = 0;
            const char *comma = strchr(fields[3], ',');
            /* 整数解析（??e5），精度??%.5f；parseDeg1e5 会跳过前导空??
             * （下发值形??" 26.52,109.39"），第二段以后的内容忽略 */
            if (comma != NULL &&
                parseDeg1e5(fields[3], &la) &&
                parseDeg1e5(comma + 1, &lo) &&
                centerCoordValid(la, lo)) {
              char laBuf[16], loBuf[16];
              /* 归一化成 5 位小数存储：帧长固定，且天然不含会破坏帧结构??'|' */
              deg1e5ToStr(la, laBuf);
              deg1e5ToStr(lo, loBuf);
              snprintf(centerStr, sizeof(centerStr), "%s,%s", laBuf, loBuf);
              centerLat1e5 = la;      /* ?????????棺GPS ?????????*/
              centerLng1e5 = lo;
              centerValid  = 1;
              saveCenterToFlash(centerStr);
              printf("[CMD] 中心坐标已存: %s\r\n", centerStr);
            } else {
              /* 非法：不写内存、不??Flash，保留上一次的合法??*/
              printf("[CMD] cent: 无效，保留%s: %s\r\n",
                     (centerStr[0] != '\0') ? centerStr : "(未设??", fields[3]);
            }
            /* 无论本次是否合法都上报当前坐标：
             * 合法→回新坐标；非法→回上一个合法值（未设过则 "0,0"??*/
            centerNeedReport = 1;
          }
        }
        /* A: 9|v3-17|A|10,0M,3t,6  ?? 更新配置并标记上??*/
        else if (strcmp(fields[2], "cfg") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            /* 合法性检??1：时间段字段（第 2/3 段）必须??2 ??base62 字符
             * （LoRa 乱码防护：位数不对或字符越界一律拒绝，不写??Flash??*/
            char wf[8], gf[8];

            getConfigFieldStrFrom(fields[3], 1, wf, sizeof(wf));
            getConfigFieldStrFrom(fields[3], 2, gf, sizeof(gf));

            /* 合法性检??2：上报周期必须在 1~60 分钟之间 */
            uint32_t newMin = (uint32_t)atoi(fields[3]);

            if (!configTimeFieldValid(wf) || !configTimeFieldValid(gf)) {
              /* 中文值不写三元表达式（ARMCC5 GBK 吞引号），用 if/else */
              printf("[CMD] A: 时间窗字段无效\r\n");
              printf("[CMD]   工作窗=\"%s\" GPS窗=\"%s\"", wf, gf);
            } else if (newMin >= 1 && newMin <= 60) {
              strncpy(configStr, fields[3], sizeof(configStr) - 1);
              configStr[sizeof(configStr) - 1] = '\0';
              saveConfigToFlash(configStr);
              configNeedReport = 1;  /* 标记需要上报配??*/
              printf("[CMD] 配置已更新: %s\r\n", configStr);

              /* 工作时间??/ GPS 上报时间段都是从 configStr 实时解析的，
               * 这里不用做额外的"重新加载"，直接把生效的区间打出来核对 */
              printTimeWindows("[指令] 新时??: ");
            } else {
              printf("[CMD] A: 周期越界(%lu)，范围1~60分钟\r\n", (unsigned long)newMin);
            }
          }
        }
        /* 9|device|freq|MHz. Persist first, then restart on the new channel. */
        else if (strcmp(fields[2], "freq") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            uint32_t mhz = gpsParseMHz(fields[3]);
            if (!supportedMHz(mhz) || (field_count != 4 && !(field_count == 5 && !fields[4][0]))) {
              printf("[CMD] freq: 405-565 or 810-960 MHz\r\n");
            } else if (currentFreqHz != mhz * 1000000u) {
              currentFreqHz = mhz * 1000000u;
              saveRuntimeSettings();
              printf("[CMD] freq=%lu MHz, reboot\r\n", (unsigned long)mhz);
              HAL_Delay(100);
              Safety_Reset(RESET_REMOTE);
            }
          }
        }
        /* 9|device|reset */
        else if (strcmp(fields[2], "reset") == 0) {
          if (cmdIsForMe(fields)) {
            printf("[CMD] 中继重启指令，即将复位\r\n");
            HAL_Delay(100);            /* 让日志从串口发完 */
            Safety_Reset(RESET_REMOTE);
          }
        }
        /* 9|device|pre5|0 or 1, optional trailing delimiter. */
        else if (strcmp(fields[2], "pre5") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            if ((field_count != 4 && !(field_count == 5 && !fields[4][0])) ||
                (strcmp(fields[3], "0") && strcmp(fields[3], "1"))) break;
            uint8_t enabled = (uint8_t)(fields[3][0] == '1');
            if (enabled != gpsPre5Enabled) {
              gpsPre5Enabled = enabled;
              saveRuntimeSettings();
            }
            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "pre5");
              snprintf(comAckVal, sizeof(comAckVal), "%u", (unsigned)gpsPre5Enabled);
              comAckNeedReport = 1u;
            }
          }
        }
        /* 9|device|brief|0 or 1: 1=compact (default, day-second + relay-relative
         * offset), 0=full (device Unix timestamp + absolute 5-decimal coords).
         * Persisted in flash; always ACKs 8|dev|brief|0/1|cnt|. */
        else if (strcmp(fields[2], "brief") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            if ((field_count != 4 && !(field_count == 5 && !fields[4][0])) ||
                (strcmp(fields[3], "0") && strcmp(fields[3], "1"))) break;
            uint8_t enabled = (uint8_t)(fields[3][0] == '1');
            if (enabled != briefEnabled) {
              briefEnabled = enabled;
              saveRuntimeSettings();
            }
            printf("[CMD] brief=%u\r\n", (unsigned)briefEnabled);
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
              printf("[CMD] extm: expected 0..%u minutes\r\n", GPS_EXT_MAX_MIN);
              break;
            }
            saveGpsSearchSettings(gpsSearchMaxMs, minutes);
            gpsExtendMin = minutes;
            /* Apply to a running search without resetting its elapsed time.
             * A completed fix remains eligible for its single supplemental TX. */
            if (gpsExtLimit && gpsPowerState && !gpsLatched) {
              gpsExtLimit = gpsBudget(cachedBatteryPercent, gpsExtendMin);
              if (!gpsExtLimit) gpsPowerOff();
            }
            printf("[CMD] extm=%lu min\r\n", (unsigned long)minutes);
            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "extm");
              snprintf(comAckVal, sizeof(comAckVal), "%lu", (unsigned long)minutes);
              comAckNeedReport = 1;
            }
          }
        }
        /* searchtime: 9|dev|searchtime|N - GPS search max N minutes (2~10),
         * saved to flash, applied immediately (presearch/tracking follow it) */
        else if (strcmp(fields[2], "srch") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int newMin = atoi(fields[3]);

            if (newMin >= GPS_SEARCH_MIN_MIN && newMin <= GPS_SEARCH_MAX_MIN) {
              gpsSearchMaxMs = (uint32_t)newMin * 60000UL;
              saveGpsSearchSettings(gpsSearchMaxMs, gpsExtendMin);
              printf("[CMD] 常规搜星时间: %d分钟\r\n", newMin);
              if (debugEnabled) {
                snprintf(comAckCmd, sizeof(comAckCmd), "srch");
                snprintf(comAckVal, sizeof(comAckVal), "%u", newMin);
                comAckNeedReport = 1;
              }
            } else {
              printf("[CMD] srch 越界(%d)，范围2~10分钟\r\n", newMin);
            }
          }
        }
        /* settxlen: 9|dev|settxlen|N - 单帧空口上限 N 字节，钳制到 24~48。
         * 运行时生效、不写 Flash，断电回默认56。默认56用于观察期完整帧。 */
        else if (strcmp(fields[2], "txlen") == 0 && field_count >= 4) {
          if (cmdIsForMe(fields)) {
            int n = atoi(fields[3]);
            if (n < LORA_TX_CFG_MIN) n = LORA_TX_CFG_MIN;
            if (n > LORA_TX_CFG_MAX) n = LORA_TX_CFG_MAX;
            loraTxMax = (uint8_t)n;
            printf("[CMD] txlen=%u B\r\n", (unsigned)loraTxMax);
            if (debugEnabled) {
              snprintf(comAckCmd, sizeof(comAckCmd), "txlen");
              snprintf(comAckVal, sizeof(comAckVal), "%u", (unsigned)loraTxMax);
              comAckNeedReport = 1;
            }
          }
        } else {
          printf("[CMD] 未知指令: %s\r\n", fields[2]);
        }
      }
      break;
    default:
      printf("[RX] 未知帧类型=%d，忽略\r\n", msg_type);
      break;
  }
}

/**
  * @brief  开启最多5秒接收窗口（single 模式，最多只收一条），收到则解析
  * @note   抽成函数的原因：MSG_TYPE_GPS(1) 上报之后还要再开一次窗口，
  *         保证节点报完定位后仍处于可被下发指令的状态；
  *         ??MSG_TYPE_UP_GPS(5) 的首次跟踪上报后不再开窗口
  */
static void openRxWindow5000(void)
{
  if (txFailSkipWindow) {
    txFailSkipWindow = 0u;
    printf("[TX] 上帧发送失败，跳过本轮接收窗口\r\n");
    return;
  }
  /* single-mode window: at most ONE frame, but a CRC-failed frame must not
   * kill the window - re-arm with the remaining budget so a later clean
   * frame (relay timesync after a weak command) still gets through */
  uint32_t rxStart = rxWindowArmed ? rxWindowStart : HAL_GetTick();
  uint8_t armed = rxWindowArmed;
  rxWindowArmed = 0u;
  rxWinCount++;   /* 统计：开机起累计开启接收窗口次数 */
  Safety_Begin(STAGE_RX, RX_STAGE_LIMIT_MS);
  for (;;) {
    uint32_t spent = HAL_GetTick() - rxStart;
    if (spent >= RX_WINDOW_MS) break;
    /* Do not discard a frame received immediately after loraTx armed RX. */
    if (!armed) {
      rf_set_recv_flag(RADIO_FLAG_IDLE);
      if (rf_enter_single_timeout_rx(RX_WINDOW_MS - spent) != RF_OK) Safety_Reset(RESET_RX);
    }
    armed = 0u;
    if (!windowPrintOff)
      printf("[RX] 开%lu毫秒接收窗(第%lu轮)\r\n", (unsigned long)RX_WINDOW_MS, (unsigned long)bootTxRounds);

    /* wait done/timeout/err; SW guard: reset self-heal if chip IRQ lost */
    while (rf_get_recv_flag() == RADIO_FLAG_IDLE) {
      gpsPumpRadio();
      wdg_feed();
      if (HAL_GetTick() - rxStart > RX_IRQ_GUARD_MS) {
        Safety_Reset(RESET_RX);
      }
    }
    if (rf_get_recv_flag() == RADIO_FLAG_RXDONE)
      break;                     /* got one - parse below */
    if (rf_get_recv_flag() == RADIO_FLAG_RXERR) {
      rxCrcErrCount++;       /* 统计：窗口内 CRC 错误帧，供 rxstat 查询 */
      rf_set_recv_flag(RADIO_FLAG_IDLE);
      spent = HAL_GetTick() - rxStart; /* refresh after waiting for the CRC IRQ */
      if (!windowPrintOff)
        printf("[RX] CRC错误，剩余预算%lums\r\n", (unsigned long)((spent < RX_WINDOW_MS) ? RX_WINDOW_MS - spent : 0u));
      continue;                  /* re-arm for the rest of the window */
    }
    rf_set_recv_flag(RADIO_FLAG_IDLE); /* RXTIMEOUT: budget exhausted */
    break;
  }

  if (rf_get_recv_flag() == RADIO_FLAG_RXDONE) {
    uint8_t local_buf[RX_LEN];
    uint8_t local_size;
    uint8_t local_rssi;
    uint8_t local_snr;

    __disable_irq();
    rf_set_recv_flag(RADIO_FLAG_IDLE);
    local_rssi = RxDoneParams.Rssi;
    local_snr = RxDoneParams.Snr;
    local_size = RxDoneParams.Size;
    lastRxRssi = local_rssi;
    lastRxSnr  = local_snr;
    lastRxSeen = 1;
    rxOkCount++;    /* 统计：开机起累计成功收到帧(CRC过)次数 */
    if (local_size > RX_LEN) local_size = RX_LEN;
    for (uint8_t i = 0; i < local_size; i++)
      local_buf[i] = RxDoneParams.Payload[i];
    __enable_irq();

    /* SW CRC16: on air <text><NUL><crc_lo><crc_hi>. Drop on mismatch so a
     * corrupted command is never acted on. */
    if (local_size >= 4u) {
      uint16_t want = loraCrc16(local_buf, (uint16_t)(local_size - 2u));
      uint16_t got = (uint16_t)local_buf[local_size - 2u] |
                     ((uint16_t)local_buf[local_size - 1u] << 8);
      if (want != got) {
        rxCrcErrCount++;
        if (!windowPrintOff) printf("[RX] SW CRC error, drop\r\n");
        Safety_Begin(STAGE_MAIN, 15000u);
        return;
      }
      local_size -= 2u; /* strip CRC, keep <text><NUL> */
    } else {
      rxCrcErrCount++;
      if (!windowPrintOff) printf("[RX] SW CRC error (short), drop\r\n");
      Safety_Begin(STAGE_MAIN, 15000u);
      return;
    }

    if (local_size < RX_LEN)
      local_buf[local_size] = '\0';
    else
      local_buf[RX_LEN - 1] = '\0';

    if (!windowPrintOff)
      printf("[RX] 长度=%d RSSI=%d SNR=%d 数据=%s\r\n",
             local_size, local_rssi - 256, local_snr, (char *)local_buf);

    parse_rx_message(local_buf, local_size);
  }
  Safety_Begin(STAGE_MAIN, 15000u);
}

/**
  * @brief  把待回的包发出去（配置帧 / 农场中心坐标帧）
  * @note   收到 A(配置) ??C(中心坐标) 指令后只是置位标记，真正回包在这里做??
  *         要在"每个接收窗口之后"都调用一次：普通轮的窗口在定时帧之后??
  *         GPS 轮的窗口??MSG_TYPE_GPS 之后，位置不同；
  *         否则末尾窗口里收到的设置指令要拖到下一轮才回包
  */
/* =====================================================================
 * @brief  boot reset report frame: 8|dev|rst|rst:CAUSE|cnt| (type 8)
 * @note   sent once per reboot, first pending-report slot of the first
 *         window; cloud sees every reboot incl. watchdog/SW resets
 * ===================================================================== */
static void sendResetInfoMessage(void)
{
  char tx_msg[TX_LEN];

  txCountNext();
#if TX_COUNT_ENABLE
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rst|rst:%s-%u|%lu|",
           MSG_TYPE_READINFO, deviceName, bootRstCause, (unsigned)Safety_LastStage(),
            (unsigned long)tx_count);
#else
  snprintf(tx_msg, sizeof(tx_msg), "%d|%s|rst|rst:%s-%u|",
           MSG_TYPE_READINFO, deviceName, bootRstCause, (unsigned)Safety_LastStage());
#endif
  loraTx(tx_msg, 0u);
}

/* Test diagnostic: 8|dev|txto|timeout_ms,affected_uplink_count|report_count|.
 * No RX window for this auxiliary frame, so it cannot recursively report.
 * Keep the pending marker until the normal TX completion path returns. */
static void sendTxTimeoutWarning(void)
{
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

static void reportPendingMessages(void)
{
  /* Both periodic paths call here only after their RX window has ended. */
  uint32_t delayMs = 5000u; /* 首条回帧延后5秒（加空口约1秒 → 收到指令约6秒后）；后续队列间隔2秒 */
  if (txTimeoutNeedReport) {
    gpsRadioDelay(delayMs);
    delayMs = 2000u;  /* 后续队列间隔 2 秒 */
    sendTxTimeoutWarning();
  }

  /* 配置需要上报时，延??1 秒发送配置消息（开机首次或收到配置更新指令??*/
  /* reboot report: 8|dev|rst|rst:CAUSE|cnt| (once per boot) */
  if (bootRstPending) {
    gpsRadioDelay(delayMs);
    delayMs = 2000u;  /* 后续队列间隔 2 秒 */
    sendResetInfoMessage();
    bootRstPending = 0;
  }

  if (configNeedReport) {
    gpsRadioDelay(delayMs);
    delayMs = 2000u;  /* 后续队列间隔 2 秒 */
    sendConfigMessage();
    configNeedReport = 0;  /* 标记已上??*/
  }

  /* 收到 readinfo 指令后，延迟 1 秒上报设备信??8|deviceName|台数|功率|保留| */
  if (readInfoNeedReport) {
    gpsRadioDelay(delayMs);
    delayMs = 2000u;  /* 后续队列间隔 2 秒 */
    sendReadInfoMessage();
    readInfoNeedReport = 0;  /* 标记已上??*/
  }

  /* 收到 C 指令后，延迟 1 秒上报农场中心坐??1|deviceName|lat,lng| */
  if (centerNeedReport) {
    gpsRadioDelay(delayMs);
    delayMs = 2000u;  /* 后续队列间隔 2 秒 */
    sendCenterMessage();
    centerNeedReport = 0;  /* 标记已上??*/
  }

  /* debug=1 时无回帧指令的确认帧 8|dev|指令名|val|计数| */
  if (comAckNeedReport) {
    gpsRadioDelay(delayMs);
    sendComAckMessage(comAckCmd, comAckVal);
    comAckNeedReport = 0;
  }
}

static void OnMaster(void)
{
  char tx_msg[TX_LEN];
  uint8_t gpsSlot = nextTxTimestamp ? isInGpsWorkWindowAt(nextTxTimestamp) : isInGpsWorkWindow();
  if (txGuardDue(rtc_read_counter())) {
    /* Use the normal type-2 path, including RX and schedule recalculation.
     * loraTx will rebuild the radio even if this wake interrupted STOP. */
    printf("[TXGUARD] 4h without TXDONE, force type 2\r\n");
    gpsSlot = 0u;
    gpsLatched = 0u;
    txFailSkipWindow = rxWindowArmed = 0u;
    gpsWaitReport = 0u;
    gpsContTotalMin = 0u;
  }
  cachedBatteryPercent = GetBatteryPercent();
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
      uint32_t now = HAL_GetTick();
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
    uint32_t timeField = briefEnabled ? getTodaySecond() : getCurrentTimestamp();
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
  openRxWindow5000();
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
      linkLastRtc = rtc_read_counter();
      gpsContTotalMin = 0;
    } else {
      gpsSearchAndReport(0u);
    }
    if (gpsPowerState) gpsPowerOff();
  }

  if (txGuardDue(rtc_read_counter())) return; /* let the main loop recover now */
  if (fastStartRounds > 0)
    fastStartRounds--;

  /* 计算下次上报时间（配置更新后间隔可能变化??*/
  calcNextTxTime();
  if (gpsExtLimit) {
    /* A gps|0 received in this window shares the scheduled acquisition. */
    gpsWaitReport = 0;
    if (gpsFinishExtension(1u) && nextTxTimestamp > getCurrentTimestamp() + 8u) {
      HAL_Delay(200u + (HAL_GetUIDw0() ^ HAL_GetTick() ^ HAL_GetUIDw2()) % 801u);
      char status[GPS_STATUS_SIZE];
      gpsSuccessStatus(status, 'R', gpsFix.sats);
      sendGpsPositionMessage(1u, TX_AUXILIARY, gpsLatchedSec, gpsRxCount, status);
    }
  }
  gpsLatched = 0;

  /* 判断是否需要进入深度休??*/
  {
    uint32_t nowTs = getCurrentTimestamp();
    uint32_t waitSec = (nextTxTimestamp > nowTs) ? (nextTxTimestamp - nowTs) : 0;
    char     nextBuf[24];

    /* 下次发送的绝对时间点（HH:MM:SS）??
     * 格式化结果是 "YYYY-MM-DD HH:MM:SS"??11 直接指向时分秒；
     * 未对时时??1970 起递增的本机时钟，一样能看出节奏 */
    formatTimestamp(nextTxTimestamp, nextBuf, sizeof(nextBuf));

    if (waitSec > 10) {
      /* 下次上报 > 10 秒后 ??PAN3029 进入深度休眠省电 */
      printf("[SLEEP] 深睡%lum%lus，%s\r\n",
             (unsigned long)(waitSec / 60u), (unsigned long)(waitSec % 60u),
             nextBuf + 11);
      loraSleep();
      loraInitialized = 0;  /* 标记需要唤醒后重新初始??*/
    } else {
      printf("[ACTIVE] LoRa就绪，%lum%lus后发送，%s\r\n",
             (unsigned long)(waitSec / 60u), (unsigned long)(waitSec % 60u),
             nextBuf + 11);
    }
  }
}

/* USER CODE END 0 */

/**
  * @brief  应用程序主入口函??
  */
int main(void)
{
  /* USER CODE BEGIN 1 */

  /* USER CODE END 1 */

  /* MCU 配置 --------------------------------------------------------*/
  wdg_init();
  HAL_Init();
  SystemClock_Config();

  /* USER CODE BEGIN SysInit */

  /* USER CODE END SysInit */

  /* 初始化所有配置的外设 */
  MX_GPIO_Init();
  MX_SPI1_Init();
  MX_USART1_UART_Init();
  MX_USART3_UART_Init();
  MX_NVIC_Init();
  MX_ADC1_Init();          /* 电池电量检测：PA0 / ADC1_CH0 */

  /* USER CODE BEGIN 2 */

  strncpy(bootRstCause, Safety_BootCause(), sizeof(bootRstCause) - 1u);
  bootRstPending = 1u;
  printf("[BOOT] 复位=%s 阶段=%u 时钟=%s\r\n", bootRstCause,
         (unsigned)Safety_LastStage(), clockFallback ? "HSI64" : "HSE72");
  rtc_init();
  {
    uint32_t backoff = Safety_BackoffSeconds();
    if (backoff) {
      printf("[BOOT] 连续故障，退避%lus\r\n", (unsigned long)backoff);
      /* Recover a retained TX/RX state before the long fault backoff. If the
       * module cannot initialize, hold reset asserted to inhibit activity. */
      if (!loraTryInit() || rf_deepsleep() != RF_OK)
        HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_RESET);
      loraInitialized = 0u;
      enterStopUntil(getCurrentTimestamp() + backoff);
      SystemClock_Config();
    }
  }


  /* ??Flash 加载设备名、配置、发射功率、农场中心坐标和设备台数 */
  if (!NvStore_Recover()) Safety_Reset(RESET_FLASH);
  loadDeviceNameFromFlash();
  loadConfigFromFlash();
  loadTxPowerFromFlash();
  loadSearchTimeFromFlash();
  loadCenterFromFlash();
  loadDeviceCountFromFlash();
  checkVersionReportFlag();  /* restores mode, debug and RF channel */

  /* 打印启动信息 */
  printf("\r\n[BOOT] LoRa初始化\r\n");
  printf("设备: %s\r\n", deviceName);
  printf("配置: %s\r\n", configStr);
  printf("时隙=%u 组台数=%u\r\n", getDeviceIndex(), deviceCount);
  printTimeWindows("时段  : ");   /* 工作时间??+ GPS 上报时间??*/

  /* 首次 TX 延迟到主循环中执行（LoRa 在首??TX 前才初始化） */
  nextTxTimestamp = 0;  /* 首次立即触发 TX */

  /* USER CODE END 2 */

  /* 无限循环 */
  /* USER CODE BEGIN WHILE */
  while (1)
  {
    /* USER CODE BEGIN 3 */
    uint32_t nowTs;
    Safety_Begin(STAGE_MAIN, 15000u);
    if (txGuardDue(rtc_read_counter())) {
      SystemClock_Config(); /* early STOP return may still be on HSI */
      OnMaster();
      continue;
    }
    nowTs = getCurrentTimestamp();
    linkSilenceCheck();

    if (loraInitialized) {
      /* 链路沉默看门狗：工作时间??2 小时没收到任??LoRa 信息 ??真复位??
       * 活跃期间每圈(100ms)查一次，开销可忽略；深度休眠期间 RTC 时间??
       * 照样连续计时，醒来必过这里，所以休眠多久都不会漏检 */


      /* LoRa 已激活：检查是否到达发送时??*/
      /* ?????? RADIO_WAKE_LEAD_SEC ?§???¤é????????????°?é??????§???????TCXO é???????????
       * ??°??????é???§????è????????è?¤?°?é???·??°±??????é??????????§????????°é????§???????????? */
      if (nowTs < nextTxTimestamp) {
        uint32_t left = nextTxTimestamp - nowTs;
        if (left <= RADIO_WAKE_LEAD_SEC && left != lastCountdownShown) {
          lastCountdownShown = left;
          if (!windowPrintOff)
            printf("[SCHED] T-%lus, LoRa warm\r\n", (unsigned long)left);
        }
      }
      if (nowTs >= nextTxTimestamp) {
        OnMaster();  /* 内部会处理发送、接收窗口、以及发送后的休眠判??*/
      }
    } else {
      /* Wake for radio initialization, or earlier for scheduled GPS search. */
      uint8_t  timelyGps   = gpsNeededTimelyAt(nextTxTimestamp);
      uint8_t  doPreSearch = (timelyGps && !gpsPreSearched && !gpsContTotalMin) ? 1U : 0U;
      uint32_t leadSec     = RADIO_WAKE_LEAD_SEC;
      uint32_t wakeTime;

      if (doPreSearch) {
        uint32_t intervalSec = getConfigIntervalSec();
        /* calcNextTxTime() shortens fast-start rounds to 60s; the wake lead
         * must use the same effective interval. Using the configured period
         * wakes immediately and keeps GPS powered across fast GPS slots. */
        if (fastStartRounds > 0u && intervalSec > 60u)
          intervalSec = 60u;
        uint32_t maxLead = (intervalSec > RADIO_WAKE_LEAD_SEC) ?
                           intervalSec - RADIO_WAKE_LEAD_SEC : RADIO_WAKE_LEAD_SEC;

        leadSec = (GPS_PRESEARCH_LEAD_SEC < maxLead) ? GPS_PRESEARCH_LEAD_SEC : maxLead;
        if (leadSec < RADIO_WAKE_LEAD_SEC)
          leadSec = RADIO_WAKE_LEAD_SEC;
      }
      wakeTime = (nextTxTimestamp > leadSec) ? (nextTxTimestamp - leadSec) : 0u;

      if (nowTs >= wakeTime) {
        /* STOP 醒来时钟回落 HSI 8MHz，先恢复 72MHz（SysTick 随之恢复??*/
        SystemClock_Config();
doPreSearch = gpsNeededTimelyAt(nextTxTimestamp) &&
              !gpsPreSearched && !gpsContTotalMin;
/* Battery gates GPS only: 提前唤醒仅在需要 GPS 预搜时读一次电量
 * （搜星门槛判定用）；准点 OnMaster 再读一次用于上报帧。
 * 普通（无预搜）轮次只读准点那一次，省去提前唤醒点的 ADC 开销 */
if (doPreSearch)
  cachedBatteryPercent = GetBatteryPercent();
        /* Keep the radio asleep (or in boot reset) throughout automatic GPS search. */
        if (doPreSearch) {
          if (leadSec < GPS_PRESEARCH_LEAD_SEC)
            printf("[GPS] 周期<搜星上限: 提前=%lus，尽力而为\r\n",
                   (unsigned long)leadSec);

          gpsPreSearch();
          if (txGuardDue(rtc_read_counter())) continue;
        }
        {
          uint32_t now2 = getCurrentTimestamp();
          uint32_t wake2 = (nextTxTimestamp > RADIO_WAKE_LEAD_SEC) ?
                           nextTxTimestamp - RADIO_WAKE_LEAD_SEC : now2;
          if (!gpsExtLimit && wake2 > now2 + RADIO_WAKE_LEAD_SEC) {
            /* Also wait asleep if battery/window checks skipped the GPS search. */
            printf("[SCHED] %lus后进入发送准备\r\n", (unsigned long)(wake2 - now2));
            enterStopUntil(wake2);
            SystemClock_Config(); /* STOP returns on HSI; restore UART/SPI clocks. */
          }
        }
        /* A promising search stays powered during radio preparation. */
        if (txGuardDue(rtc_read_counter())) continue;
        loraInitFirstTime();
      } else if (!gpsContTotalMin) {
        /* Idle radio is asleep; keep the MCU in STOP until preparation time. */
        loraSleep();
        enterStopUntil(wakeTime);
      }
      /* 连续定位模式(gpsContTotalMin)保持活跃空转，由 HAL_Delay(100) 节流 */
    }

    /* GPS: 取出环形缓冲里的 NMEA 语句并打??解析 */
    wdg_feed();   /* main loop spin (continuous-tracking idle) keeps dog happy */
    if (gpsExtLimit) gpsPumpRadio(); else gpsTask();

    HAL_Delay(100);

    /* USER CODE END 3 */
  }
  /* USER CODE END WHILE */
}

/**
  * @brief System Clock Configuration (72MHz)
  */
void SystemClock_Config(void)
{
  RCC_OscInitTypeDef osc = {0};
  RCC_ClkInitTypeDef clk = {0};
  /* Already running (e.g. first TX after boot): do not disable its PLL. */
  if ((RCC->CFGR & RCC_CFGR_SWS) == RCC_CFGR_SWS_PLL) return;
  Safety_Begin(STAGE_CLOCK, 3000u);
  osc.OscillatorType = RCC_OSCILLATORTYPE_HSE | RCC_OSCILLATORTYPE_HSI;
  osc.HSEState = RCC_HSE_ON;
  osc.HSEPredivValue = RCC_HSE_PREDIV_DIV1;
  osc.HSIState = RCC_HSI_ON;
  osc.PLL.PLLState = RCC_PLL_ON;
  osc.PLL.PLLSource = RCC_PLLSOURCE_HSE;
  osc.PLL.PLLMUL = RCC_PLL_MUL9;
  if (HAL_RCC_OscConfig(&osc) != HAL_OK) {
    /* Keep the device recoverable if the external crystal cannot start. */
    osc.OscillatorType = RCC_OSCILLATORTYPE_HSI;
    osc.PLL.PLLState = RCC_PLL_OFF;
    if (HAL_RCC_OscConfig(&osc) != HAL_OK) Safety_Reset(RESET_INIT);
    osc.PLL.PLLState = RCC_PLL_ON;
    osc.PLL.PLLSource = RCC_PLLSOURCE_HSI_DIV2;
    osc.PLL.PLLMUL = RCC_PLL_MUL16;
    if (HAL_RCC_OscConfig(&osc) != HAL_OK) Safety_Reset(RESET_INIT);
    clockFallback = 1u;
  } else clockFallback = 0u;
  clk.ClockType = RCC_CLOCKTYPE_HCLK | RCC_CLOCKTYPE_SYSCLK |
                  RCC_CLOCKTYPE_PCLK1 | RCC_CLOCKTYPE_PCLK2;
  clk.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK;
  clk.AHBCLKDivider = RCC_SYSCLK_DIV1;
  clk.APB1CLKDivider = RCC_HCLK_DIV2;
  clk.APB2CLKDivider = RCC_HCLK_DIV1;
  if (HAL_RCC_ClockConfig(&clk, FLASH_LATENCY_2) != HAL_OK) Safety_Reset(RESET_INIT);
  if (huart1.Instance == USART1) MX_USART1_UART_Init();
  if (huart3.Instance == USART3) {
    MX_USART3_UART_Init(); /* Preserves GPS off / active state. */
  }
  Safety_Begin(STAGE_MAIN, 15000u);
}

/**
  * @brief USART1 Initialization Function (调试串口 115200)
  */
static void MX_USART1_UART_Init(void)
{
  /* USER CODE BEGIN USART1_Init 0 */

  /* USER CODE END USART1_Init 0 */

  /* USER CODE BEGIN USART1_Init 1 */

  /* USER CODE END USART1_Init 1 */
  huart1.Instance = USART1;
  huart1.Init.BaudRate = 115200;
  huart1.Init.WordLength = UART_WORDLENGTH_8B;
  huart1.Init.StopBits = UART_STOPBITS_1;
  huart1.Init.Parity = UART_PARITY_NONE;
  huart1.Init.Mode = UART_MODE_TX;
  huart1.Init.HwFlowCtl = UART_HWCONTROL_NONE;
  huart1.Init.OverSampling = UART_OVERSAMPLING_16;
  if (HAL_UART_Init(&huart1) != HAL_OK)
  {
    Error_Handler();
  }
  /* USER CODE BEGIN USART1_Init 2 */

  /* USER CODE END USART1_Init 2 */
}

/** USART3 9600 RX-only; remain disabled whenever GPS is off. */
static void MX_USART3_UART_Init(void)
{
  HAL_NVIC_DisableIRQ(USART3_IRQn);
  __HAL_RCC_USART3_CLK_ENABLE();
  if (huart3.Instance == USART3 &&
      HAL_UART_AbortReceive(&huart3) != HAL_OK) Safety_Reset(RESET_INIT);
  /* USER CODE BEGIN USART3_Init 0 */

  /* USER CODE END USART3_Init 0 */

  /* USER CODE BEGIN USART3_Init 1 */

  /* USER CODE END USART3_Init 1 */
  huart3.Instance = USART3;
  huart3.Init.BaudRate = 9600;
  huart3.Init.WordLength = UART_WORDLENGTH_8B;
  huart3.Init.StopBits = UART_STOPBITS_1;
  huart3.Init.Parity = UART_PARITY_NONE;
  huart3.Init.Mode = UART_MODE_RX;
  huart3.Init.HwFlowCtl = UART_HWCONTROL_NONE;
  huart3.Init.OverSampling = UART_OVERSAMPLING_16;
  if (HAL_UART_Init(&huart3) != HAL_OK)
  {
    Error_Handler();
  }
  /* USER CODE BEGIN USART3_Init 2 */

  HAL_NVIC_SetPriority(USART3_IRQn, 2, 0);
  if (gpsPowerState) {
    LowPower_GpsPinsOn();
    __HAL_UART_CLEAR_OREFLAG(&huart3);
    if (HAL_UART_Receive_IT(&huart3, (uint8_t *)&gpsByte, 1) != HAL_OK)
      Safety_Reset(RESET_INIT);
    HAL_NVIC_ClearPendingIRQ(USART3_IRQn);
    HAL_NVIC_EnableIRQ(USART3_IRQn);
  } else {
    gpsUartOff();
  }

  /* USER CODE END USART3_Init 2 */
}

/** Configure ONLY_SEND power controls and radio pins. */
static void MX_GPIO_Init(void)
{
  GPIO_InitTypeDef GPIO_InitStruct = {0};

  __HAL_RCC_GPIOC_CLK_ENABLE();
  __HAL_RCC_GPIOD_CLK_ENABLE();
  __HAL_RCC_GPIOA_CLK_ENABLE();
  __HAL_RCC_GPIOB_CLK_ENABLE();

  /* PB15 = GPS 电源开关：推挽输出，默认高电平 = GPS 断电（极?? ??上电）??
   * 搜星??gpsPowerOn() 拉低上电，搜??gpsPowerOff() 拉高断电 */
  HAL_GPIO_WritePin(GPS_PWR_GPIO_Port, GPS_PWR_Pin, GPIO_PIN_SET);
  GPIO_InitStruct.Pin   = GPS_PWR_Pin;
  GPIO_InitStruct.Mode  = GPIO_MODE_OUTPUT_PP;
  GPIO_InitStruct.Pull  = GPIO_NOPULL;
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_LOW;
  HAL_GPIO_Init(GPS_PWR_GPIO_Port, &GPIO_InitStruct);
  HAL_GPIO_WritePin(GPS_PWR_GPIO_Port, GPS_PWR_Pin, GPIO_PIN_SET);

  /* USER CODE BEGIN MX_GPIO_Init_2 */

  /* Park unused pins and powered-off GPS interfaces at boot. */
  LowPower_InitUnusedPins();

  HAL_GPIO_WritePin(GNSS_WAKE_GPIO_Port, GNSS_WAKE_Pin, GPIO_PIN_RESET);
  GPIO_InitStruct.Pin   = GNSS_WAKE_Pin;
  GPIO_InitStruct.Mode  = GPIO_MODE_OUTPUT_OD; /* Module internal pull-up. */
  GPIO_InitStruct.Pull  = GPIO_NOPULL;
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_LOW;
  HAL_GPIO_Init(GNSS_WAKE_GPIO_Port, &GPIO_InitStruct);
  HAL_GPIO_WritePin(GNSS_WAKE_GPIO_Port, GNSS_WAKE_Pin, GPIO_PIN_RESET); /* ??= Standby */

  /* LoRa SPI 引脚 (PA5/PA6/PA7) - 硬件 SPI1 复用推挽输出 */
  GPIO_InitStruct.Pin  = LORA_SCK_Pin | LORA_MOSI_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_AF_PP;
  GPIO_InitStruct.Pull = GPIO_NOPULL;
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_HIGH;
  HAL_GPIO_Init(GPIOA, &GPIO_InitStruct);

  /* LoRa CSN 片选引??(PB0) - 默认高电??*/
  GPIO_InitStruct.Pin  = LORA_CSN_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_OUTPUT_PP;
  GPIO_InitStruct.Pull = GPIO_NOPULL;
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_HIGH;
  HAL_GPIO_Init(GPIOB, &GPIO_InitStruct);
  HAL_GPIO_WritePin(LORA_CSN_GPIO_Port, LORA_CSN_Pin, GPIO_PIN_SET);

  /* LoRa RST 复位引脚 (PA1) - 默认高电??*/
  HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_RESET);
  GPIO_InitStruct.Pin  = LORA_RST_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_OUTPUT_PP;
  GPIO_InitStruct.Pull = GPIO_NOPULL;
  GPIO_InitStruct.Speed = GPIO_SPEED_FREQ_HIGH;
  HAL_GPIO_Init(GPIOA, &GPIO_InitStruct);
  HAL_GPIO_WritePin(LORA_RST_GPIO_Port, LORA_RST_Pin, GPIO_PIN_RESET);

  /* LoRa IRQ 中断引脚 (PA2) - 上升沿触发，下拉 */
  GPIO_InitStruct.Pin  = GPIO_PIN_2;
  GPIO_InitStruct.Mode = GPIO_MODE_IT_RISING;
  GPIO_InitStruct.Pull = GPIO_PULLDOWN;
  HAL_GPIO_Init(GPIOA, &GPIO_InitStruct);

  /* MISO is an input in SPI master mode. */
  GPIO_InitStruct.Pin = LORA_MISO_Pin;
  GPIO_InitStruct.Mode = GPIO_MODE_INPUT;
  GPIO_InitStruct.Pull = GPIO_NOPULL;
  HAL_GPIO_Init(LORA_MISO_GPIO_Port, &GPIO_InitStruct);

  /* USER CODE END MX_GPIO_Init_2 */
}

/**
  * @brief  SPI1 初始化函数（LoRa PAN3029 硬件 SPI??
  * @note   CPOL=0, CPHA=0, MSB, 软件 NSS, 波特??4.5MHz
  */
static void MX_SPI1_Init(void)
{
  hspi1.Instance = SPI1;
  hspi1.Init.Mode = SPI_MODE_MASTER;
  hspi1.Init.Direction = SPI_DIRECTION_2LINES;
  hspi1.Init.DataSize = SPI_DATASIZE_8BIT;
  hspi1.Init.CLKPolarity = SPI_POLARITY_LOW;
  hspi1.Init.CLKPhase = SPI_PHASE_1EDGE;
  hspi1.Init.NSS = SPI_NSS_SOFT;
  hspi1.Init.BaudRatePrescaler = SPI_BAUDRATEPRESCALER_16;
  hspi1.Init.FirstBit = SPI_FIRSTBIT_MSB;
  hspi1.Init.CRCCalculation = SPI_CRCCALCULATION_DISABLE;
  if (HAL_SPI_Init(&hspi1) != HAL_OK)
  {
    Error_Handler();
  }
}

/**
  * @brief  ADC1 初始化（电池电量检??PA0/ADC1_CH0，寄存器方式??
  * @note   不依??stm32f1xx_hal_adc.c，直接操作寄存器
  *         硬件：电????100K ??PA0 ??100K ??GND??:1 分压??
  */
static void MX_ADC1_Init(void)
{
  uint32_t timeout;
  Safety_Begin(STAGE_ADC, 2000u);

  /* 1. 先设??ADC 时钟分频 /8（必须在 ADC 时钟使能之前??*/
  RCC->CFGR &= ~(3u << 14);
  RCC->CFGR |=  (3u << 14);               /* ADCPRE = /8, 9MHz */

  /* 2. 使能 GPIOA ??ADC1 时钟 */
  __HAL_RCC_GPIOA_CLK_ENABLE();
  GPIOA->CRL &= ~0xFu; /* PA0 analog input: avoid digital input leakage. */
  RCC->APB2ENR |= (1u << 9);              /* ADC1EN = 1 */
  (void)RCC->APB2ENR;

  /* 3. 复位 ADC1 外设 */
  RCC->APB2RSTR |=  (1u << 9);
  RCC->APB2RSTR &= ~(1u << 9);

  /* 4. 配置寄存器：单通道单次转换，CH0(PA0)，最长采样时??*/
  ADC1->CR1 = 0;
  ADC1->CR2 = 0;
  ADC1->SQR1 = 0;                         /* 1 个转??*/
  ADC1->SQR2 = 0;
  ADC1->SQR3 = 0;                         /* CH0 (PA0) */
  ADC1->SMPR2 = (7u << 0);                /* CH0 采样 239.5 周期 */

  /* 5. 上电 ADC */
  ADC1->CR2 = ADC_CR2_ADON;
  HAL_Delay(10);

  /* 6. 校准（STM32F1 必须校准才能正常工作??*/
  ADC1->CR2 |= ADC_CR2_RSTCAL;
  timeout = 1000000;
  while ((ADC1->CR2 & ADC_CR2_RSTCAL) && --timeout);
  if (!timeout) Safety_Reset(RESET_ADC);
  ADC1->CR2 |= ADC_CR2_CAL;
  timeout = 1000000;
  while ((ADC1->CR2 & ADC_CR2_CAL) && --timeout);
  if (!timeout) Safety_Reset(RESET_ADC);



  /* 7. 空读一次：确认 ADON 触发 + EOC 等待这条链路通，结果丢弃 */
  (void)ADC1_Read();
  ADC1->CR2 &= ~ADC_CR2_ADON;
  Safety_Begin(STAGE_MAIN, 15000u);
}

/**
  * @brief  NVIC 中断控制器初始化（LoRa IRQ EXTI2??
  */
static void MX_NVIC_Init(void)
{
  HAL_NVIC_SetPriority(EXTI2_IRQn, 0, 0);
  HAL_NVIC_EnableIRQ(EXTI2_IRQn);
}

/* USER CODE BEGIN 4 */

/**
  * @brief  ADC1 单次读取（寄存器方式??
  * @return 12 ??ADC 值（0~4095??
  */
static uint16_t ADC1_Read(void)
{
  uint32_t timeout = 1000000;
  /* STM32F1: 设置 ADON 触发转换（比 SWSTART 更可靠） */
  ADC1->CR2 |= ADC_CR2_ADON;
  while (!(ADC1->SR & ADC_SR_EOC) && --timeout);
  if (!timeout) Safety_Reset(RESET_ADC);
  return (uint16_t)(ADC1->DR & 0xFFF);
}

/**
  * @brief  获取电池电量百分比（0~99??
  * @note   PA0 接分压电路（100K+100K），V_bat = ADC??4096 * 3.3V * 2
  *         锂电池映射：4.2V=99%, 3.3V=0%，分段线性插??
  */
static uint8_t GetBatteryPercent(void)
{
  uint32_t adc_sum = 0;
  Safety_Begin(STAGE_ADC, 2000u);
  ADC1->CR2 |= ADC_CR2_ADON;
  HAL_Delay(1u);
  uint8_t i;

  /* 连续采样 8 次取平均，抑制噪??*/
  for (i = 0; i < 8; i++) {
    adc_sum += ADC1_Read();
  }
  ADC1->CR2 &= ~ADC_CR2_ADON;
  Safety_Begin(STAGE_MAIN, 15000u);
  uint16_t adc_val = adc_sum / 8;

  /* 计算电池电压：分压比 1:1，基??3.3V */
  /* V_bat(mV) = adc_val * 3300 * 2 / 4096 = adc_val * 6600 / 4096 */
  uint32_t bat_mv = (uint32_t)adc_val * 6600 / 4096;

  /* 锂电池电????百分??分段线性映??*/
  uint8_t percent;
  if (bat_mv >= 4200)      percent = 99;
  else if (bat_mv >= 4000) percent = 80 + (bat_mv - 4000) * 19 / 200;
  else if (bat_mv >= 3700) percent = 50 + (bat_mv - 3700) * 30 / 300;
  else if (bat_mv >= 3500) percent = 20 + (bat_mv - 3500) * 30 / 200;
  else if (bat_mv >= 3300) percent = (bat_mv - 3300) * 20 / 200;
  else                     percent = 0;

  if (percent > 99) percent = 99;

  printf("[BAT] ADC=%d 电压=%lu.%01luV => %d%%\r\n",
         adc_val, (unsigned long)(bat_mv / 1000), (unsigned long)((bat_mv / 100) % 10), percent);

  return percent;
}

/**
  * @brief  GPIO 外部中断回调函数
  */
void HAL_GPIO_EXTI_Callback(uint16_t GPIO_Pin)
{
    /* LoRa IRQ 中断: PA2 */
    if (GPIO_Pin == GPIO_PIN_2)
    {
        rf_irq_process();
    }
}

/**
 * @brief  USART3 接收完成回调（GPS 逐字节接收）
 * @note   只做两件最轻的动作：入环形缓冲 + 重新开启下一字节接收??
 *         绝不??ISR 里做字符串解析或 printf —??那样会长时间占用中断??
 *         缓冲满时丢弃本次字节，下一条语句的 '\n' 会自动重新同步??
 */
void HAL_UART_RxCpltCallback(UART_HandleTypeDef *huart)
{
  if (huart->Instance == USART3 && gpsPowerState)
  {
    uint16_t next = (gpsWr + 1u) % GPS_RING_LEN;

    if (next != gpsRd)          /* 环形缓冲未满 */
    {
      gpsRing[gpsWr] = gpsByte;
      gpsWr = next;
      gpsRxCount++;
    }

    HAL_UART_Receive_IT(&huart3, (uint8_t *)&gpsByte, 1);
  }
}

/**
 * @brief  UART 错误回调（GPS 串口出错自愈??
 * @note   GPS 上电瞬间的波特率毛刺/EMI 会触??ORE/NE/FE 错误，HAL 会中??
 *         接收；不重新武装的话 GPS 此后永远无数据（表现为搜星必失败）??
 *         这里清标志并重启逐字节接收??
 */
void HAL_UART_ErrorCallback(UART_HandleTypeDef *huart)
{
  if (huart->Instance == USART3 && gpsPowerState)
  {
    HAL_UART_Receive_IT(&huart3, (uint8_t *)&gpsByte, 1);
  }
}

/**
 * @brief  GPS 上电：PB15 置低 ??模块开机开始搜??
 * @note   1) 电源是冷启动（不使用 WAKE_UP 休眠模式），上电到输??NMEA
 *            需??GPS_PWR_ON_DELAY_MS（断电重启比 Standby 唤醒更久??
 *         2) 清掉环形缓冲里可能残留的半截语句，避免解析出??
 *         3) 每次上电模块时钟域都是冷的，首次定位时间比热启动长，属正??
 */
/* Idempotent shutdown: abort RX before gating the clock or floating pins. */
static void gpsUartOff(void)
{
  HAL_NVIC_DisableIRQ(USART3_IRQn);
  __HAL_RCC_USART3_CLK_ENABLE();
  if (HAL_UART_AbortReceive(&huart3) != HAL_OK) Safety_Reset(RESET_INIT);
  __HAL_UART_DISABLE(&huart3);
  __HAL_UART_CLEAR_OREFLAG(&huart3);
  HAL_NVIC_ClearPendingIRQ(USART3_IRQn);
  __HAL_RCC_USART3_CLK_DISABLE();
  LowPower_GpsPinsOff();
}

static void gpsResetSession(void)
{
  memset(&gpsSignal, 0, sizeof(gpsSignal));
  memset(&gpsFix, 0, sizeof(gpsFix));
  gpsFixValid = gpsLatched = 0;
  gpsExtLimit = 0;
}

static void gpsPowerOn(void)
{
  if (!gpsBatteryOk()) return;
  HAL_NVIC_DisableIRQ(USART3_IRQn);
  LowPower_GpsPinsOn();
  gpsRd = gpsWr;      /* 丢弃残留字节（关中断非必需：ISR 只改 gpsWr??*/
  gpsLineLen = 0;
  gpsRxCount = 0;     /* 本轮重新统计串口数据量，便于观察模块有没有在吐数??*/

  /* 顺序关键：先??WAKE_UP(PB1) 拉高，再上电 —??
   * 若上电瞬??WAKE_UP 为低，模块会直接??Standby 而不搜星??
   * 两种起始状态都覆盖??
   *   - 模块此前被断??PB15=??：上电时读到 WAKE_UP=????直接 Full on??
   *   - 模块此前??Standby(PB1=低保??：拉高即完成唤醒（热启动 ~2 秒） */
  HAL_GPIO_WritePin(GNSS_WAKE_GPIO_Port, GNSS_WAKE_Pin, GPIO_PIN_SET); /* ??= Full on */
  HAL_GPIO_WritePin(GPS_PWR_GPIO_Port, GPS_PWR_Pin, GPIO_PIN_RESET);   /* ??= 上电 */
  gpsResetSession();
  gpsPowerState = 1;
  MX_USART3_UART_Init(); /* Arm RX before the module starts NMEA output. */
  HAL_Delay(GPS_PWR_ON_DELAY_MS);
  printf("[GPS] 上电(PB15低电平, PB1=Full on)\r\n");
}

/**
 * @brief  GPS 断电：PB15 置高 ??模块完全关机
 * @note   断电后旧坐标立即失效：下一轮不能把上次的定位当成有效坐标上报，
 *         否则 GPS_FIX_TTL_MS 内会误判??已定??而跳过真正的新一轮搜??
 */
static void gpsPowerOff(void)
{
  /* Stop callbacks and float data/reset pins before removing module power. */
  gpsPowerState = 0;
  gpsUartOff();
  HAL_GPIO_WritePin(GNSS_WAKE_GPIO_Port, GNSS_WAKE_Pin, GPIO_PIN_RESET);
  HAL_GPIO_WritePin(GPS_PWR_GPIO_Port, GPS_PWR_Pin, GPIO_PIN_SET);
  gpsFixValid = 0;
  gpsRd = gpsWr;
  gpsLineLen = 0;

  printf("[GPS] 断电\r\n");
}

/* USER CODE END 4 */

/**
  * @brief  错误处理函数
  */
void Error_Handler(void)
{
  /* Works before UART and SysTick exist, and from interrupt context. */
  Safety_Reset(RESET_INIT);
}

#ifdef  USE_FULL_ASSERT
void assert_failed(uint8_t *file, uint32_t line)
{
  /* USER CODE BEGIN 6 */
  /* USER CODE END 6 */
}
#endif /* USE_FULL_ASSERT */
