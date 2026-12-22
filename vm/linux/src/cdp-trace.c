// cdp-trace: writes what the browser's tabs do to a serial port, which QEMU
// saves as cdp.log, so the host needs no CDP connection of its own. It is in C
// because the guest has no script runtime. Based on
// github.com/remotebrowser/browser-trace.
//
// One JSON object per line, with "event", "time" (UTC), and these keys:
//   connected, disconnected
//   tab-opened tab url
//   navigation tab status url
//   redirect tab status from to
//   navigation-failed tab frame (main or iframe) error url
//   url-changed tab url
//   tab-crashed tab status code
//   tab-closed tab
//   recording-started, recording-stopped
//   net-usage rx tx (the VM's internet bytes so far, from net-usage.service)
// Strings keep the browser's JSON escapes, so no JSON encoder is needed here.
// A cut string is listed in "truncated", e.g. "truncated":["url"].
//
// While the host's recording flag says "on", it also records each tab with a
// screencast, to a second port that QEMU saves as screencast.rec. That port
// has only frames, each a line of JSON with "tab", "ts" (when the browser
// drew it, in seconds), and "bytes", then the JPEG, "bytes" long, and a
// newline. The JPEG is raw, as base64 would make it a third bigger. The
// events above say when the recording and each tab end.
// For strcasestr and memmem.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

// The browser serves CDP on the guest's loopback only (browser.env).
#define CDP_PORT 9221
// The host writes "on" or "off" here through the guest agent (src/vm/recording.js).
#ifndef RECORDING_FLAG
#define RECORDING_FLAG "/etc/remotebrowser/recording"
#endif
#define RECORDING_CHECK_MS 200
// net-usage.service writes "<rx> <tx>" here every few seconds.
#ifndef NET_USAGE_FILE
#define NET_USAGE_FILE "/run/net-usage/bytes"
#endif
#define NET_USAGE_CHECK_MS 1000
// The browser's own JPEG quality, 80, and the JPEG is kept as it sends it.
#define SCREENCAST_PARAMS "{\"format\":\"jpeg\",\"maxWidth\":1920,\"maxHeight\":1080}"
// A larger message, e.g. one with huge headers, is skipped.
#define MESSAGE_MAX (64u << 20)
#define ID_MAX 64
// Enough for the documents that load at the same time.
#define REQUESTS 256

typedef struct {
  const char *p;
  size_t n;
} span;

// A few JSON helpers, enough for CDP messages. Strings stay escaped.

