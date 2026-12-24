"""Exercise STM32 responder on compiled ARM code, replacing PAN3029 hardware and ticks."""
from pathlib import Path
from binascii import crc_hqx
import struct
import sys
from arm_test_cpu import ArmCPU

ROOT = Path(__file__).resolve().parents[1]
IMAGE = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'build/test-image/CENTEN.axf'
NAME = 'v3-108'
POLL = NAME + '|pull'


def packet(text):
    data = text.encode('ascii') + b'\0'
    return data + struct.pack('<H', crc_hqx(data, 0xffff))


class Gateway(ArmCPU):
    def __init__(self):
        super().__init__(IMAGE)
        self.init_runtime()
        self.text('deviceName', NAME)
        self.sent = []
        self.rx = 0
        self.on('rf_single_tx_data', self.transmit)
        self.on('rf_enter_continous_rx', self.listen)
        self.on('rf_deepsleep', lambda: self.ret())
        for i in range(3):
            self.on('HAL_GetUIDw' + str(i), lambda: self.ret(0x12345678))

    def listen(self):
        self.rx += 1
        self.ret()

    def transmit(self):
        data = bytes(self.cpu.mem_read(self.arg(0), self.arg(1)))
        text = data[:-3].decode('ascii')
        assert data == packet(text) and len(data) <= 36
        self.sent.append(text)
        self.ret()

    def receive(self, text, bad=False):
        data = packet(text)
        if bad:
            data = data[:-1] + bytes([data[-1] ^ 1])
        p = self.address('RxDoneParams')
        self.cpu.mem_write(p, data)
        self.write(p + 283, len(data), 2)
        self.call('rf_set_recv_flag', 2)
        self.call('OnSlave')

    def service(self, elapsed=0):
        self.now = (self.now + elapsed) & 0xffffffff
        self.call('serviceRadio')

    def done(self, elapsed=1380):
        self.call('rf_set_transmit_flag', 1)
        self.service(elapsed)

    def drain(self, poll=POLL):
        self.receive(poll)
        result = []
        for _ in range(601):
            before = len(self.sent)
            self.service()
            if len(self.sent) == before:
                break
            result.append(self.sent[-1])
            self.done()
        else:
            raise AssertionError('replay did not finish')
        return result


def decode(frames, sid='1'):
    # Same fixed offsets and one-character IDs as ESP32 relay_reasm_feed.
    codes = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'
    result, body, index = [], '', 1
    for text in frames:
        tag, batch, rec, part, payload = text.split('|', 4)
        i, n = map(int, part.split('/'))
        assert (tag, batch, rec) == ('3', sid, codes[len(result) % 36])
        assert i == index and 1 <= i <= n <= 6
        assert 0 < len(payload) <= 22 and (i == n or len(payload) == 22)
        body += payload
        index += 1
        if i == n:
            assert len(body) < 120
            result.append(body)
            body, index = '', 1
    assert not body
    return result


g = Gateway()
g.now = 0xffffff00
g.receive('find', bad=True)
g.receive('find-extra')
g.service(5001)
assert not g.sent
g.now = 0xffffff00
g.receive('find')
g.service(1999)
assert not g.sent
g.receive('find')
g.service(1999)
assert not g.sent
g.service(3001)
assert g.sent == ['name|' + NAME] and not g.read('dtuQueueCount', 1)
g.done()
assert g.rx == 2  # CRC drop and name TXDONE
assert not g.drain()

g = Gateway()
g.now = 5000
g.receive('9|dev|upgps|0')
g.receive('3|A|B|1/1|already-forwarded')
g.receive('name|other')
g.receive('2|dev|77|0|', bad=True)
rows = ['2|dev|63000|78|130|', '1|dev|30.12345,109.39087|123|456|', '8|dev|ok|']
for row in rows:
    g.receive(row)
assert g.read('dtuQueueCount', 1) == len(rows)
for other in ['v3-10|pull', 'other|pull', POLL + '|more', 'pull']:
    g.receive(other)
    g.service()
