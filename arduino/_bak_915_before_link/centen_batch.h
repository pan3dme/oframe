#ifndef CENTEN_BATCH_H
#define CENTEN_BATCH_H

#include <stdint.h>
#include <string.h>
#include <stdio.h>

/* Both relays use 36 wire bytes including NUL and CRC16. Reserve room
 * for "9|" + five-byte locator ID + "|". Validate longer IDs at TX too. */
#define BATCH_TAIL_MAX 25u

typedef struct {
    uint32_t start, duration;
    uint16_t generation;
    char tail[BATCH_TAIL_MAX + 1u]; /* cmd|value (only the first comma changes) */
} CentenBatch;

/* No persistent writes. Invalid input must leave the current window intact.
 * Called from the main loop only, like the ordinary pending command queue. */
static int batch_set(CentenBatch *b, const char *spec, uint32_t minutes, uint32_t now)
{
    if (!strcmp(spec, "off") && minutes == 0u) {
        b->duration = 0u;
        b->tail[0] = 0;
        return 1;
    }
    if (minutes != 30u && minutes != 60u) return 0;
    const char *comma = strchr(spec, ',');
    if (!comma || comma == spec || !comma[1] || strlen(spec) > BATCH_TAIL_MAX)
        return 0;
    if (!strncmp(spec, "batch,", 6u)) return 0;
    for (const char *p = spec; *p; ++p) {
        unsigned char c = (unsigned char)*p;
        if (p < comma) {
            if (!(c >= 'a' && c <= 'z') && !(c >= 'A' && c <= 'Z') &&
                !(c >= '0' && c <= '9') && c != '_' && c != '-') return 0;
        } else if (c < 0x21u || c > 0x7eu || c == '|') return 0;
    }
    strcpy(b->tail, spec);
    b->tail[comma - spec] = '|';
    b->start = now;
    b->duration = minutes * 60000u;
    if (!++b->generation) ++b->generation; /* zero = no batch for this uplink */
    return 1;
}

static int batch_active(CentenBatch *b, uint32_t now)
{
    if (b->duration && (uint32_t)(now - b->start) >= b->duration)
        b->duration = 0u; /* also run on idle cleanup, never revive on tick wrap */
    return b->duration != 0u;
}

static uint16_t batch_for_uplink(CentenBatch *b, uint32_t now, const char *id, size_t wireMax)
{
    if (!batch_active(b, now) || strlen(id) + strlen(b->tail) + 6u > wireMax) return 0u;
    return b->generation;
}

/* A replaced or cancelled batch must not use an earlier uplink's RX window. */
static int batch_reply(CentenBatch *b, uint16_t generation, uint32_t now,
                       const char *id, size_t wireMax, char *out, size_t size)
{
    if (!generation || generation != batch_for_uplink(b, now, id, wireMax)) return 0;
    int n = snprintf(out, size, "9|%s|%s", id, b->tail);
    return n > 0 && (size_t)n < size && (size_t)n + 3u <= wireMax ? n : 0;
}

#endif
