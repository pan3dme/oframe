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
#define CHUNK 28u
#define GAP_MS 250u
#define RECORD_SIZE 120u  /* ESP32 RelayReasm.text, including its terminator */

static uint8_t cache[CACHE_BYTES];
static uint16_t head, used;
static uint8_t count;
uint16_t centen_relay_count(void) { return count; }
static uint32_t nameDue, nextTx;
static uint32_t nameRng;
static uint8_t namePending, nameLeft, remaining, importantOnly, sid, rec, offset, length;
static uint8_t statusPending, sentBytes, nameInFlight, sidSeeded;
static void next_sid(uint32_t now) {
    if (!sidSeeded) {
        sid = (uint8_t)((HAL_GetUIDw0() ^ HAL_GetUIDw1() ^ HAL_GetUIDw2() ^ now) % 36u);
        sidSeeded = 1;
    }
    sid = (uint8_t)((sid + 1u) % 36u);
}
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

void centen_relay_cache(const char *text, uint32_t epoch, uint8_t timePending,
                        int16_t rssi, int16_t snr)
{
    size_t n = strlen(text), tlen = 0;
    char tail[32];
    uint8_t size;
    if (!n || n >= RECORD_SIZE) return;
    if (rssi != CENTEN_RELAY_NO_SIGNAL) {
        int w = snprintf(tail, sizeof(tail), " rrssi=%d rsnr=%d",
                         (int)rssi, (int)snr);
        if (w > 0 && (size_t)w < sizeof(tail) && n + (size_t)w < RECORD_SIZE)
            tlen = (size_t)w;
    }
    size = (uint8_t)((n + tlen) | (timePending ? 0x80u : 0u));
    while (count >= cacheLimit || used + 1u + sizeof(epoch) + n + tlen > CACHE_BYTES) {
        take(NULL, 1u + sizeof(epoch) + (cache[head] & 0x7Fu));
        --count;
        if (remaining) --remaining;
    }
    append(&size, 1);
    append(&epoch, sizeof(epoch));
    append(text, n);
    if (tlen) append(tail, tlen);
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
    return remaining || offset || statusPending || sentBytes;
}

static uint32_t next_rand(void)
{
    uint32_t x = nameRng ? nameRng : 0x9E3779B9u;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    nameRng = x;
    return x;
}

void centen_relay_cancel(void)
{
    /* Unconfirmed records remain in the ring across radio sleep and recovery. */
    nameInFlight = sentBytes = 0;
    namePending = nameLeft = remaining = offset = statusPending = 0;
}

/* dev/t are mandatory; retain first-hop signal only if the entire suffix fits. */
static uint8_t format_record(unsigned n, const char *name, uint32_t epoch) {
    char mandatory[32];
    int len = snprintf(mandatory,sizeof(mandatory)," dev=%s t=%lu",name,(unsigned long)epoch);
    if (len < 0 || len >= (int)sizeof(mandatory)) return 0;
    record[n] = 0;
    if (n + (unsigned)len >= sizeof(record)) {
        char *sig = strstr(record," rrssi=");
        if (!sig) return 0;
        n = (unsigned)(sig-record);
        if (n + (unsigned)len >= sizeof(record)) return 0;
    }
    memcpy(record+n,mandatory,(unsigned)len+1u);
    return (uint8_t)(n+(unsigned)len);
}

/* A read8 request peeks at the newest own type 8, without consuming the
 * snapshot or any locator data. Copy once, before starting the fragments. */
int centen_relay_read_status(const char *name, uint32_t now)
{
    unsigned pos = head, found = CACHE_BYTES, i, j;
    size_t len = strlen(name);
    if (centen_relay_active() || nameInFlight) return 0;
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
    length = format_record(n,name,cache_read_u32(found+1u));
    if (!length) return 0;
    namePending = nameLeft = rec = 0;
    next_sid(now);
    statusPending = 1;
    nextTx = now;
    return 1;
}

/* Index only, never copy the 3200-byte cache. Filled once at point of call. */
static uint16_t pairPos[100];
static uint8_t pairKeep[100], pairIndex, pairMode;
static const char *pair_read(unsigned i) {
    unsigned pos = pairPos[i], n = cache[pos] & 0x7Fu, k;
    for (k=0; k<n; ++k) record[k] = (char)cache[(pos+5u+k)%CACHE_BYTES];
    record[n] = 0;
    return record;
}

