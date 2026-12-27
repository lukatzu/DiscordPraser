/*
 * Native C Telemetry Scanner for Discord Data Package Explorer
 * Zero external dependencies — standard C11 only.
 * Loaded automatically by parser.py via Python's built-in ctypes when compiled.
 *
 * Build:
 *   python native/build.py
 * Or manually:
 *   gcc -O3 -shared -o native/telemetry_fast.dll native/telemetry_fast.c        (Windows MinGW)
 *   cl /O2 /LD native/telemetry_fast.c /Fe:native/telemetry_fast.dll            (Windows MSVC)
 *   cc -O3 -shared -fPIC -o native/telemetry_fast.so native/telemetry_fast.c    (Linux/macOS)
 */

#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define EXPORT __declspec(dllexport)
#else
#define EXPORT __attribute__((visibility("default")))
#endif

/* ---------- Tiny open-addressing string -> uint64_t hash map ---------- */

typedef struct {
    char *key;
    uint64_t val;
} StrEntry;

typedef struct {
    StrEntry *entries;
    size_t cap;
    size_t len;
} StrMap;

static uint64_t fnv1a(const char *s, size_t n) {
    uint64_t h = 14695981039346656037ULL;
    for (size_t i = 0; i < n; i++) {
        h ^= (unsigned char)s[i];
        h *= 1099511628211ULL;
    }
    return h;
}

static void sm_init(StrMap *m, size_t init_cap) {
    m->cap = init_cap;
    m->len = 0;
    m->entries = (StrEntry *)calloc(init_cap, sizeof(StrEntry));
}

static void sm_free(StrMap *m) {
    if (!m->entries) return;
    for (size_t i = 0; i < m->cap; i++) {
        free(m->entries[i].key);
    }
    free(m->entries);
    m->entries = NULL;
    m->cap = m->len = 0;
}

static void sm_grow(StrMap *m) {
    size_t new_cap = m->cap * 2;
    StrEntry *ne = (StrEntry *)calloc(new_cap, sizeof(StrEntry));
    if (!ne) return;
    for (size_t i = 0; i < m->cap; i++) {
        if (!m->entries[i].key) continue;
        size_t klen = strlen(m->entries[i].key);
        size_t idx = (size_t)(fnv1a(m->entries[i].key, klen) & (new_cap - 1));
        while (ne[idx].key) idx = (idx + 1) & (new_cap - 1);
        ne[idx] = m->entries[i];
    }
    free(m->entries);
    m->entries = ne;
    m->cap = new_cap;
}

static void sm_inc(StrMap *m, const char *key, size_t klen) {
    if (!key || klen == 0) return;
    if ((m->len + 1) * 10 >= m->cap * 7) sm_grow(m);
    size_t idx = (size_t)(fnv1a(key, klen) & (m->cap - 1));
    while (m->entries[idx].key) {
        if (strlen(m->entries[idx].key) == klen && memcmp(m->entries[idx].key, key, klen) == 0) {
            m->entries[idx].val++;
            return;
        }
        idx = (idx + 1) & (m->cap - 1);
    }
    char *copy = (char *)malloc(klen + 1);
    if (!copy) return;
    memcpy(copy, key, klen);
    copy[klen] = '\0';
    m->entries[idx].key = copy;
    m->entries[idx].val = 1;
    m->len++;
}

/* ---------- Voice join tracker (channel_id -> epoch_sec) ---------- */

typedef struct {
    char key[64];
    int64_t ts;
    int active;
} VoiceSlot;

#define VOICE_SLOTS 128

/* ---------- Scanner State ---------- */

