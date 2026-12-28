# -*- coding: utf-8 -*-
"""PAN3029 射频适配器：把 crowui/pan3029.py 接入 CentenCore 的 radio 接口。

接线使用 Pi 项目现有验证过的 GPIO bit-bang SPI（与 ESP32 中继同频同参数）：
  CS=8 SCK=11 MOSI=10 MISO=9，IRQ/RST 默认 BCM 17/27。
"""

import time

from .pan3029 import Pan3029, REG_OP_MODE, RF_MODE_RX


class CentenRadio:
    def __init__(self, freq_hz=433000000, tx_power=10,
                 irq_pin=17, rst_pin=27, log=None):
        self.freq_hz = int(freq_hz)
        self.tx_power = int(tx_power)
        self.irq_pin = int(irq_pin)
        self.rst_pin = int(rst_pin)
        self.log_cb = log
        self.radio = Pan3029(irq_pin=self.irq_pin, rst_pin=self.rst_pin,
                             freq_hz=self.freq_hz, tx_power=self.tx_power)
        self._opened = False
        self._radio_on = False
        self.rx_error = False
        self._retry_poll_at = 0

    def _log(self, text):
        try:
            if self.log_cb:
                self.log_cb(text)
            else:
                print(text, flush=True)
        except Exception:
            pass

    def open(self):
        try:
            self.radio.open()
            self.radio.init()
        except Exception:
            self.radio.close()
            raise
        self._opened = True
        self._log('[RF] PAN3029 init ok: %.0fMHz SF11 BW125 CR4-8 CRC_OFF TX %ddBm'
                  % (self.freq_hz / 1e6, self.tx_power))
        self.enter_continuous_rx()

    def close(self):
        if self._opened:
            try:
                self.radio.close()
            except Exception:
                pass
        self._opened = False
        self._radio_on = False

    def enter_continuous_rx(self):
        if not self._opened:
            self.open()
            return
        self.radio.clear_all_irq()
        self.radio.set_freq(self.freq_hz)
        self.radio.set_tx_power(self.tx_power)
        self.radio.enter_continuous_rx()
        self._radio_on = True

    def wake(self):
        """重新武装 RX（对标 ESP32 centenRadioWake）。"""
        if not self._opened:
            self.open()
            return
        try:
            self.radio.enter_continuous_rx()
            self._radio_on = True
        except Exception as exc:
            self._log('[RF] wake err: %s' % exc)

    def sleep(self):
        """关闭射频接收（对标 ESP32 centenRadioSleep）。"""
        if not self._opened:
            return
        try:
            self.radio.deepsleep()
        except Exception as exc:
            self._log('[RF] sleep err: %s' % exc)
        self._radio_on = False

    def reinit(self):
        try:
            self.radio.reinit()
            self.radio.set_freq(self.freq_hz)
            self.radio.set_tx_power(self.tx_power)
            self.radio.enter_continuous_rx()
            self._radio_on = True
            self._log('[RF] reinit ok')
        except Exception as exc:
            self._log('[RF] reinit err: %s' % exc)

    def set_freq(self, hz):
        self.freq_hz = int(hz)
        if self._opened:
            self.radio.set_freq(self.freq_hz)
            self.enter_continuous_rx()

    def set_power(self, power):
        self.tx_power = int(power)
        if self._opened:
            self.radio.set_tx_power(self.tx_power)

    def send_frame(self, payload):
        """发送 <text><NUL><crc_lo><crc_hi> 原始空口帧。"""
        if not self._opened:
            self.open()
        self.radio.clear_all_irq()
        self.radio.start_single_tx(payload)

    def poll_tx_done(self):
        return bool(self.radio.poll_tx_done())

    def rx_ready(self):
        # 只读工作模式，不能用 poll_once 探测，否则会清除业务中断。
        return self._opened and self.radio.read_reg(REG_OP_MODE) == RF_MODE_RX

    def poll_once(self):
        if self.rx_error and time.monotonic() < self._retry_poll_at:
            return None
        try:
            packet = self.radio.poll_once()
            self.rx_error = False
            return packet
        except Exception as exc:
            if not self.rx_error:
                self._log('[RF] RX 轮询失败 %s' % exc)
            self.rx_error = True
            self._retry_poll_at = time.monotonic() + 1
            return None
