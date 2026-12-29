# CENTEN firmware

## 中继设备信息 · 类型 8

适用于 ESP32 主线 V1.10、ESP32 915 分支 V1.7.0 和 STM32 V1.12。只向中继本机发起查询。以下示例查询 v3-110 正在执行的批量任务。

~~~json
{"cmd":"info","value":"11","time":0,"deviceId":"v3-110"}
~~~

小程序「中继DTU指令」和「蓝牙」的获取信息菜单使用相同编号。选好后点发送。蓝牙连接 ESP32 时可使用其广播名。设备 DTU 指令页给定位器发送的 info 编号另行定义。

| 编号 | 第三段 | 内容和示例 |
|---|---|---|
| 0 或未填 | 全部 | 按 1～12 分时返回 |
| 1 | INFO | 0T、频率、功率、固件、原有计数。0T 为旧协议占位，433HZ 表示 433 MHz |
| 2 | ICCID | SIM 卡号 |
| 3 | IMSI | 用户识别码 |
| 4 | state | 主控、LoRa 开关、时间有效标志、开机秒数 |
| 5 | rssi | 最近有效上行的 RSSI 和 SNR，下一段是距收包秒数。尚无上行时返回 noRX |
| 6 | cfg | 上报分钟数、开机代号、接收时间代号，沿用原配置格式；可选第 4 段为非工作时段每小时接收窗口分钟数（0=关闭，3/5=每小时脉冲，仅 STM32） |
| 7 | cent | 中心纬度、经度。未设置沿用 0,0 |
| 8 | txrx | 开机后有效上行包数、射频发送完成次数 |
| 9 | err | 短包及 CRC 不通过次数、射频发送超时次数 |
| 10 | cache | LoRa 已缓存记录数、条数上限、未过期单机指令数。STM32 同时受缓存字节数限制 |
| 11 | batch | 指令和参数、回执时剩余秒数。无任务为 off、0 |
| 12 | dtu | 最近 CSQ、生成本帧前的 DTU 排队数、队列丢弃数。-1 表示未获取，99 表示信号未知 |

~~~text
8|v3-110|INFO|0T|433HZ|20dbm|V1.9|0|
8|v3-110|state|ESP32-V4|1|1|3660|
8|v3-110|rssi|-69,8|2|
8|v3-110|cache|17,100,3|
8|v3-110|batch|gps,1|1755|
8|v3-110|dtu|20,0,0|
~~~

- 状态为各项生成时的快照。单项只发一帧，有效的新查询替换未生成的后续项，已入队的消息照常发送。不增加周期上报，不改写配置。
- DTU 按原两秒发送间隔工作。查询全部约需 25 秒，忙时延后。队列拥堵时让出空间，超过 120 秒放弃本次未生成的项目。批量计时、LoRa 接收与回复、看门狗继续运行。
- 小程序首页中继齿轮和中继指令页的刷新按钮读取云端已有回执。最近 50 条混合记录用来补充分组接口可能缺少的项目，能看到的项目取决于云端实际收到并保留的数据。各项独立标注记录时间，刷新不会触发远程命令。
- 蓝牙发送 info 后自动显示全部消息。中文显示与云端面板只显示 ICCID 和 IMSI 的末四位。原始报文、串口和终端仍可能含完整号码。不要直接公开这些日志。
- ESP32 保留原有 DTU 轮询策略。未接 DTU 或未取得 SIM 信息时相应字段为空。915 分支支持蓝牙及 LoRa 批量任务，保留原 DTU 的 GPS 窗口及指令处理。11 优先显示批量任务，无任务时如旧窗口仍生效则显示 gwin。
- 老固件可能对任意编号都只返回 INFO、ICCID、IMSI。LoRa 发送完成不能证明对端已收到。所有查询仅报告中继自身状态。

## 批量下发定位器指令

在小程序「设备DTU指令」的目标定位器中，明确选择「全部定位器（批量下发）」，然后选择一台中继或全量中继。蓝牙连接后选择仅当前中继或全量中继。使用同一套快捷按钮或手填定位器指令，例如 `{"cmd":"pre5","value":1}`，再选 30 或 60 分钟并确认。无需手填 batch，批量有效期由页面选项决定。每台中继分别收到使用自身名称的指令。指定定位器时仍使用原有单机格式和缓存时间。停止时请选择对应的中继范围。参数会重复生效，批量改名会造成多台设备同名，改频可能使设备失联，重启指令会反复执行。

