#pragma once
#include "terminal.h"
#include "device.h"
enum { PIN_INT1 = 3, PIN_BLUE = 4, PIN_DIN = 5, PIN_GREEN = 6, PIN_SCL = 7, PIN_SDA = 8, PIN_LRCLK = 14, PIN_RED = 15,
       PIN_AMP = 16, PIN_BCLK = 22, PIN_MOTOR = 23 };
enum { SOUND_TEST = GA_KINDS + 1 };              // 音の確認に使う，訓練の声
void sound_start(void);
void sound_alarm(uint8_t kind, bool training);   // 止めるまで，決めた間隔で鳴らす．kind 0で止める
void sound_once(uint8_t kind);
void sound_buzz(void);                           // 退避ボタンを受け付けた合図．短く1回震える
bool sound_playing(void);
uint32_t sound_next(uint32_t now);               // 次に鳴らすまでのms
void near_start(const settings_t *);
void near_look(void);
bool near_result(ga_near out[2]);
bool near_busy(void);
void motion_start(void);
bool motion_recent(uint32_t now);                // 最近10分に動きがあったか