typedef struct {
    int tz_offset_min;
    uint64_t total_events;
    uint64_t app_opens;
    uint64_t logins;
    uint64_t voice_joins;
    uint64_t voice_leaves;
    double total_voice_sec;
    uint64_t timed_voice_sessions;
    double longest_voice_sec;
    uint64_t streams_started;
    uint64_t reactions_added;
    uint64_t servers_joined;
    uint64_t servers_left;

    uint64_t by_hour[24];
    uint64_t by_weekday[7];

    StrMap event_types;
    StrMap by_month;
    StrMap os_counts;
    StrMap client_counts;
    StrMap game_counts;
    StrMap reacted_emojis;
    StrMap country_counts;

    VoiceSlot voice_joins_open[VOICE_SLOTS];
} TelemetryCtx;

/* ---------- Fast JSON field extraction on a single NDJSON line ---------- */

static const char *find_key_value(const char *line, size_t len, const char *key, size_t klen) {
    /* Look for "key" followed by optional whitespace and ':' */
    const char *p = line;
    const char *end = line + len;
    while (p < end) {
        const char *q = (const char *)memchr(p, '"', (size_t)(end - p));
        if (!q || (size_t)(end - q) < klen + 3) return NULL;
        if (memcmp(q + 1, key, klen) == 0 && q[1 + klen] == '"') {
            const char *r = q + 2 + klen;
            while (r < end && (*r == ' ' || *r == '\t')) r++;
            if (r < end && *r == ':') {
                r++;
                while (r < end && (*r == ' ' || *r == '\t')) r++;
                return r;
            }
        }
        p = q + 1;
    }
    return NULL;
}

static size_t extract_json_str(const char *line, size_t len, const char *key, size_t klen, char *out, size_t out_cap) {
    const char *v = find_key_value(line, len, key, klen);
    const char *end = line + len;
    if (!v || v >= end || *v != '"') return 0;
    v++;
    size_t n = 0;
    while (v < end && *v != '"') {
        if (*v == '\\' && v + 1 < end) {
            v++;
            if (*v == '"' || *v == '\\' || *v == '/') {
                if (n + 1 < out_cap) out[n++] = *v;
            } else if (*v == 'n') {
                if (n + 1 < out_cap) out[n++] = ' ';
            } else {
                if (n + 1 < out_cap) out[n++] = *v;
            }
            v++;
        } else {
            if (n + 1 < out_cap) out[n++] = *v;
            v++;
        }
    }
    /* Strip surrounding literal quotes (Discord BigQuery export quirk) */
    size_t start = 0;
    while (start < n && (out[start] == ' ' || out[start] == '"' || out[start] == '\'')) start++;
    while (n > start && (out[n - 1] == ' ' || out[n - 1] == '"' || out[n - 1] == '\'')) n--;
    if (start > 0 && n > start) {
        memmove(out, out + start, n - start);
    }
    n = (n > start) ? (n - start) : 0;
    out[n] = '\0';
    return n;
}

static int extract_json_num(const char *line, size_t len, const char *key, size_t klen, double *out_val) {
    const char *v = find_key_value(line, len, key, klen);
    const char *end = line + len;
    if (!v || v >= end) return 0;
    if (*v == '"') v++;
    if (v >= end || (!isdigit((unsigned char)*v) && *v != '-')) return 0;
    char *ep = NULL;
    double d = strtod(v, &ep);
    if (ep == v) return 0;
    *out_val = d;
    return 1;
}

/* ---------- Date/Time helpers (Howard Hinnant civil calendar) ---------- */

static int64_t days_from_civil(int y, int m, int d) {
    y -= (m <= 2);
    int era = (y >= 0 ? y : y - 399) / 400;
    unsigned yoe = (unsigned)(y - era * 400);
    unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + (unsigned)d - 1;
    unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return (int64_t)era * 146097 + (int64_t)doe - 719468;
}

static void civil_from_days(int64_t z, int *out_y, int *out_m, int *out_d, int *out_wd) {
    /* Monday=0 .. Sunday=6; 1970-01-01 was Thursday (3) */
    int wd = (int)((z + 3) % 7);
    if (wd < 0) wd += 7;
    *out_wd = wd;

    z += 719468;
    int64_t era = (z >= 0 ? z : z - 146096) / 146097;
    unsigned doe = (unsigned)(z - era * 146097);
    unsigned yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    int y = (int)yoe + (int)(era * 400);
    unsigned doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    unsigned mp = (5 * doy + 2) / 153;
    unsigned d = doy - (153 * mp + 2) / 5 + 1;
    unsigned m = mp + (mp < 10 ? 3 : -9);
    y += (m <= 2);
    *out_y = y;
    *out_m = (int)m;
    *out_d = (int)d;
}

