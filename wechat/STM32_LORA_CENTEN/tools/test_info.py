"""Exercise actual type-8 firmware replies via a simulated DTU UART after build.ps1 -TestImage."""
from pathlib import Path
from arm_test_cpu import ArmCPU
import json,struct,binascii

class Relay(ArmCPU):
    def __init__(self):
        super().__init__(Path(__file__).resolve().parents[1]/'build/test-image/CENTEN.axf')
        self.init_runtime()
        self.text('deviceName','v3-110')
        self.sent=[]
        self.now=10000
        self.on('HAL_UART_Transmit',self.output_frame)
        self.on('rtc_write_counter',lambda:self.ret(1))
    def output_frame(self):
        data=bytes(self.cpu.mem_read(self.arg(1),self.arg(2)))
        if self.arg(0)==self.address('huart3') and data.startswith(b'{'):
            self.sent.append(json.loads(data)['params']['lorainfo'])
        self.ret()
    def cmd(self,value,cmd='info',dev='v3-110',ttl=0):
        obj=dict(cmd=cmd,deviceId=dev,time=ttl)
        if value is not None: obj['value']=value
        self.text('RxDoneParams',json.dumps(dict(cominfo=json.dumps(obj))))
        self.call('parseDtuCommand',self.address('RxDoneParams'))
    def run(self,ms=2000):
        self.now=(self.now+ms)&0xffffffff
        self.call('processDtuQueue')
        self.call('serviceRelayInfo')
    def inject(self):
        data=b'1|v3-7|0.0,0.0|85|0B|120|X|\0'
        data+=struct.pack('<H',binascii.crc_hqx(data,0xffff))
        p=self.address('RxDoneParams')
        self.cpu.mem_write(p,data)
        self.write(p+283,len(data),2)
        self.cpu.mem_write(p+1311,struct.pack('<Bf',187,8.0))
        self.call('rf_set_recv_flag',2)
        self.call('OnSlave')

tags='INFO ICCID IMSI state rssi cfg cent txrx err cache batch dtu filt'.split()
g=Relay()
g.cmd(0)
g.run(0)
assert len(g.sent)==1
g.run(1999)
assert not g.read('dtuQueueCount',1)
g.run(1)
for _ in range(14):g.run()
print(g.sent)
assert [x.split('|')[2] for x in g.sent]==tags
assert 'V1.18|' in g.sent[0] and 'noRX' in g.sent[4] and '|batch|off|0|' in g.sent[10]
assert '|dtu|-1,' in g.sent[-2]
assert g.read('dtuQueueDropped')==0
for i,tag in enumerate(tags,1):
    g.sent=[]
    g.cmd(str(i))
    for _ in range(3):g.run()
    assert len(g.sent)==1 and g.sent[0].split('|')[2]==tag,(i,g.sent)
g.sent=[]
for val in ('01','bad','4x',-1,14,99):g.cmd(val)
g.run()
assert not g.sent
g.inject()
g.run()
g.cmd(5)
g.run()
assert '|rssi|-69,8|2|' in g.sent[-1],g.sent
g.cmd('gps,1','batch',ttl=30)
g.cmd('1','pre5','v3-7',30)
g.cmd(10)
g.run()
assert '|cache|1,100,1|' in g.sent[-1],g.sent
g.cmd(11)
g.run()
assert '|batch|gps,1|1798|' in g.sent[-1],g.sent
g.cmd(8)
g.run()
assert '|txrx|1,0|' in g.sent[-1]
g.run(1800000)
g.cmd(11)
g.run()
assert '|batch|off|0|' in g.sent[-1]
g=Relay()
for _ in range(5):g.inject()
assert g.read('dtuQueueCount',1)==3
g.cmd(0)
assert g.read('dtuQueueDropped')==2
for _ in range(22):g.run()
assert len(g.sent)==16 and all(x.startswith('1|') for x in g.sent[:3])
g=Relay()
g.now=0xfffff500
g.write("dtuLastSendTick",g.now-3000)
g.write("dtuRecoveryStart",g.now-10000)
g.write("dtuQueryTick",g.now-10000)
g.cmd(None)
g.run(0)
g.cmd(4)
for _ in range(15):g.run()
assert [x.split('|')[2] for x in g.sent]==['INFO','state'],g.sent
print('PASS: all, each single, invalid requests, noRX, real RF metadata, queue pressure, expiry, wrap, replacement')