static const char *skip_ws(const char *p, const char *end) {
  while (p < end && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
  return p;
}

// p is at the opening quote.
static const char *skip_string(const char *p, const char *end) {
  for (p++; p < end; p++) {
    if (*p == '\\') {
      p++;
    } else if (*p == '"') {
      return p + 1;
    }
  }
  return NULL;
}

static const char *skip_value(const char *p, const char *end) {
  if (p >= end) return NULL;
  if (*p == '"') return skip_string(p, end);
  if (*p == '{' || *p == '[') {
    int depth = 0;
    while (p < end) {
      if (*p == '"') {
        p = skip_string(p, end);
        if (!p) return NULL;
        continue;
      }
      if (*p == '{' || *p == '[') {
        depth++;
      } else if ((*p == '}' || *p == ']') && --depth == 0) {
        return p + 1;
      }
      p++;
    }
    return NULL;
  }
  while (p < end && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\n' && *p != '\r' && *p != '\t') p++;
  return p;
}

static int member(span obj, const char *key, size_t key_len, span *out) {
  const char *end = obj.p + obj.n;
  const char *p = skip_ws(obj.p, end);
  if (p >= end || *p != '{') return 0;
  p++;
  for (;;) {
    p = skip_ws(p, end);
    if (p >= end || *p != '"') return 0;
    const char *name = p + 1;
    p = skip_string(p, end);
    if (!p) return 0;
    size_t name_len = (size_t)(p - 1 - name);
    p = skip_ws(p, end);
    if (p >= end || *p != ':') return 0;
    p = skip_ws(p + 1, end);
    const char *value_end = skip_value(p, end);
    if (!value_end) return 0;
    if (name_len == key_len && memcmp(name, key, key_len) == 0) {
      *out = (span){p, (size_t)(value_end - p)};
      return 1;
    }
    p = skip_ws(value_end, end);
    if (p >= end || *p != ',') return 0;
    p++;
  }
}

// The value at a dotted path, e.g. "params.targetInfo.url".
static int get(span obj, const char *path, span *out) {
  for (;;) {
    const char *dot = strchr(path, '.');
    size_t len = dot ? (size_t)(dot - path) : strlen(path);
    if (!member(obj, path, len, &obj)) return 0;
    if (!dot) {
      *out = obj;
      return 1;
    }
    path = dot + 1;
  }
}

static span get_string(span obj, const char *path) {
  span v;
  if (!get(obj, path, &v) || v.n < 2 || v.p[0] != '"') return (span){"", 0};
  return (span){v.p + 1, v.n - 2};
}

static int is(span s, const char *text) { return s.n == strlen(text) && memcmp(s.p, text, s.n) == 0; }

static int get_true(span obj, const char *path) {
  span v;
  return get(obj, path, &v) && is(v, "true");
}

static long get_number(span obj, const char *path) {
  span v;
  char text[32];
  if (!get(obj, path, &v) || v.n >= sizeof text) return 0;
  memcpy(text, v.p, v.n);
  text[v.n] = 0;
  return strtol(text, NULL, 10);
}

// CDP ids go back into the JSON of commands, so only plain ones are kept.
static int copy_id(char dst[ID_MAX], span s) {
  if (s.n == 0 || s.n >= ID_MAX) return 0;
  for (size_t i = 0; i < s.n; i++) {
    char c = s.p[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-' || c == '_' || c == '.')) {
      return 0;
    }
  }
  memcpy(dst, s.p, s.n);
  dst[s.n] = 0;
  return 1;
}

static span text(const char *s) { return (span){s, strlen(s)}; }

// The log lines.

// Keeps each line small, even for long data: URLs.
#define TEXT_MAX 1024

static const char *truncated[4];
static size_t truncated_count;

// The time now in UTC, e.g. 2026-11-06T00:02:38.217Z.
static void now_utc(char when[48]) {
  struct timespec now;
  struct tm tm;
  char seconds[24];
  clock_gettime(CLOCK_REALTIME, &now);
  gmtime_r(&now.tv_sec, &tm);
  strftime(seconds, sizeof seconds, "%Y-%m-%dT%H:%M:%S", &tm);
  snprintf(when, 48, "%s.%03ldZ", seconds, now.tv_nsec / 1000000);
}

static void begin(const char *event) {
  char when[48];
  now_utc(when);
  printf("{\"event\":\"%s\",\"time\":\"%s\"", event, when);
  truncated_count = 0;
}

// So a cut never splits an escape, or a surrogate pair (e.g. an emoji).
static size_t token_len(const char *p, const char *end) {
  if (*p == '\\') {
    if (end - p < 2 || p[1] != 'u') return 2;
    int high = end - p >= 6 && (p[2] == 'd' || p[2] == 'D') && p[3] && strchr("89abAB", p[3]);
    return high && end - p >= 8 && p[6] == '\\' && p[7] == 'u' ? 12 : 6;
  }
  size_t n = 1;
  while (p + n < end && ((unsigned char)p[n] & 0xc0) == 0x80) n++;
  return n;
}

static void field(const char *name, span value) {
  const char *end = value.p + value.n;
  size_t n = 0;
  while (n < value.n) {
    size_t len = token_len(value.p + n, end);
    if (n + len > TEXT_MAX || n + len > value.n) break;
    n += len;
  }
  printf(",\"%s\":\"", name);
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)value.p[i];
    putchar(c < 0x20 || c == 0x7f ? '?' : c);
  }
  putchar('"');
  if (n < value.n && truncated_count < sizeof truncated / sizeof *truncated) truncated[truncated_count++] = name;
}

static void number(const char *name, long value) { printf(",\"%s\":%ld", name, value); }


