#include "terminal.h"
#include <string.h>

#define DUE(t, now) ((int32_t)((now) - (t)) >= 0)
enum { QUIET_MS = 120000, GIVE_UP_MS = 7200000, BEAT_MS = 600000, BEAT_MET_MS = 300000,
       BEAT_WAIT_MS = 3500, BEAT_RETRY_MS = 60000, BEAT_LAN_MS = 120000, SAFE_TRIES = 6,
       AGAIN_MS = 10000,                 // 1回目のすぐあとの長押しは，2回目と受け取らない
       STILL_MS = 540000 };              // 動きの印は10分続くので，その間に動いていなければ場所は前と同じ

static tm_state last(const terminal *t) { return ga_two(t->kind) ? TM_THERE_OK : TM_SAFE_OK; }   // 全部のボタンが届いた
// 全部のボタンが届くまでは，警報の番号を1つ前として残す．途中で再起動しても，次の呼びかけで鳴り直すため
static void keep(terminal *t) {
  t->io.save(t->io.ctx, t->ctr_saved, t->active && t->state != last(t) ? (uint16_t)(t->alert - 1) : t->alert);
}
enum { LORA = 1, WAKE = 2 };            // どちらもなければ，Wi-Fiだけへ送る
static void emit(terminal *t, uint8_t type, const uint8_t *body, size_t len, int how) {
  uint8_t out[GA_MAX];
  if (++t->ctr >= t->ctr_saved) { t->ctr_saved = t->ctr + 256; keep(t); }
  size_t n = ga_seal(out, t->key, type, t->site, t->id, t->ctr, body, len);
  t->io.lan(t->io.ctx, out, n);                    // LoRaは送り終わるまで待つので，Wi-Fiを先にする
  if (how & LORA) t->io.send(t->io.ctx, out, n, how & WAKE);
}
static void set(terminal *t, tm_state s) {
  t->state = s; t->io.show(t->io.ctx, s, t->kind, t->flags & GA_F_TRAINING);
}
static void settle(terminal *t, tm_state s) { set(t, s); keep(t); }
static void listen(terminal *t, bool on) {
  if (on != t->listening) { t->listening = on; t->io.listen(t->io.ctx, on); }
}
static uint8_t flags(const terminal *t) {
  return (t->state >= TM_SAFE_WAIT ? GA_R_SAFE : 0) | (t->state >= TM_THERE_WAIT ? GA_R_THERE : 0) | (t->moving ? GA_R_MOVING : 0) |
         (t->battery <= 20 ? GA_R_LOWBATT : 0) | (t->usb ? GA_R_USB : 0) | (t->active ? GA_R_ACTIVE : 0) | t->faults;
}
static void reply(terminal *t, int how) {
  uint8_t b[11] = {t->alert, t->alert >> 8, t->round, flags(t), t->battery};
  for (int i = 0; i < 2; i++) memcpy(b + 5 + 3 * i, &t->near[i], 3);
  emit(t, GA_REPLY, b, sizeof b, how);
}
static void beat(terminal *t, int how) {
  // 最後に受けた基地局の番号もつける．基地局の記録と時計が失われても，それより先の番号から送れる
  uint32_t last = t->from[0].last;
  uint8_t b[8] = {t->battery, flags(t), t->alert, t->alert >> 8, last, last >> 8, last >> 16, last >> 24};
  emit(t, GA_BEAT, b, sizeof b, how);
}
static uint32_t pause_of(terminal *t) {                // 次のつながり確認までの時間
  return (t->lan_only ? BEAT_LAN_MS : t->lan_met && !t->active ? BEAT_MET_MS : BEAT_MS) + t->io.random(t->io.ctx) % 20000;
}
static void learn(terminal *t, uint16_t alert, uint8_t kind, uint8_t fl, uint32_t now) {
  t->alert = alert; t->kind = kind; t->flags = fl; t->active = true; t->alarm_at = now;
  t->reply_due = t->safe_due = t->near_due = false; t->round = 0; t->window_end = now;
  t->check_at = now + pause_of(t);
  memset(t->near, GA_NONE, sizeof t->near);
  t->state = TM_ALARM; keep(t);                    // 音より先に残し，古い警報のまねを防ぐ
  set(t, TM_ALARM);
}
// 中継機がWi-Fiを出す時間に合わせて調べる．前に調べてから動いていなければ，その結果を使う
static void plan_near(terminal *t, uint32_t at, uint32_t now) {
  if (t->lan_only) return;                         // 調べる間はWi-Fiを離れる．ほかに道がないので調べない
  bool still = t->near[0].relay != GA_NONE && !t->moving && !DUE(t->fixed_at + STILL_MS, now);
  t->near_due = !still; t->near_at = at;
}
static void finish(terminal *t) {
  t->active = t->reply_due = t->safe_due = t->near_due = false;
  memset(t->near, GA_NONE, sizeof t->near);
  settle(t, TM_IDLE); listen(t, false);
}

