// 基地局，中継機，端末で共通の電文．Python側の protocol.py と同じ形にそろえる．
// [0x10|種類][現場][送り主][番号4][中身][確認の値4]  数は小さい桁が先．
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define GA_KEY 16
#define GA_HEAD 7
#define GA_TAG 4
#define GA_MAX 197            // E220の1回分(200)から宛先の3を引いた長さ
#define GA_TERMINALS 96       // 端末の番号は1〜96
#define GA_MAP 12
#define GA_RELAY 200          // 中継機の番号iは，送り主200+i (i=1〜8)
#define GA_RELAYS 8
#define GA_NONE 255

// 時刻の決めごと(ms)
#define GA_WOR_SLOT 1500      // 起こす合図つきの送信1回分
#define GA_REPLY_SLOT 300
#define GA_ACK_SLOT 350
#define GA_REPORT_SLOT 1100
#define GA_ENTRY 12
// 場所を調べるWi-Fiの待ち合わせ．警報の電文のelapsedで全員の時計がそろうので，自分の返事の直前だけ起きる
#define GA_NEAR_LEAD 1000     // 端末は，自分の返事のこれだけ前に調べ始める
#define GA_NEAR_GUARD 300     // 中継機は，時計のずれと立ち上がりの分だけ早くWi-Fiを出す
#define GA_NEAR_LATE 7000     // 聞き逃していた端末がつながり確認をしてきたとき，Wi-Fiを出しておく時間
// LANの届かない所へ，中継機から中継機へLoRaでつなぐ
#define GA_ANY 255            // 届く中継機なら，どれでもよい
#define GA_HOPS 4             // 中継機から中継機へ渡す回数の上限
#define GA_HOP_HEAD 4         // [渡す相手][種類|渡した回数<<4][はじめの中継機][はじめに受けた中継機]
// 中継機どうしの距離を測る．順番に1台ずつ測り，ほかはWi-Fiを出して答える
#define GA_SURVEY_SLOT 8000
#define GA_ENTRIES 15         // LoRaの1電文に入る返事の数

enum { GA_ALERT = 1, GA_REPLY, GA_ACK, GA_BEAT, GA_BEATACK, GA_REPORT, GA_STATUS, GA_LANACK,
       GA_HOP, GA_SURVEY, GA_RANGES, GA_VERSION, GA_UPDATE };                     // あとの2つは，ソフトの更新．Wi-Fiだけで使う
enum { GA_F_TRAINING = 1, GA_F_END = 2, GA_F_ALL = 4 };                          // 警報の印．ALL=まだ終わっていない人を全員呼んでいる
enum { GA_R_SAFE = 1, GA_R_MOVING = 2, GA_R_LOWBATT = 4, GA_R_USB = 8, GA_R_LAN = 16, GA_R_THERE = 16, GA_R_ACTIVE = 32,
       // 16は，中継機の知らせではLAN，端末の返事では「集合場所に着いた」
       GA_R_MUTE = 64, GA_R_NOLORA = 128 };                                       // 端末の故障: 音が出ない，LoRaの無線機が動かない
enum { GA_BLIND = 64 };                            // BEATACKとLANACKの印．衛星を受信できないか，基地局への道がなく，警報が来ない

enum { GA_QUAKE = 1, GA_HIGH = 2, GA_SLOPE = 3, GA_ASK = 4, GA_RETURN = 5, GA_SHOOK = 6, GA_GATHER = 7, GA_KINDS = 7 };   // 緊急地震速報，高い所へ(津波)，斜面と川から離れる(大雨)，責任者に確認，帰還命令，揺れたあとの震度の情報，集合場所へ，種類の数
// 警報の印の上の5ビットは，監督者の指示の理由(orders.py)．0は災害の通報，1は理由なし
static inline uint8_t ga_reason(uint8_t flags) { return flags >> 3; }
// 避難を急がせない知らせ．サイレンと赤を使わず，チャイムと黄にする
static inline bool ga_calm(uint8_t kind, uint8_t flags) { return kind == GA_RETURN || (kind == GA_ASK && ga_reason(flags)); }
// 地震は，ボタンを2回に分けて押す．1回目は「無事」，2回目は「集合場所に着いた」
static inline bool ga_two(uint8_t kind) { return kind == GA_QUAKE || kind == GA_SHOOK; }
typedef struct { uint8_t relay, rssi, dist; } ga_near;                          // distは1m単位．255は不明

typedef struct { uint8_t relay, rssi; uint16_t dm; } ga_range;                  // 距離は0.1m単位．65535は不明

typedef struct {
  uint8_t type, site, sender;
  uint32_t ctr;
  const uint8_t *body;
  size_t len;
} ga_frame;

typedef struct { uint32_t last, seen; } ga_window;                              // 同じ電文を2度受けない

typedef struct {
  uint16_t alert, elapsed;                                                      // elapsedは10ms単位
  uint8_t kind, flags, round, relays, map_len;   // kind: 1〜4と6は災害，5は帰還命令，2〜5と7は監督者の指示(protocol.pyと同じ)
  uint8_t map[GA_MAP];
} ga_alert;

void ga_hmac(const uint8_t key[GA_KEY], const uint8_t *data, size_t len, uint8_t out[32]);
size_t ga_seal(uint8_t *out, const uint8_t key[GA_KEY], uint8_t type, uint8_t site, uint8_t sender,
               uint32_t ctr, const uint8_t *body, size_t len);
bool ga_open(ga_frame *f, const uint8_t key[GA_KEY], uint8_t site, const uint8_t *data, size_t len);
bool ga_fresh(ga_window *w, uint32_t ctr);
bool ga_read_alert(ga_alert *a, const ga_frame *f);
size_t ga_write_alert(uint8_t *body, const ga_alert *a);
bool ga_bit(const uint8_t *map, size_t len, uint8_t terminal);
int ga_rank(const uint8_t *map, size_t len, uint8_t terminal);                  // 何番目に呼ばれたか．-1は対象外
int ga_count(const uint8_t *map, size_t len);
int ga_passes(int relays);
uint32_t ga_send_at(int relays, int pass, int index);                           // 基地局0，中継機1〜の送る時刻
uint32_t ga_reply_at(int relays);
uint32_t ga_report_at(int relays, int called, int index);
bool ga_report_turn(int relays, int called, int index, uint32_t at);            // 中継機がLoRaで知らせてよい番か
uint32_t ga_survey_at(int relays);                                              // 距離を測り始める時刻
uint32_t ga_airtime(size_t len);                                                // SF9，帯域125kHz
static inline uint16_t ga_u16(const uint8_t *p) { return p[0] | p[1] << 8; }