static void end(void) {
  if (truncated_count > 0) {
    fputs(",\"truncated\":[", stdout);
    for (size_t i = 0; i < truncated_count; i++) printf("%s\"%s\"", i ? "," : "", truncated[i]);
    putchar(']');
  }
  fputs("}\n", stdout);
  fflush(stdout);
}

static void note(const char *event) {
  begin(event);
  end();
}

// The recording.

// Opened by systemd (OpenFile=), as the dynamic user may not open the port.
static int screencast_fd = -1;
// As the flag said at the last check.
static int recording;

static int listen_fd(const char *name) {
  const char *pid = getenv("LISTEN_PID"), *count = getenv("LISTEN_FDS"), *names = getenv("LISTEN_FDNAMES");
  if (!pid || !count || !names || strtol(pid, NULL, 10) != (long)getpid()) return -1;
  long n = strtol(count, NULL, 10);
  size_t len = strlen(name);
  for (long i = 0; i < n; i++) {
    const char *colon = strchr(names, ':');
    size_t name_len = colon ? (size_t)(colon - names) : strlen(names);
    if (name_len == len && memcmp(names, name, len) == 0) return 3 + (int)i;
    if (!colon) break;
    names = colon + 1;
  }
  return -1;
}

static int is_number(span v) {
  if (v.n == 0 || v.n >= 32) return 0;
  for (size_t i = 0; i < v.n; i++) {
    if (!strchr("0123456789.eE+-", v.p[i])) return 0;
  }
  return 1;
}

static int write_all(int fd, const void *data, size_t len);

static const span none = {"", 0};

