#include "relay.h"
#include <string.h>

#define DUE(t, now) ((int32_t)((now) - (t)) >= 0)
enum { STATUS_MS = 60000, STATUS_LORA_MS = 600000, LAN_RETRY_MS = 500, LAN_GIVE_UP_MS = 2000, GIVE_UP_MS = 7200000,
       ASK_MS = 6000, ASK_AGAIN_MS = 60000, HEAR_OUT_MS = 700, HEAR_MAX_MS = 20000, LAN_TRIES = 4, SURVEY_TAIL_MS = 40000 };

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
  bool on = r->usb || r->active || r->asking || r->sv_on;        // 電池だけの時は，警報の間だけ受け続ける
  if (on != r->listening) { r->listening = on; r->io.listen(r->io.ctx, on); }
}
// 端末が場所を調べる間だけWi-Fiを出す．USB-Cで動くときは節約がいらないので，警報の間は出したままにする
static void air(relay *r, uint32_t now) {
  if (r->air_due && DUE(r->air_end, now)) r->air_due = false;
  if (r->late_due && DUE(r->late_end, now)) r->late_due = false;
  bool on = r->active ? r->usb || r->late_due || (r->air_due && DUE(r->air_at, now))
                      : r->sv_on && DUE(r->sv_from, now) && !DUE(r->sv_end, now);
  if (on != r->airing) { r->airing = on; r->io.beacon(r->io.ctx, on); }
}
// ---- 基地局の方へ渡す
static uint8_t distance(const relay *r) { return r->lan_ok || !r->up ? 0 : r->up_hops + 1; }
static void upward(relay *r, uint8_t type, uint8_t hops, uint8_t origin, uint8_t via, const uint8_t *body, size_t len, bool over_lan) {
  if (origin == r->index && (over_lan || !r->up)) {
    if (over_lan) lan(r, type, body, len); else radio(r, type, body, len, false);
    return;
  }
  uint8_t b[GA_MAX - GA_HEAD - GA_TAG] = {over_lan ? 0 : r->up, type | hops << 4, origin, via};
  memcpy(b + GA_HOP_HEAD, body, len);
  if (over_lan) lan(r, GA_HOP, b, GA_HOP_HEAD + len);
  else radio(r, GA_HOP, b, GA_HOP_HEAD + len, r->up && !r->active && !r->up_usb);
}
static int put(relay *r, uint8_t type, uint8_t hops, uint8_t origin, uint8_t via, const uint8_t *body, size_t len, uint32_t at) {
  if (!len || len > sizeof r->post[0].data) return -1;
  int i = 0, old = 0;
  for (; i < 6 && r->post[i].len; i++) if ((int32_t)(r->post[i].at - r->post[old].at) < 0) old = i;
  if (i == 6) i = old;                  // いっぱいなら，いちばん古いものをあきらめる．次の呼びかけで，また届く
  rl_post *p = &r->post[i]; *p = (rl_post){.type = type, .hops = hops, .origin = origin, .via = via, .len = len, .at = at};
  memcpy(p->data, body, len); return i;
}
// 警報を端末へ届けられる状態でなければtrue．基地局が止まっているのに，代わりに「正常」と答えない
static bool blind(const relay *r) { return r->told_blind || (!r->lan_ok && !r->up_ok && (!r->met || r->ask_miss >= 3)); }
static void linked(relay *r, const ga_frame *f) { r->met = true; r->ask_miss = 0; if (f->len >= 6) r->told_blind = f->body[4] & GA_BLIND; }
static void lan_state(relay *r, bool ok) { if (ok != r->lan_ok) { r->lan_ok = ok; show(r); } }