| 操作 | 发送给中继的消息示例 |
|---|---|
| 地图「全体」批量定位 | `{"deviceId":"v3-108","cmd":"batch","value":"gps,0","time":30}` |
| 30 分钟内开启预搜早报 | `{"deviceId":"v3-108","cmd":"batch","value":"pre5,1","time":30}` |
| 60 分钟内设置定位器时间段 | `{"deviceId":"v3-108","cmd":"batch","value":"cfg,30,0M,0M,6","time":60}` |
| 立即停止当前批量指令 | `{"deviceId":"v3-108","cmd":"batch","value":"off","time":0}` |

- 地图「全体」只向小程序判定为工作时段内的中继发送。每次收到符合条件的上报时，向该定位器下发 `9|定位器名|gps|0`。30 分钟是批量任务的有效期。地图和设备页共用同一条任务，覆盖、停止或到期后，之前的任务都不会恢复。需要提前停止时，在设备 DTU 指令页选择对应中继并停止批量下发。
- 目标为所选中继。每台中继在 RAM 中保留一条，收到有效新指令即覆盖并重新计时，重启清空。停止不会撤销定位器已经保存的设置，也不清除单机指令。
- 只在收到类型 1、2 时排队，沿用约 800 ms 的回复延时。同一台定位器在有效期内再次上报仍可收到。依次优先处理独立指令、批量指令和对时。发送前再次检查有效期与批次，过期或被替换的批次不会发出。5、6、8 等消息不触发下发。
- 只将 value 中的第一个逗号改成分隔符。例如收到 v3-10 的上报后发送 `9|v3-10|cfg|30,0M,0M,6`。value 最多 25 个可见 ASCII 字符，不含空格和竖线。按设备名最多 5 字节计算，含 NUL 和 CRC 共不超过 36 字节。更长设备名逐帧检查，超长不截断下发。
- 仅在原有射频工作时段内回复。批量指令不唤醒定位器，不占用单机指令缓存。中继无逐台确认，网络提交成功不能证明定位器收到。多中继覆盖同一区域时，可能出现同时回复。

用 `tools/build.ps1 -TestImage` 生成仿真镜像，再运行 `python tools/test_batch.py` 验证批量指令。

## ESP32 点名与 STM32 缓存回传

STM32 作为应答端，使用 PAN3029 收发，无需蓝牙。两端实际工作频率须一致。
现有 DTU 上报队列、对时及终端下发功能保留。串口日志可查看以下步骤。

1. ESP32 发出整帧 `find`，STM32 打印 `[CALL]`，按芯片 ID 和时钟分散等待 2～5 秒。
   再次收到时重新计时，射频空闲时回复 `name|本机名`。
2. 收到完整的 `本机名|pull`（全部）或 `本机名|pull|125`（仅 1、2、5 类）后启动一批，`[ONE]` 显示批次和条数。空缓存不发包。
3. 从最新缓存开始逐条取出，重要模式直接清除未选中的记录，类型 1 的零坐标也保留在回传内容中。每条待发记录拼成 `原上报文本 dev=本机名 t=接收时刻`。
   未对时则 t 先存开机秒数（`HAL_GetTick()/1000`）；取得有效网络时间后，
   缓存中尚未取出的记录按各自接收时刻换算为 Unix 秒，之后新记录直接存 Unix 秒。
   已取出的记录不追溯。
   `[TX]` 显示 `3|批次|记录号|片号/片数|内容`，批次和记录号使用 0–9、A–Z 循环，
   片号从 1 开始，每片最多 22 字节内容。沿用文本加 NUL、CRC16 低字节在前的格式。
   起发间隔至少 250 ms，须等上一片完成或超时；不等对端确认，不重发。
   整批结束后恢复连续接收。LoRa 关闭或故障恢复中止当前批，尚未取出的记录留在 RAM。

缓存与 DTU 队列独立。仅保存 1、2、5、6、8 类上行，复用时间和坐标转换后的文本。
环形缓存 3200 字节，每条占文本长度加 5 字节（长度字节最高位标记待回填时间），最多 100 条，满时淘汰最旧记录，
断电或 MCU 复位丢失。含 dev 和 t 的整条记录最多 119 字节，超长跳过，DTU 上报照常。
转发期间占用 LoRa，不能同时接收终端上行。

