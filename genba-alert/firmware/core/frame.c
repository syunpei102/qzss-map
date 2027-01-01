#include "frame.h"
#include <string.h>

// ---- SHA-256 (FIPS 180-4)
typedef struct { uint32_t h[8]; uint8_t buf[64]; uint64_t n; } sha;
static const uint32_t K[64] = {
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2};
#define R(x, n) ((x) >> (n) | (x) << (32 - (n)))
static void block(sha *s) {
  uint32_t w[64], v[8];
  for (int i = 0; i < 16; i++) w[i] = (uint32_t)s->buf[4*i] << 24 | s->buf[4*i+1] << 16 | s->buf[4*i+2] << 8 | s->buf[4*i+3];
  for (int i = 16; i < 64; i++) w[i] = w[i-16] + (R(w[i-15],7) ^ R(w[i-15],18) ^ w[i-15] >> 3) + w[i-7] + (R(w[i-2],17) ^ R(w[i-2],19) ^ w[i-2] >> 10);
  memcpy(v, s->h, 32);
  for (int i = 0; i < 64; i++) {
    uint32_t a = v[7] + (R(v[4],6) ^ R(v[4],11) ^ R(v[4],25)) + ((v[4] & v[5]) ^ (~v[4] & v[6])) + K[i] + w[i];
    uint32_t b = (R(v[0],2) ^ R(v[0],13) ^ R(v[0],22)) + ((v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]));
    memmove(v + 1, v, 28); v[4] += a; v[0] = a + b;
  }
  for (int i = 0; i < 8; i++) s->h[i] += v[i];
}
static void add(sha *s, const uint8_t *p, size_t n) {
  while (n--) { s->buf[s->n++ % 64] = *p++; if (s->n % 64 == 0) block(s); }
}
static void start(sha *s) {
  static const uint32_t h[8] = {0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19};
  memcpy(s->h, h, 32); s->n = 0;
}
static void finish(sha *s, uint8_t out[32]) {
  uint64_t bits = s->n * 8; uint8_t b = 0x80;
  do { add(s, &b, 1); b = 0; } while (s->n % 64 != 56);
  uint8_t len[8]; for (int i = 0; i < 8; i++) len[i] = bits >> (56 - 8 * i);
  add(s, len, 8);
  for (int i = 0; i < 32; i++) out[i] = s->h[i / 4] >> (24 - 8 * (i % 4));
}
void ga_hmac(const uint8_t key[GA_KEY], const uint8_t *data, size_t len, uint8_t out[32]) {
  uint8_t pad[64]; sha s;
  for (int o = 0; o < 2; o++) {
    for (int i = 0; i < 64; i++) pad[i] = (i < GA_KEY ? key[i] : 0) ^ (o ? 0x5c : 0x36);
    start(&s); add(&s, pad, 64);
    if (o) add(&s, out, 32); else add(&s, data, len);
    finish(&s, out);
  }
}