assert not g.sent
frames = g.drain()
assert decode(frames) == [row + ' dev=' + NAME + ' t=5' for row in reversed(rows)]
assert g.rx == 2 and not g.drain()
assert g.read('dtuQueueCount', 1) == len(rows)

# Before time sync, cached receive times use boot seconds and are backfilled
# once a valid wall clock arrives.
g = Gateway()
g.now = 5000
g.receive('2|dev|63000|78|1|')
g.now = 9000
g.receive('8|dev|ok|')
g.now = 11000
g.write('dtuTimeValid', 1, 1)
g.write('dtuTimestamp', 1728000000)
g.write('dtuSyncTick', g.now)
g.call('centen_relay_time_sync', 1728000000, g.now // 1000)
g.now = 12000
g.receive('8|dev|new|')
assert decode(g.drain()) == [
    '2|dev|63000|78|1| dev=' + NAME + ' t=1727999994',
    '8|dev|ok| dev=' + NAME + ' t=1727999998',
    '8|dev|new| dev=' + NAME + ' t=1728000001',
][::-1]

g = Gateway()
g.now = 12000
g.write('dtuTimeValid', 1, 1)
g.write('dtuTimestamp', 1728000000)
g.write('dtuSyncTick', g.now)
g.text('centerStr', '30.12345,109.39087')
g.call('syncRelayCenter')
g.receive('2|dev|100|99|1|')
g.now += 1000
g.receive('5|dev|10,-10|1|')
assert decode(g.drain()) == ['2|dev|1728000100|99|1| dev=v3-108 t=1728000000',
                            '5|dev|30.12355,109.39077|1| dev=v3-108 t=1728000001'][::-1]

g = Gateway()
g.now = 0xffffff80
g.receive('8|dev|' + 'x' * 32)
g.receive(POLL)
g.service()
g.done(50)
g.service(199)
assert len(g.sent) == 1 and not g.rx
g.service(1)
assert len(g.sent) == 2
g.service(2999)
assert len(g.sent) == 2
g.service(1)  # timeout, no retransmission
g.service()
assert len(g.sent) == 3 and '3/3|' in g.sent[-1]
g.done()
assert g.rx == 1 and not g.drain()

g = Gateway()
for batch, size in enumerate([9, 36], 1):
    boot_t = g.now // 1000
    rows = ['6|dev|%03d|%s' % (i, 'a' * size) for i in range(110)]
    for row in rows:
        g.receive(row)
    kept = min(100, 3200 // (len(rows[0]) + 5))
    assert decode(g.drain(), str(batch)) == [r + ' dev=' + NAME + ' t=' + str(boot_t) for r in reversed(rows[-kept:])]

# ESP32 has 120 bytes including NUL. Never transmit an incomplete suffix.
g = Gateway()
g.write('dtuTimeValid', 1, 1)
g.write('dtuTimestamp', 1728000000)
suffix = ' dev=' + NAME + ' t=1728000000'
row = '8|dev|' + 'x' * (119 - len(suffix) - 6)
g.receive(row)
g.receive(row + 'x')
assert decode(g.drain()) == [row + suffix] and g.rx == 1
assert g.read('dtuQueueCount', 1) == 2

# Filter in reverse insertion order, preserving original time, IDs and DTU data.
g = Gateway()
rows = ['8|dev|old|', '1|dev|0.0,0.0|88|', '6|dev|cfg|', '2|dev|77|80|',
        '5|dev|30.12345,109.39087|81|', '8|dev|new|']
for row in rows:
    g.receive(row)
queued = g.read('dtuQueueCount', 1)
for invalid in [POLL + '|12', POLL + '|125|', 'other|pull|125']:
    g.receive(invalid)
    assert not g.call('centen_relay_active')
assert decode(g.drain(POLL + '|125')) == [
    rows[i] + ' dev=' + NAME + ' t=0' for i in (4, 3, 1)]
assert g.call('centen_relay_count') == 0 and g.read('dtuQueueCount', 1) == queued
assert not g.drain()
g = Gateway()
g.receive('8|dev|skip|')
g.receive('6|dev|skip|')
assert not g.drain(POLL + '|125')
assert g.rx and not g.call('centen_relay_active') and not g.call('centen_relay_count')
g.receive('8|dev|fresh|')
assert decode(g.drain(), '2')[0].startswith('8|dev|fresh|')

# Type 7 relay-to-relay commands cache only, overwrite per target and use the
# same 800 ms pending-command downlink path; bad frames are ignored.
g = Gateway()
g.now = 12000
g.write('dtuTimeValid', 1, 1)
g.write('dtuTimestamp', 1728000000)
g.write('dtuSyncTick', g.now)
g.receive('7|v3-9|A|30,0M,0M|5')
g.receive('7|v3-9|txpower|20|5')
g.receive('7|v3-9|upgps|0')
g.receive('7|v3-9|upgps|0|121')
assert not g.sent
assert g.read('dtuQueueCount', 1) == 0
g.receive('1|v3-9|30.12345,109.39087|123|456|')
assert g.read('dtuQueueCount', 1) == 1
g.service(799)
assert not g.sent
g.service(1)
assert g.sent == ['9|v3-9|txpower|20']
g.done()
g.receive('1|v3-9|30.12345,109.39087|124|457|')
g.service(2300)
assert g.sent[-1].startswith('4|')
g.done()
g.receive('7|v3-10|readinfo||0')
g.receive('2|v3-10|63000|78|1|')
g.service(800)
assert g.sent[-1] == '9|v3-10|readinfo|'
g.done()
assert g.read('dtuQueueCount', 1) == 3

g = Gateway()
g.receive('8|dev|first')
g.receive('8|dev|second')
g.receive(POLL)
g.service()
g.call('lora_rf_sleep')
assert not g.call('centen_relay_active')
g.service(10000)
assert len(g.sent) == 1
print('PASS: ARM find, targeted replay, CRC, DTU isolation, coordinates, time, LIFO wrap, pull|125, TX timing, type7 cache, timeout and sleep.')


# Relay management is independent of type 7 and has no automatic RF response.
g = Gateway()
g.now = 9000
for bad in ['R|*|info|4', 'R|*|reset|0', 'R|*|rfsw|0', 'R|*|freq|433',
            'R|*|ren|name', 'R|other|info|4', 'R|'+NAME+'|info|0',
            'R|'+NAME+'|info|2', 'R|'+NAME+'|info|4|junk', 'R|*|dbg|2',
            'R|*|unknown|0', 'R|*|batch|off','R|'+NAME+'|pwr|99']:
    g.receive(bad)
g.receive('R|'+NAME+'|info|4',bad=True)
assert g.call('centen_relay_count') == 0 and not g.sent
g.receive('8|dev|test|')
g.receive('R|'+NAME+'|info|4')
g.service(1000)
assert g.call('centen_relay_count') == 2 and not g.sent
assert g.read('dtuQueueCount',1) == 2
for sid in '12':
    rows=decode(g.drain('R|'+NAME+'|read8|1'),sid)
    assert len(rows)==1 and rows[0].startswith('8|'+NAME+'|state|STM32|') and rows[0].endswith(' t=9')
    assert g.call('centen_relay_count') == 2
rows=decode(g.drain(),'3')
assert len(rows)==2 and rows[1].startswith('8|dev|test|')
assert not g.drain('R|'+NAME+'|read8|1')
g.receive('R|*|dbg|1')
assert g.call('centen_relay_count') == 1 and not g.call('centen_relay_active')
assert not g.drain(POLL+'|125') and g.call('centen_relay_count') == 0
g = Gateway()
g.on('flash_save_all',lambda:g.ret(1))
g.on('rf_set_tx_power',lambda:g.ret(0))
g.receive('R|*|pwr|18')
assert g.read('localTxPower',1)==18 and not g.sent
assert '|18dbm|' in decode(g.drain('R|'+NAME+'|read8|1'))[0]
g.receive('R|'+NAME+'|ren|v3-109')
assert g.string('deviceName')=='v3-109'
assert not g.drain('R|'+NAME+'|read8|1')
assert decode(g.drain('R|v3-109|read8|1'),'2')[0].startswith('8|v3-109|INFO|')
print('PASS: remote + broadcast scope, no unsolicited RF, DTU, read8, pull, rename and power')
