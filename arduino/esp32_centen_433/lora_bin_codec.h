#ifndef LORA_BIN_CODEC_H
#define LORA_BIN_CODEC_H

/* =========================================================================
 * LoRa binary wire codec v1 (shared by STM32/ESP32 locators and relays)
 *
 * Wire frame (all frames on air start with 0xA0..0xAF; plain text is ASCII):
 *   [0] 0xA0 | TYPE      high nibble 0xA = protocol v1, low nibble = type
 *   [1] SEQ(low 3 bits) | FLAGS(high 5 bits)
 *   [2..] type-specific payload (device id = 3 bytes)
 *   [n-2..n-1] CRC16-CCITT (init 0xFFFF, poly 0x1021, little endian)
 *               CRC covers [0 .. n-3]
 *
 * FLAGS bits 3..7 of byte[1] (bits 0..2 = seq, reserved):
 *   0x08 STA_OK     GPS status is packed [src:3][sats:5] else single reason letter
 *   0x10 ID_ASCII   device id is [len][ASCII] instead of 3-byte packed number
 *   0x20 HAS_COUNT  trailing tx_count (uint16) present
 *   0x40 NO_FIX     GPS report without fix (carries rxBytes ASCII)
 *   0x80 REL_COORD  GPS coords are int32 1e-5 offsets, not absolute degrees
 *
 * Device name = "<f0><f1>-<num>": f0,f1 are base62 (0-9 A-Z a-z), num 0..999.
 * Packed as (farmIndex * 1000 + num) in 3 bytes LE where
 * farmIndex = idx(f0)*62 + idx(f1) (0..3843), total 22 bits.
 * Case of both farm chars is preserved exactly. Non-matching names use the
 * ID_ASCII escape so no device name can ever be lost.
 *
 * The codec converts between the legacy internal text frames and binary wire
 * frames, so relay cache / batch / ONEBYONE / DTU upload logic stays intact.
 * RX is dual-stack: legacy "<text><NUL><crc2>" frames are still accepted for
 * mixed-firmware grayscale; TYPE 0x0F is the binary escape for any text frame
 * without a semantic binary layout.
 * ========================================================================= */

#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <stdio.h>

#define LORA_BIN_MAGIC      0xA0u  /* high nibble: 0xA = v1, low nibble = TYPE */
#define LORA_BIN_HDR        2u
#define LORA_BIN_DEV_BYTES  3u
#define LORA_BIN_CRC        2u
#define LORA_BIN_TEXT_MAX   120u
#define LORA_BIN_GPS_VERTAG "V2.30"

#define LORA_BIN_F_STA_OK    0x08u
#define LORA_BIN_F_ID_ASCII  0x10u
#define LORA_BIN_F_HAS_CNT   0x20u
#define LORA_BIN_F_NO_FIX    0x40u
#define LORA_BIN_F_REL       0x80u

typedef enum {
    LORA_BIN_T_GPS       = 0x01u,
    LORA_BIN_T_TIME      = 0x02u,
    LORA_BIN_T_FRAG      = 0x03u,
    LORA_BIN_T_SYNC_TIME = 0x04u,
    LORA_BIN_T_UP_GPS    = 0x05u,
    LORA_BIN_T_CONFIG    = 0x06u,
    LORA_BIN_T_RELAY_CMD = 0x07u,
    LORA_BIN_T_INFO      = 0x08u,
    LORA_BIN_T_CMD       = 0x09u,
    LORA_BIN_T_ASCII_RAW = 0x0Fu
} lora_bin_type_t;

typedef enum {
    LORA_BIN_CMD_ASCII = 0x00u,
    LORA_BIN_CMD_REN   = 0x01u,
    LORA_BIN_CMD_GPS   = 0x02u,
    LORA_BIN_CMD_MODE  = 0x03u,
    LORA_BIN_CMD_DBG   = 0x04u,
    LORA_BIN_CMD_DCNT  = 0x05u,
    LORA_BIN_CMD_INFO  = 0x06u,
    LORA_BIN_CMD_STAT  = 0x07u,
    LORA_BIN_CMD_PWR   = 0x08u,
    LORA_BIN_CMD_CENT  = 0x09u,
    LORA_BIN_CMD_CFG   = 0x0Au,
    LORA_BIN_CMD_FREQ  = 0x0Bu,
    LORA_BIN_CMD_RESET = 0x0Cu,
    LORA_BIN_CMD_PRE5  = 0x0Du,
    LORA_BIN_CMD_BRIEF = 0x0Eu,
    LORA_BIN_CMD_EXTM  = 0x0Fu,
    LORA_BIN_CMD_SRCH  = 0x10u,
    LORA_BIN_CMD_TXLEN = 0x11u
} lora_bin_cmd_t;

