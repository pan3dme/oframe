# -*- coding: utf-8 -*-
"""PAN3029ATR4-GC driver for Raspberry Pi (RX/TX).

Ported from D:/oframesrc/wechat/STM32_LORA_CENTEN/Common/RadioF103:
433MHz / SF11 / BW125 / CR4-8 / CRC OFF (software CRC16) / standard LoRa / continuous RX.
"""

import math
import time


class Pan3029Error(RuntimeError):
    pass


PAGE0_SEL = 0
PAGE1_SEL = 1
PAGE2_SEL = 2
PAGE3_SEL = 3

REG_SYS_CTL = 0x00
REG_FIFO_ACC_ADDR = 0x01
REG_OP_MODE = 0x02

RF_MODE_DEEP_SLEEP = 0
RF_MODE_SLEEP = 1
RF_MODE_STB1 = 2
RF_MODE_STB2 = 3
RF_MODE_STB3 = 4
RF_MODE_TX = 5
RF_MODE_RX = 6

RF_RX_CONTINOUS = 2
RF_TX_SINGLE = 0

BIT0, BIT1, BIT2, BIT3, BIT4, BIT5, BIT6, BIT7 = (1 << i for i in range(8))

IRQ_TX_DONE = 0x01
IRQ_RX_TIMEOUT = 0x02
IRQ_CRC_ERR = 0x04
IRQ_RX_DONE = 0x08

RF_MIN_RAMP = 1
RF_MAX_RAMP = 22

# power_ramp_cfg_t (405~565MHz) 索引 = tx_power - 1: (ramp, pa_ldo, pa_duty)
POWER_RAMP_CFG = (
    (0x01, 0x01, 0x00), (0x03, 0x01, 0x01), (0x03, 0xf0, 0x30),
    (0x05, 0x01, 0x81), (0x05, 0xa1, 0x81), (0x05, 0xf0, 0x81),
    (0x07, 0x01, 0x81), (0x05, 0x01, 0x80), (0x05, 0x31, 0x80),
    (0x07, 0x01, 0x80), (0x07, 0x21, 0x80), (0x0b, 0x11, 0x80),
    (0x0b, 0x21, 0x80), (0x0b, 0x41, 0x80), (0x0b, 0x61, 0x80),
    (0x0b, 0x91, 0x80), (0x0b, 0xb1, 0x80), (0x0d, 0xb1, 0x80),
    (0x0f, 0xb1, 0x80), (0x11, 0x50, 0x80), (0x15, 0x30, 0x20),
    (0x15, 0x50, 0x70), (0x15, 0x60, 0x70),
)

# power_ramp_t[ramp-1][table]: (ramp, pa_trim, pa_ldo, pa_duty)
# table 0=810~890MHz, 1=890~1080MHz（与驱动数组第 2/3 列一致）
POWER_RAMP_810 = (
    (0x01, 0x07, 0x01, 0xff), (0x01, 0x0b, 0x00, 0xff),
    (0x03, 0x00, 0x01, 0xff), (0x03, 0x06, 0x01, 0xff),
    (0x03, 0x0b, 0x00, 0xff), (0x05, 0x00, 0x01, 0xff),
    (0x05, 0x03, 0x01, 0xff), (0x05, 0x0b, 0x01, 0xff),
    (0x07, 0x00, 0x01, 0xff), (0x07, 0x02, 0x01, 0xff),
    (0x09, 0x00, 0x01, 0xff), (0x09, 0x02, 0x01, 0xff),
    (0x09, 0x05, 0x01, 0xff), (0x0b, 0x03, 0x01, 0xff),
    (0x0b, 0x06, 0x01, 0xff), (0x0b, 0x0b, 0x01, 0xff),
    (0x0d, 0x08, 0x01, 0xff), (0x15, 0x06, 0x01, 0xff),
    (0x15, 0x08, 0x01, 0xff), (0x15, 0x02, 0x00, 0xff),
    (0x15, 0x05, 0x00, 0xff), (0x15, 0x05, 0x00, 0xff),
    (0x15, 0x06, 0x00, 0xff),
)
POWER_RAMP_890 = (
    (0x01, 0x06, 0x01, 0xff), (0x01, 0x0b, 0x01, 0xff),
    (0x01, 0x0b, 0x00, 0xff), (0x03, 0x01, 0x01, 0xff),
    (0x03, 0x07, 0x01, 0xff), (0x03, 0x0b, 0x00, 0xff),
    (0x05, 0x00, 0x01, 0xff), (0x05, 0x05, 0x01, 0xff),
    (0x07, 0x00, 0x01, 0xff), (0x07, 0x04, 0x01, 0xff),
    (0x07, 0x0b, 0x01, 0xff), (0x09, 0x03, 0x01, 0xff),
    (0x0b, 0x02, 0x01, 0xff), (0x0b, 0x04, 0x01, 0xff),
    (0x0d, 0x04, 0x01, 0xff), (0x0d, 0x07, 0x01, 0xff),
    (0x15, 0x05, 0x01, 0xff), (0x15, 0x07, 0x01, 0xff),
    (0x15, 0x09, 0x01, 0xff), (0x15, 0x03, 0x00, 0xff),
    (0x15, 0x05, 0x00, 0xff), (0x15, 0x05, 0x00, 0xff),
    (0x15, 0x06, 0x00, 0xff),
)