先运行 `tools/build.ps1 -TestImage`，再执行 `python tools/test_relay.py` 验证应答和分片。
实机联调时先让 STM32 收到终端帧，再从 ESP32 发起 `getallinfo`，核对
`[ALLINFO] name|本机名` 和 `[RELAY]` 记录。ESP32 仍只点名本轮最后记住的设备。

### 蓝牙单跳分发 · 类型 7

小程序「设备DTU指令」连接 ESP32 后，先选目标定位器，再选「仅当前中继」或「全量中继」。切换蓝牙设备后默认仅当前。全量包括当前中继和可直接收到本次广播的同频、同参数中继。DTU 继续使用原来的选台及下发方式。STM32 只接收 LoRa 分发，无需蓝牙。

| 蓝牙操作 | 示例 |
|---|---|
| 本机独立指令 | `{"deviceId":"v3-7","cmd":"pwr","value":20,"time":60,"fwd":0}` |
| 全量独立指令 | `{"deviceId":"v3-7","cmd":"pwr","value":20,"time":60,"fwd":1}` |
| 全量批量定位 | `{"deviceId":"v3-110-433","cmd":"batch","value":"gps,1","time":30,"fwd":1}` |
| 全量停止 | `{"deviceId":"v3-110-433","cmd":"batch","value":"off","time":0,"fwd":1}` |

- 仅蓝牙解析 fwd。0 仅本机，1 本机加广播。省略时保持旧行为，独立指令转发一次，批量仅本机。发给中继自身的普通配置不广播。旧固件可能忽略 fwd，先升级所有参与的中继，再使用新版小程序。
- 入口收到类型 1、2 上报后保护 4 秒，期间仍处理原有定位器回复，避免类型 7 抢占接收窗。空闲时尽快发送，忙时排队。批量及停止各尝试两次，第二次目标间隔 5～10 秒，超过首发后 15 秒不再补发。停止首发等待最多 30 秒。每个中继只保留一个批量任务；新指令覆盖旧任务，停止不会撤销已应用的参数。
- 独立指令转发一帧 `7|v3-10|pwr|20|60`。剩余分钟向上取整。常规使用数字 0～120，0 表示永久。正文超出 33 字节时，0～60 分钟支持末段单字符编码，A、B、C、D 对应永久、15、30、60，其他值使用 centen_forward.h 的映射。例如 `7|v3-10|cent|26.52995,109.39024|C` 正好 33 字节。超过能力的请求不截断。DTU 原有协议保持不变。
- 批量帧为 `7|B|itt|指令,参数`。i 为单字符任务号，tt 为剩余秒数的两位 62 进制表示，字符表依次为 0～9、A～Z、a～z。例 `7|B|hT2|gps,1` 表示任务 h 剩余 1800 秒，`7|B|i00|off` 表示停止。总计最多 8 字节头部、25 字节指令、1 字节结束符、2 字节 CRC。可接收简写 `7|B|30|gps,1`、`7|B|60|pre5,1`、`7|B|0|off`。
- 收到的类型 7 只入本地指令缓存，不再转发，不回复确认，不进 DTU 上传或数据回放。收到批量帧后保留最近 8 个任务的短标记 20 秒，重复副本不重新计时。不同入口恰好使用相同短标记和内容时可能被当作重复请求。各中继独立处理类型 1、2 上报，单机指令优先，沿用约 800 ms 延迟。
- 蓝牙写入成功只表示写入当前连接。串口 `[FWD]` 表示发起分发，`[FWD RX] batch=1` 表示接收端已应用，2 为重复，-1 为无效。可在中继上查 `info|11` 复核。停止时也需选择全量，漏收停止的中继可能继续到期。多中继同时回复可能碰撞。未加入跨牧场隔离、来源认证或多跳接力，CRC 仅检错，同频覆盖区内请谨慎操作。

## V1.3 outdoor recovery update (2026-11-26)

This is the current build and recovery specification. The V1.1 notes below
are historical. The Keil project now uses its own `Common/` and Arm Compiler
6.24; the build script follows that compiler selection.

- `SystemInit()` starts IWDG before the C runtime, HAL, HSE/PLL, peripherals
  or logs. This function uses only registers and a bounded synchronization
  wait. It must remain connected when replacing generated startup code.
  The reload is nominally 10 seconds; actual timeout follows the LSI clock.
