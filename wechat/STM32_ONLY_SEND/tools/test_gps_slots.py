"""Unicorn tests for STM32_ONLY_SEND compiled with -fno-inline-functions.
Run node tools/build_watchdog.cjs --gps-test first. No device connection. Run with unicorn 2.1.4.
"""
from pathlib import Path
import binascii
import struct
import sys
from functools import reduce
from operator import xor
from unicorn import Uc, UC_ARCH_ARM, UC_MODE_MCLASS, UC_MODE_THUMB, UC_HOOK_CODE
from unicorn.arm_const import UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3, UC_ARM_REG_SP, UC_ARM_REG_PC, UC_ARM_REG_LR

default = Path(__file__).resolve().parents[1] / 'MDK-ARM/gps_test_build/STM32_ONLY_SEND.axf'
image = (Path(sys.argv[1]) if len(sys.argv) > 1 else default).read_bytes()
elf = struct.unpack_from('<16sHHIIIIIHHHHHH', image)
def section(index):
    return struct.unpack_from('<10I', image, elf[6] + index * elf[11])

symbols = {}
for idx in range(elf[12]):
    tab = section(idx)
    if tab[1] != 2:
        continue
    base = section(tab[6])[4]
    for off in range(tab[4], tab[4]+tab[5], tab[9]):
        key, val = struct.unpack_from('<II', image, off)
        symbols[image[base+key:image.index(b'\0', base+key)].decode('ascii', 'replace')] = val

def nmea(text):
    return ('$%s*%02X\r\n' % (text, reduce(xor, text.encode(), 0))).encode()

good = nmea('GNGGA,012340,3030.0000,N,10915.0000,E,1,08,1.0,0,M,0,M,,')
bad = nmea('GNGGA,012340,3061.0000,N,10915.0000,E,1,08,1.0,0,M,0,M,,')
empty = nmea('GPGSV,1,1,00,0')
weak = nmea('GPGSV,1,1,02,01,13,125,17,19,30,055,19,0')
strong = nmea('GPGSV,1,1,02,01,13,125,31,19,30,055,25,0') + nmea('BDGSV,1,1,02,03,13,125,29,02,30,055,33,0')
multi = nmea('GPGSV,2,1,05,01,13,125,31,19,30,055,25,03,13,125,29,02,30,055,33,0')
last = nmea('GPGSV,2,2,05,04,30,150,,0')
three = nmea('GPGSV,1,1,03,01,13,125,31,19,30,055,25,03,13,125,29,0')
slot = 36000