static int base64_value(unsigned char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

// out must hold in.n / 4 * 3 bytes. Returns -1 if in is not base64.
static long base64_decode(span in, unsigned char *out) {
  size_t n = in.n;
  if (n == 0 || n % 4) return -1;
  size_t pad = in.p[n - 1] == '=' ? (in.p[n - 2] == '=' ? 2 : 1) : 0;
  size_t len = 0;
  for (size_t i = 0; i < n; i += 4) {
    unsigned long bits = 0;
    for (size_t j = 0; j < 4; j++) {
      int v = i + j >= n - pad ? 0 : base64_value((unsigned char)in.p[i + j]);
      if (v < 0) return -1;
      bits = bits << 6 | (unsigned long)v;
    }
    out[len++] = (unsigned char)(bits >> 16);
    out[len++] = (unsigned char)(bits >> 8);
    out[len++] = (unsigned char)bits;
  }
  return (long)(len - pad);
}

// A single write keeps the frame whole. A failed write ends only the recording.
static void port_frame(const char *target, span ts, span data) {
  if (screencast_fd < 0 || data.n == 0) return;
  // The header, with room for the size, which comes after decoding.
  size_t room = 128 + ID_MAX + ts.n;
  char *record = malloc(room + data.n / 4 * 3 + 1);
  if (!record) return;
  unsigned char *jpeg = (unsigned char *)record + room;
  long bytes = base64_decode(data, jpeg);
  if (bytes <= 0) {
    free(record);
    return;
  }
  int len;
  if (ts.n) {
    len = snprintf(record, room, "{\"tab\":\"%s\",\"ts\":%.*s,\"bytes\":%ld}\n", target, (int)ts.n, ts.p, bytes);
  } else {
    // The browser may not say when it drew the frame.
    struct timespec now;
    clock_gettime(CLOCK_REALTIME, &now);
    len = snprintf(record, room, "{\"tab\":\"%s\",\"ts\":%ld.%06ld,\"bytes\":%ld}\n", target, (long)now.tv_sec,
                   now.tv_nsec / 1000, bytes);
  }
  if (len < 0 || (size_t)len >= room) {
    free(record);
    return;
  }
  size_t n = (size_t)len;
  memmove(record + n, jpeg, (size_t)bytes);
  n += (size_t)bytes;
  record[n++] = '\n';
  if (write_all(screencast_fd, record, n)) {
    close(screencast_fd);
    screencast_fd = -1;
  }
  free(record);
}

// The connection.

static void random_bytes(void *buf, size_t len) {
  if (getrandom(buf, len, 0) != (ssize_t)len) {
    // Only for the WebSocket key and masks, which need no secrecy here.
    for (size_t i = 0; i < len; i++) ((unsigned char *)buf)[i] = (unsigned char)rand();
  }
}

static int write_all(int fd, const void *data, size_t len) {
  const char *p = data;
  while (len > 0) {
    ssize_t n = write(fd, p, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    p += n;
    len -= (size_t)n;
  }
  return 0;
}

static int connect_cdp(void) {
  int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  struct sockaddr_in addr = {.sin_family = AF_INET, .sin_port = htons(CDP_PORT)};
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0) {
    close(fd);
    return -1;
  }
  return fd;
}

typedef struct {
  int fd;
  unsigned char buf[65536];
  size_t start, end;
} reader;

// Reads n bytes into dst, or skips them when dst is NULL.
static int read_exact(reader *r, void *dst, size_t n) {
  unsigned char *out = dst;
  while (n > 0) {
    if (r->start == r->end) {
      ssize_t got = read(r->fd, r->buf, sizeof r->buf);
      if (got < 0 && errno == EINTR) continue;
      if (got <= 0) return -1;
      r->start = 0;
      r->end = (size_t)got;
    }
    size_t take = r->end - r->start < n ? r->end - r->start : n;
    if (out) {
      memcpy(out, r->buf + r->start, take);
      out += take;
    }
    r->start += take;
    n -= take;
  }
  return 0;
}

// The path of the browser's own WebSocket, e.g. /devtools/browser/<id>.
static int browser_path(char *path, size_t size) {
  int fd = connect_cdp();
  if (fd < 0) return -1;
  char request[128];
  int len = snprintf(request, sizeof request,
                     "GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nConnection: close\r\n\r\n", CDP_PORT);
  static char response[16384];
  size_t got = 0;
  const char *body = NULL;
  size_t body_len = 0;
  if (write_all(fd, request, (size_t)len) == 0) {
    // The browser may keep the connection open, so the body ends at its length.
    while (got < sizeof response - 1) {
      ssize_t n = read(fd, response + got, sizeof response - 1 - got);
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0) break;
      got += (size_t)n;
      response[got] = 0;
      if (!body) {
        char *headers_end = strstr(response, "\r\n\r\n");
        if (!headers_end) continue;
        body = headers_end + 4;
        char *length = strcasestr(response, "\r\nContent-Length:");
        if (!length || length > headers_end) break;
        body_len = strtoul(length + 17, NULL, 10);
      }
      if ((size_t)(response + got - body) >= body_len) break;
    }
  }
  close(fd);
  if (!body || (size_t)(response + got - body) < body_len) return -1;
  span url = get_string((span){body, body_len}, "webSocketDebuggerUrl");
  const char *start = memmem(url.p, url.n, "/devtools/", 10);
  if (!start) return -1;
  span rest = {start, (size_t)(url.p + url.n - start)};
  if (rest.n >= size) return -1;
  for (size_t i = 0; i < rest.n; i++) {
    if (rest.p[i] <= ' ' || rest.p[i] == '\\' || rest.p[i] == 0x7f) return -1;
  }
  memcpy(path, rest.p, rest.n);
  path[rest.n] = 0;
  return 0;
}

static void base64(const unsigned char *in, size_t len, char *out) {
  static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t i = 0;
  for (; i + 2 < len; i += 3) {
    *out++ = digits[in[i] >> 2];
    *out++ = digits[(in[i] & 3) << 4 | in[i + 1] >> 4];
    *out++ = digits[(in[i + 1] & 15) << 2 | in[i + 2] >> 6];
    *out++ = digits[in[i + 2] & 63];
  }
  if (i < len) {
    *out++ = digits[in[i] >> 2];
    if (i + 1 < len) {
      *out++ = digits[(in[i] & 3) << 4 | in[i + 1] >> 4];
      *out++ = digits[(in[i + 1] & 15) << 2];
    } else {
      *out++ = digits[(in[i] & 3) << 4];
      *out++ = '=';
    }
    *out++ = '=';
  }
  *out = 0;
}