static uint16_t lora_bin_crc16(const uint8_t *data, uint16_t len) {
    uint16_t crc = 0xFFFFu;
    for (uint16_t i = 0u; i < len; ++i) {
        crc ^= (uint16_t)data[i] << 8;
        for (uint8_t b = 0u; b < 8u; ++b)
            crc = (crc & 0x8000u) ? (uint16_t)((crc << 1) ^ 0x1021u)
                                  : (uint16_t)(crc << 1);
    }
    return crc;
}

static void lb_put16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)(v >> 8);
}
static void lb_put32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}
static uint16_t lb_get16(const uint8_t *p) {
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}
static uint32_t lb_get32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int lb_u32(const char *s, uint32_t *out) {
    uint32_t v = 0u;
    if (!s || !*s) return 0;
    for (; *s; ++s) {
        if (*s < '0' || *s > '9') return 0;
        v = v * 10u + (uint32_t)(*s - '0');
        if (v > 0x7FFFFFFFu) return 0;
    }
    *out = v;
    return 1;
}

static int lb_i32(const char *s, int32_t *out) {
    int neg = 0;
    uint32_t v;
    if (!s || !*s) return 0;
    if (*s == '-') { neg = 1; ++s; }
    else if (*s == '+') ++s;
    if (!*s || !lb_u32(s, &v) || v > 2147483647u) return 0;
    *out = neg ? -(int32_t)v : (int32_t)v;
    return 1;
}

/* Parse "26.52958" -> 2652958, or "1234" (relative 1e-5) -> 1234 */
static int lb_deg1e5(const char *s, int32_t *out) {
    int neg = 0;
    uint32_t whole = 0u, frac = 0u;
    unsigned fd = 0u;
    const char *p = s;
    if (!p || !*p) return 0;
    if (*p == '-') { neg = 1; ++p; }
    else if (*p == '+') ++p;
    if (*p < '0' || *p > '9') return 0;
    while (*p >= '0' && *p <= '9') {
        whole = whole * 10u + (uint32_t)(*p - '0');
        if (whole > 1000u) return 0;
        ++p;
    }
    if (*p == '.') {
        ++p;
        while (*p >= '0' && *p <= '9') {
            if (fd < 5u) {
                frac = frac * 10u + (uint32_t)(*p - '0');
                ++fd;
            }
            ++p;
        }
    }
    if (*p) return 0;
    while (fd < 5u) { frac *= 10u; ++fd; }
    uint32_t v = whole * 100000u + frac;
    if (v > 2147483647u) return 0;
    *out = neg ? -(int32_t)v : (int32_t)v;
    return 1;
}

static void lb_fmt_deg1e5(int32_t v, char *out) {
    uint32_t a;
    const char *sign = "";
    if (v < 0) {
        sign = "-";
        a = (uint32_t)(-(v + 1)) + 1u;
    } else a = (uint32_t)v;
    snprintf(out, 16, "%s%lu.%05lu", sign,
             (unsigned long)(a / 100000u), (unsigned long)(a % 100000u));
}

static const char lb_b62[] = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

static int lb_b62_idx(char c) {
    const char *p;
    if (!c) return -1;
    p = strchr(lb_b62, c);
    return p ? (int)(p - lb_b62) : -1;
}

/* "<f0><f1>-<num>" -> (farmIndex * 1000 + num), 22 bits max. */
static int lb_dev_id(const char *s, uint32_t *id) {
    int a, b;
    uint32_t num = 0u;
    const char *p;
    if (!s) return 0;
    a = lb_b62_idx(s[0]);
    b = lb_b62_idx(s[1]);
    if (a < 0 || b < 0 || s[2] != '-' || !s[3]) return 0;
    p = s + 3;
    while (*p >= '0' && *p <= '9') {
        num = num * 10u + (uint32_t)(*p - '0');
        if (num > 999u) return 0;
        ++p;
    }
    if (*p) return 0;
    *id = (uint32_t)((a * 62 + b) * 1000 + (int)num);
    return 1;
}

static void lb_dev_name(uint32_t id, char *out) {
    uint32_t farm = id / 1000u, num = id % 1000u;
    out[0] = lb_b62[farm / 62u];
    out[1] = lb_b62[farm % 62u];
    snprintf(out + 2, 12, "-%lu", (unsigned long)num);
}

/* Write device id; returns byte count, or -1 on overflow. */
static int lb_put_dev(uint8_t *p, const char *s, uint8_t *flags) {
    uint32_t id;
    if (lb_dev_id(s, &id)) {
        p[0] = (uint8_t)(id & 0xFFu);
        p[1] = (uint8_t)((id >> 8) & 0xFFu);
        p[2] = (uint8_t)((id >> 16) & 0x3Fu);
        return LORA_BIN_DEV_BYTES;
    }
    size_t n = strlen(s);
    if (n > 30u || n > 255u) return -1;
    *flags |= LORA_BIN_F_ID_ASCII;
    p[0] = (uint8_t)n;
    memcpy(p + 1, s, n);
    return (int)(1u + n);
}

