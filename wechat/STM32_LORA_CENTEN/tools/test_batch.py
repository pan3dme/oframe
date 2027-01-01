"""Run after tools/build.ps1 -TestImage. Only CPU simulation, no network."""
import json
import struct
import sys
from binascii import crc_hqx
from pathlib import Path
from arm_test_cpu import ArmCPU
from relay_wire import decode_tx

IMAGE = Path(sys.argv[1]) if len(sys.argv)>1 else Path(__file__).resolve().parents[1]/'build/test-image/CENTEN.axf'
NAME = 'v3-108'
ONE = '1|v3-10|30.0,109.0|88|12|A08|'
TWO = '2|v3-10|63000|78|1|'

def packet(text):
    data=text.encode('ascii')+b'\0'
    return data+struct.pack('<H',crc_hqx(data,0xffff))

codec = ArmCPU(IMAGE)
codec.init_runtime()

class Gateway(ArmCPU):
    def __init__(self):
        super().__init__(IMAGE)
        self.init_runtime()
        self.write('loraSwOn',0,1)  # Keil optimizes this initialized boolean as inverted storage
        self.text('deviceName',NAME)
        self.sent=[]
        self.on('rf_single_tx_data',self.tx)
        self.on('rf_enter_continous_rx',lambda:self.ret())

    def tx(self):
        data=bytes(self.cpu.mem_read(self.arg(0),self.arg(1)))
        text=decode_tx(codec,data)
        self.sent.append(text)
        self.ret()

    def cmd(self,val,minutes=30,device=NAME,cmd='batch'):
        inner=json.dumps(dict(cmd=cmd,value=val,time=minutes,deviceId=device),separators=(',',':'))
        addr=self.address('RxDoneParams')
        self.text(addr,json.dumps(dict(cominfo=inner)))
        self.call('parseDtuCommand',addr)

    def receive(self,text):
        data=packet(text)
        p=self.address('RxDoneParams')
        self.cpu.mem_write(p,data)
        self.write(p+283,len(data),2)
        self.call('rf_set_recv_flag',2)
        self.call('OnSlave')

    def step(self,ms):
        self.now=(self.now+ms)&0xffffffff
        self.call('serviceRadio')

    def expect(self,want,delay=800):
        start=len(self.sent)
        self.step(delay-1)
        assert len(self.sent)==start,self.sent
        self.step(1)
        assert self.sent[start:]==([want] if want else []),(want,self.sent)
        if want:
            self.call('rf_set_transmit_flag',1)
            self.step(10)

g=Gateway()
g.cmd('pre5,1')
g.step(900)
assert not g.sent
for f in (ONE,TWO,ONE):
    g.receive(f)
    g.expect('9|v3-10|pre5|1')
for f in ('5|v3-10|1,2|95|10|P07|','8|v3-10|pre5|1|','6|v3-10|test|'):
    g.receive(f)
    g.expect(None)
g.cmd('pre5,0',60)
g.cmd(19,30,'v3-10','pwr')
g.receive(ONE)
g.expect('9|v3-10|pwr|19')
g.receive(TWO)
g.expect('9|v3-10|pre5|0')
g.receive(ONE)
g.cmd(1,0,'v3-10','dbg')
g.expect('9|v3-10|dbg|1')
g.receive(TWO)
g.cmd('off',0)
g.expect(None)
print('PASS: type 1/2 only, same target repeats, individual > batch, cancel while queued')

# The map shortcut replaces the current batch instead of starting another timer.
g=Gateway()
g.cmd(30,0,cmd='gwin')
g.receive(TWO)
g.expect(None)
g.cmd('pre5,1',60)
g.cmd('gps,0',30)
for frame in [ONE, TWO, ONE]:
    g.receive(frame)
    g.expect('9|v3-10|gps|0')
g.receive('5|v3-10|1,2|95|10|U07|')
g.expect(None)
g.cmd(4,30,'v3-10','extm')
g.receive(ONE)
g.expect('9|v3-10|extm|4')
g.receive(TWO)
g.expect('9|v3-10|gps|0')
g.cmd('off',0)
g.receive(TWO)
g.expect(None)
g.cmd('gps,0',30)
g.step(30*60000)
g.receive(ONE)
g.expect(None)
print('PASS: map GPS batch, no legacy timer, individual extension, stop, expiry without revival')
g=Gateway()
g.cmd('cfg,30,0M,0M,6')
for invalid,time in [('x',30),('x,1',15),('x,1',0),('x,1',31),('x,1',120),('batch,gps,0',30),('bad|x,1',30),('x,'+'a'*24,60),('x,',30),('off',60)]:
    g.cmd(invalid,time)
