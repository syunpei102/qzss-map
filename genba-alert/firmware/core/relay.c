#include "relay.h"
#include <string.h>

#define DUE(t, now) ((int32_t)((now) - (t)) >= 0)
enum { STATUS_MS = 60000, STATUS_LORA_MS = 600000, LAN_RETRY_MS = 500, LAN_GIVE_UP_MS = 2000, GIVE_UP_MS = 7200000 };

// 警報の間は，番号を1つ前として残す．途中で再起動しても，次の回から中継を続けるため
static void keep(relay *r) { r->io.save(r->io.ctx, r->ctr_saved, r->active ? (uint16_t)(r->known - 1) : r->known); }
static size_t seal(relay *r, uint8_t *out, uint8_t type, const uint8_t *body, size_t len) {
  if (++r->ctr >= r->ctr_saved) { r->ctr_saved = r->ctr + 256; keep(r); }
  return ga_seal(out, r->key, type, r->site, GA_RELAY + r->index, r->ctr, body, len);
}
static void radio(relay *r, uint8_t type, const uint8_t *body, size_t len, bool wor) {
  uint8_t out[GA_MAX]; r->io.send(r->io.ctx, out, seal(r, out, type, body, len), wor);
}
static uint32_t lan(relay *r, uint8_t type, const uint8_t *body, size_t len) {
  uint8_t out[GA_MAX]; r->io.lan(r->io.ctx, out, seal(r, out, type, body, len)); return r->ctr;
}
static void show(relay *r) { r->io.show(r->io.ctx, r->active, r->alert.kind, r->lan_ok); }
static void listen(relay *r) {
  bool on = r->usb || r->active;        // 電池だけの時は，警報の間だけ受け続ける
  if (on != r->listening) { r->listening = on; r->io.listen(r->io.ctx, on); }
}
// 端末が場所を調べる間だけWi-Fiを出す．USB-Cで動くときは節約がいらないので，警報の間は出したままにする
static void air(relay *r, uint32_t now) {
  if (r->air_due && DUE(r->air_end, now)) r->air_due = false;
  if (r->late_due && DUE(r->late_end, now)) r->late_due = false;
  bool on = r->active && (r->usb || r->late_due || (r->air_due && DUE(r->air_at, now)));
  if (on != r->airing) { r->airing = on; r->io.beacon(r->io.ctx, on); }
}
static void lan_state(relay *r, bool ok) { if (ok != r->lan_ok) { r->lan_ok = ok; show(r); } }

void rl_init(relay *r, rl_io io, const uint8_t key[GA_KEY], uint8_t site, uint8_t index, uint32_t ctr, uint16_t alert, uint32_t now) {
  memset(r, 0, sizeof *r); memset(r->beats, GA_NONE, sizeof r->beats);
  r->io = io; memcpy(r->key, key, GA_KEY); r->site = site; r->index = index; r->known = alert;
  r->ctr = ctr; r->ctr_saved = ctr + 256; r->battery = 100; r->status_at = now + 1000 + index * 200; r->lora_at = now + 5000;
  io.save(io.ctx, r->ctr_saved, alert); io.listen(io.ctx, false); show(r);
}
void rl_sense(relay *r, uint8_t battery, bool usb) { r->battery = battery; r->usb = usb; listen(r); }