MODULE_GPIO_TX = 0
MODULE_GPIO_TCXO = 3
MODULE_GPIO_RX = 10

REG_AGC_FREQ400 = (
    0x06, 0x00, 0xf8, 0x06, 0x06, 0x00,
    0xf8, 0x06, 0x06, 0x00, 0xf8, 0x06, 0x06, 0x00, 0xf8, 0x06,
    0x14, 0xc0, 0xf9, 0x14, 0x22, 0xd4,
    0xf9, 0x22, 0x30, 0xd8, 0xf9, 0x30, 0x3e, 0xde, 0xf9, 0x3e,
    0x0e, 0xff, 0x80, 0x4f, 0x12, 0x80,
    0x38, 0x01,
)

REG_AGC_FREQ800 = (
    0x09, 0x80, 0xf3, 0x09, 0x09, 0x80,
    0xf3, 0x09, 0x09, 0x80, 0xf3, 0x09, 0x09, 0x80, 0xf3, 0x09,
    0x14, 0x06, 0xf0, 0x14, 0x22, 0xc6,
    0xf1, 0x22, 0x31, 0x73, 0xf0, 0x31, 0x3f, 0xde, 0xf1, 0x3f,
    0x0e, 0xff, 0xe0, 0x32, 0x29, 0x80,
    0x38, 0x01,
)

G_REG_CFG = (
    (PAGE0_SEL, 0x03, 0x1B), (PAGE0_SEL, 0x04, 0x76),
    (PAGE0_SEL, 0x06, 0x01), (PAGE0_SEL, 0x15, 0x21),
    (PAGE0_SEL, 0x31, 0xD0), (PAGE0_SEL, 0x36, 0x66),
    (PAGE0_SEL, 0x37, 0x6B), (PAGE0_SEL, 0x38, 0xCC),
    (PAGE0_SEL, 0x39, 0x09), (PAGE0_SEL, 0x3C, 0xB4),
    (PAGE0_SEL, 0x3E, 0x42), (PAGE0_SEL, 0x40, 0x6A),
    (PAGE0_SEL, 0x41, 0x06), (PAGE0_SEL, 0x42, 0xAA),
    (PAGE0_SEL, 0x48, 0x77), (PAGE0_SEL, 0x49, 0x77),
    (PAGE0_SEL, 0x4A, 0x77), (PAGE0_SEL, 0x4B, 0x05),
    (PAGE0_SEL, 0x4F, 0x04), (PAGE0_SEL, 0x50, 0xD2),
    (PAGE0_SEL, 0x5E, 0x80),
    (PAGE1_SEL, 0x03, 0x1B), (PAGE1_SEL, 0x04, 0x76),
    (PAGE1_SEL, 0x0B, 0x08), (PAGE1_SEL, 0x0F, 0x0A),
    (PAGE1_SEL, 0x19, 0x00), (PAGE1_SEL, 0x2F, 0xD0),
    (PAGE1_SEL, 0x43, 0xDA),
    (PAGE2_SEL, 0x03, 0x1B), (PAGE2_SEL, 0x04, 0x76),
    (PAGE2_SEL, 0x2C, 0xC0), (PAGE2_SEL, 0x2D, 0x27),
    (PAGE2_SEL, 0x2E, 0x09), (PAGE2_SEL, 0x2F, 0x00),
    (PAGE2_SEL, 0x30, 0x10),
    (PAGE3_SEL, 0x03, 0x1B), (PAGE3_SEL, 0x04, 0x76),
    (PAGE3_SEL, 0x0A, 0x0E), (PAGE3_SEL, 0x0B, 0xCF),
    (PAGE3_SEL, 0x0C, 0x19), (PAGE3_SEL, 0x0D, 0x98),
    (PAGE3_SEL, 0x12, 0x16), (PAGE3_SEL, 0x13, 0x14),
    (PAGE3_SEL, 0x16, 0xF4), (PAGE3_SEL, 0x17, 0x01),
    (PAGE3_SEL, 0x1F, 0xD9), (PAGE3_SEL, 0x26, 0x20),
)

FREQ_TABLE = (
    (405000000, 415000000), (415000000, 430000000),
    (430000000, 445000000), (445000000, 465000000),
    (465000000, 485000000), (485000000, 505000000),
    (505000000, 530000000), (530000000, 565000000),
    (810000000, 830000000), (830000000, 860000000),
    (860000000, 890000000), (890000000, 930000000),
    (930000000, 970000000), (970000000, 1010000000),
    (1010000000, 1060000000), (1060000000, 1080000000),
)
FREQ_PARAM = (0x1a, 0x2a, 0x3a, 0x4a, 0x5a, 0x6a, 0x7a, 0x7a,
              0x1a, 0x2a, 0x3a, 0x4a, 0x5a, 0x6a, 0x7a, 0x7a)

TYPE_NAMES = {
    '1': 'GPS定位',
    '2': '对时/心跳',
    '3': '电量',
    '4': '对时回复',
    '5': '上报GPS',
    '6': '配置上报',
    '7': '同步上报时间',
    '8': '读信息/状态',
    '9': '下行指令',
}


def _ctz(mask):
    for i in range(8):
        if mask & (1 << i):
            return i
    return 0


