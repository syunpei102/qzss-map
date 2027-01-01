// 中継機の動きの判断．警報を送り直し，端末の返事の強さを記録して基地局へ知らせる．
#pragma once
#include "frame.h"

typedef struct {
  void *ctx;
  void (*send)(void *, const uint8_t *, size_t, bool wor);
  void (*lan)(void *, const uint8_t *, size_t);             // 基地局へ．つながっていなければ捨ててよい
  void (*listen)(void *, bool always);
  void (*show)(void *, bool alarm, uint8_t kind, bool lan);
  void (*beacon)(void *, bool on);                          // 端末が場所の手がかりにするWi-Fi
  void (*save)(void *, uint32_t ctr, uint16_t alert);
  void (*range)(void *);                                    // ほかの中継機との距離を測る．結果はrl_rangedへ
} rl_io;

typedef struct { uint8_t terminal, seq, round, flags, battery, rssi; ga_near near[2]; } rl_entry;   // 12バイト
typedef struct { rl_entry e; uint32_t at; bool pending; } rl_heard;
typedef struct { uint32_t at; uint8_t terminal; } rl_answer;
typedef struct {                        // 基地局の方へ送るもの．先の中継機から預かったものと，自分の測った距離
  uint8_t type, hops, origin, via, len, tries, data[GA_MAX - GA_HEAD - GA_TAG - GA_HOP_HEAD]; uint32_t at, ctr;
} rl_post;                              // lenが0なら空き

typedef struct {
  rl_io io;
  uint8_t key[GA_KEY], site, index;
  uint32_t ctr, ctr_saved;
  uint16_t known;                       // 最後に知った警報．終わったあとも残す
  ga_alert alert;
  uint32_t zero;                        // その回の始まりの時刻
  bool active, usb, lan_ok, listening;
  uint8_t battery, lan_miss;
  ga_window from[1 + GA_RELAYS];
  uint32_t heard_at, pass_at[3], ack_at, status_at, lora_at, lan_at, report_ctr, status_ctr;
  uint32_t air_at, air_end, late_end;   // 端末と待ち合わせてWi-Fiを出す時間
  bool pass_due[3], ack_due, air_due, late_due, airing;
  uint8_t ack[2 + 2 * GA_MAP], ack_len;
  rl_answer answer[8];
  rl_heard heard[GA_TERMINALS];
  uint8_t sent[GA_ENTRIES][2], sent_n;  // LANで知らせ中の(端末，番号)
  rl_post post[6];
  uint32_t quiet_to;                    // 前の送信が終わるまで
  // LANがないときの，基地局への道
  uint8_t up, up_hops;                  // 渡す相手(0は基地局)と，その先の回数
  bool met, told_blind;                 // 基地局への道が一度でもできた，基地局の方から「衛星を受信できない」と聞いた
  bool up_ok, up_usb, asking;           // 相手がUSBで動くなら，起こす合図はいらない
  uint8_t ask_miss, ask_len, ask_to, ask[2 + 40 * 4]; uint32_t ask_ctr, ask_end;
  uint32_t offer_ctr, offer_at; uint8_t offer_who, offer_post; bool offer_due, offer_any;
  // 中継機どうしの距離
  uint8_t sv_id, sv_relays; bool sv_on, sv_pass_due[3], sv_range_due; uint32_t sv_zero, sv_pass_at[3], sv_from, sv_end;
  uint8_t beats[GA_TERMINALS][3];       // 電池，印，強さ．電池255は新しい知らせなし
} relay;

void rl_init(relay *, rl_io, const uint8_t key[GA_KEY], uint8_t site, uint8_t index, uint32_t ctr, uint16_t alert, uint32_t now);
void rl_receive(relay *, const uint8_t *, size_t, int rssi, bool lan, uint32_t now);
void rl_sense(relay *, uint8_t battery, bool usb);
void rl_ranged(relay *, const ga_range *, int n, uint32_t now);
uint32_t rl_tick(relay *, uint32_t now);