static int ws_open(reader *r, const char *path) {
  int fd = connect_cdp();
  if (fd < 0) return -1;
  unsigned char nonce[16];
  char key[25];
  random_bytes(nonce, sizeof nonce);
  base64(nonce, sizeof nonce, key);
  char request[512];
  int len = snprintf(request, sizeof request,
                     "GET %s HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                     "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
                     path, CDP_PORT, key);
  if (len < 0 || (size_t)len >= sizeof request || write_all(fd, request, (size_t)len)) {
    close(fd);
    return -1;
  }
  r->fd = fd;
  r->start = r->end = 0;
  // The frames may follow the headers in the same read.
  for (;;) {
    unsigned char *headers_end = memmem(r->buf, r->end, "\r\n\r\n", 4);
    if (headers_end) {
      if (r->end < 12 || memcmp(r->buf, "HTTP/1.1 101", 12) != 0) break;
      r->start = (size_t)(headers_end + 4 - r->buf);
      return 0;
    }
    if (r->end >= sizeof r->buf) break;
    ssize_t n = read(fd, r->buf + r->end, sizeof r->buf - r->end);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    r->end += (size_t)n;
  }
  close(fd);
  return -1;
}

static int ws_send(int fd, int opcode, const void *data, size_t len) {
  unsigned char head[14];
  size_t h = 0;
  head[h++] = (unsigned char)(0x80 | opcode);
  if (len < 126) {
    head[h++] = (unsigned char)(0x80 | len);
  } else if (len < 65536) {
    head[h++] = 0x80 | 126;
    head[h++] = (unsigned char)(len >> 8);
    head[h++] = (unsigned char)len;
  } else {
    head[h++] = 0x80 | 127;
    for (int i = 7; i >= 0; i--) head[h++] = (unsigned char)((uint64_t)len >> (8 * i));
  }
  // A client must mask what it sends.
  unsigned char *mask = head + h;
  random_bytes(mask, 4);
  h += 4;
  unsigned char *frame = malloc(h + len);
  if (!frame) return -1;
  memcpy(frame, head, h);
  for (size_t i = 0; i < len; i++) frame[h + i] = ((const unsigned char *)data)[i] ^ mask[i % 4];
  int result = write_all(fd, frame, h + len);
  free(frame);
  return result;
}

typedef struct {
  char *data;
  size_t len, cap;
  int too_big;
} message;

// Reads the next message, and answers pings on the way.
static int ws_recv(reader *r, message *m) {
  m->len = 0;
  m->too_big = 0;
  for (;;) {
    unsigned char h[2];
    if (read_exact(r, h, 2)) return -1;
    int fin = h[0] & 0x80, opcode = h[0] & 0x0f;
    uint64_t len = h[1] & 0x7f;
    if (len == 126) {
      unsigned char b[2];
      if (read_exact(r, b, 2)) return -1;
      len = (uint64_t)b[0] << 8 | b[1];
    } else if (len == 127) {
      unsigned char b[8];
      if (read_exact(r, b, 8)) return -1;
      len = 0;
      for (int i = 0; i < 8; i++) len = len << 8 | b[i];
    }
    unsigned char mask[4] = {0};
    if ((h[1] & 0x80) && read_exact(r, mask, 4)) return -1;
    if (opcode >= 0x8) {
      unsigned char payload[125];
      if (len > sizeof payload || read_exact(r, payload, (size_t)len)) return -1;
      for (size_t i = 0; i < len; i++) payload[i] ^= mask[i % 4];
      if (opcode == 0x8) return -1;
      if (opcode == 0x9 && ws_send(r->fd, 0xa, payload, (size_t)len)) return -1;
      continue;
    }
    if (m->too_big || len > MESSAGE_MAX - m->len) {
      m->too_big = 1;
      if (read_exact(r, NULL, (size_t)len)) return -1;
    } else {
      if (m->len + len > m->cap) {
        size_t cap = m->cap ? m->cap : 65536;
        while (cap < m->len + len) cap *= 2;
        char *data = realloc(m->data, cap);
        if (!data) return -1;
        m->data = data;
        m->cap = cap;
      }
      if (read_exact(r, m->data + m->len, (size_t)len)) return -1;
      for (size_t i = 0; i < len; i++) m->data[m->len + i] ^= mask[i % 4];
      m->len += len;
    }
    if (fin) return 0;
  }
}