static int parse_iso_utc(const char *s, size_t n, int64_t *out_epoch) {
    if (n >= 19 && isdigit((unsigned char)s[0]) && s[4] == '-' && s[7] == '-' &&
        (s[10] == 'T' || s[10] == ' ') && s[13] == ':' && s[16] == ':') {
        int y = (s[0] - '0') * 1000 + (s[1] - '0') * 100 + (s[2] - '0') * 10 + (s[3] - '0');
        int mo = (s[5] - '0') * 10 + (s[6] - '0');
        int d = (s[8] - '0') * 10 + (s[9] - '0');
        int h = (s[11] - '0') * 10 + (s[12] - '0');
        int mi = (s[14] - '0') * 10 + (s[15] - '0');
        int se = (s[17] - '0') * 10 + (s[18] - '0');
        if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h < 24 && mi < 60 && se < 60) {
            int64_t days = days_from_civil(y, mo, d);
            *out_epoch = days * 86400LL + h * 3600LL + mi * 60LL + se;
            return 1;
        }
    }
    return 0;
}

static int parse_event_epoch(const char *line, size_t len, int64_t *out_epoch) {
    static const char *TS_KEYS[] = {
        "timestamp", "client_track_timestamp", "client_send_timestamp",
        "event_timestamp", "created_at", "event_time", "time"
    };
    char buf[64];
    for (size_t i = 0; i < sizeof(TS_KEYS) / sizeof(TS_KEYS[0]); i++) {
        const char *k = TS_KEYS[i];
        size_t kl = strlen(k);
        size_t sl = extract_json_str(line, len, k, kl, buf, sizeof(buf));
        if (sl > 0) {
            if (parse_iso_utc(buf, sl, out_epoch)) return 1;
            int all_dig = 1;
            for (size_t j = 0; j < sl; j++) {
                if (!isdigit((unsigned char)buf[j])) { all_dig = 0; break; }
            }
            if (all_dig && sl >= 9) {
                int64_t v = strtoll(buf, NULL, 10);
                *out_epoch = (v > 100000000000LL) ? (v / 1000LL) : v;
                return 1;
            }
        } else {
            double dv = 0;
            if (extract_json_num(line, len, k, kl, &dv) && dv > 1000000000.0) {
                *out_epoch = (dv > 1e11) ? (int64_t)(dv / 1000.0) : (int64_t)dv;
                return 1;
            }
        }
    }
    size_t dl = extract_json_str(line, len, "day_pt", 6, buf, sizeof(buf));
    if (dl >= 10 && buf[4] == '-' && buf[7] == '-') {
        char full[24];
        memcpy(full, buf, 10);
        memcpy(full + 10, " 12:00:00", 10);
        if (parse_iso_utc(full, 19, out_epoch)) return 1;
    }
    return 0;
}

/* ---------- String helpers ---------- */

static void to_lower_copy(const char *src, char *dst, size_t cap) {
    size_t i = 0;
    while (src[i] && i + 1 < cap) {
        dst[i] = (char)tolower((unsigned char)src[i]);
        i++;
    }
    dst[i] = '\0';
}

static int ci_contains(const char *hay_low, const char *needle_low) {
    return strstr(hay_low, needle_low) != NULL;
}