- BKP DR1 uses a 16-bit cookie. DR2/DR3 hold the streak and its complement;
  DR4/DR5 hold a requested recovery reset reason and its complement. Software
  recovery resets count as faults; an ordinary `relayreboot` does not add one.
- From the third consecutive fault boot, startup waits 30/60/120/240 seconds,
  then caps at 300 seconds. This happens on HSI after HAL_Init, before HSE/PLL.
  IWDG is fed during this bounded wait. HSE/PLL configuration errors request a
  marked reset. Startup logging occurs after UART initialization.
- Uptime alone no longer clears the streak. Sixty continuous seconds of
  healthy local UART/module replies and expected RF service are required.
  The RF register probe includes RX mode and the saved frequency value;
  it is not an RF/antenna reception test. No platform PING is required to
  qualify local health. An intentional RF-off state or closed work window
  suspends RF recovery. Normal quiet RF does not by itself escalate to MCU reset.
- RF recovery always pulses the hardware reset. It rebuilds SPI after a
  bus error or repeated failures. Failure history survives a successful init
  until stable local operation. Twenty accumulated unstable recovery failure
  events cause a marked MCU reset. Three consecutive TX timeouts schedule RF
  recovery. Recovery status `8|name|RFREC|failures|` can be uploaded with RF off,
  at most once per minute while recovering in a work window.
- Three local UART errors request abort/deinit/peripheral-reset/init/re-arm.
  Three rebuild attempts without stable recovery lead to a marked MCU reset
  on the next required rebuild. Overflowed/bad frames alone are not reboot
  triggers. The existing RAM queue retains failed UART transmissions.
- Automatic DTU resets for missing network time/platform heartbeats back off
  by 3/6/12/24/30 minutes, capped at 30 minutes. A valid PING resets this network
  backoff. A locally silent DTU has an independent three-minute response
  window (after a valid time, query interval plus one minute). Three modem
  resets without a valid local reply lead to a marked MCU reset on the next
  no-response recovery request. Valid CSQ, time, SIM, PING or platform command
  replies prove local liveness; platform failure alone does not reboot MCU.
- `[BOOT]` and `[REC]` diagnostics identify reset cause/streak. Recovery reason
  numbers are 1=RF, 2=UART, 3=unresponsive DTU, 4=clock, 5=IWDG. Software recovery
  reports use existing type 8: `8|name|RECBOOT|reason|`; IWDG keeps `rst_iwdg`.
  These uploads use the existing queue/UART protocol, without a new server ACK.

### Atomic settings and upgrade behavior

V2 settings occupy 104 bytes at the start of each existing reserved 1 KB page
(`0x0800F800`, `0x0800FC00`). Version, sequence, configuration, center coordinate,
device name and power share one CRC and one final commit word. Every save
erases only the inactive page, writes/reads back the payload and commits last.
Boot selects one complete snapshot. Unchanged V2 settings cause no erase.

Original single-page settings and V1.1/V1.2 records remain readable. Complete
V1 pages are preferred over a V1.2 page interrupted between its three commits;
legacy identity fallback checks the other page correctly. Migration occurs on
the first requested save, leaving the selected legacy page intact until the
new snapshot commits. No migration write occurs merely because the board boots.
Preserve the reserved pages during programming. Old firmware cannot read V2;
after both pages migrate, downgrading requires exporting/migrating settings.

### Current build and verification

```powershell
.\tools\build.ps1
.\tools\build.ps1 -TestImage
python -m pip install -r .\tests\requirements.txt
python .\tools\test_support.py
python .\tools\test_dtu_upload.py
python .\tools\test_recovery.py
```

Use `-CompilerBin` for a nonstandard compiler installation, and set
`CENTEN_COMPILER_BIN` for the support-test compiler. Production HEX/AXF are in
`build/`; the distinct test image in `build/test-image/` disables C inlining
to expose private entry points for fault injection. It is not the release HEX.

Recovery tests execute actual ARM settings save/load, early watchdog, backup
state, UART rebuild and recovery control flow with hardware substitutes. They
cut saves at every halfword/commit boundary in both directions, including V1
migration. They also cover failed writes, sequence/tick wrap, corrupt backup
state, RF-off reporting, intentional shutdown/work windows, stable-health
timers, and network versus local-fault recovery.

