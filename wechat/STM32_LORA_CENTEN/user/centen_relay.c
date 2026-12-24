#include "centen_relay.h"
#include "centen_support.h"
#include "stm32f1xx_hal.h"
#include <stdio.h>
#include <string.h>

/* STM32F103C8 has 20 KiB RAM. Pack variable-length records into a byte ring:
 * one length byte (bit 7 = timestamp still boot-relative), four epoch bytes,
 * then the same text as the DTU report. */
#define CACHE_BYTES 3200u
static uint16_t cacheLimit = 100u;
#define CHUNK 22u
#define GAP_MS 250u
#define RECORD_SIZE 120u  /* ESP32 RelayReasm.text, including its terminator */

static uint8_t cache[CACHE_BYTES];
static uint16_t head, used;
static uint8_t count;
uint16_t centen_relay_count(void) { return count; }
static uint32_t nameDue, nextTx;
static uint8_t namePending, remaining, importantOnly, sid, rec, offset, length;
static uint8_t statusPending;
static char record[RECORD_SIZE];
static const char codes[] = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

static void append(const void *data, unsigned n)
{
    const uint8_t *p = data;
    unsigned tail = (head + used) % CACHE_BYTES;
    unsigned first = CACHE_BYTES - tail;
    if (first > n) first = n;
    memcpy(cache + tail, p, first);
    memcpy(cache, p + first, n - first);
    used += n;
}

static void take(void *out, unsigned n)
{
    unsigned first = CACHE_BYTES - head;
    if (first > n) first = n;
    if (out) {
        memcpy(out, cache + head, first);
        memcpy((uint8_t *)out + first, cache, n - first);
    }
    head = (head + n) % CACHE_BYTES;
    used -= n;
}

static uint32_t cache_read_u32(unsigned pos)
{
    uint32_t value = 0;
    uint8_t *p = (uint8_t *)&value;
    unsigned i;
    for (i = 0; i < sizeof(value); ++i)
        p[i] = cache[(pos + i) % CACHE_BYTES];
    return value;
}

static void cache_write_u32(unsigned pos, uint32_t value)
{
    const uint8_t *p = (const uint8_t *)&value;
    unsigned i;
    for (i = 0; i < sizeof(value); ++i)
        cache[(pos + i) % CACHE_BYTES] = p[i];
}

void centen_relay_cache(const char *text, uint32_t epoch, uint8_t timePending)
{
    size_t n = strlen(text);
    uint8_t size;
    if (!n || n >= RECORD_SIZE) return;
    size = (uint8_t)(n | (timePending ? 0x80u : 0u));
    while (count >= cacheLimit || used + 1u + sizeof(epoch) + n > CACHE_BYTES) {
        take(NULL, 1u + sizeof(epoch) + (cache[head] & 0x7Fu));
        --count;
        if (remaining) --remaining;
    }
    append(&size, 1);
    append(&epoch, sizeof(epoch));
    append(text, n);
    ++count;
}

void centen_relay_set_limit(uint16_t limit)
{
    if (limit < 10u) limit = 10u;
    if (limit > 100u) limit = 100u;
    cacheLimit = limit;
    while (count > cacheLimit) {
        take(NULL, 1u + sizeof(uint32_t) + (cache[head] & 0x7Fu));
        --count;
        if (remaining) --remaining;
    }
}

/* Called when a valid wall clock arrives. Pending records keep their local
 * receive time in the epoch slot; shift each one back by the elapsed uptime. */
void centen_relay_time_sync(uint32_t epochNow, uint32_t localNowSec)
{
    unsigned pos = head;
    uint8_t i;
    for (i = 0; i < count; ++i) {
        uint8_t raw = cache[pos];
        uint8_t n = raw & 0x7Fu;
        unsigned epochPos = (pos + 1u) % CACHE_BYTES;
        if (raw & 0x80u) {
            uint32_t localRecv = cache_read_u32(epochPos);
            uint32_t elapsed = localNowSec - localRecv;
            uint32_t fixed = (elapsed > epochNow) ? 0u : (epochNow - elapsed);
            cache_write_u32(epochPos, fixed);
            cache[pos] = n;
        }
        pos = (pos + 1u + (unsigned)sizeof(uint32_t) + (unsigned)n) % CACHE_BYTES;
    }
}

int centen_relay_active(void)
{
    return remaining || offset || statusPending;
}

void centen_relay_cancel(void)
{
    /* Keep queued records across RF sleep/recovery, discard the in-flight one. */
    namePending = remaining = offset = statusPending = 0;
}

/* A read8 request peeks at the newest own type 8, without consuming the
 * snapshot or any locator data. Copy once, before starting the fragments. */