class _GpioBackend:
    """GPIO bit-bang SPI on the SPI0 pins (spidev returns zeros on this board)."""

    CS_PIN = 8
    SCK_PIN = 11
    MOSI_PIN = 10
    MISO_PIN = 9
    BIT_DELAY = 0.00002

    def __init__(self, irq_pin, rst_pin):
        self.irq_pin = int(irq_pin)
        self.rst_pin = int(rst_pin)
        self.mode = None
        self.chip = None
        self.gpio = None
        self.lg = None
        self._claimed = []

    def open(self):
        try:
            import RPi.GPIO as GPIO
            GPIO.setwarnings(False)
            GPIO.setmode(GPIO.BCM)
            GPIO.setup(self.rst_pin, GPIO.OUT, initial=GPIO.HIGH)
            GPIO.setup(self.irq_pin, GPIO.IN, pull_up_down=GPIO.PUD_DOWN)
            GPIO.setup(self.CS_PIN, GPIO.OUT, initial=GPIO.HIGH)
            GPIO.setup(self.SCK_PIN, GPIO.OUT, initial=GPIO.LOW)
            GPIO.setup(self.MOSI_PIN, GPIO.OUT, initial=GPIO.LOW)
            GPIO.setup(self.MISO_PIN, GPIO.IN)
            self.mode = 'rpi'
            self.gpio = GPIO
            return
        except Exception:
            pass
        try:
            import lgpio
            self.lg = lgpio
            self.chip = lgpio.gpiod_open(0)
            if self.chip < 0:
                raise Pan3029Error('lgpio 打开 GPIO chip 0 失败')
            for pin, level in ((self.rst_pin, 1), (self.CS_PIN, 1),
                               (self.SCK_PIN, 0), (self.MOSI_PIN, 0)):
                lgpio.gpio_claim_output(self.chip, pin, level)
                self._claimed.append(pin)
            try:
                lgpio.gpio_claim_input(self.chip, self.irq_pin, lgpio.SET_PULL_DOWN)
            except Exception:
                lgpio.gpio_claim_input(self.chip, self.irq_pin)
            self.line_irq = self.irq_pin
            lgpio.gpio_claim_input(self.chip, self.MISO_PIN)
            self._claimed.append(self.MISO_PIN)
            self.mode = 'lgpio'
            return
        except Exception as exc:
            raise Pan3029Error(
                '无法初始化 GPIO：请安装 RPi.GPIO 或 lgpio，并用 sudo 运行；'
                f'原始错误：{exc}')

    def reset_pulse(self):
        if self.mode == 'rpi':
            self.gpio.output(self.rst_pin, self.gpio.LOW)
            time.sleep(0.2)
            self.gpio.output(self.rst_pin, self.gpio.HIGH)
            time.sleep(0.5)
        elif self.mode == 'lgpio':
            self.lg.gpio_write(self.chip, self.rst_pin, 0)
            time.sleep(0.2)
            self.lg.gpio_write(self.chip, self.rst_pin, 1)
            time.sleep(0.5)

    def irq_level(self):
        if self.mode == 'rpi':
            return bool(self.gpio.input(self.irq_pin))
        if self.mode == 'lgpio':
            return bool(self.lg.gpio_read(self.chip, self.irq_pin))
        return False

    def xfer(self, values):
        if self.mode == 'rpi':
            return self._xfer_rpi(values)
        if self.mode == 'lgpio':
            return self._xfer_lgpio(values)
        raise Pan3029Error('GPIO 未打开')

    # 每个时钟边沿调用 sleep(20us) 会被 Linux 调度延长。接收期间需要在
    # 下一片到来之前读完 FIFO 并清 IRQ；用短延时保持 GPIO 时序，空闲时不自旋。
    def _delay(self):
        if not self.fast_rx:
            time.sleep(self.BIT_DELAY)
            return
        until = time.perf_counter_ns() + 2000
        while time.perf_counter_ns() < until:
            pass

    fast_rx = False

    def _xfer_rpi(self, values):
        gpio = self.gpio
        out = []
        gpio.output(self.CS_PIN, gpio.LOW)
        time.sleep(0.0001)
        try:
            for byte in values:
                value = 0
                for bit in range(7, -1, -1):
                    gpio.output(self.MOSI_PIN, (byte >> bit) & 1)
                    self._delay()
                    gpio.output(self.SCK_PIN, gpio.HIGH)
                    self._delay()
                    if gpio.input(self.MISO_PIN):
                        value |= 1 << bit
                    gpio.output(self.SCK_PIN, gpio.LOW)
                    self._delay()
                out.append(value)
        finally:
            gpio.output(self.CS_PIN, gpio.HIGH)
        return out

    def _xfer_lgpio(self, values):
        lg, chip = self.lg, self.chip
        out = []
        lg.gpio_write(chip, self.CS_PIN, 0)
        time.sleep(0.0001)
        try:
            for byte in values:
                value = 0
                for bit in range(7, -1, -1):
                    lg.gpio_write(chip, self.MOSI_PIN, (byte >> bit) & 1)
                    self._delay()
                    lg.gpio_write(chip, self.SCK_PIN, 1)
                    self._delay()
                    if lg.gpio_read(chip, self.MISO_PIN):
                        value |= 1 << bit
                    lg.gpio_write(chip, self.SCK_PIN, 0)
                    self._delay()
                out.append(value)
        finally:
            lg.gpio_write(chip, self.CS_PIN, 1)
        return out

    def close(self):
        try:
            if self.mode == 'rpi':
                self.gpio.cleanup((self.rst_pin, self.irq_pin, self.CS_PIN,
                                   self.SCK_PIN, self.MOSI_PIN, self.MISO_PIN))
            elif self.mode == 'lgpio':
                for pin in set(self._claimed + [self.irq_pin]):
                    self.lg.gpio_free(self.chip, pin)
                if self.chip is not None and self.chip >= 0:
                    self.lg.gpiod_close(self.chip)
        except Exception:
            pass
        self.mode = None


