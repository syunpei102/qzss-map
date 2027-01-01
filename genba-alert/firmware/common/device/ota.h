// ソフトの無線での更新．指示は基地局かパソコンから，本体は同じWi-FiのTCPで受け取る．
// 2つの置き場所を交互に使う．新しいソフトで基地局と話せたときだけ確定し，話せなければ前のソフトへ戻る．
#pragma once
#include "device.h"
#include "version.h"

enum { BOARD_TERMINAL = 1, BOARD_XIAO = 2, BOARD_RELAY = 3 };
typedef struct { uint32_t magic, board, version, zero; } ota_mark_t;      // ファイルの決まった場所に入れ，取り違えを防ぐ
#define OTA_MAGIC 0x414E4547u                                             // "GENA"
extern const ota_mark_t ota_mark;                                         // main.cに置く

typedef enum { OTA_IDLE, OTA_LOADING, OTA_REFUSED, OTA_FAILED, OTA_PROVING, OTA_WRITTEN } ota_state;
enum { WHY_NONE, WHY_BATTERY, WHY_OLD, WHY_BOARD, WHY_SIGNATURE, WHY_ALARM, WHY_RADIO, WHY_LINK, WHY_BROKEN, WHY_FLASH, WHY_REVERTED };
typedef enum { LIGHT_NONE, LIGHT_LOADING, LIGHT_GOOD, LIGHT_BAD } ota_light_t;

void ota_start(const settings_t *);
void ota_offer(const uint8_t *body, size_t len, uint32_t from, int why_not);   // why_notは，今は受けられない理由．0なら始める
void ota_cancel(void);                   // 警報が先
bool ota_report(uint8_t out[5]);         // 基地局へ知らせることがあるか
bool ota_busy(void);
bool ota_written(void);                  // 書き終えた．再起動すれば新しいソフトになる
bool ota_proving(void);
void ota_proven(void);                   // 新しいソフトで基地局と話せた．確定する
void ota_give_up(void);                  // 話せなかった．前のソフトで起動し直す
ota_light_t ota_light(uint32_t now);
void ota_seen(void);                     // ボタンが押された．失敗の光を消す