/* Read device id; returns byte count, or -1 on malformed input. */
static int lb_get_dev(const uint8_t *p, size_t len, uint8_t flags, char *out, size_t cap) {
    uint32_t id;
    if (flags & LORA_BIN_F_ID_ASCII) {
        if (len < 1u || p[0] == 0u || (size_t)(1u + p[0]) > len || (size_t)p[0] >= cap) return -1;
        memcpy(out, p + 1, p[0]);
        out[p[0]] = 0;
        return (int)(1u + p[0]);
    }
    if (len < LORA_BIN_DEV_BYTES || cap < 8u) return -1;
    id = (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)(p[2] & 0x3Fu) << 16);
    lb_dev_name(id, out);
    return LORA_BIN_DEV_BYTES;
}

/* Status is either one reason letter ("X") or "%c%02u" ("A12").
 * Success source letters from gpsSuccessStatus(): A / P / T / U / R. */
static const char lb_src_letters[] = "APTRU";

static int lb_status_pack(const char *s, uint8_t *out, uint8_t *flags) {
    size_t n = strlen(s);
    if (n == 1u && s[0] >= 'A' && s[0] <= 'Z') {
        *out = (uint8_t)s[0];
        return 1;
    }
    if (n == 3u && s[1] >= '0' && s[1] <= '9' && s[2] >= '0' && s[2] <= '9') {
        const char *src = strchr(lb_src_letters, s[0]);
        unsigned sats = (unsigned)(s[1] - '0') * 10u + (unsigned)(s[2] - '0');
        if (src && s[0] && sats <= 31u) {
            *out = (uint8_t)(((unsigned)(src - lb_src_letters) << 5) | sats);
            *flags |= LORA_BIN_F_STA_OK;
            return 1;
        }
    }
    return 0;
}

static void lb_status_unpack(uint8_t b, uint8_t flags, char *out) {
    if (flags & LORA_BIN_F_STA_OK) {
        snprintf(out, 8, "%c%02u", lb_src_letters[(b >> 5) & 0x07u], (unsigned)(b & 0x1Fu));
    } else {
        out[0] = (char)b;
        out[1] = 0;
    }
}

static const char *const lb_cmd_names[] = {
    "ASCII", "ren", "gps", "mode", "dbg", "dcnt", "info", "stat", "pwr",
    "cent", "cfg", "freq", "reset", "pre5", "brief", "extm", "srch", "txlen"
};

static uint8_t lb_cmd_id(const char *s) {
    for (uint8_t i = 1u; i < (uint8_t)(sizeof(lb_cmd_names) / sizeof(lb_cmd_names[0])); ++i)
        if (!strcmp(s, lb_cmd_names[i])) return i;
    return 0u;
}

static const char *lb_cmd_name(uint8_t id) {
    if (id >= (uint8_t)(sizeof(lb_cmd_names) / sizeof(lb_cmd_names[0]))) return NULL;
    return lb_cmd_names[id];
}

static int lb_split(char *s, char *f[], int maxf) {
    int n = 0;
    char *p = s;
    f[n++] = p;
    while (*p && n < maxf) {
        if (*p == '|') {
            *p = 0;
            f[n++] = p + 1;
        }
        ++p;
    }
    return n;
}

static void lb_hdr(uint8_t *out, uint8_t type, uint8_t flags) {
    out[0] = (uint8_t)(LORA_BIN_MAGIC | (type & 0x0Fu));
    out[1] = (uint8_t)(flags & 0xF8u);
}

static int lb_encode_raw(const char *text, uint8_t *out, size_t cap) {
    size_t n = strlen(text);
    uint16_t crc;
    if (n > LORA_BIN_TEXT_MAX || cap < LORA_BIN_HDR + n + LORA_BIN_CRC) return -1;
    lb_hdr(out, LORA_BIN_T_ASCII_RAW, 0u);
    memcpy(out + LORA_BIN_HDR, text, n);
    crc = lora_bin_crc16(out, (uint16_t)(LORA_BIN_HDR + n));
    lb_put16(out + LORA_BIN_HDR + n, crc);
    return (int)(LORA_BIN_HDR + n + LORA_BIN_CRC);
}

static int lb_finish(uint8_t *out, size_t n, size_t cap) {
    uint16_t crc;
    if (n + LORA_BIN_CRC > cap) return -1;
    crc = lora_bin_crc16(out, (uint16_t)n);
    lb_put16(out + n, crc);
    return (int)(n + LORA_BIN_CRC);
}

/* Encode an internal text frame into a binary wire frame (with CRC).
 * Returns wire length, or -1 if it cannot be encoded. */
