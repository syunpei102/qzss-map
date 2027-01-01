// 端末の動きの判断．音，光，無線は外から渡す関数で動かし，ここでは時刻と電文だけを扱う．
#pragma once
#include "frame.h"

// SAFE=1回目のボタン，THERE=地震のときの2回目(集合場所に着いた)．WAIT=送っている途中，OK=基地局に届いた
typedef enum { TM_IDLE, TM_ALARM, TM_SAFE_WAIT, TM_SAFE_OK, TM_THERE_WAIT, TM_THERE_OK } tm_state;

typedef struct {
  void *ctx;
  void (*send)(void *, const uint8_t *, size_t, bool wor);   // worは，眠っている相手を起こす合図つき
  void (*lan)(void *, const uint8_t *, size_t);              // 同じ電文を現場のWi-Fiへ．つながっていなければ何もしない
  void (*listen)(void *, bool always);                       // falseなら1秒ごとに確かめる
  void (*show)(void *, tm_state, uint8_t kind, bool training); // 状態が変わったとき
  void (*look_near)(void *);                                 // 近くの中継機のWi-Fiを探す．結果はtm_near_foundへ
  void (*save)(void *, uint32_t ctr, uint16_t alert);        // 電源を切っても残す
  uint32_t (*random)(void *);
  void (*update)(void *, const uint8_t *, size_t);           // 基地局から，ソフトの更新の問い合わせか指示
} tm_io;

typedef struct {
  tm_io io;
  uint8_t key[GA_KEY], site, id;
  uint32_t ctr, ctr_saved;
  uint16_t alert;                   // 最後に知った警報の番号
  uint8_t kind, flags, round;
  tm_state state;
  bool active, moving, usb, link_ok;
  bool lost;                        // 基地局からも中継機からも，続けて答えがない．正しい答えが来るまで消さない
  bool blind;                       // 答えはあるが，衛星を受信できないか，基地局への道がない
  bool lan_met;                     // 現場のWi-Fiで，基地局と話せている．呼ぶ側が入れる
  uint8_t faults;                   // GA_R_MUTE，GA_R_NOLORA
  bool lan_only;                    // LoRaがなく，現場のWi-Fiだけで待つ．tm_initのあとに入れる
  uint8_t battery;
  ga_window from[1 + GA_RELAYS];
  ga_near near[2];
  uint32_t near_at, fixed_at;       // 次に調べる時刻と，最後に場所が分かった時刻
  uint32_t alarm_at, reply_at, safe_at, held_at, window_end, quiet_at, beat_at, beat_wait, check_at, lora_at, base_at;
  uint8_t safe_tries, beat_tries;
  bool answered, reply_due, safe_due, listening, near_due;
} terminal;

void tm_init(terminal *, tm_io, const uint8_t key[GA_KEY], uint8_t site, uint8_t id, uint32_t ctr, uint16_t alert, uint32_t now);
bool tm_receive(terminal *, const uint8_t *, size_t, uint32_t now);   // 基地局からの新しい電文ならtrue
void tm_near_found(terminal *, const ga_near near[2], uint32_t now);
bool tm_hold(terminal *, uint32_t now);                      // 退避ボタンの2秒長押し．受け付けたらtrue
bool tm_half(const terminal *);                              // 無事は押したが，集合はまだ
void tm_sense(terminal *, uint8_t battery, bool moving, bool usb);
void tm_fault(terminal *, uint8_t faults, uint32_t now);     // 故障の印が変わったら，早めに基地局へ知らせる
void tm_lan(terminal *, bool up, uint32_t now);              // 現場のWi-Fiにつながった，または切れた
void tm_say(terminal *, uint8_t type, const uint8_t *body, size_t len);   // Wi-Fiだけで基地局へ知らせる
uint32_t tm_tick(terminal *, uint32_t now);                  // 次に呼んでほしいまでのms