void rl_init(relay *r, rl_io io, const uint8_t key[GA_KEY], uint8_t site, uint8_t index, uint32_t ctr, uint16_t alert, uint32_t now) {
  memset(r, 0, sizeof *r); memset(r->beats, GA_NONE, sizeof r->beats);
  r->io = io; memcpy(r->key, key, GA_KEY); r->site = site; r->index = index; r->known = alert;
  r->ctr = ctr; r->ctr_saved = ctr + 256; r->battery = 100; r->status_at = now + 1000 + index * 200; r->lora_at = now + 5000 + (index - 1) * 7000u;
  io.save(io.ctx, r->ctr_saved, alert); io.listen(io.ctx, false); show(r);
}
void rl_sense(relay *r, uint8_t battery, bool usb) { r->battery = battery; r->usb = usb; listen(r); }

// 自分の番が全部過ぎてから届いたら，次の周の自分の番に1回送る．LoRaだけで先へ延ばした所に届かせるため
static bool extra_pass(const relay *r, uint32_t zero, int relays, uint32_t now, uint32_t *at) {
  if (r->index > relays) return false;
  int k = ga_passes(relays);
  do *at = zero + ga_send_at(relays, k++, r->index); while (!((int32_t)(*at - now) > 100));
  return true;
}
static void take_alert(relay *r, const ga_alert *a, int who, uint32_t now) {
  int16_t newer = r->known ? (int16_t)(a->alert - r->known) : 1;
  if (newer < 0) return;
  if (newer == 0 && !r->active) {       // 終わった警報．聞き逃した端末のために基地局が終わりを伝え直したときだけ，1回送る
    if (a->flags & GA_F_END && who <= 0) { r->alert = *a; r->zero = now; r->pass_at[2] = now + r->index * GA_WOR_SLOT; r->pass_due[2] = true; }
    return;
  }
  r->met = true;
  if (who == 0) { r->up = 0; r->up_ok = true; }
  if (newer == 0 && a->round == r->alert.round && a->flags == r->alert.flags) return;   // もう予定に入れた
  if (newer > 0) {
    r->known = a->alert; memset(r->heard, 0, sizeof r->heard); memset(r->post, 0, sizeof r->post); r->ack_len = 0;
  }
  // この回を最初にくれた中継機は，自分より基地局に近い．返事はそこへ渡す
  if (who > 0) { r->up = who; r->up_ok = true; r->up_usb = false; r->up_hops = 0; }
  r->asking = r->offer_due = r->sv_on = false;
  bool was = r->active;
  r->alert = *a; r->zero = now - a->elapsed * 10u;
  for (int p = 0; p < 3; p++) {
    r->pass_at[p] = r->zero + ga_send_at(a->relays, p, r->index);
    r->pass_due[p] = r->index <= a->relays && p < ga_passes(a->relays) && (int32_t)(r->pass_at[p] - now) > -200;
  }
  if (!r->pass_due[0] && !r->pass_due[1] && !r->pass_due[2]) r->pass_due[2] = extra_pass(r, r->zero, a->relays, now, &r->pass_at[2]);
  r->active = !(a->flags & GA_F_END);
  int called = ga_count(a->map, a->map_len);
  r->air_due = r->active && called;
  r->air_at = r->zero + ga_reply_at(a->relays) - GA_NEAR_LEAD - GA_NEAR_GUARD;
  r->air_end = r->zero + ga_reply_at(a->relays) + (called - 1) * GA_REPLY_SLOT;
  if (r->pass_due[2]) {                 // 遅れて鳴る端末のために，そのぶん長く出す
    uint32_t end = r->pass_at[2] + GA_WOR_SLOT + GA_NEAR_LEAD + GA_NEAR_GUARD + called * GA_REPLY_SLOT;
    if ((int32_t)(end - r->air_end) > 0) r->air_end = end;
  }
  if (newer > 0 || was != r->active) keep(r);
  if (was != r->active) show(r);
  air(r, now);
  if (!r->active) { memset(r->heard, 0, sizeof r->heard); memset(r->post, 0, sizeof r->post); }   // 場所の記録を残さない
  listen(r);
}
static void take_survey(relay *r, const uint8_t *b, uint32_t now) {
  if (r->active || !b[0] || b[3] < 1 || b[3] > GA_RELAYS || r->index > b[3] || (r->sv_on && r->sv_id == b[0])) return;
  uint32_t zero = now - ga_u16(b + 1) * 10u, from = zero + ga_survey_at(b[3]);
  if (DUE(from, now)) return;                               // 間に合わなかった
  r->sv_id = b[0]; r->sv_relays = b[3]; r->sv_zero = zero; r->sv_on = r->sv_range_due = true;
  r->sv_from = from; r->sv_end = from + b[3] * GA_SURVEY_SLOT;
  bool any = false;
  for (int p = 0; p < 3; p++) {
    r->sv_pass_at[p] = zero + ga_send_at(b[3], p, r->index);
    any |= r->sv_pass_due[p] = p < ga_passes(b[3]) && (int32_t)(r->sv_pass_at[p] - now) > 0;
  }
  if (!any) r->sv_pass_due[2] = extra_pass(r, zero, b[3], now, &r->sv_pass_at[2]);
  listen(r);
}
void rl_ranged(relay *r, const ga_range *g, int n, uint32_t now) {
  uint8_t b[1 + 4 * GA_RELAYS] = {r->sv_id}; if (!r->sv_on || n < 0 || n > GA_RELAYS) return;
  for (int i = 0; i < n; i++) { b[1 + 4 * i] = g[i].relay; b[2 + 4 * i] = g[i].rssi; b[3 + 4 * i] = g[i].dm; b[4 + 4 * i] = g[i].dm >> 8; }
  put(r, GA_RANGES, 0, r->index, 0, b, 1 + 4 * n, r->lan_ok ? now : r->sv_end + r->index * 3000u);   // LoRaでは，測り終えてから順番に
}
static void drop_offer(relay *r) { if (r->offer_post < 6) r->post[r->offer_post].len = 0; r->offer_due = false; }
static void take_hop(relay *r, const ga_frame *f, int who, uint32_t now) {
  if (f->len <= GA_HOP_HEAD) return;
  uint8_t to = f->body[0], type = f->body[1] & 15, hops = f->body[1] >> 4, origin = f->body[2], via = f->body[3];
  bool any = to == GA_ANY;
  if ((to != r->index && !any) || origin == r->index || origin < 1 || origin > GA_RELAYS || hops >= GA_HOPS) return;
  if (type != GA_REPORT && type != GA_STATUS && type != GA_RANGES) return;
  if (!r->lan_ok && (!r->up_ok || r->up == who || distance(r) >= GA_HOPS)) return;   // 自分も道がない．または，来た方へ戻してしまう
  if (type == GA_REPORT && !r->active) return;
  uint32_t at = now + 200 + r->index * GA_ACK_SLOT;
  if (any && r->offer_due) return;
  int i = put(r, type, hops + 1, origin, via ? via : r->index, f->body + GA_HOP_HEAD, f->len - GA_HOP_HEAD, r->active ? now : at + 400);
  if (r->active || i < 0) return;
  r->offer_due = true; r->offer_any = any; r->offer_who = who; r->offer_ctr = f->ctr; r->offer_at = at; r->offer_post = i;
}
void rl_receive(relay *r, const uint8_t *data, size_t len, int rssi, bool from_lan, uint32_t now) {
  ga_frame f; ga_alert a;
  if (!ga_open(&f, r->key, r->site, data, len)) return;
  uint8_t level = rssi < -254 ? 2 : rssi > 0 ? 255 : (uint8_t)(rssi + 256);
  if (from_lan) {
    if (f.sender) return;
    if (f.type == GA_LANACK && f.len >= 4) {
      uint32_t c = ga_u16(f.body) | (uint32_t)ga_u16(f.body + 2) << 16;
      if (r->report_ctr && c == r->report_ctr) {
        for (int i = 0; i < r->sent_n; i++) {
          rl_heard *h = &r->heard[r->sent[i][0] - 1];
          if (h->e.seq == r->sent[i][1]) h->pending = false;
        }
        r->report_ctr = 0;
      }
      for (int i = 0; i < 6; i++) if (r->post[i].len && r->post[i].ctr && r->post[i].ctr == c) r->post[i].len = 0;
      if (c == r->status_ctr) r->status_ctr = 0;
      r->lan_miss = 0; linked(r, &f); lan_state(r, true); return;
    }
    uint8_t c[4] = {f.ctr, f.ctr >> 8, f.ctr >> 16, f.ctr >> 24};
    lan(r, GA_LANACK, c, 4);            // 2度目でも返す．基地局が送り直すのを止めるため
  }
  if (f.sender == 0 || (f.sender > GA_RELAY && f.sender <= GA_RELAY + GA_RELAYS)) {
    int who = f.sender ? f.sender - GA_RELAY : 0;
    if (who == r->index || !ga_fresh(&r->from[who], f.ctr)) return;
    if (f.type == GA_ALERT && ga_read_alert(&a, &f)) take_alert(r, &a, from_lan ? -1 : who, now);
    else if (f.type == GA_SURVEY && f.len == 4) take_survey(r, f.body, now);
    else if (f.type == GA_HOP && !from_lan && who) take_hop(r, &f, who, now);
    else if (f.type == GA_LANACK && !from_lan && f.len >= 4) {
      uint32_t c = ga_u16(f.body) | (uint32_t)ga_u16(f.body + 2) << 16;
      if (r->offer_due && r->offer_any && c == r->offer_ctr) drop_offer(r);      // ほかの中継機が先に引き受けた
      if (r->asking && c == r->ask_ctr) {
        for (int i = 2; i + 4 <= r->ask_len; i += 4) {   // 届いた分だけ消す．そのあと新しく聞いたものは残す
          uint8_t *b = r->beats[r->ask[i] - 1]; if (!memcmp(b, r->ask + i + 1, 3)) b[0] = GA_NONE;
        }
        linked(r, &f); r->asking = false; r->up = who; r->up_ok = true; r->up_usb = f.len >= 6 && f.body[4] & GA_R_USB; r->up_hops = f.len >= 6 ? f.body[5] : 0;
        listen(r);
      }
    } else if (f.type == GA_ACK && r->active && f.len >= 3 && f.len <= sizeof r->ack && ga_u16(f.body) == r->alert.alert) {
      bool more = who == 0 || f.len != r->ack_len;           // 中継機から聞いたものは，新しい人が増えていれば先へ送る
      for (size_t i = 2; i < f.len; i++) { uint8_t old = i < r->ack_len ? r->ack[i] : 0; more |= f.body[i] & ~old; r->ack[i] = f.body[i] | old; }
      if (!more) return;
      memcpy(r->ack, f.body, 2); r->ack_len = f.len; r->ack_due = true; r->ack_at = now + r->index * GA_ACK_SLOT;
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
    memcpy(h->e.near, f.body + 5, 6); h->pending = true; h->at = r->heard_at = now;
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
// LANがないときの知らせ．基地局が答えなければ，近くの中継機に預ける
static void ask(relay *r, uint8_t to, uint32_t now) {
  uint8_t b[GA_HOP_HEAD + sizeof r->ask] = {to, GA_STATUS, r->index, 0};
  memcpy(b + GA_HOP_HEAD, r->ask, r->ask_len);
  if (!to) radio(r, GA_STATUS, r->ask, r->ask_len, false);
  else radio(r, GA_HOP, b, GA_HOP_HEAD + r->ask_len, to == GA_ANY || !r->up_usb);
  r->ask_to = to; r->ask_ctr = r->ctr; r->ask_end = now + ASK_MS; r->asking = true; listen(r);
}
static bool post(relay *r, uint32_t now) {                  // 1つ送ったらtrue
  for (int i = 0; i < 6; i++) {
    rl_post *p = &r->post[i];
    if (!p->len || !DUE(p->at, now)) continue;
    if (r->lan_ok) {
      if (++p->tries > LAN_TRIES) { p->tries = 0; p->ctr = 0; lan_state(r, false); continue; }
      upward(r, p->type, p->hops, p->origin, p->via, p->data, p->len, true); p->ctr = r->ctr; p->at = now + LAN_RETRY_MS;
      continue;                         // 届いた合図が来たら消す
    }
    if (!r->up_ok) { if (!r->asking) p->len = 0; continue; }
    if (!DUE(r->quiet_to, now) || r->up == p->origin) continue;
    if (r->active && !ga_report_turn(r->alert.relays, ga_count(r->alert.map, r->alert.map_len), r->index, now - r->zero)) continue;
    upward(r, p->type, p->hops, p->origin, p->via, p->data, p->len, false); p->len = 0; r->quiet_to = now + GA_REPORT_SLOT; return true;
  }
  return false;
}
static bool lora_due(const relay *r, uint32_t now) {
  return !r->lan_ok && !r->active && !r->sv_on && !r->asking && !r->offer_due && DUE(r->lora_at, now);
}
static void status(relay *r, uint32_t now) {
  uint8_t b[2 + 40 * 4]; int n = 0;
  b[0] = r->battery; b[1] = (r->usb ? GA_R_USB : 0) | (r->lan_ok ? GA_R_LAN : 0);
  for (int i = 0; i < GA_TERMINALS && n < 40; i++) if (r->beats[i][0] != GA_NONE) {
    b[2 + n * 4] = i + 1; memcpy(b + 3 + n * 4, r->beats[i], 3); n++;
  }
  if (r->status_ctr && r->lan_miss < 3 && ++r->lan_miss == 3 && r->lan_ok) { lan_state(r, false); r->lora_at = now + (r->index - 1) * 7000u; }
  r->status_ctr = lan(r, GA_STATUS, b, 2 + n * 4);
  // LANがないときは，LoRaで10分ごとに知らせる．警報の間は，返事のじゃまをしない
  if (r->lan_ok) r->lora_at = now;       // 長く動かして時計が一回りしても，古い時刻を残さない
  bool by_radio = lora_due(r, now);
  if (by_radio) { memcpy(r->ask, b, r->ask_len = 2 + n * 4); ask(r, r->up_ok ? r->up : 0, now); r->lora_at = now + STATUS_LORA_MS + r->index * 2900u; }
  if (r->lan_ok) for (int i = 0; i < n; i++) r->beats[b[2 + i * 4] - 1][0] = GA_NONE;   // 送った分だけ消す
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
  if (r->offer_due && DUE(r->offer_at, now)) {              // 預かったと答える
    uint32_t c = r->offer_ctr; r->offer_due = false;
    uint8_t k[6] = {c, c >> 8, c >> 16, c >> 24, (r->usb ? GA_R_USB : 0) | (blind(r) ? GA_BLIND : 0), distance(r)};
    radio(r, GA_LANACK, k, 6, false); return 1;
  }
  if (r->asking && DUE(r->ask_end, now)) {
    r->asking = false; r->up_ok = false;
    if (!r->lan_ok && r->ask_to != GA_ANY) { r->up = 0; ask(r, GA_ANY, now); return 1; }
    // 奥の中継機ほど，手前がつながるのを待つ．はじめの数回は早めに試し，そのあとは10分ごと
    if (r->ask_miss < 8) { r->ask_miss++; r->lora_at = now + ASK_AGAIN_MS / 2 + r->index * 4300u; }   // 中継機ごとに間隔を変え，毎回ぶつかるのを防ぐ
    listen(r);
  }
  if (r->sv_on) {
    for (int p = 0; p < 3; p++) if (r->sv_pass_due[p] && DUE(r->sv_pass_at[p], now)) {
      r->sv_pass_due[p] = false; uint32_t e = (now - r->sv_zero + 1000 + ga_airtime(GA_HEAD + GA_TAG + 4)) / 10;
      radio(r, GA_SURVEY, (uint8_t[]){r->sv_id, e, e >> 8, r->sv_relays}, 4, true); return 1;
    }
    if (r->sv_range_due && DUE(r->sv_from + (r->index - 1) * GA_SURVEY_SLOT + 500u, now)) { r->sv_range_due = false; r->io.range(r->io.ctx); }
    if (DUE(r->sv_end + SURVEY_TAIL_MS, now)) { r->sv_on = false; listen(r); }
  }
  if (post(r, now)) return 1;
  for (int i = 0; i < 8; i++) if (r->answer[i].terminal && DUE(r->answer[i].at, now)) {
    uint8_t c[6] = {r->answer[i].terminal, r->active ? r->alert.alert : 0, r->active ? r->alert.alert >> 8 : 0, r->alert.kind, r->alert.flags, blind(r) ? GA_BLIND : 0};
    r->answer[i].terminal = 0; radio(r, GA_BEATACK, c, 6, false); return 1;
  }
  if (r->active) {
    if (DUE(r->lan_at, now)) {
      int n = collect(r, b, now, false);
      if (n) { r->sent_n = n; r->report_ctr = lan(r, GA_REPORT, b, 2 + n * GA_ENTRY); r->lan_at = now + LAN_RETRY_MS; }
    }
    // LANで届いたと分からない分は，自分の番が来てからLoRaで知らせる
    uint32_t turn = r->zero + ga_report_at(r->alert.relays, ga_count(r->alert.map, r->alert.map_len), r->index);
    // 遅れて鳴った端末の返事が続いている間は，聞き終わるのを待つ(自分が送ると聞き逃す)
    bool hearing = !DUE(r->heard_at + HEAR_OUT_MS, now) && !DUE(turn + HEAR_MAX_MS, now);
    // 中継機へ渡すときは，自分の番だけに送る．互いに聞こえない中継機どうしが，毎回同じ所でぶつかるのを防ぐ
    bool wait = r->up && !ga_report_turn(r->alert.relays, ga_count(r->alert.map, r->alert.map_len), r->index, now - r->zero);
    if (DUE(turn, now) && !r->lan_ok && !hearing && !wait) {
      int n = collect(r, b, now, true);
      if (n) n = collect(r, b, now, false);   // 送るなら，たまった分をまとめる
      if (n) {
        for (int i = 0; i < n; i++) r->heard[r->sent[i][0] - 1].pending = false;
        r->report_ctr = 0; upward(r, GA_REPORT, 0, r->index, 0, b, 2 + n * GA_ENTRY, false); r->quiet_to = now + GA_REPORT_SLOT; return 1;
      }
    } else if (DUE(turn, now) && r->lan_ok) {        // つながっているはずのLANで返事がない
      if (collect(r, b, now, true)) lan_state(r, false);
    }
    next = 100;
  }
  if (DUE(r->status_at, now) || lora_due(r, now)) status(r, now);
#define SOON(on, at) if (on) { int32_t d = (int32_t)((at) - now); if (d < 1) d = 1; if ((uint32_t)d < next) next = d; }
  for (int p = 0; p < 3; p++) SOON(r->pass_due[p], r->pass_at[p])
  SOON(r->air_due, r->airing ? r->air_end : r->air_at) SOON(r->late_due, r->late_end)
  for (int p = 0; p < 3; p++) SOON(r->sv_on && r->sv_pass_due[p], r->sv_pass_at[p])
  SOON(r->sv_on, r->airing ? r->sv_end : DUE(r->sv_from, now) ? r->sv_end + SURVEY_TAIL_MS : r->sv_from)
  SOON(r->sv_on && r->sv_range_due, r->sv_from + (r->index - 1) * GA_SURVEY_SLOT + 500u)
  SOON(!r->lan_ok && !r->active && !r->sv_on && !r->asking && !r->offer_due, r->lora_at)
  SOON(r->offer_due, r->offer_at) SOON(r->asking, r->ask_end)
  for (int i = 0; i < 6; i++) SOON(r->post[i].len, r->post[i].at)
  SOON(r->ack_due, r->ack_at) SOON(true, r->status_at)
  for (int i = 0; i < 8; i++) SOON(r->answer[i].terminal, r->answer[i].at)
  return next;
}