static void process_line(TelemetryCtx *ctx, const char *line, size_t len) {
    while (len > 0 && (line[0] == ' ' || line[0] == '\t' || line[0] == '\r')) { line++; len--; }
    if (len < 2 || line[0] != '{') return;

    ctx->total_events++;

    char etype[96];
    size_t et_len = extract_json_str(line, len, "event_type", 10, etype, sizeof(etype));
    if (et_len == 0) et_len = extract_json_str(line, len, "type", 4, etype, sizeof(etype));
    if (et_len == 0) {
        strcpy(etype, "unknown");
        et_len = 7;
    }
    sm_inc(&ctx->event_types, etype, et_len);

    char et_low[96];
    to_lower_copy(etype, et_low, sizeof(et_low));

    /* Timestamp -> month / hour / weekday in target offset */
    int64_t epoch = 0;
    int has_epoch = parse_event_epoch(line, len, &epoch);
    if (has_epoch) {
        int64_t local_ep = epoch + (int64_t)ctx->tz_offset_min * 60LL;
        int64_t days = (local_ep >= 0) ? (local_ep / 86400LL) : ((local_ep - 86399LL) / 86400LL);
        int64_t rem = local_ep - days * 86400LL;
        int hr = (int)(rem / 3600LL);
        int y, mo, d, wd;
        civil_from_days(days, &y, &mo, &d, &wd);
        if (hr >= 0 && hr < 24) ctx->by_hour[hr]++;
        if (wd >= 0 && wd < 7) ctx->by_weekday[wd]++;
        if (y >= 2015 && y <= 2035 && mo >= 1 && mo <= 12) {
            char ym[16];
            snprintf(ym, sizeof(ym), "%04d-%02d", y, mo);
            sm_inc(&ctx->by_month, ym, 7);
        }
    }

    /* OS & Client */
    char raw_os[64];
    size_t os_len = extract_json_str(line, len, "os", 2, raw_os, sizeof(raw_os));
    if (os_len == 0) os_len = extract_json_str(line, len, "client_os", 9, raw_os, sizeof(raw_os));
    if (os_len == 0) os_len = extract_json_str(line, len, "device_os", 9, raw_os, sizeof(raw_os));
    const char *os_norm = "";
    char os_buf[36];
    if (os_len > 0) {
        char ol[64];
        to_lower_copy(raw_os, ol, sizeof(ol));
        if (ci_contains(ol, "win")) os_norm = "Windows";
        else if (ci_contains(ol, "mac") || ci_contains(ol, "darwin") || ci_contains(ol, "os x")) os_norm = "macOS";
        else if (ci_contains(ol, "ios") || ci_contains(ol, "iphone") || ci_contains(ol, "ipad")) os_norm = "iOS";
        else if (ci_contains(ol, "android")) os_norm = "Android";
        else if (ci_contains(ol, "linux")) os_norm = "Linux";
        else {
            size_t cp = os_len < 30 ? os_len : 30;
            memcpy(os_buf, raw_os, cp);
            os_buf[cp] = '\0';
            os_norm = os_buf;
        }
        sm_inc(&ctx->os_counts, os_norm, strlen(os_norm));
    }

    char raw_br[64];
    size_t br_len = extract_json_str(line, len, "browser", 7, raw_br, sizeof(raw_br));
    if (br_len == 0) br_len = extract_json_str(line, len, "client_type", 11, raw_br, sizeof(raw_br));
    if (br_len == 0) br_len = extract_json_str(line, len, "platform", 8, raw_br, sizeof(raw_br));
    if (br_len > 0) {
        char bl[64];
        to_lower_copy(raw_br, bl, sizeof(bl));
        if (ci_contains(bl, "discord ios") || ci_contains(bl, "discord android") || ci_contains(bl, "mobile")) {
            sm_inc(&ctx->client_counts, "Discord Mobile", 14);
        } else if (ci_contains(bl, "discord client") || strcmp(bl, "discord") == 0) {
            sm_inc(&ctx->client_counts, "Discord Desktop", 15);
        } else if (ci_contains(bl, "chrome") || ci_contains(bl, "firefox") || ci_contains(bl, "safari") ||
                   ci_contains(bl, "edge") || ci_contains(bl, "opera") || ci_contains(bl, "brave")) {
            char wb[40];
            int wn = snprintf(wb, sizeof(wb), "Web (%.24s)", raw_br);
            if (wn > 0) sm_inc(&ctx->client_counts, wb, (size_t)wn);
        } else {
            size_t cp = br_len < 30 ? br_len : 30;
            sm_inc(&ctx->client_counts, raw_br, cp);
        }
    } else if (strcmp(os_norm, "iOS") == 0 || strcmp(os_norm, "Android") == 0) {
        sm_inc(&ctx->client_counts, "Discord Mobile", 14);
    }

    /* Country */
    char cc[36];
    size_t ccl = extract_json_str(line, len, "country_code", 12, cc, sizeof(cc));
    if (ccl == 0) ccl = extract_json_str(line, len, "country", 7, cc, sizeof(cc));
    if (ccl >= 2 && ccl <= 30) {
        for (size_t i = 0; i < ccl; i++) cc[i] = (char)toupper((unsigned char)cc[i]);
        sm_inc(&ctx->country_counts, cc, ccl);
    }

    /* Games */
    if (strcmp(et_low, "launch_game") == 0 || strcmp(et_low, "game_opened") == 0 ||
        strcmp(et_low, "running_game_changed") == 0 || strcmp(et_low, "activity_updated") == 0 ||
        strcmp(et_low, "game_detected") == 0 || strcmp(et_low, "playing_game") == 0 ||
        strcmp(et_low, "application_launched") == 0 || ci_contains(et_low, "game")) {
        char gn[128];
        size_t gl = extract_json_str(line, len, "game", 4, gn, sizeof(gn));
        if (gl == 0) gl = extract_json_str(line, len, "game_name", 9, gn, sizeof(gn));
        if (gl == 0) gl = extract_json_str(line, len, "application_name", 16, gn, sizeof(gn));
        if (gl == 0) gl = extract_json_str(line, len, "activity_name", 13, gn, sizeof(gn));
        if (gl == 0 && (strcmp(et_low, "launch_game") == 0 || strcmp(et_low, "game_opened") == 0 ||
                        strcmp(et_low, "running_game_changed") == 0)) {
            gl = extract_json_str(line, len, "name", 4, gn, sizeof(gn));
        }
        if (gl > 0) {
            char gl_low[128];
            to_lower_copy(gn, gl_low, sizeof(gl_low));
            if (strcmp(gl_low, "discord") != 0 && strcmp(gl_low, "unknown") != 0 &&
                strcmp(gl_low, "none") != 0 && strcmp(gl_low, "null") != 0) {
                sm_inc(&ctx->game_counts, gn, gl);
            }
        }
    }

    /* Voice & Calls */
    if (strcmp(et_low, "join_voice_channel") == 0 || strcmp(et_low, "join_call") == 0 ||
        strcmp(et_low, "start_call") == 0 || strcmp(et_low, "call_started") == 0 ||
        strcmp(et_low, "voice_connection_success") == 0) {
        ctx->voice_joins++;
        if (has_epoch) {
            char vkey[64];
            size_t vl = extract_json_str(line, len, "channel_id", 10, vkey, sizeof(vkey));
            if (vl == 0) vl = extract_json_str(line, len, "rtc_connection_id", 17, vkey, sizeof(vkey));
            if (vl == 0) strcpy(vkey, "_default");
            size_t slot = (size_t)(fnv1a(vkey, strlen(vkey)) & (VOICE_SLOTS - 1));
            strncpy(ctx->voice_joins_open[slot].key, vkey, 63);
            ctx->voice_joins_open[slot].key[63] = '\0';
            ctx->voice_joins_open[slot].ts = epoch;
            ctx->voice_joins_open[slot].active = 1;
        }
    } else if (strcmp(et_low, "leave_voice_channel") == 0 || strcmp(et_low, "voice_disconnect") == 0 ||
               strcmp(et_low, "leave_call") == 0 || strcmp(et_low, "call_ended") == 0) {
        ctx->voice_leaves++;
        double dur_sec = -1.0;
        double dv = 0.0;
        if (extract_json_num(line, len, "duration_ms", 11, &dv) && dv > 0) dur_sec = dv / 1000.0;
        else if (extract_json_num(line, len, "duration", 8, &dv) && dv > 0) dur_sec = (dv > 86400.0) ? dv / 1000.0 : dv;
        else if (extract_json_num(line, len, "voice_duration", 14, &dv) && dv > 0) dur_sec = (dv > 86400.0) ? dv / 1000.0 : dv;
        else if (extract_json_num(line, len, "call_duration", 13, &dv) && dv > 0) dur_sec = (dv > 86400.0) ? dv / 1000.0 : dv;
        else if (extract_json_num(line, len, "duration_sec", 12, &dv) && dv > 0) dur_sec = dv;
        else if (has_epoch) {
            char vkey[64];
            size_t vl = extract_json_str(line, len, "channel_id", 10, vkey, sizeof(vkey));
            if (vl == 0) vl = extract_json_str(line, len, "rtc_connection_id", 17, vkey, sizeof(vkey));
            if (vl == 0) strcpy(vkey, "_default");
            size_t slot = (size_t)(fnv1a(vkey, strlen(vkey)) & (VOICE_SLOTS - 1));
            if (ctx->voice_joins_open[slot].active && strcmp(ctx->voice_joins_open[slot].key, vkey) == 0) {
                int64_t delta = epoch - ctx->voice_joins_open[slot].ts;
                ctx->voice_joins_open[slot].active = 0;
                if (delta >= 5 && delta <= 64800) dur_sec = (double)delta;
            }
        }
        if (dur_sec > 0.0 && dur_sec <= 86400.0) {
            ctx->total_voice_sec += dur_sec;
            ctx->timed_voice_sessions++;
            if (dur_sec > ctx->longest_voice_sec) ctx->longest_voice_sec = dur_sec;
        }
    }

    if (strcmp(et_low, "stream_started") == 0 || strcmp(et_low, "video_stream_started") == 0 ||
        strcmp(et_low, "go_live") == 0 || strcmp(et_low, "start_stream") == 0 ||
        strcmp(et_low, "stream_created") == 0) {
        ctx->streams_started++;
    }
    if (strcmp(et_low, "add_reaction") == 0) {
        ctx->reactions_added++;
        char em[64];
        size_t el = extract_json_str(line, len, "emoji_name", 10, em, sizeof(em));
        if (el == 0) el = extract_json_str(line, len, "emoji", 5, em, sizeof(em));
        if (el > 0) sm_inc(&ctx->reacted_emojis, em, el);
    }
    if (strcmp(et_low, "join_guild") == 0 || strcmp(et_low, "guild_joined") == 0) ctx->servers_joined++;
    else if (strcmp(et_low, "leave_guild") == 0 || strcmp(et_low, "guild_left") == 0) ctx->servers_left++;
    else if (strcmp(et_low, "app_opened") == 0 || strcmp(et_low, "application_opened") == 0 ||
             strcmp(et_low, "session_start") == 0) ctx->app_opens++;
    else if (strcmp(et_low, "login_successful") == 0 || strcmp(et_low, "user_login") == 0) ctx->logins++;
}

