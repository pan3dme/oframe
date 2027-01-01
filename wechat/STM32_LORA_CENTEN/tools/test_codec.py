"""Keil ARM vs Pi golden frames. Run after build.ps1 -TestImage; no hardware."""
from pathlib import Path
import sys
from binascii import crc_hqx
from arm_test_cpu import ArmCPU

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root.parents[1] / 'RaspberryPi4B' / 'demo001' / 'crowui'))
import lora_bin_codec as py

cpu = ArmCPU(root/'build/test-image/CENTEN.axf')
cpu.init_runtime()
src, out = 0x20004f00, 0x20004f88


def encode(text, cap=36):
    cpu.text(src, text)
    cpu.cpu.mem_write(out, b'\xcc'*100)
    n = cpu.call('test_encode',src,out,cap)
    assert cpu.read(out+cap,1)==0xcc, ('guard byte',text,cap)
    wire = None if n == 0xffffffff else bytes(cpu.cpu.mem_read(out,n))
    assert wire == py.encode_capped(text,cap), (text,wire,py.encode_capped(text,cap))
    return wire


def decode(wire):
    cpu.cpu.mem_write(src, wire)
    n = cpu.call('test_decode',src,len(wire),out,110)
    return None if n==0xffffffff else cpu.string(out,n)


def check(text, tag, expected=None):
    wire = encode(text)
    assert wire and wire[0]==tag and len(wire)<=36, (text,wire)
    assert crc_hqx(wire[:-2],0xffff)==int.from_bytes(wire[-2:],'little')
    assert decode(wire)==py.decode(wire)[0]==(text if expected is None else expected), text
    bad = wire[:-1]+bytes([wire[-1]^1])
    assert decode(bad) is None and py.decode(bad)[0] is None
    return wire


for size in range(1,29):
    for part in ('1/1','1/3','3/3'):
        wire = check('3|S|R|'+part+'|'+('a|'*14)[:size],0xa3)
        assert len(wire)==8+size
        if size==28 and part=='1/3':
            assert wire.hex()=='a3001c1b0103'+'617c'*14+'fab7'
for s in ['3|1|A|1/1|','3|1|A|1/1|'+'x'*29,'3|1|A|0/1|x','3|1|A|2/1|x',
          '3|a|0|1/3|x','3|1|A|1/9|x','3|1|A|01/2|x','x'*33,
          'R|v3-113|cent|-26.12345,109.39022']:
    assert encode(s) is None, s
for tag,text in [(0xa1,'1|v3-13|26.12345,109.39022|85|25|A09|123|'),
                 (0xa5,'5|v3-13|123,-456|85|25|T12|123|'),
                 (0xa1,'1|v3-13|0.0,0.0|85|3.6K|240|X|V2.30|123|'),
                 (0xa5,'5|v3-13|26.12345,109.39022|85|25|P15|'),
                 (0xa9,'9|v3-113|cent|-26.12345,109.39022'),
                 (0xa9,'9|v3-13|cfg|15,0M,3t,6'),
                 (0xa9,'9|v3-13|freq|433000000'),
                 (0xa2,'2|v3-13|1798901234|90|123|'),
                 (0xa4,'4|1798901234|v3-113|'),
                 (0xa7,'7|v3-13|gps|1|123'),(0xaf,'x'*32),
                 (0xaf,'9|v3-13|freq|4294967297'),(0xaf,'find')]:
    check(text,tag)
for n in [12,24,32,36,48,56]:
    for idsize in [1,19,20,30]:
        name='a'*idsize
        for text in [f'9|{name}|cfg|15,0M,3t,6',f'4|1798901234|{name}|',
                     f'5|{name}|26.12345,109.39022|90|15|P15|60|']:
            encode(text,n)
for data in [b'\xa3\0\0\0\2\1x', b'\xa3\0\0\0\1\1\0', b'\xa2\0\xff\xff\x3f'+b'\x01'*5,
             b'\xa1\x08\1\0\0'+b'\x01'*10+b'\xff']:
    pkt=data+crc_hqx(data,0xffff).to_bytes(2,'little')
    assert decode(pkt) is None and py.decode(pkt)[0] is None

cpu.text('configStr','10,3E,3E')
cpu.write('dtuTimeValid',1,1)
for n,expected in [(0,1),(3599999,1),(3600000,0),(90000000,0),(0xffffff00,0),(200,0)]:
    cpu.now=n
    cpu.write('dtuTimestamp',1798761600)
    cpu.write('dtuSyncTick',n)
    for fn in ('isInDtuWindow','isInLoraWindow'):
        assert cpu.call(fn)==expected, (fn,n,expected)
print('PASS: ARM/Pi 84 FRAG cases, GPS/commands, guard bytes, CRC, grace and clock rollover')
