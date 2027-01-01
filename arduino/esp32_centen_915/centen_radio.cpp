#include "centen_radio.h"
#include "centen_core.h"

#include "LoRaWan_APP.h"

static bool gRadioReady = false;
static uint8_t gLastPower = 0;

static void OnRxDone(uint8_t *payload, uint16_t size, int16_t rssi, int8_t snr) {
    centen_on_lora_rx(payload, size, rssi, snr);
    if (centen_lora_enabled() && !centen_onebyone_tx_active()) Radio.Rx(0);
}

static void OnRxTimeout(void) {
    if (centen_lora_enabled()) Radio.Rx(0);
}

static void OnRxError(void) {
    centen_debug_printf("[RF] rx error\r\n");
    if (centen_lora_enabled()) Radio.Rx(0);
}

static void OnTxDone(void) {
    centen_on_lora_tx_done();
    /* onebyone 逐条转发期间不发完就回接收，等全部发完由 core 统一 centenRadioWake()。 */
    if (centen_lora_enabled() && !centen_onebyone_tx_active()) Radio.Rx(0);
}

static void OnTxTimeout(void) {
    centen_debug_printf("[RF] tx timeout\r\n");
    centen_on_lora_tx_timeout();
    if (centen_lora_enabled() && !centen_onebyone_tx_active()) Radio.Rx(0);
}

static RadioEvents_t gEvents;

/* Radio.SetRxConfig()/SetTxConfig() bandwidth is Bandwidths[] index: 0=125kHz. */
#define CENTEN_BW_125_INDEX 0u

static void apply_config(uint8_t power) {
    Radio.SetChannel(centen_freq_hz());
    Radio.SetPublicNetwork(false);
    Radio.SetRxConfig(MODEM_LORA, CENTEN_BW_125_INDEX, LORA_SF11, LORA_CR_4_8,
                      0, 8, 0, 0, 0, false, 0, 0, false, false);
    /* A 36-byte SF11/BW125 CR4/8 downlink can exceed 1 s. Allow the full
     * frame, below the 3 s core guard. TXDONE still ends TX immediately. */
    Radio.SetTxConfig(MODEM_LORA, power, 0, CENTEN_BW_125_INDEX, LORA_SF11, LORA_CR_4_8,
                      8, false, false, 0, 0, false, 2500);
}

void centen_radio_init(void) {
    if (gRadioReady) return;
    gEvents.TxDone = OnTxDone;
    gEvents.TxTimeout = OnTxTimeout;
    gEvents.RxDone = OnRxDone;
    gEvents.RxTimeout = OnRxTimeout;
    gEvents.RxError = OnRxError;
    Radio.Init(&gEvents);
    gLastPower = centen_tx_power();
    apply_config(gLastPower);
    Radio.Rx(0);
    gRadioReady = true;
    centen_debug_printf("[LoRa] SX1262 %luHz SF11 BW125 CR4/8 SW-CRC16 power=%u\r\n",
                        (unsigned long)centen_freq_hz(), gLastPower);
}

void centen_radio_loop(void) {
    if (!gRadioReady) return;
    Radio.IrqProcess();
}

bool centenRadioSend(const uint8_t *data, uint16_t len) {
    if (!gRadioReady) centen_radio_init();
    if (!centen_lora_enabled() || !len || len > CENTEN_LORA_TX_MAX) return false;
    Radio.Send((uint8_t *)data, len);
    return true;
}

void centenRadioWake(void) {
    if (!gRadioReady) { centen_radio_init(); return; }
    if (!centen_lora_enabled()) return;
    uint8_t p = centen_tx_power();
    if (p != gLastPower) { gLastPower = p; apply_config(p); }
    Radio.Rx(0);
}

void centenRadioSleep(void) {
    if (gRadioReady) Radio.Sleep();
}

void centenRadioSetPower(uint8_t power) {
    gLastPower = power;
    if (gRadioReady) apply_config(power);
}