/* ---------- Dynamic JSON Builder ---------- */

typedef struct {
    char *buf;
    size_t len;
    size_t cap;
} StrBuf;

static void sb_init(StrBuf *sb) {
    sb->cap = 16384;
    sb->len = 0;
    sb->buf = (char *)malloc(sb->cap);
    if (sb->buf) sb->buf[0] = '\0';
}

static void sb_reserve(StrBuf *sb, size_t extra) {
    if (sb->len + extra + 1 <= sb->cap) return;
    while (sb->len + extra + 1 > sb->cap) sb->cap *= 2;
    sb->buf = (char *)realloc(sb->buf, sb->cap);
}

static void sb_puts(StrBuf *sb, const char *s) {
    size_t n = strlen(s);
    sb_reserve(sb, n);
    memcpy(sb->buf + sb->len, s, n + 1);
    sb->len += n;
}

static void sb_put_json_str(StrBuf *sb, const char *s) {
    sb_puts(sb, "\"");
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        char tmp[8];
        if (*p == '"') sb_puts(sb, "\\\"");
        else if (*p == '\\') sb_puts(sb, "\\\\");
        else if (*p < 0x20) {
            snprintf(tmp, sizeof(tmp), "\\u%04x", *p);
            sb_puts(sb, tmp);
        } else {
            sb_reserve(sb, 1);
            sb->buf[sb->len++] = (char)*p;
            sb->buf[sb->len] = '\0';
        }
    }
    sb_puts(sb, "\"");
}

