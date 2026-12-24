#ifndef CENTEN_RELAY_H
#define CENTEN_RELAY_H

#include <stdint.h>

/* Main-loop only. Wire text excludes NUL and the two software CRC bytes. */
#define CENTEN_RELAY_FRAME_SIZE 33u

void centen_relay_cache(const char *text, uint32_t epoch, uint8_t timePending);
/* Set LoRa replay cache limit (10~100, default 100). */
void centen_relay_set_limit(uint16_t limit);
uint16_t centen_relay_count(void);
/* Convert cached records still holding boot-relative receive times to Unix. */
void centen_relay_time_sync(uint32_t epochNow, uint32_t localNowSec);
int centen_relay_control(const char *text, const char *name, uint32_t now);
int centen_relay_next(char *out, const char *name, uint32_t now);
int centen_relay_read_status(const char *name, uint32_t now);
int centen_relay_active(void);
void centen_relay_cancel(void);

#endif
