#ifndef CENTEN_INFO_H
#define CENTEN_INFO_H
#include <stdint.h>
#include <stdio.h>
#include <string.h>
/* 1001 */

/* On-demand only. One small cursor instead of storing twelve JSON messages. */
enum { INFO_LAST = 13, INFO_GAP_MS = 2000, INFO_DEADLINE_MS = 120000 };
typedef struct {
    uint32_t start, last;
    uint8_t item, all, sent;
} RelayQuery;
typedef struct {
    uint32_t uplinks, txDone, rejected, timeouts, dropped, lastRx;
    int16_t rssi, snr;
    uint8_t csqKnown;
} RelayStats;

static int relay_query_start(RelayQuery *q, const char *value, uint32_t now)
{
    unsigned n = 0;
    if (value && *value) {
        if (value[0] == '0' && value[1]) return 0;
        for (; *value; ++value) {
            if (*value < '0' || *value > '9') return 0;
            n = n * 10u + (unsigned)(*value - '0');
            if (n > INFO_LAST) return 0;
        }
    }
    q->start = now;
    q->all = (n == 0u);
    q->sent = 0;
    q->item = (uint8_t)(n ? n : 1u);
    return 1;
}
static unsigned relay_query_next(RelayQuery *q, uint32_t now, int ready, uint32_t gap)
{
    if (!q->item) return 0;
    if (now - q->start >= INFO_DEADLINE_MS) { q->item = 0; return 0; }
    if (!ready || (q->sent && now - q->last < gap)) return 0;
    unsigned item = q->item;
    q->last = now;
    q->sent = 1;
    q->item = (q->all && item < INFO_LAST) ? (uint8_t)(item + 1u) : 0u;
    return item;
}

/* All time-dependent values describe the instant this item is produced.
 * Preserve INFO, ICCID and IMSI for older clients, including the 0T placeholder. */
typedef struct {
    const char *name, *version, *board, *iccid, *imsi, *cfg, *center, *batch, *filt;
    uint32_t freqHz, count, now, uptimeSec, remainingSec;
    unsigned power, rfOn, synced, queued, cached, limit, pending;
    int csq;
} RelayView;

static int relay_info_frame(char *out, size_t size, unsigned item,
                            const RelayView *v, const RelayStats *s)
{
    int n;
    const char *id = v->name;
    switch (item) {
    case 1:
        n = snprintf(out,size,"8|%s|INFO|0T|%luHZ|%udbm|%s|%lu|",id,
                     (unsigned long)(v->freqHz/1000000u),v->power,v->version,(unsigned long)v->count);
        break;
    case 2: n = snprintf(out,size,"8|%s|ICCID|%s|",id,v->iccid); break;
    case 3: n = snprintf(out,size,"8|%s|IMSI|%s|",id,v->imsi); break;
    case 4:
        n = snprintf(out,size,"8|%s|state|%s|%u|%u|%lu|",id,v->board,v->rfOn,v->synced,
                     (unsigned long)v->uptimeSec);
        break;
    case 5:
        if (!s->uplinks) n = snprintf(out,size,"8|%s|rssi|noRX|",id);
        else n = snprintf(out,size,"8|%s|rssi|%d,%d|%lu|",id,(int)s->rssi,(int)s->snr,
                          (unsigned long)((v->now-s->lastRx)/1000u));
        break;
    case 6: n = snprintf(out,size,"8|%s|cfg|%s|",id,v->cfg); break;
    case 7: n = snprintf(out,size,"8|%s|cent|%s|",id,*v->center ? v->center : "0,0"); break;
    case 8: n = snprintf(out,size,"8|%s|txrx|%lu,%lu|",id,
                         (unsigned long)s->uplinks,(unsigned long)s->txDone); break;
    case 9: n = snprintf(out,size,"8|%s|err|%lu,%lu|",id,
                         (unsigned long)s->rejected,(unsigned long)s->timeouts); break;
    case 10: n = snprintf(out,size,"8|%s|cache|%u,%u,%u|",id,v->cached,v->limit,v->pending); break;
    case 11: {
        char spec[26];
        if (!v->batch || !v->batch[0]) {
            n = snprintf(out,size,"8|%s|batch|off|0|",id);
        } else {
            if (strlen(v->batch) >= sizeof(spec)) return 0;
            strcpy(spec,v->batch);
            char *sep = strchr(spec,'|');
            if (sep) *sep = ',';
            n = snprintf(out,size,"8|%s|batch|%s|%lu|",id,spec,(unsigned long)v->remainingSec);
        }
        break;
    }
    case 12:
        n = snprintf(out,size,"8|%s|dtu|%d,%u,%lu|",id,
                     s->csqKnown ? v->csq : -1,v->queued,(unsigned long)s->dropped);
        break;
    case 13:
        n = snprintf(out,size,"8|%s|filt|%s|",id,v->filt ? v->filt : "");
        break;
    default: return 0;
    }
    return n > 0 && (size_t)n < size ? n : 0;
}
#endif
