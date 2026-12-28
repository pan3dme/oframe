#ifndef CENTEN_MANAGE_H
#define CENTEN_MANAGE_H
#include <stdint.h>
#include <string.h>

/* R|target|operation|value. Text plus NUL and CRC16 fits the 36-byte radio frame.
 * R is terminal (no forwarding, no locator pending queue). Only an explicit
 * read8 request may start a LoRa response. */
typedef struct {
    char *target, *op, *value;
    uint8_t all, item;
} RelayMgmt;

static int rm_name(const char *p) {
    size_t n = strlen(p);
    return n && n <= 15u && strspn(p,"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") == n;
}
static int rm_uint(const char *v, unsigned lo, unsigned hi) {
    unsigned n = 0;
    if (!*v) return -1;
    for (; *v; ++v) {
        if (*v < '0' || *v > '9') return -1;
        n = n * 10u + (unsigned)(*v - '0');
        if (n > hi) return -1;
    }
    return n < lo ? -1 : (int)n;
}
static int rm_parse(char *line, RelayMgmt *out, unsigned maxPower) {
    if (strncmp(line,"R|",2) || strlen(line) > 33u) return 0;
    char *id = line + 2, *op = strchr(id,'|');
    if (!op) return 0;
    *op++ = 0;
    char *v = strchr(op,'|');
    if (!v) return 0;
    *v++ = 0;
    int all = !strcmp(id,"*");
    if ((!all && !rm_name(id)) || !*v || strlen(v) >= 32u || strchr(v,'|')) return 0;
    out->target = id; out->op = op; out->value = v; out->all = (uint8_t)all;
    out->item = 0;
    if (!strcmp(op,"pwr")) {
        out->item = 1; return rm_uint(v,1,maxPower) >= 0;
    }
    if (!strcmp(op,"cache")) {
        out->item = 10; return rm_uint(v,10,100) >= 0;
    }
    if (!strcmp(op,"cfg")) {
        out->item = 6; return strspn(v,"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz,") == strlen(v);
    }
    if (!strcmp(op,"cent")) {
        out->item = 7; return strspn(v,"0123456789.,-") == strlen(v);
    }
    if (!strcmp(op,"dbg")) {
        out->item = 4; return !strcmp(v,"1") || !strcmp(v,"0");
    }
    if (!strcmp(op,"reset")) return !strcmp(v,"1");
    if (all) return 0; /* Never broadcast information, rename, channel or radio changes. */
    if (!strcmp(op,"read8")) return !strcmp(v,"1");
    if (!strcmp(op,"info")) {
        int i = rm_uint(v,1,12);
        if (i < 1 || i == 2 || i == 3) return 0; /* no SIM identifiers over LoRa */
        out->item = (uint8_t)i; return 1;
    }
    if (!strcmp(op,"ren")) { out->item = 1; return rm_name(v); }
    if (!strcmp(op,"freq")) return rm_uint(v,405,960) >= 0;
    if (!strcmp(op,"rfsw")) { out->item = 4; return !strcmp(v,"0") || !strcmp(v,"1"); }
    return 0;
}
#endif
