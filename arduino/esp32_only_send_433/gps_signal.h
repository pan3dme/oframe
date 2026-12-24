#ifndef LOCATOR_GPS_SIGNAL_H
#define LOCATOR_GPS_SIGNAL_H
/* Identical C99 policy in both standalone locator projects. No heap or floating point. */
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define GSV_FRESH_MS 6000u
#define GPS_EMPTY_MS 120000u  /* minimum no-signal wait; actual = max(this, search/2) */
#define GPS_LOST_MS 30000u
#define GPS_STEP_MS 60000u
#define GPS_EXT_DEFAULT_MIN 4u
#define GPS_EXT_MAX_MIN 10u
#define GPS_SAMPLE_MS 10000u

typedef struct {
    uint8_t visible, tracked, strong, best;
} Sky;
typedef struct {
    Sky part, complete;
    uint32_t started, updated;
    uint8_t next, valid;
} GsvStream;
typedef struct {
    GsvStream stream[6]; /* GP, BD/GB, GL, GA, GQ, GN */
    uint32_t sampled, emptySince, strongSince, gsaTick;
    Sky history[6];
    uint8_t samples, empty, stable, gsaMode;
} GpsSignal;

static int gpsHex(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
    if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
    return -1;
}

static int gpsChecksum(const char *p) {
    uint8_t sum = 0;
    if (*p++ != '$') return 0;
    while (*p && *p != '*') sum ^= (uint8_t)*p++;
    return *p && p[1] && p[2] && !p[3] &&
           gpsHex(p[1]) == (sum >> 4) && gpsHex(p[2]) == (sum & 15);
}

/* Return -1 on invalid or absent fields. Empty C/N0 is a valid untracked SV. */
static int gpsNumber(const char **cursor, int emptyValue) {
    const char *p = *cursor, *start = p;
    int n = 0;
    if (*p != ',') return -1;
    ++p;
    while (*p >= '0' && *p <= '9') {
        if (p - start > 3) return -1;
        n = n * 10 + (*p++ - '0');
    }
    if (*p != ',' && *p != '*') return -1;
    *cursor = p;
    return p == start + 1 ? emptyValue : n;
}

static int gpsTalker(const char *p) {
    if (!strncmp(p, "GP", 2)) return 0;
    if (!strncmp(p, "BD", 2) || !strncmp(p, "GB", 2)) return 1;
    if (!strncmp(p, "GL", 2)) return 2;
    if (!strncmp(p, "GA", 2)) return 3;
    if (!strncmp(p, "GQ", 2)) return 4;
    if (!strncmp(p, "GN", 2)) return 5;
    return -1;
}

/* Caller has checked the sentence checksum. Publish only complete, ordered groups. */
static void gpsObserve(GpsSignal *g, const char *line, uint32_t now) {
    const char *p = line + 6;
    int id = gpsTalker(line + 1);
    if (id < 0) return;
    if (!strncmp(line + 3, "GSA,", 4)) {
        if (p[1] && p[2] == ',' && (p[3] == '2' || p[3] == '3') && p[4] == ',') {
            g->gsaMode = (uint8_t)(p[3] - '0');
            g->gsaTick = now;
            g->empty = 0;
        }
        return;
    }
    if (strncmp(line + 3, "GSV,", 4)) return;
    GsvStream *s = &g->stream[id];
    int pages = gpsNumber(&p, -1), page = gpsNumber(&p, -1), total = gpsNumber(&p, -1);
    if (pages < 1 || pages > 9 || page < 1 || page > pages || total < 0 ||
        pages != (total ? (total + 3) / 4 : 1)) {
        s->next = 0;
        return;
    }
    if (page == 1) {
        memset(&s->part, 0, sizeof(s->part));
        s->started = now;
        s->part.visible = (uint8_t)total;
    } else if (page != s->next || s->part.visible != total || now - s->started > 3000u) {
        s->next = 0;
        return;
    }
    s->next = 0;
    int entries = total - (page - 1) * 4;
    if (entries > 4) entries = 4;
    for (int i = 0; i < entries; ++i) {
        int sv = gpsNumber(&p, -1), elevation = gpsNumber(&p, 0);
        int azimuth = gpsNumber(&p, 0), cn = gpsNumber(&p, 0);
        if (sv <= 0 || elevation < 0 || elevation > 90 || azimuth < 0 ||
            azimuth > 359 || cn < 0 || cn > 99) return;
        if (cn > 0) {
            ++s->part.tracked;
            g->empty = 0; /* even one tracked SV contradicts the no-signal timer */
        }
        if (cn >= 25) ++s->part.strong;
        if (cn > s->part.best) s->part.best = (uint8_t)cn;
    }
    if (*p == ',' && gpsNumber(&p, 0) < 0) return; /* optional signal ID */
    if (*p != '*') return;
    if (page != pages) {
        s->next = (uint8_t)(page + 1);
        return;
    }
    s->complete = s->part;
    s->updated = now;
    s->valid = 1;
}

static int gpsSky(const GpsSignal *g, uint32_t now, Sky *out) {
    int valid = 0;
    memset(out, 0, sizeof(*out));
    for (unsigned i = 0; i < 6; ++i) {
        const GsvStream *s = &g->stream[i];
        if (!s->valid) continue;
        if (now - s->updated > GSV_FRESH_MS) return 0; /* lost part of the sky */
        if (i == 5 && valid) break; /* combined GN and per-system output overlap */
        valid = 1;
        out->visible += s->complete.visible;
        out->tracked += s->complete.tracked;
        out->strong += s->complete.strong;
        if (s->complete.best > out->best) out->best = s->complete.best;
    }
    return valid;
}