class Pan3029:
    def __init__(self, bus=0, device=0, irq_pin=17, rst_pin=27,
                 speed_hz=4500000, freq_hz=433000000, tx_power=10):
        self.bus = int(bus)
        self.device = int(device)
        self.freq_hz = int(freq_hz)
        self.tx_power = int(tx_power)
        self.spi = None
        self.gpio = _GpioBackend(irq_pin, rst_pin)
        self.speed_hz = int(speed_hz)
        self._page = None

    # ---------- low level ----------

    def open(self):
        self.gpio.open()
        self.gpio.reset_pulse()
        time.sleep(0.01)

    def close(self):
        try:
            if self.gpio.mode:
                self.write_reg(REG_OP_MODE, RF_MODE_SLEEP)
        except Exception:
            pass
        self.gpio.close()

    def _xfer(self, values):
        return self.gpio.xfer(values)

    def read_reg(self, addr):
        return self._xfer([(addr & 0x7f) << 1, 0x00])[1]

    def write_reg(self, addr, value):
        self._xfer([((addr & 0x7f) << 1) | 0x01, value & 0xff])

    def read_regs(self, addr, count):
        data = [0x00] * count
        return self._xfer([(addr & 0x7f) << 1] + data)[1:]

    def write_regs(self, addr, values):
        self._xfer([((addr & 0x7f) << 1) | 0x01] + [v & 0xff for v in values])

    def switch_page(self, page):
        if self._page == page:
            return
        tmpreg = self.read_reg(REG_SYS_CTL)
        self.write_reg(REG_SYS_CTL, (tmpreg & 0xfc) | (page & 0x03))
        self._page = page

    def read_spec_page_reg(self, page, addr):
        self.switch_page(page)
        return self.read_reg(addr)

    def write_spec_page_reg(self, page, addr, value):
        self.switch_page(page)
        self.write_reg(addr, value)

    def read_spec_page_regs(self, page, addr, count):
        self.switch_page(page)
        return self.read_regs(addr, count)

    def write_spec_page_regs(self, page, addr, values):
        self.switch_page(page)
        self.write_regs(addr, values)

    def set_page_reg_bits(self, page, addr, mask):
        self.write_spec_page_reg(page, addr,
                                 self.read_spec_page_reg(page, addr) | mask)

    def reset_page_reg_bits(self, page, addr, mask):
        self.write_spec_page_reg(page, addr,
                                 self.read_spec_page_reg(page, addr) & (~mask & 0xff))

    def write_page_reg_bits(self, page, addr, value, mask):
        shift = _ctz(mask)
        val = ((value & 0xff) << shift) & mask
        old = self.read_spec_page_reg(page, addr)
        self.write_spec_page_reg(page, addr, (old & (~mask & 0xff)) | val)

    def refresh(self):
        tmpreg = self.read_reg(REG_SYS_CTL)
        self.write_reg(REG_SYS_CTL, tmpreg | BIT7)
        tmpreg = self.read_reg(REG_SYS_CTL)
        self.write_reg(REG_SYS_CTL, tmpreg & (~BIT7 & 0xff))
        self.read_reg(REG_SYS_CTL)
        self._page = None

    # ---------- internal GPIO / calibration ----------

    def gpio_output(self, pin):
        if pin < 8:
            self.set_page_reg_bits(PAGE0_SEL, 0x65, 1 << pin)
        else:
            self.set_page_reg_bits(PAGE0_SEL, 0x66, 1 << (pin - 8))

    def gpio_state(self, pin, state):
        if pin < 8:
            self.write_page_reg_bits(PAGE0_SEL, 0x67, state, 1 << pin)
        else:
            self.write_page_reg_bits(PAGE0_SEL, 0x68, state, 1 << (pin - 8))

    def tcxo_init(self):
        self.gpio_output(MODULE_GPIO_TCXO)
        self.gpio_state(MODULE_GPIO_TCXO, 1)

    def antenna_init(self):
        self.gpio_output(MODULE_GPIO_RX)
        self.gpio_output(MODULE_GPIO_TX)
        self.gpio_state(MODULE_GPIO_RX, 0)
        self.gpio_state(MODULE_GPIO_TX, 0)

    def antenna_rx(self):
        self.gpio_state(MODULE_GPIO_TX, 0)
        self.gpio_state(MODULE_GPIO_RX, 1)

    def antenna_tx(self):
        self.gpio_state(MODULE_GPIO_RX, 0)
        self.gpio_state(MODULE_GPIO_TX, 1)

    def antenna_close(self):
        self.gpio_state(MODULE_GPIO_TX, 0)
        self.gpio_state(MODULE_GPIO_RX, 0)

    def tcxo_close(self):
        self.gpio_output(MODULE_GPIO_TCXO)
        self.gpio_state(MODULE_GPIO_TCXO, 0)

    def efuse_on(self):
        self.reset_page_reg_bits(PAGE2_SEL, 0x3e, BIT3)

    def efuse_off(self):
        self.set_page_reg_bits(PAGE2_SEL, 0x3e, BIT3)

    def efuse_read_encry_byte(self, reg_addr, pattern, efuse_addr):
        buf = [(pattern >> 8) & 0xff, pattern & 0xff, (efuse_addr << 1) & 0xff]
        self.switch_page(PAGE2_SEL)
        self.write_regs(reg_addr, buf)
        for _ in range(100):
            if self.read_spec_page_reg(PAGE0_SEL, 0x6c) & BIT7:
                break
        self.switch_page(PAGE2_SEL)
        return self.read_regs(reg_addr, 1)[0]

    def ft_calibr(self):
        self.efuse_on()
        cal = [0] * 0x26
        for i in range(17, 20):
            cal[0x0d + i] = self.efuse_read_encry_byte(0x3b, 0x5aa5, 0x0d + i)
        if self.efuse_read_encry_byte(0x3b, 0x5aa5, 0x1c) == 0x5a:
            self.write_spec_page_reg(PAGE2_SEL, 0x3d, 0xfd)
            if cal[0x0d + 19] != 0:
                self.write_spec_page_reg(PAGE0_SEL, 0x45, cal[0x0d + 19])
            modem = self.efuse_read_encry_byte(0x3b, 0x5aa5, 0x0d)
            if modem == 1:
                self.write_page_reg_bits(PAGE3_SEL, 0x1c, cal[0x1e] & 0x1f, 0x1f)
            elif modem == 2:
                self.write_spec_page_reg(PAGE3_SEL, 0x1c, 0xc0 | (cal[0x1e] & 0x1f))
            self.write_spec_page_reg(PAGE3_SEL, 0x1d, cal[0x1f])
        self.efuse_off()

    def reg_cfg(self):
        for page, addr, value in G_REG_CFG:
            self.write_spec_page_reg(page, addr, value)

    def set_agc(self, enabled=True):
        if enabled:
            self.reset_page_reg_bits(PAGE2_SEL, 0x06, BIT0)
        else:
            self.set_page_reg_bits(PAGE2_SEL, 0x06, BIT0)
        self.write_spec_page_reg(PAGE2_SEL, 0x34, 0xef)

    # ---------- RF parameters ----------

    def set_mode(self, mode):
        self.write_reg(REG_OP_MODE, mode)

    def set_rx_mode(self, mode):
        self.write_page_reg_bits(PAGE3_SEL, 0x06, mode, BIT1 | BIT0)

    def set_tx_mode(self, mode):
        self.write_page_reg_bits(PAGE3_SEL, 0x06, mode, BIT2)

    def set_ldo_pa_on(self):
        self.set_page_reg_bits(PAGE0_SEL, 0x4F, BIT3)

    def set_ldo_pa_off(self):
        self.reset_page_reg_bits(PAGE0_SEL, 0x4F, BIT3)

    def set_tx_power(self, tx_power):
        """按 CENTEN pan3029_rf.c rf_set_tx_power 配置发射功率（1..23 / 1..22）。"""
        p = int(tx_power)
        if p < RF_MIN_RAMP:
            p = RF_MIN_RAMP
        freq = self.freq_hz
        if 405000000 <= freq <= 565000000:
            if p > RF_MAX_RAMP + 1:
                p = RF_MAX_RAMP
            ramp, pa_ldo, pa_duty = POWER_RAMP_CFG[p - 1]
            self.write_page_reg_bits(PAGE0_SEL, 0x1E, ramp, 0x3F)
            self.write_page_reg_bits(PAGE0_SEL, 0x4B, pa_ldo >> 4, 0x0F)
            self.write_page_reg_bits(PAGE3_SEL, 0x22, pa_ldo & 0x01, BIT0)
            if pa_duty != 0x70:
                self.set_page_reg_bits(PAGE0_SEL, 0x46, BIT2)
            else:
                self.reset_page_reg_bits(PAGE0_SEL, 0x46, BIT2)
            self.efuse_on()
            pa_bias = self.efuse_read_encry_byte(0x3b, 0x5aa5, 0x0d + 19)
            self.efuse_off()
            if pa_bias == 0:
                pa_bias = 8
            tmp1 = (pa_bias - (pa_duty & 0x0F)) & 0xFF
            tmp2 = ((pa_duty & 0xF0) | tmp1) & 0xFF
            self.write_spec_page_reg(PAGE0_SEL, 0x45, tmp2)
            self.tx_power = p
            return True
        if 810000000 <= freq <= 890000000:
            table = POWER_RAMP_810
        elif 890000000 <= freq <= 1080000000:
            table = POWER_RAMP_890
        else:
            return False
        if p > RF_MAX_RAMP:
            p = RF_MAX_RAMP
        ramp, pa_trim, pa_ldo, pa_duty = table[p - 1]
        self.write_page_reg_bits(PAGE0_SEL, 0x1E, ramp, 0x3F)
        self.write_page_reg_bits(PAGE0_SEL, 0x4B, pa_trim, 0x0F)
        self.write_page_reg_bits(PAGE3_SEL, 0x22, pa_ldo, BIT0)
        if pa_duty != 0xFF:
            self.set_page_reg_bits(PAGE0_SEL, 0x46, BIT2)
            self.write_page_reg_bits(PAGE0_SEL, 0x45, pa_duty, BIT6 | BIT5 | BIT4)
        else:
            self.reset_page_reg_bits(PAGE0_SEL, 0x46, BIT2)
        self.tx_power = p
        return True

    def set_ldr(self, enabled):
        self.write_page_reg_bits(PAGE3_SEL, 0x12, 1 if enabled else 0, BIT3)

    def set_crc(self, enabled):
        self.write_page_reg_bits(PAGE3_SEL, 0x0e, 1 if enabled else 0, BIT3)

    def set_code_rate(self, rate):
        self.write_page_reg_bits(PAGE3_SEL, 0x0d, rate, BIT3 | BIT2 | BIT1)

    def get_sf(self):
        return (self.read_spec_page_reg(PAGE3_SEL, 0x0e) >> 4) & 0x0f

    def get_bw(self):
        return (self.read_spec_page_reg(PAGE3_SEL, 0x0d) >> 4) & 0x0f

    def should_ldr(self, sf, bw):
        return (sf == 11 and bw in (6, 7)) or (sf == 12 and bw in (6, 7, 8))

    def set_bw(self, bw):
        self.write_page_reg_bits(PAGE3_SEL, 0x0d, bw, BIT7 | BIT6 | BIT5 | BIT4)
        self.set_ldr(self.should_ldr(self.get_sf(), bw))
        if bw in (6, 7, 8):
            self.set_page_reg_bits(PAGE2_SEL, 0x3f, BIT1)
        else:
            self.reset_page_reg_bits(PAGE2_SEL, 0x3f, BIT1)

    def set_sf(self, sf):
        self.write_page_reg_bits(PAGE3_SEL, 0x0e, sf, BIT7 | BIT6 | BIT5 | BIT4)
        self.set_ldr(self.should_ldr(sf, self.get_bw()))

    def set_freq(self, freq):
        if not 405000000 <= freq <= 1080000000:
            raise Pan3029Error(f'不支持的频点：{freq}')
        if freq < 800000000:
            self.write_spec_page_regs(PAGE2_SEL, 0x0a, REG_AGC_FREQ400)
            self.write_page_reg_bits(PAGE0_SEL, 0x3d, 1, BIT6 | BIT5 | BIT4)
            tmp = freq * 4.0 / 32000000.0
        else:
            self.write_spec_page_regs(PAGE2_SEL, 0x0a, REG_AGC_FREQ800)
            self.write_page_reg_bits(PAGE0_SEL, 0x3d, 0, BIT6 | BIT5 | BIT4)
            tmp = freq * 2.0 / 32000000.0
        param = None
        if freq in (405000000, 810000000):
            param = 0x1a
        else:
            for i, (low, high) in enumerate(FREQ_TABLE):
                if low < freq <= high:
                    param = FREQ_PARAM[i]
                    break
        if param is not None:
            self.write_spec_page_reg(PAGE0_SEL, 0x40, param)
        integer_part = int(tmp)
        fractional_part = tmp - integer_part
        fb = integer_part - 20
        fc = int(fractional_part * 1600 / 2)
        self.write_spec_page_regs(PAGE3_SEL, 0x15,
                                  (fb & 0xff, fc & 0xff, (fc >> 8) & 0x0f))
        self.write_spec_page_regs(PAGE3_SEL, 0x09,
                                  tuple((freq >> (8 * i)) & 0xff for i in range(4)))

    def set_test_mode1_reg(self):
        """切换为通用 LoRa 模式（对应 STM32_ONLY_SEND 的 set_test_mode1_reg）。"""
        tempreg = self.read_spec_page_reg(PAGE3_SEL, 0x12)
        self.write_spec_page_reg(PAGE1_SEL, 0x25, 0x48)
        self.write_spec_page_reg(PAGE3_SEL, 0x12, 0x02 | (tempreg & 0x08))

    def set_default_para(self):
        # PAN3029 通用 LoRa 模式，不用 ChirpIoT 专有格式
        self.set_test_mode1_reg()
        # 与 STM32_ONLY_SEND 一致：硬件 CRC 关闭，帧尾自带软件 CRC16
        self.set_crc(False)
        self.set_freq(self.freq_hz)
        self.set_code_rate(4)
        self.set_bw(7)
        self.set_sf(11)

    def enter_continuous_rx(self):
        self.set_mode(RF_MODE_STB3)
        self.antenna_rx()
        self.set_rx_mode(RF_RX_CONTINOUS)
        self.set_mode(RF_MODE_RX)

    # ---------- init / receive ----------

    def _recover_pad_mode(self):
        """恢复被写坏的 SPI 引脚模式寄存器。

        两个进程同时 bit-bang 同一组 GPIO 时，交错的 SPI 写入可能改坏
        PAGE3 0x1A（3 线 SPI 选择 / MISO 焊盘模式），使芯片不再驱动 MISO，
        之后所有寄存器都读成 0xFF。此时 MOSI 写入仍然有效，盲写回默认值
        0x03 即可恢复。
        """
        try:
            # SYS_CTL: bit7=1（不复位 1.2V 逻辑）+ 切到 PAGE3
            self._xfer([((REG_SYS_CTL & 0x7f) << 1) | 0x01, 0x80 | PAGE3_SEL])
            time.sleep(0.001)
            self._xfer([((0x1A & 0x7f) << 1) | 0x01, 0x03])
            time.sleep(0.001)
            # 切回 PAGE0
            self._xfer([((REG_SYS_CTL & 0x7f) << 1) | 0x01, 0x80 | PAGE0_SEL])
            time.sleep(0.001)
        except Exception:
            pass
        self._page = None

    def init(self):
        porreg = self.read_reg(0x04)
        if porreg in (0x00, 0xff):
            self._recover_pad_mode()
            porreg = self.read_reg(0x04)
        if porreg in (0x00, 0xff):
            raise Pan3029Error(f'未检测到 PAN3029：Reg0x04=0x{porreg:02X}')
        if self.read_reg(0x04) != porreg:
            raise Pan3029Error('PAN3029 SPI 读数不稳定，请检查接线和共地')
        for i in range(4):
            test = porreg ^ (0x0f << i)
            self.write_reg(0x04, test)
            time.sleep(0.0005)
            if self.read_reg(0x04) != test:
                self.write_reg(0x04, porreg)
                raise Pan3029Error('PAN3029 SPI 写回读失败，请检查 MOSI/MISO/SCK')
        self.write_reg(0x04, porreg)
        self._page = None

        self.write_reg(0x04, porreg | BIT4)
        time.sleep(0.00001)
        self.write_reg(0x04, porreg & (~BIT4 & 0xff))
        tmpreg = self.read_reg(REG_SYS_CTL)
        self.write_reg(REG_SYS_CTL, tmpreg & (~BIT7 & 0xff))
        time.sleep(0.00001)
        self.write_reg(REG_SYS_CTL, (tmpreg & (~BIT7 & 0xff)) | BIT7)
        time.sleep(0.00001)
        self.write_reg(REG_SYS_CTL, tmpreg & (~BIT7 & 0xff))
        time.sleep(0.00001)
        self._page = None

        self.write_reg(REG_OP_MODE, RF_MODE_DEEP_SLEEP)
        time.sleep(0.00001)
        self.write_reg(REG_OP_MODE, RF_MODE_SLEEP)
        time.sleep(0.00001)
        self.set_page_reg_bits(PAGE3_SEL, 0x06, BIT5)
        time.sleep(0.00001)
        self.write_reg(REG_OP_MODE, RF_MODE_STB1)
        time.sleep(0.00001)
        self.write_spec_page_reg(PAGE3_SEL, 0x26, 0x2f)
        time.sleep(0.00001)
        self.write_reg(0x04, 0x36)
        time.sleep(0.00001)
        self.tcxo_init()
        self.write_reg(REG_OP_MODE, RF_MODE_STB2)
        time.sleep(0.00015)
        self.write_reg(REG_OP_MODE, RF_MODE_STB3)
        time.sleep(0.00001)
        self.ft_calibr()
        self.reg_cfg()
        self.set_agc(True)
        self.antenna_init()
        self.set_default_para()
        self.set_tx_power(self.tx_power)
        self.enter_continuous_rx()

    def hardware_reset(self):
        self.gpio.reset_pulse()
        time.sleep(0.01)
        self._page = None

    def reinit(self):
        self.hardware_reset()
        self.init()

    def start_single_tx(self, frame):
        data = bytes(frame)
        if not data or len(data) > 255:
            raise Pan3029Error(f'发射长度非法：{len(data)}')
        self.set_mode(RF_MODE_STB3)
        self.set_ldo_pa_on()
        self.antenna_tx()
        self.set_tx_mode(RF_TX_SINGLE)
        self.write_spec_page_reg(PAGE1_SEL, 0x0C, len(data))
        self.set_mode(RF_MODE_TX)
        self.write_regs(REG_FIFO_ACC_ADDR, list(data))

    def poll_tx_done(self):
        if not self.gpio.irq_level():
            return False
        irq = self.get_irq()
        if irq & IRQ_TX_DONE:
            self.set_ldo_pa_off()
            self.clear_irq(IRQ_TX_DONE)
            other = irq & ~IRQ_TX_DONE
            if other:
                if other & IRQ_RX_TIMEOUT:
                    self.refresh()
                self.clear_irq(other)
            return True
        if irq & IRQ_RX_DONE:
            self.clear_irq(IRQ_RX_DONE)
        if irq & IRQ_CRC_ERR:
            self.clear_irq(IRQ_CRC_ERR)
        if irq & IRQ_RX_TIMEOUT:
            self.refresh()
            self.clear_irq(IRQ_RX_TIMEOUT)
        unknown = irq & ~(IRQ_TX_DONE | IRQ_RX_DONE | IRQ_CRC_ERR | IRQ_RX_TIMEOUT)
        if unknown:
            self.clear_irq(unknown)
        return False

    def deepsleep(self):
        """对应 CENTEN rf_deepsleep：关天线 -> STB3/2/1 -> 关 TCXO -> SLEEP -> DEEP_SLEEP。"""
        self.antenna_close()
        time.sleep(0.00001)
        self.set_mode(RF_MODE_STB3)
        time.sleep(0.00015)
        self.set_mode(RF_MODE_STB2)
        time.sleep(0.00001)
        self.set_mode(RF_MODE_STB1)
        time.sleep(0.00001)
        self.tcxo_close()
        self.write_reg(0x04, 0x06)
        time.sleep(0.00001)
        self.set_mode(RF_MODE_SLEEP)
        time.sleep(0.00001)
        self.reset_page_reg_bits(PAGE3_SEL, 0x06, BIT5)
        time.sleep(0.00001)
        self.write_spec_page_reg(PAGE3_SEL, 0x26, 0x0f)
        time.sleep(0.00001)
        self.set_mode(RF_MODE_DEEP_SLEEP)
        self._page = None

    def clear_all_irq(self):
        self.clear_irq(0x7F)

    def get_irq(self):
        return self.read_spec_page_reg(PAGE0_SEL, 0x6c) & 0x7f

    def clear_irq(self, flags):
        self.write_spec_page_reg(PAGE0_SEL, 0x6c, flags & 0x7f)

    def get_snr(self):
        noise = self.read_spec_page_regs(PAGE2_SEL, 0x71, 3)
        sig = self.read_spec_page_regs(PAGE1_SEL, 0x74, 3)
        noise_value = float((noise[2] << 16) | (noise[1] << 8) | noise[0])
        sig_value = float((sig[2] << 16) | (sig[1] << 8) | sig[0])
        sf = (self.read_spec_page_reg(PAGE1_SEL, 0x7c) >> 4) & 0x0f
        noise_value = max(noise_value, 1.0)
        ratio = (sig_value / float(2 << sf)) / noise_value
        ratio = max(ratio, 0.0001)
        return 10.0 * math.log10(ratio)

    def get_rssi(self):
        raw = self.read_spec_page_reg(PAGE1_SEL, 0x7f)
        return raw - 256 if raw > 127 else raw

    def recv_packet(self):
        length = self.read_spec_page_reg(PAGE1_SEL, 0x7d)
        if not length:
            return b''
        return bytes(self.read_regs(REG_FIFO_ACC_ADDR, length))

    def poll_once(self):
        if not self.gpio.irq_level():
            return None
        self.gpio.fast_rx = True
        try:
            return self._read_rx_irq()
        finally:
            self.gpio.fast_rx = False

    def _read_rx_irq(self):
        irq = self.get_irq()
        packet = None
        if irq & IRQ_RX_DONE:
            snr = self.get_snr()
            rssi = self.get_rssi()
            payload = self.recv_packet()
            self.clear_irq(IRQ_RX_DONE)
            packet = {
                'payload': payload,
                'rssi': rssi,
                'snr': snr,
            }
        if irq & IRQ_CRC_ERR:
            self.clear_irq(IRQ_CRC_ERR)
        if irq & IRQ_RX_TIMEOUT:
            self.refresh()
            self.clear_irq(IRQ_RX_TIMEOUT)
        unknown = irq & (BIT7 | 0x40 | 0x10 | BIT0)
        if unknown:
            self.clear_irq(unknown)
        return packet