static int lora_bin_encode(const char *text, uint8_t *out, size_t cap) {
    char scratch[LORA_BIN_TEXT_MAX + 1u];
    char *f[12] = {0};
    uint8_t flags = 0u, type, cmd;
    size_t tlen, n;
    int nf, devLen;
    uint32_t tmp;
    int32_t lat, lng;

    if (!text || !out || cap < 12u) return -1;
    tlen = strlen(text);
    if (!tlen || tlen > LORA_BIN_TEXT_MAX) return -1;
    memcpy(scratch, text, tlen + 1u);
    nf = lb_split(scratch, f, 12);

    type = (nf >= 2 && text[0] >= '1' && text[0] <= '9' && text[1] == '|')
           ? (uint8_t)(text[0] - '0') : (uint8_t)LORA_BIN_T_ASCII_RAW;

    if (type == LORA_BIN_T_GPS || type == LORA_BIN_T_UP_GPS) {
        /* fix:     T|dev|lat,lng|batt|sec|status|[count|]
         * no-fix:  T|dev|0.0,0.0|batt|rxBytes|sec|status|VER|count| */
        int rel = 0, noFix = 0, hasCnt = 0, last;
        const char *batt, *sec, *sta, *cnt = "", *rxb = "";
        if (nf < 7 || nf > 10) return lb_encode_raw(text, out, cap);
        if (strchr(f[2], '.')) {
            const char *comma = strchr(f[2], ',');
            if (!comma || !lb_deg1e5(f[2], &lat) || !lb_deg1e5(comma + 1, &lng))
                return lb_encode_raw(text, out, cap);
        } else {
            const char *comma = strchr(f[2], ',');
            if (!comma || !lb_i32(f[2], &lat) || !lb_i32(comma + 1, &lng))
                return lb_encode_raw(text, out, cap);
            rel = 1;
        }
        /* Detect no-fix layout by the shared firmware tag field. */
        for (int i = 6; i < nf; ++i)
            if (!strcmp(f[i], LORA_BIN_GPS_VERTAG)) noFix = 1;
        last = nf - 1;
        while (last > 0 && !f[last][0]) --last;
        if (noFix) {
            if (nf < 8) return lb_encode_raw(text, out, cap);
            batt = f[3]; rxb = f[4]; sec = f[5]; sta = f[6];
            cnt = (last >= 8) ? f[last] : "";
        } else {
            batt = f[3]; sec = f[4]; sta = f[5];
            cnt = (last >= 6) ? f[last] : "";
        }
        hasCnt = cnt[0] != 0;
        if (rel) flags |= LORA_BIN_F_REL;
        if (noFix) flags |= LORA_BIN_F_NO_FIX;
        if (hasCnt) flags |= LORA_BIN_F_HAS_CNT;
        {
            uint8_t st = 0u;
            if (!lb_status_pack(sta, &st, &out[1])) return lb_encode_raw(text, out, cap);
            lb_hdr(out, type, flags);
            n = LORA_BIN_HDR;
            devLen = lb_put_dev(out + n, f[1], &out[1]);
            if (devLen < 0) return -1;
            n += (size_t)devLen;
            if (n + (noFix ? 4u : 12u) > cap) return -1;
            if (!noFix) {
                lb_put32(out + n, (uint32_t)lat); n += 4u;
                lb_put32(out + n, (uint32_t)lng); n += 4u;
            }
            if (!lb_u32(batt, &tmp) || tmp > 255u) return lb_encode_raw(text, out, cap);
            out[n++] = (uint8_t)tmp;
            if (!lb_u32(sec, &tmp) || tmp > 255u) return lb_encode_raw(text, out, cap);
            out[n++] = (uint8_t)tmp;
            out[n++] = st;
            if (noFix) {
                size_t rl = strlen(rxb);
                if (!rl || rl > 24u || n + 1u + rl + 2u > cap) return lb_encode_raw(text, out, cap);
                out[n++] = (uint8_t)rl;
                memcpy(out + n, rxb, rl);
                n += rl;
            }
            if (hasCnt) {
                if (!lb_u32(cnt, &tmp) || tmp > 65535u) return lb_encode_raw(text, out, cap);
                lb_put16(out + n, (uint16_t)tmp);
                n += 2u;
            }
            return lb_finish(out, n, cap);
        }
    }
    if (type == LORA_BIN_T_TIME) {
        /* 2|dev|ts|batt|[count|] */
        uint32_t ts, batt, cnt = 0u;
        const char *cntField = "";
        if (nf < 5 || nf > 6) return lb_encode_raw(text, out, cap);
        if (!lb_u32(f[2], &ts) || !lb_u32(f[3], &batt) || batt > 255u)
            return lb_encode_raw(text, out, cap);
        cntField = (nf >= 6 && f[5][0]) ? f[5] : f[4];
        if (cntField[0]) {
            if (!lb_u32(cntField, &cnt) || cnt > 65535u) return lb_encode_raw(text, out, cap);
            flags |= LORA_BIN_F_HAS_CNT;
        }
        lb_hdr(out, type, flags);
        n = LORA_BIN_HDR;
        devLen = lb_put_dev(out + n, f[1], &out[1]);
        if (devLen < 0) return -1;
        n += (size_t)devLen;
        if (n + 7u + 2u > cap) return -1;
        lb_put32(out + n, ts); n += 4u;
        out[n++] = (uint8_t)batt;
        if (flags & LORA_BIN_F_HAS_CNT) { lb_put16(out + n, (uint16_t)cnt); n += 2u; }
        return lb_finish(out, n, cap);
    }
    if (type == LORA_BIN_T_SYNC_TIME) {
        /* 4|ts|relayName| */
        uint32_t ts;
        if (nf < 4 || !lb_u32(f[1], &ts)) return lb_encode_raw(text, out, cap);
        lb_hdr(out, type, 0u);
        if (cap < LORA_BIN_HDR + 6u + LORA_BIN_CRC) return -1;
        lb_put32(out + LORA_BIN_HDR, ts);
        n = LORA_BIN_HDR + 4u;
        devLen = lb_put_dev(out + n, f[2], &out[1]);
        if (devLen < 0) return -1;
        n += (size_t)devLen;
        return lb_finish(out, n, cap);
    }
    if (type == LORA_BIN_T_CMD) {
        /* 9|dev|cmd|[value] */
        const char *val;
        if (nf < 3) return lb_encode_raw(text, out, cap);
        val = (nf >= 4 && f[3]) ? f[3] : "";
        cmd = lb_cmd_id(f[2]);
        lb_hdr(out, type, 0u);
        n = LORA_BIN_HDR;
        devLen = lb_put_dev(out + n, f[1], &out[1]);
        if (devLen < 0) return -1;
        n += (size_t)devLen;
        if (n + 4u > cap) return lb_encode_raw(text, out, cap);
        out[n++] = cmd;
        if (cmd == LORA_BIN_CMD_ASCII) {
            size_t cl = strlen(f[2]), vl = strlen(val);
            if (cl > 20u || vl > 60u || n + 2u + cl + vl > cap) return lb_encode_raw(text, out, cap);
            out[n++] = (uint8_t)cl;
            memcpy(out + n, f[2], cl); n += cl;
            out[n++] = (uint8_t)vl;
            memcpy(out + n, val, vl); n += vl;
        } else if (cmd == LORA_BIN_CMD_CENT) {
            const char *comma = strchr(val, ',');
            if (!comma || !lb_deg1e5(val, &lat) || !lb_deg1e5(comma + 1, &lng))
                return lb_encode_raw(text, out, cap);
            if (n + 8u > cap) return -1;
            lb_put32(out + n, (uint32_t)lat); n += 4u;
            lb_put32(out + n, (uint32_t)lng); n += 4u;
        } else if (cmd == LORA_BIN_CMD_CFG) {
            char wf[4], gf[4], num[16];
            const char *c1 = strchr(val, ',');
            const char *c2 = c1 ? strchr(c1 + 1, ',') : NULL;
            const char *c3 = c2 ? strchr(c2 + 1, ',') : NULL;
            uint32_t period, main;
            if (!c1 || !c2 || !c3 || (size_t)(c1 - val) >= sizeof(num) ||
                (size_t)(c2 - c1 - 1) != 2u || (size_t)(c3 - c2 - 1) != 2u ||
                !lb_u32(val, &period) || period > 255u || !lb_u32(c3 + 1, &main) || main > 255u)
                return lb_encode_raw(text, out, cap);
            memcpy(num, val, (size_t)(c1 - val)); num[c1 - val] = 0;
            memcpy(wf, c1 + 1, 2); wf[2] = 0;
            memcpy(gf, c2 + 1, 2); gf[2] = 0;
            if (n + 6u > cap) return -1;
            out[n++] = (uint8_t)period;
            out[n++] = (uint8_t)wf[0]; out[n++] = (uint8_t)wf[1];
            out[n++] = (uint8_t)gf[0]; out[n++] = (uint8_t)gf[1];
            out[n++] = (uint8_t)main;
        } else if (cmd == LORA_BIN_CMD_FREQ) {
            uint32_t hz;
            if (!lb_u32(val, &hz) || n + 4u > cap) return lb_encode_raw(text, out, cap);
            lb_put32(out + n, hz); n += 4u;
        } else {
            /* Single byte numeric argument (0 when omitted, e.g. stat/reset). */
            uint32_t v = 0u;
            if (val[0] && (!lb_u32(val, &v) || v > 255u))
                return lb_encode_raw(text, out, cap);
            if (n + 1u > cap) return -1;
            out[n++] = (uint8_t)v;
        }
        return lb_finish(out, n, cap);
    }
    if (type == LORA_BIN_T_RELAY_CMD) {
        /* 7|dev|cmd|value|minutes  (or 7|B|... batch): dev id + ASCII tail */
        char tail[80];
        size_t tl;
        if (nf < 4) return lb_encode_raw(text, out, cap);
        tl = (size_t)snprintf(tail, sizeof(tail), "%s|%s%s%s",
                              f[2], f[3], nf > 4 ? "|" : "", nf > 4 ? f[4] : "");
        if (tl >= sizeof(tail)) return lb_encode_raw(text, out, cap);
        lb_hdr(out, type, 0u);
        n = LORA_BIN_HDR;
        devLen = lb_put_dev(out + n, f[1], &out[1]);
        if (devLen < 0) return lb_encode_raw(text, out, cap);
        n += (size_t)devLen;
        if (n + tl > cap) return lb_encode_raw(text, out, cap);
        memcpy(out + n, tail, tl); n += tl;
        return lb_finish(out, n, cap);
    }
    if (type == LORA_BIN_T_FRAG) {
        /* 3|sid|rec|idx/cnt|payload */
        static const char codes[] = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        const char *p;
        const char *slash;
        const char *bar = text;
        uint32_t idx, cnt;
        size_t pl;
        if (nf < 5 || strlen(f[1]) != 1u || strlen(f[2]) != 1u) return lb_encode_raw(text, out, cap);
        p = strchr(codes, f[1][0]);
        if (!p) return lb_encode_raw(text, out, cap);
        uint8_t sid = (uint8_t)(p - codes);
        p = strchr(codes, f[2][0]);
        if (!p) return lb_encode_raw(text, out, cap);
        uint8_t rec = (uint8_t)(p - codes);
        slash = strchr(f[3], '/');
        if (!slash) return lb_encode_raw(text, out, cap);
        {
            /* f[3] is "idx/cnt": lb_u32() rejects '/', so parse both sides. */
            char idxText[8];
            size_t il = (size_t)(slash - f[3]);
            if (!il || il >= sizeof(idxText)) return lb_encode_raw(text, out, cap);
            memcpy(idxText, f[3], il);
            idxText[il] = 0;
            if (!lb_u32(idxText, &idx) || !lb_u32(slash + 1, &cnt) ||
                idx < 1u || idx > 8u || cnt < 1u || cnt > 8u)
                return lb_encode_raw(text, out, cap);
        }
        /* lb_split() replaced '|' with NUL in scratch; find payload in text. */
        for (int k = 0; k < 4; ++k) {
            bar = strchr(bar, '|');
            if (!bar) return lb_encode_raw(text, out, cap);
            ++bar;
        }
        pl = strlen(bar);
        if (pl > 28u) return lb_encode_raw(text, out, cap);
        lb_hdr(out, type, 0u);
        if (LORA_BIN_HDR + 4u + pl + LORA_BIN_CRC > cap) return -1;
        n = LORA_BIN_HDR;
        out[n++] = sid;
        out[n++] = rec;
        out[n++] = (uint8_t)idx;
        out[n++] = (uint8_t)cnt;
        memcpy(out + n, bar, pl); n += pl;
        return lb_finish(out, n, cap);
    }
    return lb_encode_raw(text, out, cap);
}