static int command(int fd, const char *session, const char *method, const char *params) {
  static int next_id;
  char json[512];
  int len;
  if (session) {
    len = snprintf(json, sizeof json, "{\"id\":%d,\"sessionId\":\"%s\",\"method\":\"%s\",\"params\":%s}", ++next_id,
                   session, method, params);
  } else {
    len = snprintf(json, sizeof json, "{\"id\":%d,\"method\":\"%s\",\"params\":%s}", ++next_id, method, params);
  }
  if (len < 0 || (size_t)len >= sizeof json) return -1;
  return ws_send(fd, 0x1, json, (size_t)len);
}

// What the trace keeps: the attached tabs, and the documents they load.

typedef struct {
  char session[ID_MAX];
  char target[ID_MAX];
} tab;

static tab *tabs;
static size_t tab_count, tab_cap;

typedef struct {
  char session[ID_MAX];
  char id[ID_MAX];
  int main_frame;
  char url[TEXT_MAX + 1];
  size_t url_len;
} request;

// The oldest one makes room for a new one.
static request requests[REQUESTS];
static size_t next_request;

static tab *find_tab(span session) {
  for (size_t i = 0; i < tab_count; i++) {
    if (is(session, tabs[i].session)) return &tabs[i];
  }
  return NULL;
}

static tab *find_target(span target) {
  for (size_t i = 0; i < tab_count; i++) {
    if (is(target, tabs[i].target)) return &tabs[i];
  }
  return NULL;
}

static request *find_request(const char *session, span id) {
  for (size_t i = 0; i < REQUESTS; i++) {
    if (requests[i].session[0] && strcmp(requests[i].session, session) == 0 && is(id, requests[i].id)) {
      return &requests[i];
    }
  }
  return NULL;
}

static void forget_session(const char *session) {
  for (size_t i = 0; i < REQUESTS; i++) {
    if (strcmp(requests[i].session, session) == 0) requests[i].session[0] = 0;
  }
}

static void attached(int fd, span params) {
  char session[ID_MAX], target[ID_MAX];
  if (!copy_id(session, get_string(params, "sessionId"))) return;
  if (is(get_string(params, "targetInfo.type"), "page") && copy_id(target, get_string(params, "targetInfo.targetId"))) {
    if (tab_count == tab_cap) {
      size_t cap = tab_cap ? tab_cap * 2 : 16;
      tab *grown = realloc(tabs, cap * sizeof *tabs);
      if (grown) {
        tabs = grown;
        tab_cap = cap;
      }
    }
    if (tab_count < tab_cap) {
      strcpy(tabs[tab_count].session, session);
      strcpy(tabs[tab_count].target, target);
      tab_count++;
      command(fd, session, "Network.enable", "{}");
      // Needed to see URL changes within a page.
      command(fd, session, "Page.enable", "{}");
      // Before the tab runs, so its first paint is in the recording.
      if (recording) command(fd, session, "Page.startScreencast", SCREENCAST_PARAMS);
    }
  }
  // Each new target waits for this, so its first navigation is in the trace.
  command(fd, session, "Runtime.runIfWaitingForDebugger", "{}");
}

static void detached(span params) {
  tab *t = find_tab(get_string(params, "sessionId"));
  if (!t) return;
  begin("tab-closed");
  field("tab", text(t->target));
  // The host finishes the tab's video on it.
  end();
  forget_session(t->session);
  *t = tabs[--tab_count];
}