/* pull|2: indexes are newest first. No float parser or per-device table.
 * A failed 1/5 may be the latest report, but never counts as a GPS fix. */
static int pair_coord(const char **src, unsigned limit, int *nonzero) {
    const char *p = *src;
    unsigned v = 0;
    int frac = 0;
    if (*p == '-' || *p == '+') ++p;
    if (*p < '0' || *p > '9') return 0;
    while (*p >= '0' && *p <= '9') {
        v = v * 10u + (unsigned)(*p++ - '0');
        if (v > limit) return 0;
    }
    /* Bare integers can be offsets that the relay could not restore. */
    if (*p++ != '.' || *p < '0' || *p > '9') return 0;
    while (*p >= '0' && *p <= '9') if (*p++ != '0') frac = 1;
    if (v == limit && frac) return 0;
    if (v || frac) *nonzero = 1;
    *src = p;
    return 1;
}

static int pair_fix(const char *p) {
    int nonzero = 0;
    return pair_coord(&p,90,&nonzero) && *p++ == ',' &&
           pair_coord(&p,180,&nonzero) && (*p == '|' || !*p) && nonzero;
}

/* pair_read(i) returns scratch text valid until the next read. */
static void pair_select(unsigned total, uint8_t *keep) {
    uint8_t seen[100] = {0};
    char id[32];
    unsigned i, j;
    memset(keep, 0, 100);
    for (i = 0; i < total; ++i) {
        const char *row, *bar;
        unsigned len, gps = total, sync1 = total, sync2 = total;
        int newestFix;
        if (seen[i]) continue;
        row = pair_read(i);
        if (!row || (row[0]!='1' && row[0]!='2' && row[0]!='5') || row[1]!='|') continue;
        bar = strchr(row+2, '|');
        if (!bar || bar == row+2 || !bar[1]) continue;
        len = (unsigned)(bar-row-2);
        if (len >= sizeof(id)) continue;
        memcpy(id, row+2, len);
        id[len] = 0;
        newestFix = row[0]!='2' && pair_fix(bar+1);
        if (row[0]=='2') sync1 = i;
        for (j = i+1; j < total; ++j) {
            if (seen[j]) continue;
            row = pair_read(j);
            if (!row || (row[0]!='1' && row[0]!='2' && row[0]!='5') || row[1]!='|' ||
                strncmp(row+2,id,len) || row[2+len]!='|' || !row[3+len]) continue;
            seen[j] = 1;
            if (row[0]=='2') {
                if (sync1==total) sync1=j;
                else if (sync2==total) sync2=j;
            } else if (gps==total && pair_fix(row+3+len)) gps=j;
        }
        if (newestFix || gps < total) {
            keep[i] = 1;
            if (gps < total) keep[gps] = 1;
            else if (sync1 < total) keep[sync1] = 1;
        } else {
            if (sync1 < total) keep[sync1] = 1;
            if (sync2 < total) keep[sync2] = 1;
        }
    }
}

static void pair_prepare(void) {
    unsigned pos = head, i = count;
    while (i) {
        pairPos[--i] = (uint16_t)pos;
        pos = (pos + 5u + (cache[pos] & 0x7Fu)) % CACHE_BYTES;
    }
    pairIndex = 0;
    pair_select(count, pairKeep);
}

int centen_relay_control(const char *text, const char *name, uint32_t now)
{
    size_t n = strlen(name);
    if (!strcmp(text, "find")) {
        if (namePending || nameInFlight || centen_relay_active()) return 1;
        /* Mix the chip ID and tick so simultaneous listeners spread replies.
         * Reply twice: first at 3~6s, second 1~3s after the first. */
        nameRng = HAL_GetUIDw0() ^ HAL_GetUIDw1() ^ HAL_GetUIDw2() ^ now;
        if (!nameRng) nameRng = 0x6D2B79F5u;
        nameDue = now + 3000u + next_rand() % 3001u;
        nameLeft = 2u;
        namePending = 1;
        printf("[CALL] reply x2 in %lums\r\n", (unsigned long)(nameDue - now));
        return 1;
    }
    if (n && !strncmp(text, name, n) &&
        (!strcmp(text + n, "|pull") || !strcmp(text + n, "|pull|125") || !strcmp(text + n, "|pull|2"))) {
        if (!centen_relay_active() && !nameInFlight) {
            namePending = nameLeft = 0;
            next_sid(now);
            rec = 0;
            importantOnly = !strcmp(text + n, "|pull|125");
            pairMode = !strcmp(text + n, "|pull|2");
            if (pairMode) pair_prepare();
            remaining = count;
            nextTx = now;
            printf("[ONE] sid=%c count=%u filter=%s\r\n", codes[sid], remaining, pairMode ? "2" : importantOnly ? "125" : "all");
        }
        return 1;
    }
    return 0;
}