These tests do not program a device or verify real brownout, watchdog timing,
SPI/RF signals, DTU registration or environmental lifetime. The board still
needs physical fault injection and outdoor validation. No controllable module
power supply has been added; power-cycle-only failures need hardware support.

## V1.1.1 DTU upload diagnostics and scheduling fix

- Restores USART1 queue/send/receive/query diagnostics: `[DTU Q]`,
  `[DTU Q TX]`, `[DTU TX FAIL]`, `[DTU RX]`, `[DTU QUERY]` and `[DTU TIME]`.
- A deferred queue check no longer resets the two-second send throttle.
  The first queued upload can be sent at the existing five-second boot guard
  boundary; a query-blocked upload can proceed as soon as the query and guard
  allow it, without an additional throttle delay.
- An accepted network-time reply immediately clears the query-pending flag.
- V1.1.1 does not change the wire JSON schema or type-9 forwarding policy.
  Type 9 is a radio command, not telemetry. Before network time is available,
  `tm` remains zero; DTU UART completion is not a server acknowledgement.
- `python tools/test_dtu_upload.py` runs the real firmware image's OnSlave,
  sendToDtu, processDtuQueue and nettime response functions in an ARM CPU,
  replacing only UART/GPIO/tick hardware calls. It verifies the user's exact
  type-2 frame, type-9 handling, boot/query guards, HAL_BUSY retention/retry,
  JSON bytes handed to USART3 and restored diagnostic output.


## 2026-11-24 reliability update (V1.1)

This STM32F103C8T6 gateway forwards PAN3029 uplinks through USART3 to a DTU.
The shared `../Common` directory is still required. This update does not edit
the shared driver or change its frequency/SF/BW/CR defaults.

### Changes

- UART always receives into a dedicated byte, then pushes to a 1024-byte SPSC
  ring (1023 usable bytes). Full rings count discarded bytes and continue
  receiving. UART errors request abort/clear/re-arm from the main loop.
- CR/LF-delimited DTU replies and balanced JSON objects are processed one by
  one. Adjacent JSON objects are supported. Legacy unterminated text uses a
  500 ms idle fallback; incomplete JSON is rejected. Frames are limited to
  511 bytes, decoded command fields to 31 characters. There is no shared
  receive/parse buffer.
- A bounded JSON reader supports whitespace, quoted/numeric values, escaped
  strings and numeric/quoted cache expiry (0..120 minutes). It rejects missing
  IDs/commands, duplicates, invalid JSON, truncated fields and frame delimiters.
  Protocol identifiers and values use printable ASCII; IDs/commands use
  letters, digits, hyphen or underscore. Unicode escapes outside ASCII and NUL
  are rejected. Upload strings are JSON escaped.
- LoRa uplinks up to 96 text bytes have an independently reserved NUL terminator.
  An optional on-air trailing NUL is accepted, preserving ONLY_SEND's
  `strlen(msg)+1` format; longer or internally embedded-NUL frames are rejected.
  Outgoing command buffers allow
  the full 97-byte maximum (`9|` plus three 31-byte fields), and all lengths
  are checked before transmission. The terminal must independently support
  the received command length; this update does not change terminal firmware.
- EXTI2 only sets an event flag. All PAN3029/SPI operations run in the main
  loop. SPI errors are latched to avoid repeated blocking failures, and RF
  recovery is retried without trapping the DTU in a boot error loop.
- Downlink jobs preserve the existing 800 ms command / 1200 ms sync delays
  using deadlines instead of HAL_Delay. TXDONE and the 3-second timeout are
  polled from the main loop. At most 8 reply jobs are pending. Expired wake
  windows are discarded. Command cache entries clear on TXDONE, not timeout;
  commands replaced while a TX is in progress are preserved by generation ID.
- No zero timestamp sync frames are sent. Dates and coordinate ranges are
  validated. Time anchors are advanced incrementally and deadlines use signed
  differences so tick wrap is handled. A command cache expiry at tick zero
  is distinct from a permanent entry.
- DTU query spacing is scheduled without 300 ms sleeps. All reset reasons
  share a 180-second registration grace. Failed network time queries can
  trigger a reset only after that grace; the first PING uses its configured
  timeout, default 1200 seconds. UART/heartbeat/query state is reinitialized
  on every DTU reset.