static void gpsSample(GpsSignal *g, uint32_t now) {
    Sky sky;
    if (!gpsSky(g, now, &sky)) {
        g->stable = g->empty = g->samples = 0;
        return;
    }
    if (g->gsaMode && now - g->gsaTick > GSV_FRESH_MS) g->gsaMode = 0;
    if (!sky.tracked && !g->gsaMode) {
        if (!g->empty) g->emptySince = now;
        g->empty = 1;
    } else g->empty = 0;
    if (sky.strong >= 4) {
        if (!g->stable) g->strongSince = now;
        g->stable = 1;
    } else g->stable = 0;
    if (!g->samples || now - g->sampled >= GPS_SAMPLE_MS) {
        if (g->samples == 6) {
            memmove(g->history, g->history + 1, 5 * sizeof(Sky));
            --g->samples;
        }
        g->history[g->samples++] = sky;
        g->sampled = now;
    }
}

static int gpsPromising(const GpsSignal *g, uint32_t now) {
    Sky sky;
    if (!gpsSky(g, now, &sky)) return 0;
    if (g->stable && sky.strong >= 4 && now - g->strongSince >= 15000u) return 1;
    if (g->samples < 4 || sky.tracked < 3 || sky.best < 25) return 0;
    const Sky *old = &g->history[0];
    const Sky *recent = &g->history[g->samples - 1];
    if (recent->tracked < 3 || recent->best < 25) return 0;
    return (sky.tracked >= old->tracked + 2 && recent->tracked >= old->tracked + 2) ||
           (sky.tracked >= old->tracked && sky.best >= old->best + 5 &&
            recent->best >= old->best + 5);
}

/* Both receivers use whole MHz. Reject empty, signed and partial values. */
static uint32_t gpsParseMHz(const char *s) {
    if (strlen(s) != 3u) return 0;
    uint32_t mhz = 0;
    for (unsigned i = 0; i < 3; ++i) {
        if (s[i] < '0' || s[i] > '9') return 0;
        mhz = mhz * 10u + (unsigned)(s[i] - '0');
    }
    return mhz;
}

/* Zero explicitly disables extension. Never interpret an empty/bad field as zero. */
static int gpsParseExtension(const char *text, uint32_t *minutes) {
    uint32_t n = 0;
    if (!*text) return 0;
    while (*text) {
        if (*text < '0' || *text > '9') return 0;
        n = n * 10u + (uint32_t)(*text++ - '0');
        if (n > GPS_EXT_MAX_MIN) return 0;
    }
    *minutes = n;
    return 1;
}

static uint32_t gpsBudget(unsigned battery, uint32_t minutes) {
    if (battery < 40 || !minutes) return 0;
    return battery < 60 ? GPS_STEP_MS : minutes * GPS_STEP_MS;
}

/* Transmission policy is separate from the wire type. Both auxiliary
 * and early GPS fixes use type 5. Only a periodic report opens RX. */
enum { TX_AUXILIARY = 0, TX_PERIODIC = 1, TX_PRE_FIX = 2 };
#define GPS_EARLY_MIN_GAP_SEC 60u

static int gpsEarlyAllowed(uint32_t slot, uint32_t now) {
    return slot > now && slot - now > GPS_EARLY_MIN_GAP_SEC;
}

/* V2.21 on-air status. Snapshot at decision time, before sleep expires GSV.
 * Failure status is a single reason letter; success keeps letter+2-digit sats. */
#define GPS_STATUS_SIZE 8u
#define GPS_VER_TAG     "V2.30"    /* five-byte tag shared by both locators */

static unsigned gpsTwoDigits(unsigned n) {
    return n > 99u ? 99u : n;
}

static void gpsSuccessStatus(char *out, char source, unsigned sats) {
    snprintf(out, GPS_STATUS_SIZE, "%c%02u", source, gpsTwoDigits(sats));
}

static void gpsFailureStatus(char *out, const GpsSignal *g, uint32_t now,
                             uint32_t bytes, char reason) {
    Sky sky = {0, 0, 0, 0};
    int valid = g && gpsSky(g, now, &sky);
    if (!valid) memset(&sky, 0, sizeof(sky)); /* never report a partial constellation */
    if (!reason) reason = !bytes ? 'X' : !valid ? 'D' : 'W';
    /* V2.23: 失败帧只发原因字母，信号快照不再上屏，长度固定 */
    (void)sky;
    snprintf(out, GPS_STATUS_SIZE, "%c", reason);
}

/* Check the degrees/minutes format before the existing fixed-point conversion. */
static int gpsCoordinate(const char *v, const char *dir, int longitude) {
    unsigned n = longitude ? 3u : 2u, degrees = 0;
    if (!dir[0] || dir[1] || !strchr(longitude ? "EW" : "NS", dir[0])) return 0;
    for (unsigned i = 0; i < n; ++i) {
        if (v[i] < '0' || v[i] > '9') return 0;
        degrees = degrees * 10u + (unsigned)(v[i] - '0');
    }
    v += n;
    if (v[0] < '0' || v[0] > '5' || v[1] < '0' || v[1] > '9' ||
        v[2] != '.' || !v[3]) return 0;
    unsigned limit = longitude ? 180u : 90u;
    if (degrees > limit) return 0;
    const char *dot = v + 2;
    for (; *v; ++v) {
        if (v == dot) continue;
        if (*v < '0' || *v > '9' || (degrees == limit && *v != '0')) return 0;
    }
    return 1;
}
#endif
