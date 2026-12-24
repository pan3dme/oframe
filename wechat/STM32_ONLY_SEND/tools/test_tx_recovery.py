"""V2.30 tests using the actual Thumb image. Run node tools/build_watchdog.cjs --gps-test
then python tools/test_tx_recovery.py. The MCU peripherals and time are simulated.
"""
from unicorn import UC_HOOK_CODE
from unicorn.arm_const import UC_ARM_REG_PC
from test_gps_slots import Locator, symbols, UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3

LIMIT = 14400
VER = 0x0800e000
MASK = 0xffffffff


class Board(Locator):
    def __init__(self, failures=0, start_error=False, **options):
        super().__init__(**options)
        self.enabled = True
        self.failures = failures
        self.start_error = start_error
        self.inits = self.spi_inits = self.spi_deinits = 0
        self.baselines = []
        self.power = []
        self.ready_at = 0
        self.rtc = None
        self.hook('rtc_read_counter', lambda: self.ms // 1000 if self.rtc is None else self.rtc)
        self.hook('HAL_NVIC_DisableIRQ', lambda: self.set_irq(False))
        self.hook('HAL_NVIC_EnableIRQ', lambda: self.set_irq(True))
        self.hook('HAL_SPI_DeInit', self.spi_down)
        self.hook('HAL_SPI_Init', self.spi_up)
        self.hook('rf_init', self.init_radio)
        self.channels = []
        self.hook('rf_set_default_para', lambda: self.channels.append(self.c.reg_read(UC_ARM_REG_R0)))
        self.hook('rf_set_tx_power', lambda: self.power.append(self.c.reg_read(UC_ARM_REG_R0)))
        self.c.mem_map(0x1ffff000,4096)  # UID read by info 5
        self.w('currentTxPower',17,1)

    def set_irq(self, enabled):
        if self.c.reg_read(UC_ARM_REG_R0) == 8:
            self.enabled = enabled

    def spi_down(self):
        assert not self.enabled
        self.spi_deinits += 1

    def spi_up(self):
        assert not self.enabled
        self.spi_inits += 1

    def init_radio(self):
        assert not self.enabled
        self.inits += 1
        self.ready_at = self.ms + 3000

    def transmit(self):
        assert self.enabled, 'attempted TX with EXTI2 disabled'
        assert self.ms >= self.ready_at, "TX before radio warmed up"
        self.baselines.append(self.r('lastTxDoneRtc'))
        super().transmit()
        if self.start_error and len(self.sent) <= self.failures:
            return 1

    def tx_done(self):
        if len(self.sent) <= self.failures:
            self.advance(100)
            return 0
        return super().tx_done()

    def invoke(self, name, *args):
        for reg, v in zip([UC_ARM_REG_R0,UC_ARM_REG_R1,UC_ARM_REG_R2,UC_ARM_REG_R3], args):
            self.c.reg_write(reg, v & MASK)
        self.call(name)
        return self.c.reg_read(UC_ARM_REG_R0)


def expect_reset(board, name, reason):
    try:
        board.call(name)
    except AssertionError as e:
        assert e.args[0][:2] == ('unexpected reset', reason), e
        return
    raise AssertionError('missing reset')


# No changes in the normal slot cadence, including a long existing slot gap.
a = Board(interval=60)
a.ms = 100000
a.w('fastStartRounds',1,1)
a.w('syncedTimestamp',37860-100)
a.w('nextTxTimestamp',37860)
a.call('OnMaster')
assert a.r('nextTxTimestamp') == 43200
assert a.r('lastTxDoneRtc') == 101 and a.rx == 1 and len(a.sent)==1 and not a.inits
a.call('linkNoteValid')
assert a.r('lastTxDoneRtc') == 101
a.w('syncedTimestamp',2000000000)
a.call('scheduleAfterSync')
assert a.r('lastTxDoneRtc') == 101
for anchor in (0,101,0xfffffff0):
    a.w('lastTxDoneRtc',anchor)
    for elapsed in (0,1,100,LIMIT-1,LIMIT,LIMIT+1):
        now=(anchor+elapsed)&MASK
        assert a.invoke('txGuardDue',now)==int(elapsed>=LIMIT)
        for gap in (0,1,60,3600,86400):
            expected=(now+min(gap,max(0,LIMIT-elapsed))) & MASK
            assert a.invoke('txBoundWake',now,now+gap)==expected
print('PASS: independent TXDONE clock, normal slots, STOP wake bound, rollover')

# Timeout or rejected TX must rebuild before the ordinary TXTO diagnostic.
for start_error in (False, True):
    a=Board(1,start_error)
    a.ms=100000
    a.w('lastTxDoneRtc',70)
    a.call('OnMaster')
    assert a.baselines == [70,70] and a.r('lastTxDoneRtc')>100
    assert a.enabled and a.power==[17] and a.spi_inits==a.spi_deinits==a.inits==1
    assert a.rx==0 and a.r('periodicSeen',1)==0
    assert a.sent[1].startswith('8|v0-0|txto|5500,1|'),a.sent
    assert a.r('txFailCount')==1 and not a.r('txTimeoutNeedReport',1)
    a.call('OnMaster')
    assert a.rx==1 and len(a.sent)==3 and a.r('periodicSeen',1)
print('PASS: TX timeout and radio start error re-arm EXTI2 before warning; next RX succeeds')

# Force a normal type 2 even in a GPS window, without powering GPS.
for failures in range(4):
    a=Board(failures)
    a.ms=LIMIT*1000
    a.w('nextTxTimestamp',1700000000)
    a.w('txFailSkipWindow',1,1)
    a.w('gpsPreSearched',1,1)
    a.w('gpsPreFixOk',1,1)
    a.w('gpsExtLimit',120000)
    if failures==3:
        expect_reset(a,'OnMaster',3)
        assert not a.r('lastTxDoneRtc') and not a.rx
    else:
        a.call('OnMaster')
        assert a.rx==1 and a.enabled and a.r('lastTxDoneRtc')>=LIMIT
        assert a.r('periodicSeen',1)==1 and a.r('gpsExtLimit')==0
        assert a.r('nextTxTimestamp')<1700000000 and not a.powerups
    assert a.inits==a.spi_inits==a.spi_deinits==min(failures+1,3)
    assert a.r('txFailCount')==failures
    assert len(a.sent)==a.inits and len(set(a.sent))==1 and a.sent[0].startswith('2|')
    assert all(t==0 for t in a.baselines)
print('PASS: four-hour recovery, 1/2/3 attempts, no false success, reset on exhaustion')

a=Board()
a.ms=(LIMIT-3)*1000
a.w('nextTxTimestamp',1000000)
a.call('gpsPreSearch')
assert a.ms<=LIMIT*1000+100 and not a.r('gpsPowerState',1)
a.call('OnMaster')
assert a.sent[0].startswith('2|') and a.rx==1 and a.inits==1
a=Board()
a.rtc=0
a.call('linkSilenceCheck')
a.rtc=7200
a.call('linkSilenceCheck')
assert a.r('linkRecoveryStep',1)==1
a.rtc=14400
expect_reset(a,'linkSilenceCheck',7)
print('PASS: blocked presearch exits for guard; original 2h + 2h link supervision remains')

# Old 4-byte version marker, new compound record and recovery after simulated restart.
a=Board()
a.w('debugEnabled',1,1)
a.w('gpsSearchMaxMs',33)
assert a.invoke('NvStore_Save',VER,0xa5a55a60,symbols['gpsSearchMaxMs'],4)==1
a.w('gpsSearchMaxMs',240000)
a.call('checkVersionReportFlag')
assert a.r('readInfoNeedReport',1) and a.r('debugEnabled',1)==1
a.w('readInfoNeedReport',0,1)
assert len(a.command('dbg|0'))==2
assert a.r('debugEnabled',1)==0
assert len(a.command('mode|255'))==1
n=a.erases
a.command('mode|255')
assert a.erases==n
def reboot(previous):
    b=Board()
    b.w('debugEnabled',1,1)
    b.c.mem_write(VER,bytes(previous.c.mem_read(VER,8192)))
    b.call('NvStore_Recover')
    b.call('checkVersionReportFlag')
    assert not b.r('readInfoNeedReport',1)
    return b
b=reboot(a)
assert not b.erases and b.r('debugEnabled',1)==0 and b.r('sendModeVal',1)==255
assert b.command('dbg|1')[-1].startswith('8|v0-0|dbg|1|')
assert b.command('mode|7')[-1].startswith('8|v0-0|mode|7|')
b.command('extm|3')
c=reboot(b)
c.call('loadSearchTimeFromFlash')
assert c.r('sendModeVal',1)==7 and c.r('debugEnabled',1)==1 and c.r('gpsExtendMin')==3
assert 'V2.30' in c.command('info|4')[-1]
print('PASS: journaled debug/sendmode, repeat saves, V2.24 upgrade, info, independent GPS settings')

# Run the real STOP scheduler near the deadline. Hardware alarm stand-in advances
# the raw RTC to each programmed target. SysTick stays frozen between segments.
a=Board()
a.rtc=LIMIT-8
a.w('syncedTimestamp',1700000000)
a.w('syncedRtcSec',0)
a.hook('Safety_HadFault',lambda:1)
a.hook('rtc_clear_alarm_flag',lambda:0)
a.hook('HAL_InitTick',lambda:0)
a.hook('SystemCoreClockUpdate',lambda:0)
a.hook('HAL_SuspendTick',lambda:0)
a.hook('__NVIC_GetEnableIRQ',lambda:1)
targets=[]
def alarm():
    target=a.c.reg_read(UC_ARM_REG_R0)
    assert 0 < target-a.rtc <= 3
    targets.append(target)
    a.rtc=target
a.hook('rtc_set_alarm',alarm)
# Unicorn has no low-power event latch. Skip SEV/WFE; the alarm/tick hooks
# above supply the elapsed time and the real code restores GPIO/IRQs.
def wfe(cpu, addr, size, user):
    if size==2 and bytes(cpu.mem_read(addr,2))in (b'\x20\xbf',b'\x40\xbf'):
        cpu.reg_write(UC_ARM_REG_PC,(addr+2)|1)
base=symbols['enterStopUntil'] & ~1
a.c.hook_add(UC_HOOK_CODE,wfe,begin=base,end=base+640)
try:
    a.invoke('enterStopUntil',1700000000+LIMIT+86400)
except Exception:
    pc=a.c.reg_read(UC_ARM_REG_PC)
    print('STOP pc',hex(pc),hex(base),bytes(a.c.mem_read(pc,8)).hex(),targets)
    raise
assert targets==[LIMIT-5,LIMIT-2,LIMIT] and a.enabled,targets
assert a.invoke('txGuardDue',a.rtc)==1
print('PASS: STM32 STOP segment alarms capped at 4h with IRQ restoration')

# A GPS slot outside the link watchdog's work window must still recover.
a=Board()
a.c.mem_write(symbols['configStr'],b'30,00,0M,6\0')
a.ms=LIMIT*1000
a.w('gpsPowerState',1,1)
a.w('loraTxMax',24,1)
a.w('debugEnabled',1,1)
a.w('tx_count',998)
a.c.mem_write(symbols['deviceName'],b'v3-10\0')
a.call('OnMaster')
assert len(a.sent)==1 and a.sent[0].startswith('2|v3-10|') and a.sent[0].endswith('|85|999|')
assert a.rx==1 and not a.r('gpsPowerState',1)
# First boot emits the existing 11 info messages once. Read the new version
# and check the current day-search and extension-time responses are present.
a=Board()
a.call('checkVersionReportFlag')
a.call('OnMaster')
assert len(a.sent)==12 and a.rx==1,a.sent
assert any('|info|' in f and 'V2.30' in f for f in a.sent)
assert any('|daytm|' in f for f in a.sent)
assert any('|extm|' in f for f in a.sent)
assert not a.r('readInfoNeedReport',1)
print('PASS: guard outside work hours, short type 2 and first-boot info')

# Upgrade the 8-byte V2.27 record without losing dbg or mode.
import struct
a=Board()
a.c.mem_write(0x20003f00,struct.pack('<IBBH',36,77,0,0x5246))
assert a.invoke('NvStore_Save',VER,0xa5a55a60,0x20003f00,8)==1
a.call('checkVersionReportFlag')
assert (a.r('sendModeVal',1),a.r('debugEnabled',1),a.r('currentFreqHz'))==(77,0,433000000)
a.w('readInfoNeedReport',0,1)
n=a.erases
for bad in ('','400','565x','566','600','809','961','-1','915|junk','433'):
    a.command('freq|'+bad)
a.command('freq|915','v0-8')
assert a.erases==n and a.r('currentFreqHz')==433000000
for mhz in (405,565,810,960,915):
    a.cmd=('9|v0-0|freq|%d'%mhz).encode()
    expect_reset(a,'OnMaster',15)
    a=reboot(a)
    assert a.r('currentFreqHz')==mhz*1000000 and a.r('sendModeVal',1)==77
    a.call('rebuildRadio')
    assert a.channels==[mhz*1000000]
    a.advance(3000)  # Standalone rebuild, then wait as the scheduler would.
    assert '|%dHZ|'%mhz in a.command('info|4')[-1]
a.command('dbg|1')
a=reboot(a)
assert a.r('currentFreqHz')==915000000 and a.r('debugEnabled',1)==1
print('PASS: freq bounds, targeting, flash migration, reset, radio rebuild and info')


# V2.29 settings upgrade. The old channel must survive an upgrade with pre5 off.
a=Board()
a.c.mem_write(0x20003f00,struct.pack('<IBBHI',38,73,0,0x5246,915000000))
assert a.invoke('NvStore_Save',VER,0xa5a55a60,0x20003f00,12)==1
a.call('checkVersionReportFlag')
assert a.r('readInfoNeedReport',1)==1
a=reboot(a)
assert a.r('currentFreqHz')==915000000 and a.r('sendModeVal',1)==73
assert not a.r('gpsPre5Enabled',1) and not a.r('debugEnabled',1)
assert a.command('info|12')[-1]=='8|v0-0|pre5|0|'
n=a.erases
for bad in ('','00','01','-1','2','1x','1|x','0','1||'):
    a.command('pre5|'+bad)
a.command('pre5|1','v0-8')
assert not a.r('gpsPre5Enabled',1) and a.erases==n
assert len(a.command('pre5|1|'))==1 and a.erases>n
a=reboot(a)
assert a.r('gpsPre5Enabled',1) and a.command('info|12')[-1]=='8|v0-0|pre5|1|'
a.command('dbg|1')
a=reboot(a)
n=a.erases
assert a.command('pre5|1')[-1].startswith('8|v0-0|pre5|1|') and a.erases==n
assert a.command('pre5|0')[-1].startswith('8|v0-0|pre5|0|')
a=reboot(a)
assert not a.r('gpsPre5Enabled',1) and a.r('currentFreqHz')==915000000
print('PASS: pre5/echo/quiet/query/invalid commands, persisted changes only, V2.29 migration')

# Finish presearch at 12 s with a 59/60/61 s gap. Never warm the radio
# before GPS powers down. Simulate fresh initialization for the normal slot.
class EarlyBoard(Board):
    def init_radio(self):
        assert not self.r('gpsPowerState',1)
        super().init_radio()
for enabled,gap in [(0,150),(1,59),(1,60),(1,61),(1,150)]:
    for fail in ([0,1,2] if gap==61 else [0]):
        a=EarlyBoard(failures=int(fail!=0),start_error=fail==2,fix=12000)
        a.w('gpsPre5Enabled',enabled,1)
        a.w('debugEnabled',1,1)
        slot=36000-244+12+gap
        a.w('nextTxTimestamp',slot)
        a.call('gpsPreSearch')
        early=int(enabled and gap>60)
        assert a.r('gpsPreFixOk',1) and a.r('nextTxTimestamp')==slot
        assert not a.r('gpsPowerState',1) and not a.r('loraInitialized',1)
        assert len(a.sent)==a.radio_sleeps==a.inits==early and a.rx==0,(gap,a.ms,a.sent)
        assert not a.r('periodicSeen',1) and not a.r('txTimeoutNeedReport',1)
        assert bool(a.r('lastTxDoneRtc'))==bool(early and not fail)
        if early:
            assert a.sent[0]=='5|v0-0|30.50000,109.25000|85|11|P08|1|',a.sent
        a.ms=(12+gap-3)*1000
        a.call('loraInitFirstTime')
        a.advance(3000)
        a.call('OnMaster')
        assert a.sent[-1]=='1|v0-0|30.50000,109.25000|85|11|A08|%d|'%(1+early),a.sent
        assert len(a.sent)==early+1 and a.rx==1 and a.r('periodicSeen',1)
        assert not a.erases
a=EarlyBoard(sky=b'')
a.w('gpsPre5Enabled',1,1)
a.w('gpsSearchMaxMs',120000)
a.call('gpsPreSearch')
assert not a.sent and not a.inits and not a.rx
print('PASS: pre5 59/60/61, no fix, failed TX, immediate sleep, same type 1 fix and single RX')


# If the optional radio startup fails, leave the selected slot and fix in RAM.
class InitFailure(EarlyBoard):
    def init_radio(self):
        super().init_radio()
        return int(self.inits <= 3)
a=InitFailure(fix=12000)
a.w('gpsPre5Enabled',1,1)
a.call('gpsPreSearch')
assert not a.sent and not a.rx and not a.r('loraInitialized',1)
assert a.r('nextTxTimestamp')==36000 and a.r('gpsPreFixOk',1)
a.ms=241000
a.call('loraInitFirstTime')
a.advance(3000)
a.call('OnMaster')
assert a.sent==['1|v0-0|30.50000,109.25000|85|11|A08|'] and a.rx==1
print('PASS: failed early radio initialization preserves periodic type 1 and RX')