- PA6/MISO is configured as input. TX power is restored after RF wake and
  changes during transmission are deferred until the transmitter is idle.
- Stack allocation increases from 1 KB to 2 KB. Keil uses optimization level
  2 for space, matching `tools/build.ps1`. Unused USART2 MSP branches and
  repetitive/test-only debug output have been removed.
- The type 8 query table above describes the on-demand replies. USART1
  also prints recovery and queue diagnostics on each valid query.

### Flash compatibility

The final **two 1 KB pages**, `0x0800F800` and `0x0800FC00`, are reserved for
configuration. The linker application limit is **0xF800 (62 KB)**. Each new
record contains a version, sequence, both strings, CRC32 and a commit word.
The inactive page is erased and written, read back, and committed last. The
old record is retained on failure. Unchanged values are not erased again.

At startup a valid new record is preferred. If none exists, the old magic/
string layout in `0x0800FC00` is read and validated. The first new save goes
to `0x0800F800`, leaving that old page intact until the new record commits.
Power loss while writing cannot turn an incomplete new record into a valid
record. Actual brownout/flash failure behavior still needs a board test.

The programming tool must preserve the configuration pages when upgrading.
A full-chip erase removes both formats. Downgrading to older firmware after
both pages have adopted the new format requires a configuration migration.

### Build

On a machine with Keil ARMCC 5.06u7 installed:

```powershell
.\tools\build.ps1 -CompilerBin 'D:\Keil_v5\ARM\ARM_Compiler_5.06u7\Bin'
```

The script compiles every C/assembly file in the Keil project, links with the
same application/RAM limits and creates `build/CENTEN.axf`, `CENTEN.hex`, a map,
call graph and log. It does not launch a GUI, attach a probe, or program a board.
The original Keil project can also be opened normally. The installed MDK-Lite
linker has a 32 KB image limit; keep checking final ROM size when adding code.

The `.ioc` now describes SPI1, the current GPIOs and UART1/UART3. CubeMX
regeneration is not part of the automated checks; review its generated diff
because main-loop business code and `MX_NVIC_Init` are customized.

### ARM CPU regression tests

```powershell
python -m pip install -r .\tests\requirements.txt
python .\tools\test_support.py
```

Run the firmware build first. Set `CENTEN_ARMCC_BIN` if the compiler directory
differs. The test runner links the production support/UART objects, emulates
their ARM instructions with a Cortex-M3 CPU, and replaces only HAL UART start
and HAL_GetTick with test doubles. It tests wrap/full/recovery of the RX ring,
JSON framing and invalid input, 64/100-byte command buffers, escaping, dates,
tick deadlines, CRC corruption and interrupted record writes. It invokes the
production RX callback 1400 times, including ring-full conditions.

These tests do not validate actual SPI signals, RF timing, modem registration,
terminal acknowledgments or physical flash power loss. The DTU platform
protocol still has no new application-level acknowledgement or offline disk
queue. The 5-entry upload queue still discards the oldest message when full;
the 2-second send throttle is unchanged. Device UID/name mappings are unchanged.
The time zone contract with the DTU/platform also remains unchanged.

## 按中继回传缓存（pull）

ESP32 433 V3/V4 从 V1.11 起、915 分支从 V1.7.1 起、STM32 从 V1.13 起支持最新优先和重要数据模式。
小程序蓝牙页发现中继后，先选数据范围再点中继名。首次默认全部，记住上次选择。
例如手机连接 v3-110-433，点名 v3-105。

~~~json
{"cmd":"pull","value":"v3-105","deviceId":"v3-110-433","time":0}
{"cmd":"pull","value":"v3-105","deviceId":"v3-110-433","time":0,"filter":"125"}
~~~

- 全部数据使用 `v3-105|pull`。重要数据使用 `v3-105|pull|125`，只回传类型 1、2、5，包含零坐标的类型 1。其他类型直接清除，无法补取。
- 按入缓存顺序从新到旧逐条取出。同一条记录的类型 3 分片仍从第 1 片开始，保留原接收时间。沿用取出即消费的策略，不等确认，丢片也不补发。空缓存或全部被过滤时没有回传帧。
- 发起点名的 ESP32 和被点名中继都要升级。旧版 ESP32 可能按全部数据处理筛选请求，旧版 STM32 可能忽略该请求。此选择不改变本机蓝牙自动同步或 DTU 上报。