/* Locate the last record belonging to this pull. At most 100 length bytes
 * are visited, so the ring needs no reverse index or extra per-record storage.
 * Usually RX is off during replay. Keep any later arrivals for the next pull. */
static unsigned newest(uint32_t *epoch, int consume)
{
    unsigned i, start = 0, pos, n, span;
    for (i = 1; i < remaining; ++i)
        start += 5u + (cache[(head + start) % CACHE_BYTES] & 0x7Fu);
    pos = (head + start) % CACHE_BYTES;
    n = cache[pos] & 0x7Fu;
    span = 5u + n;
    if (!consume) {
        *epoch = cache_read_u32(pos + 1u);
        for (i = 0; i < n; ++i)
            record[i] = cache[(pos + 5u + i) % CACHE_BYTES];
        return n;
    }
    for (i = start + span; i < used; ++i)
        cache[(head + i - span) % CACHE_BYTES] = cache[(head + i) % CACHE_BYTES];
    used -= span;
    --count;
    --remaining;
    return n;
}

/* Only TXDONE advances the cursor. A failed transaction is retried by the next pull. */
void centen_relay_tx_done(uint32_t now) {
    if (nameInFlight) {
        nameInFlight = 0;
        if (nameLeft && --nameLeft) {
            nameDue = now + 1000u + next_rand() % 2001u;
            namePending = 1;
        }
    }
    if (!sentBytes) return;
    offset += sentBytes;
    sentBytes = 0;
    if (offset == length) {
        if (!statusPending && remaining) newest(NULL,1);
        statusPending = offset = 0;
        rec = (uint8_t)((rec+1u)%36u);
    }
}

int centen_relay_next(char *out, const char *name, uint32_t now)
{
    unsigned part, parts, bytes;
    int header;
    if (sentBytes || nameInFlight) return 0;
    if (!centen_relay_active()) {
        if (!namePending || !centen_due(now,nameDue)) return 0;
        namePending = 0;
        nameInFlight = 1;
        return snprintf(out,CENTEN_RELAY_FRAME_SIZE,"name|%s",name);
    }
    if (!centen_due(now,nextTx)) return 0;
    while (!offset && !statusPending) {
        uint32_t epoch;
        unsigned n;
        if (!remaining) return 0;
        n = newest(&epoch,0);
        if ((pairMode && !pairKeep[pairIndex++]) ||
            (importantOnly && (n < 2 || record[1] != '|' ||
             (record[0]!='1' && record[0]!='2' && record[0]!='5')))) {
            newest(NULL,1);
            continue;
        }
        length = format_record(n,name,epoch);
        if (length) break;
        /* Exclude just this row from this pass; keep it for a later pull. */
        --remaining;
        printf("[ONE] oversized record retained\r\n");
    }
    part = offset / CHUNK + 1u;
    parts = (length + CHUNK - 1u) / CHUNK;
    bytes = length - offset;
    if (bytes > CHUNK) bytes = CHUNK;
    header = snprintf(out,CENTEN_RELAY_FRAME_SIZE,"3|%c|%c|%u/%u|",
                      codes[sid],codes[rec],part,parts);
    if (header != 10 || (unsigned)header + bytes >= CENTEN_RELAY_FRAME_SIZE) {
        centen_relay_cancel();
        return 0;
    }
    memcpy(out+header,record+offset,bytes);
    out[header+bytes] = 0;
    sentBytes = (uint8_t)bytes;
    nextTx = now + GAP_MS;
    return header + (int)bytes;
}
