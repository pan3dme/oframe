#include "centen_uart.h"
#include <stdio.h>
#include <string.h>

CentenRxRing centenDtuRing;
volatile uint32_t centenDtuLastRxTick;
volatile uint8_t centenDtuRxRecover;
volatile uint32_t centenDtuErrorEvents;
static uint8_t receiveByte;

/* USART1 debug port: RX bytes are queued in ISR, printed from the main loop.
 * printf() itself uses USART1 TX, so it must never be called from the IRQ. */
#define DEBUG_RX_RING_SIZE 256u
static uint8_t  debugReceiveByte;
static volatile uint8_t  debugRxRing[DEBUG_RX_RING_SIZE];
static volatile uint16_t debugRxHead, debugRxTail;
static volatile uint32_t debugRxDropped;
static uint8_t  debugLine[DEBUG_RX_RING_SIZE + 1u];
static uint16_t debugLineLen;
static uint32_t debugFlushTick;
static uint8_t  debugLastCr;

/* USART1 command framing: JSON frames from the Pi are longer than a debug line,
 * so use an independent CentenFramer instead of the 64-byte echo buffer. */
static CentenFramer debugFrame;
static void (*debugCmdHandler)(char *) = 0;

void centen_debug_set_cmd_handler(void (*handler)(char *frame))
{
    debugCmdHandler = handler;
    memset(&debugFrame, 0, sizeof(debugFrame));
}

void centen_dtu_receive_start(UART_HandleTypeDef *uart)
{
    centenDtuRxRecover = HAL_UART_Receive_IT(uart, &receiveByte, 1) != HAL_OK;
}

void debug_uart_receive_start(UART_HandleTypeDef *uart)
{
    if (HAL_UART_Receive_IT(uart, &debugReceiveByte, 1) != HAL_OK)
        debugRxDropped++;
}

void HAL_UART_RxCpltCallback(UART_HandleTypeDef *uart)
{
    if (uart->Instance == USART1) {
        uint16_t next = (uint16_t)((debugRxHead + 1u) % DEBUG_RX_RING_SIZE);
        if (next != debugRxTail) {
            debugRxRing[debugRxHead] = debugReceiveByte;
            debugRxHead = next;
        } else {
            debugRxDropped++;
        }
        debug_uart_receive_start(uart);
        return;
    }
    if (uart->Instance != USART3) return;
    centen_ring_push(&centenDtuRing, receiveByte);
    centenDtuLastRxTick = HAL_GetTick();
    /* Always re-arm, including the ring-full/discard path. */
    centen_dtu_receive_start(uart);
}

void HAL_UART_ErrorCallback(UART_HandleTypeDef *uart)
{
    if (uart->Instance == USART3) {
        centenDtuErrorEvents++;
        centenDtuRxRecover = 1;
    } else if (uart->Instance == USART1) {
        /* Re-arm after framing/overrun errors; otherwise RX stops forever. */
        debugRxDropped++;
        debug_uart_receive_start(uart);
    }
}

static void debug_dump_line(void)
{
    debugLine[debugLineLen] = '\0';
    printf("[DBG RX] %s\r\n", (char *)debugLine);
    debugLineLen = 0;
    debugLastCr = 0;
}

void service_debug_uart_input(void)
{
    uint8_t b;

    while (debugRxTail != debugRxHead) {
        b = debugRxRing[debugRxTail];
        debugRxTail = (uint16_t)((debugRxTail + 1u) % DEBUG_RX_RING_SIZE);

        /* Feed the command framer first; a complete JSON frame is dispatched
         * to the main-loop handler (never from the UART IRQ). */
        if (centen_frame_feed(&debugFrame, b) && debugCmdHandler)
            debugCmdHandler(debugFrame.data);

        /* Treat CRLF as one terminator. */
        if (debugLastCr && b == '\n') {
            debugLastCr = 0;
            continue;
        }
        debugLastCr = (b == '\r');

        if (b == '\r' || b == '\n') {
            debug_dump_line();
            continue;
        }

        if (debugLineLen >= DEBUG_RX_RING_SIZE)
            debug_dump_line();

        debugLine[debugLineLen++] = (char)b;
        debugFlushTick = HAL_GetTick() + 200u;
    }

    /* Flush a partial line after 200 ms idle so text without Enter is visible. */
    if (debugLineLen && (int32_t)(HAL_GetTick() - debugFlushTick) >= 0)
        debug_dump_line();
}