## 蓝牙管理中继

ESP32 433 V3/V4 从 V1.12、915 分支从 V1.7.2、STM32 从 V1.14 开始支持。入口和目标都要升级。
连接 ESP32 后，进入小程序的中继管理。蓝牙默认操作当前中继，也可切换 DTU。换蓝牙设备后重选目标。指定中继可搜索或输入真实机名，省略蓝牙名称的频段后缀。

### 路由

- 当前中继直接执行现有蓝牙指令。DTU 仍使用原来选定的云端设备。蓝牙掉线不转云端。
- 指定远端和全量操作使用独立的 `rc` 封装，避免旧版入口把发给其他中继的命令当作本机指令。`deviceId` 为蓝牙入口，`relay` 为目标名称或 `*`。`op` 为操作。与给定位器分发任务的类型 7 无关。
- LoRa 文本 `R|目标|操作|参数` 最多 33 字节，另加 NUL 和软件 CRC16 两字节。单跳一次，不转发、不自动应答。入口安排一次发射，避开自己观测到的 1、2 类上报后 4 秒窗口，最长排队 30 秒。忙时拒绝新任务。`*`使入口在 TXDONE 后也执行。入口发射超时则本机跳过该全量操作。
- 蓝牙日志中的 `queued`、`sent` 分别表示入口排队和发射完成，均不证明远端收到了指令。`busy`、`off`、`invalid`、`expired`、`timeout` 分别表示繁忙、射频关闭、参数无效、过期和发射超时。
- 协议未增加身份认证、牧场分组和防重放。CRC 只校验传输错误。全部中继的实际范围是直接收到的所有支持该协议的同频中继，不能按云端账号隔离。仅在可控无线环境使用。

~~~json
{"cmd":"rc","deviceId":"v3-110-433","relay":"v3-105","op":"info","value":"4","time":0}
{"cmd":"rc","deviceId":"v3-110-433","relay":"v3-105","op":"read8","value":"1","time":0}
{"cmd":"rc","deviceId":"v3-110-433","relay":"*","op":"pwr","value":"18","time":0}
~~~

### 取回状态

1. 指定中继发送 `R|v3-105|info|4`。目标把运行状态存为类型 8 快照，有可用 DTU 时沿用原队列上报。远程仅开放单项 1 和 4～12。全部查询、ICCID 和 IMSI 仅限本机蓝牙或 DTU。
2. 等入口发射完成，点“读取最近状态”，发送 `R|v3-105|read8|1`。原缓存中最新的一条本机类型 8 走类型 3 分片回传，显示在小程序信息区。不消费缓存，无记录时不发包。未对时、丢包或旧快照均不能作为本次操作成功的依据。
3. 蓝牙页的“全部数据”仍可逐条回传并清除这些记录。“重要数据”只回传 1、2、5，类型 8 会被跳过且删除。缓存为 RAM，满时淘汰最早记录，重启后清空。ESP32 若正在直接同步自己的蓝牙缓存，也可能先取走记录。

### 操作范围

| 操作 | 指定 | 全部 | 缓存内容或影响 |
|---|---|---|---|
| pwr | 支持 | 支持 | 设备概况，功率上限按频段校验 |
| cent | 支持 | 支持 | 农场中心 |
| cfg | 支持 | 支持 | 当前工作时段配置 |
| cache | 支持 | 支持 | 容量与条数，修改可能清空旧记录 |
| dbg | 支持 | 支持 | 沿用原 0/1 日志逻辑，附运行状态 |
| reset | 支持 | 支持 | 重启清空缓存，不能靠旧快照确认 |
| freq | 支持 | 禁止 | 405～960 MHz，切换后重启，原频率无法继续通信 |
| rfsw | 支持 | 禁止 | 关闭后需要 DTU、现场或重启恢复 |
| ren | 支持 | 禁止 | 参数用新名称。ESP32 改名会重启，之后按新名访问 |
| info、read8 | 支持 | 禁止 | 只对指定中继生成或读取状态 |
| bind、act、dbg=2 | 禁止 | 禁止 | 不经 LoRa 管理路径执行 |

现有 DTU 正常发送受工作时间和队列容量限制。缓存是实际状态快照，没有逐命令成功码。