// Starts or stops the screencast of every tab when the flag changes.
static void check_recording(int fd) {
  static struct timespec last;
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  long elapsed_ms = (now.tv_sec - last.tv_sec) * 1000 + (now.tv_nsec - last.tv_nsec) / 1000000;
  if (elapsed_ms < RECORDING_CHECK_MS) return;
  last = now;
  char flag[4] = {0};
  int flag_fd = open(RECORDING_FLAG, O_RDONLY | O_CLOEXEC);
  if (flag_fd >= 0) {
    if (read(flag_fd, flag, sizeof flag - 1) < 0) flag[0] = 0;
    close(flag_fd);
  }
  int on = screencast_fd >= 0 && flag[0] == 'o' && flag[1] == 'n' && (flag[2] == 0 || flag[2] == '\n');
  if (on == recording) return;
  recording = on;
  note(on ? "recording-started" : "recording-stopped");
  for (size_t i = 0; i < tab_count; i++) {
    command(fd, tabs[i].session, on ? "Page.startScreencast" : "Page.stopScreencast", on ? SCREENCAST_PARAMS : "{}");
  }
}

// Only a change makes a line, to keep idle VMs out of cdp.log; the host adds up deltas, so a lost line is harmless.
static void check_net_usage(void) {
  static struct timespec last;
  static unsigned long long last_rx, last_tx;
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  long elapsed_ms = (now.tv_sec - last.tv_sec) * 1000 + (now.tv_nsec - last.tv_nsec) / 1000000;
  if (elapsed_ms < NET_USAGE_CHECK_MS) return;
  last = now;
  char buf[64] = {0};
  int usage_fd = open(NET_USAGE_FILE, O_RDONLY | O_CLOEXEC);
  if (usage_fd < 0) return;
  ssize_t n = read(usage_fd, buf, sizeof buf - 1);
  close(usage_fd);
  unsigned long long rx, tx;
  char after;
  if (n <= 0 || sscanf(buf, "%llu %llu%c", &rx, &tx, &after) != 3 || after != '\n') return;
  if (rx == last_rx && tx == last_tx) return;
  last_rx = rx;
  last_tx = tx;
  begin("net-usage");
  printf(",\"rx\":%llu,\"tx\":%llu", rx, tx);
  end();
}

// The browser waits for the ack, so a slow port only slows the frames, never queues them.
static void screencast_frame(int fd, tab *t, span params) {
  span ack, ts;
  if (!get(params, "sessionId", &ack) || !is_number(ack)) return;
  if (recording) {
    if (!get(params, "metadata.timestamp", &ts) || !is_number(ts)) ts = none;
    port_frame(t->target, ts, get_string(params, "data"));
  }
  char json[64];
  snprintf(json, sizeof json, "{\"sessionId\":%.*s}", (int)ack.n, ack.p);
  command(fd, t->session, "Page.screencastFrameAck", json);
}

static void request_sent(tab *t, span params) {
  if (!is(get_string(params, "type"), "Document")) return;
  span id = get_string(params, "requestId");
  // A redirect sends the same request again, to the new URL.
  request *req = find_request(t->session, id);
  if (!req) {
    req = &requests[next_request];
    next_request = (next_request + 1) % REQUESTS;
    if (!copy_id(req->id, id)) {
      req->session[0] = 0;
      return;
    }
    strcpy(req->session, t->session);
  }
  req->main_frame = is(get_string(params, "frameId"), t->target);
  span url = get_string(params, "request.url");
  span redirect;
  if (req->main_frame && get(params, "redirectResponse", &redirect)) {
    begin("redirect");
    field("tab", text(t->target));
    number("status", get_number(redirect, "status"));
    field("from", get_string(redirect, "url"));
    field("to", url);
    end();
  }
  req->url_len = url.n > TEXT_MAX + 1 ? TEXT_MAX + 1 : url.n;
  memcpy(req->url, url.p, req->url_len);
}

// The main frame of a tab has the id of its target.
static void response_received(tab *t, span params) {
  if (!is(get_string(params, "type"), "Document")) return;
  request *req = find_request(t->session, get_string(params, "requestId"));
  if (req) req->session[0] = 0;
  if (!is(get_string(params, "frameId"), t->target)) return;
  begin("navigation");
  field("tab", text(t->target));
  number("status", get_number(params, "response.status"));
  field("url", get_string(params, "response.url"));
  end();
}

