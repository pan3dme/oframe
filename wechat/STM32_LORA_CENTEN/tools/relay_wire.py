"""Common checks on *actual* TX bytes in the Keil -TestImage build."""
from binascii import crc_hqx
import struct


def decode_tx(cpu, data):
    assert 6 <= len(data) <= 36 and data[0] >> 4 == 10, data.hex()
    assert struct.unpack('<H', data[-2:])[0] == crc_hqx(data[:-2], 0xffff)
    # Dedicated scratch beyond the emulated stack, never overwrite RxDoneParams.
    src, dst = 0x20004f00, 0x20004f58
    cpu.cpu.mem_write(src, data)
    n = cpu.call('test_decode', src, len(data), dst, 128)
    assert 0 < n < 128, data.hex()
    return cpu.string(dst, n)