static int cmp_entry_desc(const void *a, const void *b) {
    const StrEntry *ea = (const StrEntry *)a;
    const StrEntry *eb = (const StrEntry *)b;
    if (eb->val > ea->val) return 1;
    if (eb->val < ea->val) return -1;
    return strcmp(ea->key, eb->key);
}

static int cmp_entry_key_asc(const void *a, const void *b) {
    const StrEntry *ea = (const StrEntry *)a;
    const StrEntry *eb = (const StrEntry *)b;
    return strcmp(ea->key, eb->key);
}

static void sb_put_map(StrBuf *sb, const StrMap *m, size_t limit, int sort_by_key) {
    sb_puts(sb, "[");
    if (m->len > 0) {
        StrEntry *arr = (StrEntry *)malloc(m->len * sizeof(StrEntry));
        size_t cnt = 0;
        for (size_t i = 0; i < m->cap; i++) {
            if (m->entries[i].key) arr[cnt++] = m->entries[i];
        }
        qsort(arr, cnt, sizeof(StrEntry), sort_by_key ? cmp_entry_key_asc : cmp_entry_desc);
        size_t take = (limit > 0 && cnt > limit) ? limit : cnt;
        char num[32];
        for (size_t i = 0; i < take; i++) {
            if (i > 0) sb_puts(sb, ",");
            sb_puts(sb, "[");
            sb_put_json_str(sb, arr[i].key);
            snprintf(num, sizeof(num), ",%llu]", (unsigned long long)arr[i].val);
            sb_puts(sb, num);
        }
        free(arr);
    }
    sb_puts(sb, "]");
}