// DNS, proxy, and TLS errors end here, with no response.
static void loading_failed(tab *t, span params) {
  request *req = find_request(t->session, get_string(params, "requestId"));
  if (!req) return;
  req->session[0] = 0;
  // Stopped on purpose, e.g. by another navigation.
  if (get_true(params, "canceled")) return;
  begin("navigation-failed");
  field("tab", text(t->target));
  field("frame", text(req->main_frame ? "main" : "iframe"));
  field("error", get_string(params, "errorText"));
  field("url", (span){req->url, req->url_len});
  end();
}

// E.g. history.pushState, or a link to a #fragment, with no new document.
static void url_changed(tab *t, span params) {
  if (!is(get_string(params, "frameId"), t->target)) return;
  begin("url-changed");
  field("tab", text(t->target));
  field("url", get_string(params, "url"));
  end();
}

// E.g. out of memory. The tab stays open, with nothing in it.
static void crashed(span params) {
  tab *t = find_target(get_string(params, "targetId"));
  if (!t) return;
  begin("tab-crashed");
  field("tab", text(t->target));
  field("status", get_string(params, "status"));
  number("code", get_number(params, "errorCode"));
  end();
}

static void handle(int fd, span msg) {
  span method = get_string(msg, "method");
  span params;
  if (method.n == 0 || !get(msg, "params", &params)) return;
  if (is(method, "Target.targetCreated")) {
    if (is(get_string(params, "targetInfo.type"), "page")) {
      begin("tab-opened");
      field("tab", get_string(params, "targetInfo.targetId"));
      field("url", get_string(params, "targetInfo.url"));
      end();
    }
  } else if (is(method, "Target.attachedToTarget")) {
    attached(fd, params);
  } else if (is(method, "Target.detachedFromTarget")) {
    detached(params);
  } else if (is(method, "Target.targetCrashed")) {
    crashed(params);
  } else {
    tab *t = find_tab(get_string(msg, "sessionId"));
    if (!t) return;
    if (is(method, "Network.requestWillBeSent")) {
      request_sent(t, params);
    } else if (is(method, "Network.responseReceived")) {
      response_received(t, params);
    } else if (is(method, "Network.loadingFailed")) {
      loading_failed(t, params);
    } else if (is(method, "Page.navigatedWithinDocument")) {
      url_changed(t, params);
    } else if (is(method, "Page.screencastFrame")) {
      screencast_frame(fd, t, params);
    }
  }
}

// One connection, until the browser goes away.
static void trace(void) {
  static reader r;
  static message m;
  char path[256];
  if (browser_path(path, sizeof path) || ws_open(&r, path)) return;
  // waitForDebuggerOnStart holds each new tab until attached() has enabled
  // the network events for it.
  if (command(r.fd, NULL, "Target.setDiscoverTargets", "{\"discover\":true}") == 0 &&
      command(r.fd, NULL, "Target.setAutoAttach", "{\"autoAttach\":true,\"waitForDebuggerOnStart\":true,\"flatten\":true}") == 0) {
    note("connected");
    for (;;) {
      check_recording(r.fd);
      check_net_usage();
      // Waits with a limit, so the flag is checked on a quiet browser too.
      if (r.start == r.end) {
        struct pollfd p = {.fd = r.fd, .events = POLLIN};
        int ready = poll(&p, 1, RECORDING_CHECK_MS);
        if (ready == 0 || (ready < 0 && errno == EINTR)) continue;
      }
      if (ws_recv(&r, &m)) break;
      if (!m.too_big) handle(r.fd, (span){m.data, m.len});
    }
    note("disconnected");
  }
  // The tabs are gone, so their videos end. The next connection resumes if the flag is on.
  if (recording) note("recording-stopped");
  recording = 0;
  close(r.fd);
  tab_count = 0;
  memset(requests, 0, sizeof requests);
}

int main(void) {
  // A write to a closed socket must fail, not kill the trace.
  signal(SIGPIPE, SIG_IGN);
  srand((unsigned)time(NULL) ^ (unsigned)getpid());
  screencast_fd = listen_fd("screencast");
  // The browser may start later, or restart. Soon after it is up, the host
  // may open a tab, whose first requests come before the trace is attached.
  const struct timespec retry = {.tv_nsec = 200 * 1000000};
  for (;;) {
    trace();
    nanosleep(&retry, NULL);
  }
}
