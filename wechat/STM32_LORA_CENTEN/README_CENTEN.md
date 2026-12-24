# CENTEN firmware

## 批量下发定位器指令

在小程序「设备DTU指令」的目标定位器中，明确选择「全部定位器（批量下发）」，然后选择一台中继或全量中继。连接蓝牙时只使用当前蓝牙中继。使用同一套快捷按钮或手填定位器指令，例如 `{"cmd":"pre5","value":1}`，再选 30 或 60 分钟并确认。无需手填 batch，批量有效期由页面选项决定。每台中继分别收到使用自身名称的指令。指定定位器时仍使用原有单机格式和缓存时间。停止时请选择对应的中继范围。参数会重复生效，批量改名会造成多台设备同名，改频可能使设备失联，重启指令会反复执行。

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
2. 仅收到完整的 `本机名|pull` 后启动一批，`[ONE]` 显示批次和条数。空缓存不发包。
3. 按接收先后从缓存取记录，拼成 `原上报文本 dev=本机名 t=接收时刻`。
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

### 类型 7 中继间指令转发

ESP32 中继通过蓝牙收到发往其它设备的指令时，除本机缓存待下发外，还会发送一帧：

```text
7|<目标设备>|<cmd>|<value>|<剩余有效分钟>
```

- 剩余有效分钟为 `0` 表示永久，否则为 `1..120` 分钟；超过 33 字节文本上限的转发帧不截断，直接丢弃并打印 `[FWD] drop long`。
- 只有此类型帧从其他中继收到时不会再次转发（单跳，无循环）。
- STM32/ESP32 中继收到类型 7 后按原 `cachePendingCommand`/`cache_pending` 逻辑缓存：同目标覆盖、过期清理、最多 30 条；只打印 `[RELAY CMD]`，不进 DTU 队列、不进上行缓存、不立即回包。
- 目标终端随后上报类型 1 或 2 时，仍按原 800 ms 延迟下发 `9|<目标设备>|<cmd>|<value>`，发送成功后清除缓存。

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
- `readinfo` retains the existing three platform messages and additionally
  prints `[HEALTH]` counters to USART1 for UART drops, rejected frames, TX
  errors, queue drops, resets and RF timeouts/drops.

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