class Locator:
    def __init__(self, sky=strong, battery=85, fix=None, interval=30, cmd=False):
        c = self.c = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
        for addr, size in [(0x08000000,65536),(0x20000000,20480),(0x40000000,196608),(0xe000e000,8192)]:
            c.mem_map(addr, size)
        for i in range(elf[10]):
            kind, off, addr, _, size = struct.unpack_from('<5I',image,elf[5]+i*elf[9])
            if kind == 1 and size:
                c.mem_write(addr,image[off:off+size])
        self.ms = self.rx = self.powerups = self.last = 0
        self.sent = []
        self.battery, self.sky, self.fix, self.cmd = battery, sky, fix, cmd
        self.bad, self.tx_at = False, None
        c.reg_write(UC_ARM_REG_SP, symbols['__initial_sp'])
        c.emu_start(symbols['__main']|1,symbols['main'] & ~1,count=100000)
        assert c.reg_read(UC_ARM_REG_PC) == symbols['main'] & ~1
        for name in ['MX_USART3_UART_Init','gpsUartOff','LowPower_GpsPinsOn','HAL_GPIO_WritePin',
                     'rf_set_mode','rf_set_ldo_pa_off','rf_clr_irq',
                     'HAL_GetUIDw0','HAL_GetUIDw2','__2printf','gpsPrintSearchStatus','fputc']:
            self.hook(name,lambda: 0)
        self.radio_sleeps=0
        self.hook('rf_deepsleep',self.radio_sleep)
        self.hook('HAL_GetTick',lambda:self.ms)
        self.hook('rtc_read_counter',lambda:self.ms//1000)
        self.hook('GetBatteryPercent',lambda:self.battery)
        self.hook('HAL_Delay',self.delay)
        self.hook('rf_single_tx_data',self.transmit)
        self.hook('rf_get_transmit_flag',self.tx_done)
        self.hook('rf_enter_single_timeout_rx',self.arm)
        self.hook('rf_get_recv_flag',self.receive)
        self.hook('Safety_Reset',self.failed)
        self.hook('HAL_FLASH_Unlock',lambda:0)
        self.hook('HAL_FLASH_Lock',lambda:0)
        self.hook('HAL_FLASHEx_Erase',self.erase)
        self.hook('HAL_FLASH_Program',self.program)
        self.c.mem_write(0x0800e000, b'\xff'*8192)
        self.erases=0
        self.w('timeSynced',1,1)
        self.w('debugEnabled',0,1)
        self.w('cachedBatteryPercent',battery,1)
        self.w('fastStartRounds',0,1)
        self.w('syncedTimestamp',slot-244)
        self.w('nextTxTimestamp',slot)
        c.mem_write(symbols['configStr'], ('%d,0M,0M,6\0'%interval).encode())
        c.mem_write(symbols['deviceName'], b'v0-0\0')
    def radio_sleep(self):
        self.radio_sleeps+=1
        return 0
    def hook(self,name,fn):
        def cb(cpu,addr,size,user):
            cpu.reg_write(UC_ARM_REG_R0,fn() or 0)
            cpu.reg_write(UC_ARM_REG_PC,cpu.reg_read(UC_ARM_REG_LR))
        a=symbols[name]&~1
        self.c.hook_add(UC_HOOK_CODE,cb,begin=a,end=a)
    def w(self,name,num,width=4):
        self.c.mem_write(symbols[name],num.to_bytes(width,'little'))
    def r(self,name,width=4):
        return int.from_bytes(self.c.mem_read(symbols[name],width),'little')
    def call(self,name):
        self.c.reg_write(UC_ARM_REG_LR,0x0800fff1)
        self.c.reg_write(UC_ARM_REG_SP,symbols['__initial_sp'])
        self.c.emu_start(symbols[name]|1,0x0800fff0,count=50000000,timeout=15000000)
        assert self.c.reg_read(UC_ARM_REG_PC)==0x0800fff0, (name,self.ms)
    def erase(self):
        ptr=self.c.reg_read(UC_ARM_REG_R0)
        addr=int.from_bytes(self.c.mem_read(ptr+8,4),'little')
        assert addr in (0x0800e000,0x0800e400,0x0800fc00)
        self.c.mem_write(addr,b'\xff'*1024)
        self.erases+=1
    def program(self):
        addr=self.c.reg_read(UC_ARM_REG_R1)
        value=self.c.reg_read(UC_ARM_REG_R2)&0xffff
        assert int.from_bytes(self.c.mem_read(addr,2),'little') & value == value
        self.c.mem_write(addr,struct.pack('<H',value))
    def command(self,cmd,device='v0-0'):
        self.cmd=('9|'+device+'|'+cmd).encode()
        self.sent=[]
        self.call('OnMaster')
        self.cmd=False
        return self.sent
    def failed(self):
        raise AssertionError(('unexpected reset',self.c.reg_read(UC_ARM_REG_R0),self.ms))
    def feed(self,data):
        i=self.r('gpsWr',2)
        for b in data:
            self.c.mem_write(symbols['gpsRing']+i,bytes([b]))
            i=(i+1)%1536
        self.w('gpsWr',i,2)
        self.w('gpsRxCount',self.r('gpsRxCount')+len(data))
    def advance(self,dt):
        self.ms+=dt
        if not self.r('gpsPowerState',1):
            return
        if self.ms-self.last>=2000:
            self.feed(self.sky(self.ms) if callable(self.sky) else self.sky)
            self.last=self.ms
        if self.fix and self.ms>=self.fix:
            self.feed(good)
            self.fix=None
    def delay(self):
        dt=self.c.reg_read(UC_ARM_REG_R0)
        if dt==1000 and self.r('gpsPowerState',1):
            self.powerups+=1
        self.advance(dt)
    def transmit(self):
        data=bytes(self.c.mem_read(self.c.reg_read(UC_ARM_REG_R0), self.c.reg_read(UC_ARM_REG_R1)))
        assert len(data)<=56 and data[-4:-2]==b'|\0', data
        assert data[-3]==0 and binascii.crc_hqx(data[:-2],0xffff)==int.from_bytes(data[-2:],'little')
        self.sent.append(data[:-3].decode())
        self.tx_at=self.ms
    def tx_done(self):
        self.advance(100)
        return int(self.ms-self.tx_at>=1300)
    def arm(self):
        self.rx+=1
        self.rx_start=self.ms
        assert self.c.reg_read(UC_ARM_REG_R0)==4000
    def receive(self):
        self.advance(100)
        if self.cmd and self.ms-self.rx_start>=1800:
            data=(b'9|v0-0|gps|0' if self.cmd is True else self.cmd)+b'\0'
            data+=struct.pack('<H',binascii.crc_hqx(data,0xffff))
            p=symbols['RxDoneParams']
            self.c.mem_write(p,data)
            self.c.mem_write(p+283,struct.pack('<H',len(data)))
            return 2
        return 3 if self.ms-self.rx_start>=4000 else 0
    def run(self,extra=0):
        self.call('gpsPreSearch')
        self.pre=self.ms
        while self.ms<244000:
            self.advance(100)
            if self.r('gpsExtLimit'):
                self.call('gpsPumpRadio')
        self.call('OnMaster')
        assert self.rx==1 and not self.r('gpsPowerState',1) and self.powerups<=2,(self.rx,self.sent,self.powerups)
        assert self.sent[0].startswith('1|v0-0|') and len(self.sent)==1+extra,self.sent
        if extra:
            assert self.sent[0].startswith('1|v0-0|0.0,0.0|')
            assert self.sent[1].startswith('5|v0-0|30.50000,109.25000|'),self.sent
            assert self.r('tx_count')==2
            assert self.sent[0].split('|')[6].startswith('E'), self.sent
            assert self.sent[1].split('|')[5]=='R08', self.sent
        print('PASS',self.pre,self.ms,self.sent,flush=True)
        return self

if __name__ == '__main__':
    a=Locator(fix=12500).run()
    assert a.sent==['1|v0-0|30.50000,109.25000|85|12|A08|'],a.sent
    a=Locator(fix=12500)
    a.w('centerValid',1,1)
    a.w('centerLat1e5',3050000-125)
    a.w('centerLng1e5',10925000+68)
    assert a.run().sent==['1|v0-0|125,-68|85|12|A08|'],a.sent
    a=Locator(interval=30)
    a.w('nextTxTimestamp',slot-244)
    a.call('OnMaster')
    assert a.rx==1 and a.sent[0].startswith('1|v0-0|0.0,0.0|') and not a.powerups
    assert a.sent[0].endswith('|0B|0|S|V2.30|')
    a=Locator()
    a.c.mem_write(symbols['configStr'],b'30,0M,00,6\0')
    a.call('OnMaster')
    assert a.rx==1 and a.sent[0].startswith('2|v0-0|') and not a.powerups
    a=Locator(empty).run()
    assert a.pre in range(120000,124001)
    assert a.sent[0].endswith('|121|N|V2.30|'), a.sent
    for data in (b'',weak,multi,bad,good[:-4]+b'00\r\n'):
        a=Locator(data).run()
        assert a.pre==241000 and '0.0,0.0' in a.sent[0]
        expected='X' if not data else 'W' if data==weak else 'D'
        assert a.sent[0].endswith('|240|'+expected+'|V2.30|'), a.sent
        assert a.powerups==(1 if data else 2), (data, a.powerups)
        if data==bad:
            assert a.r('gpsNmeaCount')>0
        if not data or data==good[:-4]+b'00\r\n':
            assert a.r('gpsNmeaCount')==0
    a=Locator(sky=lambda ms: b'' if ms<33000 else weak).run()
    assert a.powerups==2 and a.r('gpsNmeaCount')>0 and '|W|' in a.sent[0]
    a=Locator(sky=b'',fix=35000).run()
    assert a.powerups==2 and '|A08|' in a.sent[0]
    a=Locator(sky=b'')
    a.w('nextTxTimestamp',slot-244+35)
    a.call('gpsPreSearch')
    assert a.powerups==1 and a.ms<=32000
    print('PASS: zero UART restarts once, no-fix data does not restart, deadline retained')
    assert Locator(empty+nmea('GNGSA,A,3,10,13,15,20,,,,,,,,,2.5,2.0,1.5,1')).run().pre==241000
    assert Locator(lambda t: empty if t < 90000 else b'').run().pre==241000
    assert Locator(battery=29).run().sent[0].endswith('|0B|0|B|V2.30|')
    assert Locator(battery=39).run().sent[0].endswith('|240|B|V2.30|')
    assert Locator(battery=40).run().ms==301000
    a=Locator(battery=60).run()
    assert a.ms==481000 and a.sent[0].endswith('|243|E|V2.30|'),a.sent
    assert Locator(fix=450000).run(1).ms<453000
    assert Locator(lambda t: strong if t<332000 else weak).run().ms==361000
    assert Locator(cmd=b'9|v0-0|extm|2').run().ms==361000
    assert Locator(cmd=b'9|v0-0|extm|0').run().ms<250000
    assert Locator(cmd=b'9|v0-0|extm|10').run().ms==841000
    assert Locator(lambda t: strong if t<=241000 else empty+nmea('BDGSV,1,1,00,0')).run().ms<275000
    assert Locator(lambda t: strong if t<=241000 else weak).run().ms==301000
    assert Locator(lambda t: weak if t<220000 else three,fix=258000).run(1).ms<260000
    assert Locator(multi+last,fix=243000).run().sent[0].startswith('1|v0-0|30.50000')
    for when in (244600,246500,278000,315000):
        a=Locator(fix=when,cmd=when==246500).run(1)
        assert int(a.sent[1].split('|')[4])==(when-1000+999)//1000
        assert a.r('nextTxTimestamp')==slot+1800
    a=Locator(fix=245000)
    a.w('debugEnabled',1,1)
    a.run(1)
    assert a.sent[0].endswith('|E|V2.30|1|') and a.sent[1].endswith('|R08|2|')
    a=Locator(fix=12500)
    a.w('debugEnabled',1,1)
    assert a.run().sent[0].endswith('|12|A08|1|')
    a=Locator(interval=1).run()
    assert a.ms<=294100 and a.r('nextTxTimestamp')==slot+60
    # Active single and continuous commands from a non-GPS slot.
    for mode,source in [('0','U'),('1','T')]:
        a=Locator(fix=10000)
        a.c.mem_write(symbols['configStr'],b'30,0M,00,6\0')
        frames=a.command('gps|'+mode)
        assert len(frames)==2 and frames[0].startswith('2|') and frames[1].startswith('5|'),frames
        assert frames[1].endswith('|'+source+'08|') and a.rx==1,frames
    a=Locator(sky=weak)
    a.c.mem_write(symbols['configStr'],b'30,0M,00,6\0')
    frames=a.command('gps|0')
    assert frames[-1].startswith('5|v0-0|0.0,0.0|') and frames[-1].endswith('|240|W|V2.30|'),frames
    # Boundary frames with both count and status. Use the actual TX/CRC path.
    a=Locator(battery=99)
    a.w('debugEnabled',1,1)
    a.c.mem_write(symbols['deviceName'],b'v3-99\0')
    def emit(fixed, status):
        a.w('tx_count',998)
        a.c.mem_write(0x20003f00,status+b'\0')
        a.c.mem_write(symbols['__initial_sp'],struct.pack('<I',0x20003f00))
        a.c.mem_write(symbols['gpsFix'],struct.pack('<ii',-9000000,-18000000))
        for reg,v in zip((UC_ARM_REG_R0,UC_ARM_REG_R1,UC_ARM_REG_R2,UC_ARM_REG_R3),
                         (fixed,0,1200,1048575)):
            a.c.reg_write(reg,v)
        a.call('sendGpsPositionMessage')
        assert len(a.sent[-1])==45,a.sent
        return a.sent[-1]
    assert emit(1,b'R99')=='5|v3-99|-90.00000,-180.00000|99|1200|R99|999|'
    assert emit(0,b'W')=='5|v3-99|0.0,0.0|99|1023.99K|1200|W|V2.30|999|'
    print('PASS: status A/R/U/T, N/W/E/B/X/D/S and firmware tag, worst-case lengths, count and CRC')
    print('All GPS slot tests passed.')
    # Commands enter through the real RX window, with NUL and CRC16.
    a=Locator()
    assert a.r('gpsExtendMin')==4
    assert a.command('info|10')[-1]=='8|v0-0|extm|4|'
    assert len(a.command('extm|6'))==1
    assert a.r('gpsExtendMin')==6 and a.r('gpsSearchMaxMs')==240000
    assert a.command('info|10')[-1]=='8|v0-0|extm|6|'
    a.w('debugEnabled',1,1)
    assert a.command('extm|10|')[-1].startswith('8|v0-0|extm|10|')
    for value in ('11','-1','4x','1.5','','0|extra','9999999999'):
        assert len(a.command('extm|'+value))==1
    assert len(a.command('extm|1','v0-9'))==1
    assert a.r('gpsExtendMin')==10
    assert a.command('srch|7')[-1].startswith('8|v0-0|srch|7|')
    assert a.r('gpsExtendMin')==10 and a.r('gpsSearchMaxMs')==420000
    assert a.command('info|7')[-1].startswith('8|v0-0|srch|420s|')
    assert a.command('extm|0')[-1].startswith('8|v0-0|extm|0|')
    assert a.r('gpsExtendMin')==0 and a.r('gpsSearchMaxMs')==420000
    print('PASS: extm target, range, disable, acknowledgements and independent readback')
    # Exercise production NvStore on simulated flash, including legacy 4-byte records.
    n=a.erases
    a.command('extm|0')
    assert n==a.erases
    b=Locator()
    b.c.mem_write(0x0800e000,bytes(a.c.mem_read(0x0800e000,8192)))
    b.call('loadSearchTimeFromFlash')
    assert b.r('gpsExtendMin')==0 and b.r('gpsSearchMaxMs')==420000
    b.command('extm|3')
    b.c.mem_write(0x0800fc00,b'\xff'*1024)
    b.w('gpsSearchMaxMs',240000)
    b.w('gpsExtendMin',4)
    b.call('loadSearchTimeFromFlash')
    assert b.r('gpsExtendMin')==3 and b.r('gpsSearchMaxMs')==420000
    c=Locator()
    page=0x0800e400
    magic=0xa5a55a5f
    c.c.mem_write(page,struct.pack('<II',magic,300000))
    c.call('loadSearchTimeFromFlash')
    assert c.r('gpsSearchMaxMs')==300000 and c.r('gpsExtendMin')==4
    c.w('gpsSearchMaxMs',360000)
    for reg,val in [(UC_ARM_REG_R0,page),(UC_ARM_REG_R1,magic),
                    (UC_ARM_REG_R2,symbols['gpsSearchMaxMs']),(UC_ARM_REG_R3,4)]:
        c.c.reg_write(reg,val)
    c.call('NvStore_Save')
    c.w('gpsSearchMaxMs',240000)
    c.call('loadSearchTimeFromFlash')
    assert c.r('gpsSearchMaxMs')==360000 and c.r('gpsExtendMin')==4
    print('PASS: STM32 flash reload, unchanged saves and legacy migration')