g.cmd('gps,0',30,'other')
g.receive(TWO)
g.expect('9|v3-10|cfg|30,0M,0M,6')
g.receive(ONE)
g.cmd('cent,30.12345,109.39087',60)
g.expect(None)
g.receive('1|v3-11|0.0,0.0|')
g.expect('9|v3-11|cent|30.12345,109.39087')
g.cmd('x,'+'a'*23)
g.receive(ONE)
g.expect('9|v3-10|x|'+'a'*23)
g.receive('1|long-id|0.0,0.0|')
g.expect(None)
print('PASS: no truncation, 36 bytes, malformed and wrong target ignored, preserved commas, replacement')
for minutes in (30,60):
    g=Gateway()
    g.now=0xfff00000
    g.cmd('info,12',minutes)
    g.step(minutes*60000-2000)
    g.receive(ONE)
    g.expect('9|v3-10|info|12')
    g.step(390)
    g.receive(TWO)
    g.expect(None)
    g.write('dtuTimeValid',1,1)
    g.write('dtuTimestamp',1728000000)
    g.write('dtuSyncTick',g.now)
    g.receive(TWO)
    g.step(2300)
    assert len(g.sent)==2 and g.sent[-1].startswith('4|'),g.sent
g=Gateway()
g.receive(TWO)
g.expect(None)
print('PASS: 30/60 min expiry at dispatch, tick wrap, time sync fallback and empty RAM after restart')


# Single-hop BLE broadcasts. First character is a job ID, next two encode seconds.
def air(seq,seconds,spec):
    digits='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
    return '7|B|'+seq+digits[seconds//62]+digits[seconds%62]+'|'+spec

g=Gateway()
g.now=0xfffff500
g.receive(air('A',1800,'gps,1'))
assert g.read('dtuQueueCount',1)==0 and not g.sent
g.receive(ONE)
g.expect('9|v3-10|gps|1')
g.step(6000)
g.receive(air('A',1794,'gps,1'))
g.cmd('1',30,'v3-10','pre5')
g.receive(TWO)
g.expect('9|v3-10|pre5|1')
g.receive(TWO)
g.expect('9|v3-10|gps|1')
g.receive(air('B',3600,'cfg,30,0M,0M,6'))
g.receive(air('A',1790,'gps,1'))
g.receive(TWO)
g.expect('9|v3-10|cfg|30,0M,0M,6')
g.receive(air('C',0,'off'))
g.receive(air('B',3592,'cfg,30,0M,0M,6'))
g.receive(TWO)
g.expect(None)
g.receive(air('D',1800,'pre5,0'))
g.receive(air('C',0,'off'))
g.receive(TWO)
g.expect('9|v3-10|pre5|0')
g=Gateway()
g.receive(air('S',1792,'gps,0'))
g.step(1791200)
g.receive(TWO)
g.expect(None)
g=Gateway()
for bad in ('7|B|!!!|gps,0','7|B|Z00|gps,1','7|B|Zzz|gps,0','7|B|Z11|off',
            air('a',1800,'x,'+'a'*24),air('a',1800,'batch,gps,1')):
    g.receive(bad)
g.receive(ONE)
g.expect(None)
g.receive(air('b',1800,'x,'+'a'*23))
g.receive(ONE)
g.expect('9|v3-10|x|'+'a'*23)
g=Gateway()
g.receive('7|v3-10|cent|26.52995,109.39024|C')
g.receive(TWO)
g.expect('9|v3-10|cent|26.52995,109.39024')
g.receive('7|v3-10|pre5|0|15')
g.receive(ONE)
g.expect('9|v3-10|pre5|0')
print('PASS: relay type 7 single hop, late duplicate, stop, priority, wrap, 36 bytes and compact minutes')

g=Gateway()
g.receive('7|B|30|gps,1')
g.receive(ONE)
g.expect('9|v3-10|gps|1')
g.receive('7|B|0|off')
g.receive(TWO)
g.expect(None)
print('PASS: short batch and short stop')