/* ---------- Exported C API ---------- */

EXPORT void *telemetry_create(int tz_offset_minutes) {
    TelemetryCtx *ctx = (TelemetryCtx *)calloc(1, sizeof(TelemetryCtx));
    if (!ctx) return NULL;
    ctx->tz_offset_min = tz_offset_minutes;
    sm_init(&ctx->event_types, 256);
    sm_init(&ctx->by_month, 128);
    sm_init(&ctx->os_counts, 32);
    sm_init(&ctx->client_counts, 32);
    sm_init(&ctx->game_counts, 256);
    sm_init(&ctx->reacted_emojis, 128);
    sm_init(&ctx->country_counts, 64);
    return ctx;
}

EXPORT uint64_t telemetry_feed(void *handle, const char *buf, size_t len, uint64_t max_lines) {
    TelemetryCtx *ctx = (TelemetryCtx *)handle;
    if (!ctx || !buf || len == 0) return 0;
    uint64_t processed = 0;
    const char *p = buf;
    const char *end = buf + len;
    while (p < end) {
        const char *nl = (const char *)memchr(p, '\n', (size_t)(end - p));
        size_t llen = nl ? (size_t)(nl - p) : (size_t)(end - p);
        if (llen > 0 && p[llen - 1] == '\r') llen--;
        if (llen > 0) {
            process_line(ctx, p, llen);
            processed++;
            if (max_lines > 0 && processed >= max_lines) break;
        }
        if (!nl) break;
        p = nl + 1;
    }
    return processed;
}