static void take_alert(relay *r, const ga_alert *a, uint32_t now) {
  int16_t newer = r->known ? (int16_t)(a->alert - r->known) : 1;
  if (newer < 0 || (newer == 0 && !r->active)) return;
  if (newer == 0 && a->round == r->alert.round && a->flags == r->alert.flags) return;   // もう予定に入れた
  if (newer > 0) {
    r->known = a->alert; memset(r->heard, 0, sizeof r->heard);
  }
  bool was = r->active;
  r->alert = *a; r->zero = now - a->elapsed * 10u;
  for (int p = 0; p < 3; p++) {
    r->pass_at[p] = r->zero + ga_send_at(a->relays, p, r->index);
    r->pass_due[p] = r->index <= a->relays && p < ga_passes(a->relays) && (int32_t)(r->pass_at[p] - now) > -200;
  }
  r->active = !(a->flags & GA_F_END);
  int called = ga_count(a->map, a->map_len);
  r->air_due = r->active && called;
  r->air_at = r->zero + ga_reply_at(a->relays) - GA_NEAR_LEAD - GA_NEAR_GUARD;
  r->air_end = r->zero + ga_reply_at(a->relays) + (called - 1) * GA_REPLY_SLOT;
  if (newer > 0 || was != r->active) keep(r);
  if (was != r->active) show(r);
  air(r, now);
  if (!r->active) memset(r->heard, 0, sizeof r->heard);     // 場所の記録を残さない
  listen(r);
}
void rl_receive(relay *r, const uint8_t *data, size_t len, int rssi, bool from_lan, uint32_t now) {
  ga_frame f; ga_alert a;
  if (!ga_open(&f, r->key, r->site, data, len)) return;
  uint8_t level = rssi < -254 ? 2 : rssi > 0 ? 255 : (uint8_t)(rssi + 256);
  if (from_lan) {
    if (f.sender) return;
    if (f.type == GA_LANACK && f.len == 4) {
      uint32_t c = ga_u16(f.body) | (uint32_t)ga_u16(f.body + 2) << 16;
      if (r->report_ctr && c == r->report_ctr) {
        for (int i = 0; i < r->sent_n; i++) {
          rl_heard *h = &r->heard[r->sent[i][0] - 1];
          if (h->e.seq == r->sent[i][1]) h->pending = false;
        }
        r->report_ctr = 0;
      }
      if (c == r->status_ctr) r->status_ctr = 0;
      r->lan_miss = 0; lan_state(r, true); return;
    }
    uint8_t c[4] = {f.ctr, f.ctr >> 8, f.ctr >> 16, f.ctr >> 24};
    lan(r, GA_LANACK, c, 4);            // 2度目でも返す．基地局が送り直すのを止めるため
  }
  if (f.sender == 0 || (f.sender > GA_RELAY && f.sender <= GA_RELAY + GA_RELAYS)) {
    int who = f.sender ? f.sender - GA_RELAY : 0;
    if (who == r->index || !ga_fresh(&r->from[who], f.ctr)) return;
    if (f.type == GA_ALERT && ga_read_alert(&a, &f)) take_alert(r, &a, now);
    else if (f.type == GA_ACK && who == 0 && r->active && f.len >= 3 && f.len <= sizeof r->ack && ga_u16(f.body) == r->alert.alert) {
      memcpy(r->ack, f.body, f.len); r->ack_len = f.len; r->ack_due = true; r->ack_at = now + r->index * GA_ACK_SLOT;
    } else if (f.type == GA_BEATACK && f.len >= 5) {        // ほかの機器が答えたら，自分は答えない
      for (int i = 0; i < 8; i++) if (r->answer[i].terminal == f.body[0]) r->answer[i].terminal = 0;
    }
    return;
  }
  if (from_lan || f.sender < 1 || f.sender > GA_TERMINALS) return;
  if (f.type == GA_REPLY && f.len >= 11 && r->active && ga_u16(f.body) == r->alert.alert) {
    rl_heard *h = &r->heard[f.sender - 1];
    if (h->e.terminal && h->e.seq == (uint8_t)f.ctr) return;
    h->e = (rl_entry){f.sender, f.ctr, f.body[2], f.body[3], f.body[4], level, {{0}}};
    memcpy(h->e.near, f.body + 5, 6); h->pending = true; h->at = now;
  } else if (f.type == GA_BEAT && f.len >= 2) {
    if (r->active && f.len >= 4 && ga_u16(f.body + 2) != r->alert.alert) { r->late_due = true; r->late_end = now + GA_NEAR_LATE; }
    uint8_t *b = r->beats[f.sender - 1]; b[0] = f.body[0]; b[1] = f.body[1]; b[2] = level;
    for (int i = 0; i < 8; i++) if (!r->answer[i].terminal) {
      r->answer[i] = (rl_answer){now + 200 + r->index * GA_ACK_SLOT, f.sender}; break;
    }
  }
}
static int collect(relay *r, uint8_t *b, uint32_t now, bool old) {
  int n = 0; b[0] = r->alert.alert; b[1] = r->alert.alert >> 8;
  for (int i = 0; i < GA_TERMINALS && n < GA_ENTRIES; i++) {
    rl_heard *h = &r->heard[i];
    if (!h->pending || (old && !DUE(h->at + LAN_GIVE_UP_MS, now))) continue;
    memcpy(b + 2 + n * GA_ENTRY, &h->e, GA_ENTRY); r->sent[n][0] = h->e.terminal; r->sent[n][1] = h->e.seq; n++;
  }
  return n;
}
static void status(relay *r, uint32_t now) {
  uint8_t b[2 + 40 * 4]; int n = 0;
  b[0] = r->battery; b[1] = (r->usb ? GA_R_USB : 0) | (r->lan_ok ? GA_R_LAN : 0);
  for (int i = 0; i < GA_TERMINALS && n < 40; i++) if (r->beats[i][0] != GA_NONE) {
    b[2 + n * 4] = i + 1; memcpy(b + 3 + n * 4, r->beats[i], 3); r->beats[i][0] = GA_NONE; n++;
  }
  if (r->status_ctr && r->lan_miss < 3 && ++r->lan_miss == 3) { lan_state(r, false); r->lora_at = now; }
  r->status_ctr = lan(r, GA_STATUS, b, 2 + n * 4);
  // LANがないときは，LoRaで10分ごとに知らせる．警報の間は，返事のじゃまをしない
  if (r->lan_ok) r->lora_at = now;       // 長く動かして時計が一回りしても，古い時刻を残さない
  if (!r->lan_ok && !r->active && DUE(r->lora_at, now)) { radio(r, GA_STATUS, b, 2 + n * 4, false); r->lora_at = now + STATUS_LORA_MS; }
  r->status_at = now + STATUS_MS;
}
uint32_t rl_tick(relay *r, uint32_t now) {
  uint8_t b[GA_MAX]; uint32_t next = 60000;
  if (r->active && DUE(r->zero + GIVE_UP_MS, now)) { r->active = false; keep(r); memset(r->heard, 0, sizeof r->heard); show(r); listen(r); }
  air(r, now);
  for (int p = 0; p < 3; p++) if (r->pass_due[p] && DUE(r->pass_at[p], now)) {
    r->pass_due[p] = false; ga_alert a = r->alert;
    a.elapsed = (now - r->zero + 1000 + ga_airtime(GA_HEAD + GA_TAG + 8 + a.map_len)) / 10;
    radio(r, GA_ALERT, b, ga_write_alert(b, &a), true); return 1;
  }
  if (r->ack_due && DUE(r->ack_at, now)) { r->ack_due = false; radio(r, GA_ACK, r->ack, r->ack_len, false); return 1; }
  for (int i = 0; i < 8; i++) if (r->answer[i].terminal && DUE(r->answer[i].at, now)) {
    uint8_t c[5] = {r->answer[i].terminal, r->active ? r->alert.alert : 0, r->active ? r->alert.alert >> 8 : 0, r->alert.kind, r->alert.flags};
    r->answer[i].terminal = 0; radio(r, GA_BEATACK, c, 5, false); return 1;
  }
  if (r->active) {
    if (DUE(r->lan_at, now)) {
      int n = collect(r, b, now, false);
      if (n) { r->sent_n = n; r->report_ctr = lan(r, GA_REPORT, b, 2 + n * GA_ENTRY); r->lan_at = now + LAN_RETRY_MS; }
    }
    // LANで届いたと分からない分は，自分の番が来てからLoRaで知らせる
    uint32_t turn = r->zero + ga_report_at(r->alert.relays, ga_count(r->alert.map, r->alert.map_len), r->index);
    if (DUE(turn, now) && !r->lan_ok) {
      int n = collect(r, b, now, true);
      if (n) {
        for (int i = 0; i < n; i++) r->heard[r->sent[i][0] - 1].pending = false;
        r->report_ctr = 0; radio(r, GA_REPORT, b, 2 + n * GA_ENTRY, false); return 1;
      }
    } else if (DUE(turn, now)) {        // つながっているはずのLANで返事がない
      if (collect(r, b, now, true)) lan_state(r, false);
    }
    next = 100;
  }
  if (DUE(r->status_at, now)) status(r, now);
#define SOON(on, at) if (on) { int32_t d = (int32_t)((at) - now); if (d < 1) d = 1; if ((uint32_t)d < next) next = d; }
  for (int p = 0; p < 3; p++) SOON(r->pass_due[p], r->pass_at[p])
  SOON(r->air_due, r->airing ? r->air_end : r->air_at) SOON(r->late_due, r->late_end)
  SOON(r->ack_due, r->ack_at) SOON(true, r->status_at)
  for (int i = 0; i < 8; i++) SOON(r->answer[i].terminal, r->answer[i].at)
  return next;
}
