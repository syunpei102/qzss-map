#pragma once
#include "terminal.h"
#include "device.h"
#if CONFIG_GENBA_XIAO
// 試作．出ているピンが15本なので，青のライトは電池の測定と，モーターはアンプの入切と，それぞれ1本を分け合う
enum { PIN_BLUE = PIN_BATTERY, PIN_DIN = 5, PIN_GREEN = 6, PIN_SCL = 7, PIN_SDA = 4, PIN_LRCLK = 17, PIN_RED = 16,
       PIN_AMP = 23, PIN_BCLK = 22, PIN_MOTOR = 23, PIN_ANT_ON = 3, PIN_ANT_OUT = 14 };
#else
enum { PIN_INT1 = 3, PIN_BLUE = 4, PIN_DIN = 5, PIN_GREEN = 6, PIN_SCL = 7, PIN_SDA = 8, PIN_LRCLK = 14, PIN_RED = 15,
       PIN_AMP = 16, PIN_BCLK = 22, PIN_MOTOR = 23 };
#endif
enum { MOTOR_ALONE = PIN_MOTOR != PIN_AMP };     // 試作機は，音が鳴る間ずっと震える
enum { SOUND_TEST = GA_KINDS + 1, SOUND_CHIME, SOUND_NEXT, SOUND_DONE, SOUND_LEAD, SOUND_OUT, SOUND_ASK, SOUND_TSUNAMI, SOUND_RAIN, SOUND_QUICK, SOUND_REASON, SOUND_REASONS = 7 };   // 音の確認に使う訓練の声，帰還命令のチャイム，集合の案内，登録の完了，指示の前置き，終わりの案内2つ，津波と大雨の前置き，緊急地震速報の短いサイレン，理由の声(2番から順に7つ)
void sound_start(void);
void sound_alarm(uint8_t kind, uint8_t flags);   // 止めるまで，決めた間隔で鳴らす．kind 0で止める
void sound_once(uint8_t kind, uint8_t flags);
void sound_guide(bool again);                    // 集合の案内．サイレンなしですぐ1回，あとは3分ごと，30分まで．againでなければ，流している途中は何もしない
void sound_done(void);                           // 最後のボタンが基地局に届いた．サイレンなしで1回だけ
void sound_buzz(int times);                      // 短く震える．1回=退避ボタンを受け付けた，2回=警報が届かない状態になった
const char *sound_speaks(void);                  // 声の言葉("ja"など)．サイレンとチャイム，振動，光は，どの言葉でも同じ
bool sound_broken(void);                         // 音を送れない
bool sound_stuck(uint32_t now);                  // 音の処理が固まった
bool sound_playing(void);
void sound_wake(void);                           // napの間はOSの時計が止まるので，起きたら時刻を見直させる
uint32_t sound_next(uint32_t now);               // 次に鳴らすまでのms
bool lan_start(const settings_t *, bool only);   // Wi-Fiの名前を登録したときだけtrue．onlyは，LoRaが使えないとき
bool lan_up(void);
bool lan_met(void);                              // つながってから，基地局の電文が届いたか
void lan_send(const uint8_t *, size_t);
size_t lan_receive(uint8_t out[GA_MAX]);         // なければ0
void lan_trust(void);                            // 今受け取った電文は，基地局の新しいもの．返事の宛先にする
uint32_t lan_from(void);                          // 最後に受け取った電文の送り元
void lan_fast(bool);                             // ソフトを受け取る間だけ，Wi-Fiを眠らせない
void lan_alone(bool);                            // LoRaが使えなくなった，または直った
void lan_forget(void);                           // 答えがない．全員あてに戻す
uint32_t lan_tick(uint32_t now, bool active, bool usb);
void lan_pause(void);
void lan_resume(void);
void near_start(const settings_t *);
void near_share(void);                           // lan.cがWi-Fiを使っているとき
void near_look(void);
bool near_result(ga_near out[2]);
bool near_busy(void);
void motion_start(void);
bool motion_recent(uint32_t now);                // 最近10分に動きがあったか