EXPORT char *telemetry_finish_json(void *handle) {
    TelemetryCtx *ctx = (TelemetryCtx *)handle;
    if (!ctx) return NULL;
    StrBuf sb;
    sb_init(&sb);
    char num[64];

    sb_puts(&sb, "{");
    snprintf(num, sizeof(num), "\"total_events_scanned\":%llu,", (unsigned long long)ctx->total_events);
    sb_puts(&sb, num);

    sb_puts(&sb, "\"summary\":{");
    snprintf(num, sizeof(num), "\"app_opens\":%llu,", (unsigned long long)ctx->app_opens); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"logins\":%llu,", (unsigned long long)ctx->logins); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"voice_joins\":%llu,", (unsigned long long)ctx->voice_joins); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"voice_leaves\":%llu,", (unsigned long long)ctx->voice_leaves); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"total_voice_seconds\":%llu,", (unsigned long long)(ctx->total_voice_sec + 0.5)); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"timed_voice_sessions\":%llu,", (unsigned long long)ctx->timed_voice_sessions); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"longest_voice_seconds\":%llu,", (unsigned long long)(ctx->longest_voice_sec + 0.5)); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"streams_started\":%llu,", (unsigned long long)ctx->streams_started); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"reactions_added\":%llu,", (unsigned long long)ctx->reactions_added); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"servers_joined\":%llu,", (unsigned long long)ctx->servers_joined); sb_puts(&sb, num);
    snprintf(num, sizeof(num), "\"servers_left\":%llu", (unsigned long long)ctx->servers_left); sb_puts(&sb, num);
    sb_puts(&sb, "},");

    sb_puts(&sb, "\"top_games\":"); sb_put_map(&sb, &ctx->game_counts, 25, 0); sb_puts(&sb, ",");
    sb_puts(&sb, "\"os_breakdown\":"); sb_put_map(&sb, &ctx->os_counts, 12, 0); sb_puts(&sb, ",");
    sb_puts(&sb, "\"client_breakdown\":"); sb_put_map(&sb, &ctx->client_counts, 12, 0); sb_puts(&sb, ",");
    sb_puts(&sb, "\"top_reacted_emojis\":"); sb_put_map(&sb, &ctx->reacted_emojis, 20, 0); sb_puts(&sb, ",");
    sb_puts(&sb, "\"countries\":"); sb_put_map(&sb, &ctx->country_counts, 10, 0); sb_puts(&sb, ",");
    sb_puts(&sb, "\"top_event_types\":"); sb_put_map(&sb, &ctx->event_types, 25, 0); sb_puts(&sb, ",");
    sb_puts(&sb, "\"by_month\":"); sb_put_map(&sb, &ctx->by_month, 0, 1); sb_puts(&sb, ",");

    sb_puts(&sb, "\"by_hour\":[");
    for (int i = 0; i < 24; i++) {
        snprintf(num, sizeof(num), "%s%llu", i ? "," : "", (unsigned long long)ctx->by_hour[i]);
        sb_puts(&sb, num);
    }
    sb_puts(&sb, "],\"by_weekday\":[");
    for (int i = 0; i < 7; i++) {
        snprintf(num, sizeof(num), "%s%llu", i ? "," : "", (unsigned long long)ctx->by_weekday[i]);
        sb_puts(&sb, num);
    }
    sb_puts(&sb, "]}");
    return sb.buf;
}

EXPORT void telemetry_free_str(char *s) {
    free(s);
}

EXPORT void telemetry_destroy(void *handle) {
    TelemetryCtx *ctx = (TelemetryCtx *)handle;
    if (!ctx) return;
    sm_free(&ctx->event_types);
    sm_free(&ctx->by_month);
    sm_free(&ctx->os_counts);
    sm_free(&ctx->client_counts);
    sm_free(&ctx->game_counts);
    sm_free(&ctx->reacted_emojis);
    sm_free(&ctx->country_counts);
    free(ctx);
}