void tm_init(terminal *t, tm_io io, const uint8_t key[GA_KEY], uint8_t site, uint8_t id, uint32_t ctr, uint16_t alert, uint32_t now) {
  memset(t, 0, sizeof *t);
  t->io = io; memcpy(t->key, key, GA_KEY); t->site = site; t->id = id; t->alert = alert;
  t->ctr = ctr; t->ctr_saved = ctr + 256; t->battery = 100; t->listening = t->lost = true;
  memset(t->near, GA_NONE, sizeof t->near);
  io.save(io.ctx, t->ctr_saved, alert);
  listen(t, false); t->beat_at = now + 1000 + io.random(io.ctx) % 9000;
}
void tm_near_found(terminal *t, const ga_near near[2], uint32_t now) {
  if (!t->active) return;
  memcpy(t->near, near, sizeof t->near);           // 見つからなければ，古い場所は残さない
  if (near[0].relay != GA_NONE) t->fixed_at = now;
}
void tm_sense(terminal *t, uint8_t battery, bool moving, bool usb) { t->battery = battery; t->moving = moving; t->usb = usb; }

bool tm_receive(terminal *t, const uint8_t *data, size_t len, uint32_t now) {
  ga_frame f; ga_alert a;
  if (!ga_open(&f, t->key, t->site, data, len)) return false;
  int who = f.sender == 0 ? 0 : f.sender > GA_RELAY && f.sender <= GA_RELAY + GA_RELAYS ? f.sender - GA_RELAY : -1;
  if (who < 0 || !ga_fresh(&t->from[who], f.ctr)) return false;
  const bool from_base = who == 0;
  if (f.type == GA_ALERT && ga_read_alert(&a, &f)) {
    int16_t newer = t->alert ? (int16_t)(a.alert - t->alert) : 1;   // 0は，まだ何も受けていない
    if (newer < 0) return from_base;
    t->lost = false;
    if (a.flags & GA_F_END) {
      if (newer > 0) t->alert = a.alert;
      if (t->active) finish(t); else if (newer > 0) keep(t);
      return from_base;
    }
    if (newer > 0) learn(t, a.alert, a.kind, a.flags, now);
    else if (!t->active) return from_base;         // 終わった警報は鳴らし直さない
    t->window_end = now + ga_reply_at(a.relays) + (ga_count(a.map, a.map_len) + 2) * GA_REPLY_SLOT
                    + a.relays * GA_ACK_SLOT - a.elapsed * 10u;
    uint32_t late = now + 300 + GA_NEAR_LEAD;       // LoRaだけで延ばした先では，順番の時刻が過ぎてから届くことがある
    if (newer > 0 || a.round != t->round) t->answered = false;
    int rank = ga_rank(a.map, a.map_len, t->id);
    const bool known = t->id <= a.map_len * 8;      // 番号が表に入らない端末は，登録されていない．届いたことにしない
    // 呼ばれない＝届いた．ALLがなければ，集合がまだの人も呼ばれないので，届いたのは無事までとみなす
    const tm_state done = a.flags & GA_F_ALL ? last(t) : TM_SAFE_OK;
    if (rank < 0 && known && t->state == TM_ALARM && a.round) settle(t, done);   // 退避が届いたあとに再起動した
    if (rank < 0 && known && t->state >= TM_SAFE_WAIT && t->state < done) { t->safe_due = false; settle(t, done); }
    if (rank >= 0 && !(t->answered && t->round == a.round)) {
      if (t->state == last(t)) settle(t, t->state - 1);   // 届いていなかった
      bool again = t->reply_due && t->round == a.round;       // 同じ回を，別の中継機からもう一度聞いた
      t->reply_due = true; t->round = a.round;
      t->reply_at = now + ga_reply_at(a.relays) + rank * GA_REPLY_SLOT - a.elapsed * 10u;
      if (DUE(t->reply_at, now)) {
        t->reply_at = late + rank * GA_REPLY_SLOT;
        t->window_end = late + (ga_count(a.map, a.map_len) + 2) * GA_REPLY_SLOT;
      }
      if (a.relays && !again) plan_near(t, t->reply_at - GA_NEAR_LEAD, now);
    }
    t->quiet_at = now + QUIET_MS; listen(t, true);
  } else if (f.type == GA_ACK && f.len >= 3 && t->active && ga_u16(f.body) == t->alert) {
    // 中身は，無事の表．地震のときは，その後ろに同じ長さの，集合の表が続く
    size_t n = ga_two(t->kind) ? (f.len - 2) / 2 : f.len - 2;
    bool safe = ga_bit(f.body + 2, n, t->id), there = ga_two(t->kind) && ga_bit(f.body + 2 + n, n, t->id);
    if ((t->state == TM_SAFE_WAIT && safe) || (t->state == TM_THERE_WAIT && there)) { t->safe_due = false; settle(t, t->state + 1); }
  } else if (f.type == GA_BEATACK && f.len >= 5 && f.body[0] == t->id) {
    t->beat_wait = 0; t->link_ok = true; t->lost = false;
    if (from_base) t->base_at = now | 1;           // 基地局の答えを，中継機の答えより信じる
    if (from_base || !t->base_at || (int32_t)(now - t->base_at) > 60000) t->blind = f.len >= 6 && f.body[5] & GA_BLIND;
    if (!t->active) listen(t, false);
    uint16_t alert = ga_u16(f.body + 1);           // 警報を聞き逃していたら，ここで鳴らす
    if (alert && (!t->alert || (int16_t)(alert - t->alert) > 0) && f.body[3] >= 1 && f.body[3] <= GA_KINDS) {
      learn(t, alert, f.body[3], f.body[4], now);
      t->reply_due = true; t->reply_at = now + 1500 + t->io.random(t->io.ctx) % 3000;
      plan_near(t, now, now);                      // 答えた中継機は，この電文を機にWi-Fiを出している
      t->quiet_at = now + QUIET_MS; listen(t, true);
    }
  } else if (f.type == GA_UPDATE && from_base && f.len >= 1 && f.body[0] == t->id && t->io.update)
    t->io.update(t->io.ctx, f.body + 1, f.len - 1);
  return from_base;
}
void tm_say(terminal *t, uint8_t type, const uint8_t *body, size_t len) { emit(t, type, body, len, 0); }
bool tm_half(const terminal *t) { return t->active && ga_two(t->kind) && (t->state == TM_SAFE_WAIT || t->state == TM_SAFE_OK); }
bool tm_hold(terminal *t, uint32_t now) {
  if (!t->active || (t->state != TM_ALARM && !tm_half(t))) return false;
  if (t->state != TM_ALARM && !DUE(t->held_at + AGAIN_MS, now)) return false;
  t->held_at = now;
  set(t, t->state == TM_ALARM ? TM_SAFE_WAIT : TM_THERE_WAIT); t->safe_tries = 0; t->quiet_at = now + QUIET_MS; listen(t, true);
  // 返事の順番がこれから来るなら，その回に退避の印を載せる．来ないときのため，あとにも1回送る
  t->safe_due = true;
  // みんなの返事の順番が終わるまでは，ぶつからないように待つ
  t->safe_at = DUE(t->window_end, now) ? now + t->io.random(t->io.ctx) % 300 : t->window_end + t->io.random(t->io.ctx) % 4000;
  return true;
}
void tm_fault(terminal *t, uint8_t faults, uint32_t now) {
  if (faults == t->faults) return;
  t->faults = faults;
  if (!t->active) { if (!t->beat_wait) t->beat_at = now + t->io.random(t->io.ctx) % 5000; return; }
  reply(t, 0); t->check_at = now + 2000 + t->io.random(t->io.ctx) % 5000;
}
void tm_lan(terminal *t, bool up, uint32_t now) {
  if (up) {                                        // 居場所を基地局に教える．警報を聞き逃していたら，その答えで鳴る
    beat(t, 0);
    if (t->active) reply(t, 0);
  } else if (!t->active && !t->beat_wait && !DUE(t->beat_at, now + 60000)) t->beat_at = now + 60000 + t->io.random(t->io.ctx) % 20000;
}                                                  // 切れたら，LoRaでつながるかを早めに確かめる
uint32_t tm_tick(terminal *t, uint32_t now) {
  if (t->active) {
    if (DUE(t->alarm_at + GIVE_UP_MS, now)) finish(t);
    if (t->near_due && DUE(t->near_at, now)) { t->near_due = false; t->io.look_near(t->io.ctx); }
    if (t->reply_due && DUE(t->reply_at, now)) { t->reply_due = false; t->answered = true; reply(t, LORA); }
    if (t->safe_due && !DUE(t->window_end, now) && DUE(t->safe_at, now)) t->safe_at = t->window_end + t->io.random(t->io.ctx) % 4000;
    if (t->safe_due && DUE(t->safe_at, now)) {
      reply(t, LORA);
      t->safe_due = ++t->safe_tries < SAFE_TRIES;
      t->safe_at = now + 2000 + t->io.random(t->io.ctx) % 3000;
    }
    if (t->listening && !t->reply_due && !t->safe_due && DUE(t->quiet_at, now)) listen(t, false);
    // 警報の間もときどき知らせる．終わりの合図を聞き逃していたら，基地局がもう一度送る
    if (!t->reply_due && !t->safe_due && DUE(t->check_at, now)) { t->check_at = now + pause_of(t); beat(t, LORA | WAKE); }
  } else {
    if (t->beat_wait && DUE(t->beat_wait, now)) {   // 答えがない
      t->beat_wait = 0;
      if (++t->beat_tries < 3) t->beat_at = now + t->io.random(t->io.ctx) % 1000;
      else { t->link_ok = false; t->lost = true; t->beat_tries = 0; t->beat_at = now + (t->lan_only ? BEAT_RETRY_MS / 2 : BEAT_RETRY_MS * 5); listen(t, false); }
    }
    if (!t->beat_wait && DUE(t->beat_at, now)) {
      if (t->link_ok) t->beat_tries = 0;
      // 1回目は短く送り，答えがなければ，眠っている中継機を起こす合図をつける
      // Wi-Fiで話せている間は，LoRaは10分ごとにして，あとはWi-Fiだけで確かめる
      int how = t->beat_tries ? LORA | WAKE : t->lan_met && t->lora_at && !DUE(t->lora_at, now) ? 0 : LORA;
      if (how) { t->lora_at = (now + BEAT_MS - 30000) | 1; listen(t, true); }
      beat(t, how);
      t->beat_wait = (now + BEAT_WAIT_MS + (t->beat_tries ? 1100 : 0)) | 1;
      t->beat_at = now + pause_of(t);
      t->link_ok = false;
    }
  }
  uint32_t next = 60000;
#define SOON(on, at) if (on) { int32_t d = (int32_t)((at) - now); if (d < 1) d = 1; if ((uint32_t)d < next) next = d; }
  SOON(t->active && t->near_due, t->near_at) SOON(t->active && t->reply_due, t->reply_at) SOON(t->active && t->safe_due, t->safe_at)
  SOON(t->active && t->listening, t->quiet_at) SOON(t->active && !t->reply_due && !t->safe_due, t->check_at) SOON(!t->active && t->beat_wait, t->beat_wait)
  SOON(!t->active && !t->beat_wait, t->beat_at)
  return next;
}
