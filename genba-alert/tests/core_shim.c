// 端末と中継機のソフトの中心部分を，Pythonの試験から動かすためのつなぎ．実機には入らない．
#include <stdlib.h>
#include <string.h>
#include "../firmware/core/relay.h"
#include "../firmware/core/terminal.h"

typedef void (*report)(int who, int what, const uint8_t *data, int len);   // 何が起きたかをPythonへ
enum { SEND, SEND_WOR, LISTEN, SHOW, NEAR, SAVE, LAN, BEACON, RANGE, UPDATE };
typedef struct { int who, relay; report cb; uint32_t seed; union { terminal t; relay r; }; } device;

static void send_(void *c, const uint8_t *d, size_t n, bool wor) { device *v = c; v->cb(v->who, wor ? SEND_WOR : SEND, d, n); }
static void byte_(device *v, int what, uint8_t b) { v->cb(v->who, what, &b, 1); }
static void listen_(void *c, bool on) { byte_(c, LISTEN, on); }
static void show_(void *c, tm_state s, uint8_t kind, bool training) { uint8_t b[3] = {s, kind, training}; device *v = c; v->cb(v->who, SHOW, b, 3); }
static void near_(void *c) { byte_(c, NEAR, 0); }
static void save_(void *c, uint32_t ctr, uint16_t alert) { uint8_t b[6]; memcpy(b, &ctr, 4); memcpy(b + 4, &alert, 2); device *v = c; v->cb(v->who, SAVE, b, 6); }
static uint32_t random_(void *c) { device *v = c; v->seed = v->seed * 1664525u + 1013904223u; return v->seed >> 8; }
static void lan_(void *c, const uint8_t *d, size_t n) { device *v = c; v->cb(v->who, LAN, d, n); }
static void rshow_(void *c, bool alarm, uint8_t kind, bool lan) { uint8_t b[3] = {alarm, kind, lan}; device *v = c; v->cb(v->who, SHOW, b, 3); }
static void range_(void *c) { byte_(c, RANGE, 0); }
static void update_(void *c, const uint8_t *d, size_t n) { device *v = c; v->cb(v->who, UPDATE, d, n); }
static void beacon_(void *c, bool on) { byte_(c, BEACON, on); }

device *make(int who, int is_relay, const uint8_t *key, int site, int id, uint32_t ctr, int alert, uint32_t now, report cb) {
  device *v = calloc(1, sizeof *v); v->who = who; v->relay = is_relay; v->cb = cb; v->seed = who * 7919u + 1;
  if (is_relay) rl_init(&v->r, (rl_io){v, send_, lan_, listen_, rshow_, beacon_, save_, range_}, key, site, id, ctr, alert, now);
  else tm_init(&v->t, (tm_io){v, send_, lan_, listen_, show_, near_, save_, random_, update_}, key, site, id, ctr, alert, now);
  return v;
}
void drop(device *v) { free(v); }
void receive(device *v, const uint8_t *d, int n, int rssi, int lan, uint32_t now) {
  if (v->relay) rl_receive(&v->r, d, n, rssi, lan, now); else tm_receive(&v->t, d, n, now);
}
uint32_t tick(device *v, uint32_t now) { return v->relay ? rl_tick(&v->r, now) : tm_tick(&v->t, now); }
void hold(device *v, uint32_t now) { tm_hold(&v->t, now); }
void on_lan(device *v, int up, uint32_t now) { tm_lan(&v->t, up, now); }
void say(device *v, int type, const uint8_t *d, int n) { tm_say(&v->t, type, d, n); }
int blind(device *v) { return v->t.blind; }
void fault(device *v, int f, uint32_t now) { tm_fault(&v->t, f, now); }
void lan_met(device *v, int on) { v->t.lan_met = on; }
int reason(device *v) { return ga_reason(v->t.flags); }
int lost(device *v) { return v->t.lost; }
void lan_only(device *v, int on) { v->t.lan_only = on; }
void sense(device *v, int battery, int moving, int usb) {
  if (v->relay) rl_sense(&v->r, battery, usb); else tm_sense(&v->t, battery, moving, usb);
}
void ranged(device *v, const uint8_t *d, int n, uint32_t now) {
  ga_range g[GA_RELAYS]; for (int i = 0; i < n; i++) g[i] = (ga_range){d[4 * i], d[4 * i + 1], ga_u16(d + 4 * i + 2)};
  rl_ranged(&v->r, g, n, now);
}
void near_found(device *v, const uint8_t *d, uint32_t now) { ga_near n[2]; memcpy(n, d, 6); tm_near_found(&v->t, n, now); }