// ---- 電文
size_t ga_seal(uint8_t *out, const uint8_t key[GA_KEY], uint8_t type, uint8_t site, uint8_t sender,
               uint32_t ctr, const uint8_t *body, size_t len) {
  if (len > GA_MAX - GA_HEAD - GA_TAG) return 0;
  out[0] = 0x10 | type; out[1] = site; out[2] = sender;
  for (int i = 0; i < 4; i++) out[3 + i] = ctr >> (8 * i);
  if (len) memcpy(out + GA_HEAD, body, len);
  uint8_t mac[32]; ga_hmac(key, out, GA_HEAD + len, mac);
  memcpy(out + GA_HEAD + len, mac, GA_TAG);
  return GA_HEAD + len + GA_TAG;
}
bool ga_open(ga_frame *f, const uint8_t key[GA_KEY], uint8_t site, const uint8_t *d, size_t len) {
  if (len < GA_HEAD + GA_TAG || len > GA_MAX || d[0] >> 4 != 1 || d[1] != site) return false;
  uint8_t mac[32], diff = 0; ga_hmac(key, d, len - GA_TAG, mac);
  for (int i = 0; i < GA_TAG; i++) diff |= mac[i] ^ d[len - GA_TAG + i];
  if (diff) return false;
  *f = (ga_frame){d[0] & 15, d[1], d[2], (uint32_t)d[3] | d[4] << 8 | d[5] << 16 | (uint32_t)d[6] << 24,
                  d + GA_HEAD, len - GA_HEAD - GA_TAG};
  return true;
}
bool ga_fresh(ga_window *w, uint32_t ctr) {
  if (ctr > w->last) {
    uint32_t up = ctr - w->last;
    w->seen = up < 32 ? w->seen << up | 1u : 1u; w->last = ctr; return true;
  }
  uint32_t back = w->last - ctr;
  if (back >= 32 || w->seen >> back & 1) return false;
  w->seen |= 1u << back; return true;
}
bool ga_read_alert(ga_alert *a, const ga_frame *f) {
  if (f->len < 9 || f->len > 8 + GA_MAP) return false;
  const uint8_t *b = f->body;
  *a = (ga_alert){.alert = ga_u16(b), .elapsed = ga_u16(b + 5), .kind = b[2], .flags = b[3], .round = b[4],
                  .relays = b[7], .map_len = f->len - 8};
  memcpy(a->map, b + 8, a->map_len);
  return a->alert && a->kind >= 1 && a->kind <= GA_KINDS && a->relays <= GA_RELAYS;
}
size_t ga_write_alert(uint8_t *b, const ga_alert *a) {
  b[0] = a->alert; b[1] = a->alert >> 8; b[2] = a->kind; b[3] = a->flags; b[4] = a->round;
  b[5] = a->elapsed; b[6] = a->elapsed >> 8; b[7] = a->relays;
  memcpy(b + 8, a->map, a->map_len);
  return 8 + a->map_len;
}
bool ga_bit(const uint8_t *map, size_t len, uint8_t t) {
  return t && (size_t)(t - 1) / 8 < len && map[(t - 1) / 8] >> ((t - 1) % 8) & 1;
}
int ga_rank(const uint8_t *map, size_t len, uint8_t t) {
  if (!ga_bit(map, len, t)) return -1;
  int n = 0; for (int i = 1; i < t; i++) n += ga_bit(map, len, i);
  return n;
}
int ga_count(const uint8_t *map, size_t len) {
  int n = 0; for (size_t i = 1; i <= len * 8; i++) n += ga_bit(map, len, i);
  return n;
}
int ga_passes(int relays) { return relays ? 2 : 3; }
uint32_t ga_send_at(int relays, int pass, int index) { return (uint32_t)(pass * (relays + 1) + index) * GA_WOR_SLOT; }
uint32_t ga_reply_at(int relays) { return ga_send_at(relays, ga_passes(relays), 0) + 200; }
uint32_t ga_report_at(int relays, int called, int index) {
  // 返事の順番，基地局の受け取りの合図とその中継が終わってから
  return ga_reply_at(relays) + (called + 2) * GA_REPLY_SLOT + relays * GA_ACK_SLOT +
         (uint32_t)(index - 1) * ((called + GA_ENTRIES - 1) / GA_ENTRIES + 1) * GA_REPORT_SLOT;
}
bool ga_report_turn(int relays, int called, int index, uint32_t at) {
  if (relays < 1) return false;
  // 1周目が自分の返事，2周目からは，先の中継機から預かった分も同じ順番で送る
  uint32_t first = ga_report_at(relays, called, 1), each = ((called + GA_ENTRIES - 1) / GA_ENTRIES + 1) * GA_REPORT_SLOT;
  if (at < first) return false;
  uint32_t turn = (at - first) % (relays * each), mine = (index - 1) * each;
  return turn >= mine && turn <= mine + each - GA_REPORT_SLOT;
}
uint32_t ga_survey_at(int relays) { return ga_send_at(relays, ga_passes(relays) + 1, 0) + 1000; }
uint32_t ga_airtime(size_t len) {     // 前置き8記号，CRCあり，符号化率4/5．記号長4.096ms
  int bits = 8 * (int)len + 8, sym = bits > 0 ? (bits + 35) / 36 * 5 : 0;
  return (uint32_t)((12.25 + 8 + sym) * 4.096 + 1);
}