def crc16_ccitt(data):
    """CRC16-CCITT（poly 0x1021，初值 0xFFFF），与 ESP32 发送端一致。"""
    crc = 0xFFFF
    for byte in bytes(data):
        crc ^= byte << 8
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc


def decode_payload(payload):
    """解析空口帧：新二进制帧（0xA0..0xAF）或旧明文帧 + NUL + CRC16(lo/hi)。

    返回 (text, hex, crc_ok)；CRC 错误时 crc_ok 为 False。
    """
    data = bytes(payload)
    if len(data) >= 6 and (data[0] & 0xF0) == 0xA0:
        from . import lora_bin_codec as bin_codec
        text, err = bin_codec.decode(data)
        crc_ok = (err is None)
        return text or ('[BIN:%s]' % err), data.hex(' '), crc_ok
    idx = data.find(b'\x00')
    crc_ok = None
    if idx >= 0 and len(data) >= idx + 3:
        body = data[:idx + 1]
        rx_crc = data[idx + 1] | (data[idx + 2] << 8)
        crc_ok = (rx_crc == crc16_ccitt(body))
        text_bytes = data[:idx]
    else:
        text_bytes = data[:-1] if data.endswith(b'\x00') else data
    try:
        text = text_bytes.decode('utf-8')
    except UnicodeDecodeError:
        text = text_bytes.decode('gbk', errors='replace')
    return text, data.hex(' '), crc_ok


def parse_frame(text):
    if len(text) >= 2 and text[0].isdigit() and text[1] == '|':
        kind = text[0]
        parts = text.split('|')
        fields = parts[2:]
        if fields and fields[-1] == '':
            fields = fields[:-1]
        return {
            'type': kind,
            'type_name': TYPE_NAMES.get(kind, '未知'),
            'device': parts[1] if len(parts) > 1 else '',
            'parts': fields,
        }
    return None
