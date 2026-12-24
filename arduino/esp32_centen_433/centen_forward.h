#ifndef CENTEN_FORWARD_H
#define CENTEN_FORWARD_H
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "centen_batch.h"

/* 33 bytes of text + NUL + CRC16. The four-field batch payload reserves
 * eight bytes for 7|B|itt|. i is a short job ID, tt is remaining seconds
 * in base 62. No absolute time or synchronized RTC is needed. */
#define FWD_TEXT_MAX 33u
#define FWD_REPEAT_LIMIT 15000u
#define FWD_SEEN_MS 20000u
static const char fwdDigits[] = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
typedef struct {
    uint32_t tick;
    uint16_t signature;
    uint8_t token, valid;
} FwdSeen;
typedef struct {
    FwdSeen entries[8];
    uint8_t next;
} FwdHistory;

static inline int fwd_digit(char c) {
    const char *p = c ? strchr(fwdDigits,c) : NULL;
    return p ? (int)(p-fwdDigits) : -1;
}

/* Keep ordinary minute values for existing type 7 receivers. Only long
 * frames need the one-byte suffix. B/C/D retain the advertised presets. */
static inline char fwd_minute_code(unsigned minutes) {
    if (minutes == 0) return 'A';
    if (minutes == 15) return 'B';
    if (minutes == 30) return 'C';
    if (minutes == 60) return 'D';
    if (minutes > 60) return 0;
    const char *extra = "EFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+";
    unsigned idx = minutes - 1u - (minutes > 15u) - (minutes > 30u);
    return extra[idx];
}
static inline int fwd_minutes(const char *s, uint32_t *out) {
    if (!s || !*s) return 0;
    if (s[0] < '0' || s[0] > '9') {
        if (s[1]) return 0;
        for (unsigned i=0; i<=60u; ++i) {
            if (fwd_minute_code(i)==s[0]) { *out=i; return 1; }
        }
        return 0;
    }
    uint32_t n=0;
    for (; *s; ++s) {
        if (*s<'0' || *s>'9') return 0;
        n=n*10u+(unsigned)(*s-'0');
        if (n>120u) return 0;
    }
    *out=n;
    return 1;
}
static inline int fwd_single(char *out, size_t cap, const char *dev, const char *cmd,
                             const char *val, unsigned minutes) {
    if (minutes>120u) return 0;
    int n=snprintf(out,cap,"7|%s|%s|%s|%u",dev,cmd,val,minutes);
    if (n>(int)FWD_TEXT_MAX && minutes<=60u) {
        char c=fwd_minute_code(minutes);
        if (!c) return 0;
        n=snprintf(out,cap,"7|%s|%s|%s|%c",dev,cmd,val,c);
    }
    return n>0 && n<=(int)FWD_TEXT_MAX && (size_t)n<cap ? n : 0;
}
static inline int fwd_batch(char *out,size_t cap,uint8_t id,uint32_t seconds,const char *spec) {
    if (id>=62u || seconds>3600u || (!seconds)!=(!strcmp(spec,"off"))) return 0;
    int n=snprintf(out,cap,"7|B|%c%c%c|%s",fwdDigits[id],fwdDigits[seconds/62u],
                   fwdDigits[seconds%62u],spec);
    return n>0 && n<=(int)FWD_TEXT_MAX && (size_t)n<cap ? n : 0;
}
static inline void fwd_cleanup(FwdHistory *h, uint32_t now) {
    const FwdSeen *latest = &h->entries[(h->next+7u)%8u];
    if (latest->valid && now-latest->tick>=FWD_SEEN_MS) memset(h,0,sizeof(*h));
}

/* 0 = ordinary five-field type 7, -1 = invalid, 1 = applied, 2 = duplicate.
 * Keep prior jobs in history after stop/replace, so a delayed second copy
 * cannot restore their deadlines. A short replay filter, not authentication. */
static inline int fwd_receive_batch(CentenBatch *b,FwdHistory *h,const char *text,uint32_t now) {
    if (strncmp(text,"7|B|",4u)) return 0;
    const char *bar=strchr(text+4,'|');
    if (!bar) return -1;
    if (strchr(bar+1,'|')) return 0;
    if (strlen(text)>FWD_TEXT_MAX) return -1;
    unsigned id=62u;
    uint32_t seconds=0;
    // Also accept the simple 7|B|30|..., 7|B|60|... and 7|B|0|off forms.
    if (bar==text+7) {
        int seq=fwd_digit(text[4]), hi=fwd_digit(text[5]), lo=fwd_digit(text[6]);
        if (seq<0 || hi<0 || lo<0) return -1;
        id=(unsigned)seq;
        seconds=(uint32_t)(hi*62+lo);
    } else if (!strncmp(text+4,"30|",3u)) seconds=1800u;
    else if (!strncmp(text+4,"60|",3u)) { seconds=3600u; id=63u; }
    else if (strcmp(text+4,"0|off")) return -1;
    const char *spec=bar+1;
    if (seconds>3600u || (!seconds)!=(!strcmp(spec,"off"))) return -1;
    uint16_t sig=0;
    for (const char *p=spec;*p;++p) sig=(uint16_t)(sig*31u+(unsigned char)*p);
    for (unsigned i=0;i<8u;++i) {
        const FwdSeen *entry=&h->entries[i];
        if (entry->valid && now-entry->tick<FWD_SEEN_MS && entry->token==(uint8_t)id && entry->signature==sig) return 2;
    }
    uint32_t minutes=!seconds ? 0u : seconds<=1800u ? 30u : 60u;
    if (!batch_set(b,spec,minutes,now)) return -1;
    b->duration=seconds*1000u;
    FwdSeen *slot=&h->entries[h->next++ % 8u];
    slot->tick=now; slot->signature=sig; slot->token=(uint8_t)id; slot->valid=1;
    return 1;
}
#endif