int centen_relay_read_status(const char *name, uint32_t now)
{
    unsigned pos = head, found = CACHE_BYTES, i, j;
    size_t len = strlen(name);
    if (centen_relay_active()) return 0;
    for (i = 0; i < count; ++i) {
        unsigned n = cache[pos] & 0x7Fu;
        if (n > len+3 && cache[(pos+5u)%CACHE_BYTES] == '8' &&
            cache[(pos+6u)%CACHE_BYTES] == '|' &&
            cache[(pos+7u+len)%CACHE_BYTES] == '|') {
            for (j = 0; j < len && cache[(pos+7u+j)%CACHE_BYTES] == name[j]; ++j) {}
            if (j == len) found = pos;
        }
        pos = (pos + 5u + n) % CACHE_BYTES;
    }
    if (found == CACHE_BYTES) return 0;
    unsigned n = cache[found] & 0x7Fu;
    for (i = 0; i < n; ++i) record[i] = cache[(found+5u+i)%CACHE_BYTES];
    int extra = snprintf(record+n,sizeof(record)-n," dev=%s t=%lu",name,
                         (unsigned long)cache_read_u32(found+1u));
    if (extra < 0 || (size_t)extra >= sizeof(record)-n) return 0;
    length = (uint8_t)(n+extra);
    namePending = rec = 0;
    sid = (sid+1u)%36u;
    statusPending = 1;
    nextTx = now;
    return 1;
}

int centen_relay_control(const char *text, const char *name, uint32_t now)
{
    size_t n = strlen(name);
    if (!strcmp(text, "find")) {
        /* Mix the chip ID and tick so simultaneous listeners spread replies. */
        uint32_t x = HAL_GetUIDw0() ^ HAL_GetUIDw1() ^ HAL_GetUIDw2() ^ now;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        nameDue = now + 2000u + x % 3001u;
        namePending = 1;
        printf("[CALL] reply in %lums\r\n", (unsigned long)(nameDue - now));
        return 1;
    }
    if (n && !strncmp(text, name, n) &&
        (!strcmp(text + n, "|pull") || !strcmp(text + n, "|pull|125"))) {
        if (!centen_relay_active()) {
            namePending = 0;
            sid = (sid + 1u) % 36u;
            rec = 0;
            importantOnly = !strcmp(text + n, "|pull|125");
            remaining = count;
            nextTx = now;
            printf("[ONE] sid=%c count=%u filter=%s\r\n", codes[sid], remaining, importantOnly ? "125" : "all");
        }
        return 1;
    }
    return 0;
}

/* Locate the last record belonging to this pull. At most 100 length bytes
 * are visited, so the ring needs no reverse index or extra per-record storage.
 * Usually RX is off during replay. Keep any later arrivals for the next pull. */
static unsigned pop_newest(uint32_t *epoch)
{
    unsigned i, start = 0, pos, n, span;
    for (i = 1; i < remaining; ++i)
        start += 5u + (cache[(head + start) % CACHE_BYTES] & 0x7Fu);
    pos = (head + start) % CACHE_BYTES;
    n = cache[pos] & 0x7Fu;
    span = 5u + n;
    *epoch = cache_read_u32(pos + 1u);
    for (i = 0; i < n; ++i)
        record[i] = cache[(pos + 5u + i) % CACHE_BYTES];
    for (i = start + span; i < used; ++i)
        cache[(head + i - span) % CACHE_BYTES] = cache[(head + i) % CACHE_BYTES];
    used -= span;
    --count;
    --remaining;
    return n;
}

/* Called only with the radio idle. Consume one attempt per fragment, including
 * timeouts. The radio owner serializes TX and restores RX after the last one. */
int centen_relay_next(char *out, const char *name, uint32_t now)
{
    unsigned part, parts, bytes;
    if (!centen_relay_active()) {
        if (!namePending || !centen_due(now, nameDue)) return 0;
        namePending = 0;
        return snprintf(out, CENTEN_RELAY_FRAME_SIZE, "name|%s", name);
    }
    if (!centen_due(now, nextTx)) return 0;
    while (!offset && !statusPending) {
        uint32_t epoch;
        unsigned n;
        int suffix;
        if (!remaining) return 0;
        n = pop_newest(&epoch);
        if (importantOnly && (n < 2 || record[1] != '|' ||
            (record[0] != '1' && record[0] != '2' && record[0] != '5'))) continue;
        suffix = snprintf(record + n, sizeof(record) - n, " dev=%s t=%lu",
                          name, (unsigned long)epoch);
        if (suffix < 0 || (size_t)suffix >= sizeof(record) - n) {
            printf("[ONE] skip oversized record\r\n");
            continue;
        }
        length = n + suffix;
        break;
    }
    statusPending = 0;
    part = offset / CHUNK + 1u;
    parts = (length + CHUNK - 1u) / CHUNK;
    bytes = length - offset;
    if (bytes > CHUNK) bytes = CHUNK;
    /* Fixed 10-byte header. Up to six parts, with decimal one-digit indices. */
    snprintf(out, CENTEN_RELAY_FRAME_SIZE, "3|%c|%c|%u/%u|", codes[sid], codes[rec], part, parts);
    memcpy(out + 10, record + offset, bytes);
    out[10 + bytes] = 0;
    offset += bytes;
    if (offset == length) {
        offset = 0;
        rec = (rec + 1u) % 36u;
    }
    nextTx = now + GAP_MS;
    return (int)(10u + bytes);
}
