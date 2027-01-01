// 端末と中継機で同じ部分: LoRa無線機E220，設定の保存，電池の電圧．
#pragma once
#include "frame.h"
#include "sdkconfig.h"

// 端末と中継機で同じ配線にしたピン
enum { PIN_BATTERY = 0, PIN_AUX = 1, PIN_BUTTON = 2, PIN_LORA_TX = 18, PIN_LORA_RX = 19, PIN_M0 = 20, PIN_M1 = 21,
#if CONFIG_GENBA_XIAO
       PIN_CHARGING = -1 };            // 充電中を知らせる線がない
#else
       PIN_CHARGING = 17 };
#endif

typedef struct {
  uint8_t site, id, channel, wifi_channel, key[GA_KEY];
  char ssid[33], password[65];
  bool lora;                         // falseは，LoRaの無線機をつけない試作機
  bool ready;                        // 現場，番号，鍵がそろった
} settings_t;

void settings_load(settings_t *);
void settings_state(uint32_t *ctr, uint16_t *alert);
void settings_save_state(uint32_t ctr, uint16_t alert);
// USBでつながったパソコンからの1行の命令を処理する．テストの依頼があればtrue
bool settings_console(settings_t *);
bool usb_host(void);

bool e220_start(uint8_t channel);     // 設定が違うときだけ書き直す
void e220_listen(bool always);
void e220_send(const uint8_t *, size_t, bool wor);
size_t e220_receive(uint8_t out[GA_MAX], int *rssi);   // なければ0
bool e220_busy(void);

void battery_start(void);
int battery_percent(void);
uint32_t now_ms(void);
void keep_in_sleep(const int *pins, int n);             // マイコンが眠っても，ピンの状態を変えない