/* Encode into a binary wire frame strictly capped at cap bytes.
 * Never emits a legacy text frame: if the semantic frame exceeds cap, emit
 * TYPE 0x0F with the ASCII payload truncated to fit (same tail-drop policy
 * as the old plain-text truncation). */
static int lora_bin_encode_capped(const char *text, uint8_t *out, size_t cap) {
    int n = lora_bin_encode(text, out, cap);
    size_t maxPayload, tl;
    if (n > 0 && (size_t)n <= cap) return n;
    if (!text || cap < LORA_BIN_HDR + LORA_BIN_CRC + 1u) return -1;
    maxPayload = cap - LORA_BIN_HDR - LORA_BIN_CRC;
    tl = strlen(text);
    if (tl > maxPayload) tl = maxPayload;
    lb_hdr(out, LORA_BIN_T_ASCII_RAW, 0u);
    memcpy(out + LORA_BIN_HDR, text, tl);
    return lb_finish(out, LORA_BIN_HDR + tl, cap);
}

/* Decode one wire frame into its internal text representation.
 * Accepts both binary (0xA0..0xAF) and legacy "<text><NUL><crc2>" frames.
 * Returns text length (excluding NUL), or -1 on CRC/format error. */
static int lora_bin_decode(const uint8_t *frame, size_t size,
                           char *text, size_t cap, int *isBinary) {
    char dev[20];
    uint8_t type, flags;
    size_t p, n = 0u;
    int devLen;
    uint16_t crcGot;
    uint32_t tmp;

    if (!frame || !text || !cap || size < 6u) return -1;
    crcGot = lb_get16(frame + size - 2u);
    if (lora_bin_crc16(frame, (uint16_t)(size - 2u)) != crcGot) return -1;

    if ((frame[0] & 0xF0u) != LORA_BIN_MAGIC) {
        /* Legacy text frame: <text>[NUL]<crc_lo><crc_hi> */
        size_t tlen = size - 2u;
        if (tlen && frame[tlen - 1u] == 0u) --tlen;
        if (tlen >= cap) return -1;
        memcpy(text, frame, tlen);
        text[tlen] = 0;
        if (isBinary) *isBinary = 0;
        return (int)tlen;
    }
    if (size < LORA_BIN_HDR + LORA_BIN_CRC + 1u || cap < 16u) return -1;
    type = (uint8_t)(frame[0] & 0x0Fu);
    flags = frame[1];
    p = LORA_BIN_HDR;
    if (isBinary) *isBinary = 1;

    if (type == LORA_BIN_T_ASCII_RAW) {
        size_t tl = size - LORA_BIN_HDR - LORA_BIN_CRC;
        if (tl >= cap) return -1;
        memcpy(text, frame + LORA_BIN_HDR, tl);
        text[tl] = 0;
        return (int)tl;
    }
    if (type == LORA_BIN_T_GPS || type == LORA_BIN_T_UP_GPS) {
        int32_t lat, lng;
        char latStr[16], lngStr[16], sta[8];
        size_t rxbLen = 0u;
        const uint8_t *rxb = NULL;
        devLen = lb_get_dev(frame + p, (size - 2u) - p, flags, dev, sizeof(dev));
        if (devLen < 0) return -1;
        p += (size_t)devLen;
        if (p + ((flags & LORA_BIN_F_NO_FIX) ? 3u : 11u) > size - 2u) return -1;
        if (!(flags & LORA_BIN_F_NO_FIX)) {
            lat = (int32_t)lb_get32(frame + p); p += 4u;
            lng = (int32_t)lb_get32(frame + p); p += 4u;
        }
        tmp = frame[p++];                 /* battery */
        uint32_t sec = frame[p++];
        lb_status_unpack(frame[p++], flags, sta);
        if (flags & LORA_BIN_F_NO_FIX) {
            if (p >= size - 2u) return -1;
            rxbLen = frame[p++];
            rxb = frame + p;
            if (rxbLen == 0u || p + rxbLen + (flags & LORA_BIN_F_HAS_CNT ? 2u : 0u) > size - 2u) return -1;
            p += rxbLen;
        }
        uint32_t cnt = 0u;
        if (flags & LORA_BIN_F_HAS_CNT) {
            if (p + 2u > size - 2u) return -1;
            cnt = lb_get16(frame + p); p += 2u;
        }
        if (p != size - 2u) return -1;
        if (flags & LORA_BIN_F_REL) {
            snprintf(latStr, sizeof(latStr), "%ld", (long)lat);
            snprintf(lngStr, sizeof(lngStr), "%ld", (long)lng);
        } else {
            lb_fmt_deg1e5(lat, latStr);
            lb_fmt_deg1e5(lng, lngStr);
        }
        if (flags & LORA_BIN_F_NO_FIX) {
            char rxbCopy[28];
            if (rxbLen >= sizeof(rxbCopy)) return -1;
            memcpy(rxbCopy, rxb, rxbLen); rxbCopy[rxbLen] = 0;
            if (flags & LORA_BIN_F_HAS_CNT)
                n = (size_t)snprintf(text, cap, "%u|%s|0.0,0.0|%lu|%s|%lu|%s|%s|%lu|",
                                     (unsigned)type, dev, (unsigned long)tmp,
                                     rxbCopy, (unsigned long)sec, sta,
                                     LORA_BIN_GPS_VERTAG, (unsigned long)cnt);
            else
                n = (size_t)snprintf(text, cap, "%u|%s|0.0,0.0|%lu|%s|%lu|%s|%s|",
                                     (unsigned)type, dev, (unsigned long)tmp,
                                     rxbCopy, (unsigned long)sec, sta,
                                     LORA_BIN_GPS_VERTAG);
        } else {
            if (flags & LORA_BIN_F_HAS_CNT)
                n = (size_t)snprintf(text, cap, "%u|%s|%s,%s|%lu|%lu|%s|%lu|",
                                     (unsigned)type, dev, latStr, lngStr,
                                     (unsigned long)tmp, (unsigned long)sec, sta,
                                     (unsigned long)cnt);
            else
                n = (size_t)snprintf(text, cap, "%u|%s|%s,%s|%lu|%lu|%s|",
                                     (unsigned)type, dev, latStr, lngStr,
                                     (unsigned long)tmp, (unsigned long)sec, sta);
        }
        return n < cap ? (int)n : -1;
    }
    if (type == LORA_BIN_T_TIME) {
        if (p + 7u > size - 2u) return -1;
        devLen = lb_get_dev(frame + p, (size - 2u) - p, flags, dev, sizeof(dev));
        if (devLen < 0) return -1;
        p += (size_t)devLen;
        if (p + 5u > size - 2u) return -1;
        uint32_t ts = lb_get32(frame + p); p += 4u;
        tmp = frame[p++];
        uint32_t cnt = 0u;
        if (flags & LORA_BIN_F_HAS_CNT) {
            if (p + 2u > size - 2u) return -1;
            cnt = lb_get16(frame + p); p += 2u;
        }
        if (p != size - 2u) return -1;
        if (flags & LORA_BIN_F_HAS_CNT)
            n = (size_t)snprintf(text, cap, "2|%s|%lu|%lu|%lu|",
                                 dev, (unsigned long)ts, (unsigned long)tmp, (unsigned long)cnt);
        else
            n = (size_t)snprintf(text, cap, "2|%s|%lu|%lu|",
                                 dev, (unsigned long)ts, (unsigned long)tmp);
        return n < cap ? (int)n : -1;
    }
    if (type == LORA_BIN_T_SYNC_TIME) {
        if (p + 6u > size - 2u) return -1;
        uint32_t ts = lb_get32(frame + p); p += 4u;
        devLen = lb_get_dev(frame + p, (size - 2u) - p, flags, dev, sizeof(dev));
        if (devLen < 0) return -1;
        p += (size_t)devLen;
        if (p != size - 2u) return -1;
        n = (size_t)snprintf(text, cap, "4|%lu|%s|", (unsigned long)ts, dev);
        return n < cap ? (int)n : -1;
    }
    if (type == LORA_BIN_T_CMD) {
        uint8_t cmd;
        if (p + 3u > size - 2u) return -1;
        devLen = lb_get_dev(frame + p, (size - 2u) - p, flags, dev, sizeof(dev));
        if (devLen < 0) return -1;
        p += (size_t)devLen;
        if (p + 1u > size - 2u) return -1;
        cmd = frame[p++];
        const char *cname = lb_cmd_name(cmd);
        if (!cname) return -1;
        if (cmd == LORA_BIN_CMD_ASCII) {
            size_t cl, vl;
            char cbuf[24];
            if (p >= size - 2u) return -1;
            cl = frame[p++];
            if (cl == 0u || cl >= sizeof(cbuf) || p + cl >= size - 2u) return -1;
            memcpy(cbuf, frame + p, cl); cbuf[cl] = 0; p += cl;
            vl = frame[p++];
            if (p + vl != size - 2u) return -1;
            n = (size_t)snprintf(text, cap, "9|%s|%s|%.*s", dev, cbuf, (int)vl, (const char *)(frame + p));
        } else if (cmd == LORA_BIN_CMD_CENT) {
            char latStr[16], lngStr[16];
            if (p + 8u != size - 2u) return -1;
            lb_fmt_deg1e5((int32_t)lb_get32(frame + p), latStr);
            lb_fmt_deg1e5((int32_t)lb_get32(frame + p + 4u), lngStr);
            n = (size_t)snprintf(text, cap, "9|%s|cent|%s,%s", dev, latStr, lngStr);
        } else if (cmd == LORA_BIN_CMD_CFG) {
            if (p + 6u != size - 2u) return -1;
            n = (size_t)snprintf(text, cap, "9|%s|cfg|%u,%c%c,%c%c,%u", dev,
                                 (unsigned)frame[p], (char)frame[p + 1u], (char)frame[p + 2u],
                                 (char)frame[p + 3u], (char)frame[p + 4u], (unsigned)frame[p + 5u]);
        } else if (cmd == LORA_BIN_CMD_FREQ) {
            if (p + 4u != size - 2u) return -1;
            n = (size_t)snprintf(text, cap, "9|%s|freq|%lu", dev,
                                 (unsigned long)lb_get32(frame + p));
        } else {
            if (p + 1u != size - 2u) return -1;
            tmp = frame[p];
            if (cmd == LORA_BIN_CMD_STAT || cmd == LORA_BIN_CMD_RESET)
                n = (size_t)snprintf(text, cap, "9|%s|%s", dev, cname);
            else
                n = (size_t)snprintf(text, cap, "9|%s|%s|%lu", dev, cname, (unsigned long)tmp);
        }
        return n < cap ? (int)n : -1;
    }
    if (type == LORA_BIN_T_RELAY_CMD) {
        size_t tl;
        if (p + 2u > size - 2u) return -1;
        devLen = lb_get_dev(frame + p, (size - 2u) - p, flags, dev, sizeof(dev));
        if (devLen < 0) return -1;
        p += (size_t)devLen;
        tl = (size - 2u) - p;
        if (!tl || tl + 8u >= cap) return -1;
        n = (size_t)snprintf(text, cap, "7|%s|%.*s", dev, (int)tl, (const char *)(frame + p));
        return n < cap ? (int)n : -1;
    }
    if (type == LORA_BIN_T_FRAG) {
        static const char codes[] = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        size_t pl;
        if (p + 4u > size - 2u) return -1;
        uint8_t sid = frame[p++], rec = frame[p++], idx = frame[p++], cnt = frame[p++];
        if (sid >= 36u || rec >= 36u || idx < 1u || idx > 8u || cnt < 1u || cnt > 8u) return -1;
        pl = (size - 2u) - p;
        if (!pl || pl > 28u || pl + 20u >= cap) return -1;
        n = (size_t)snprintf(text, cap, "3|%c|%c|%u/%u|%.*s",
                             codes[sid], codes[rec], (unsigned)idx, (unsigned)cnt,
                             (int)pl, (const char *)(frame + p));
        return n < cap ? (int)n : -1;
    }
    return -1;
}

#endif
