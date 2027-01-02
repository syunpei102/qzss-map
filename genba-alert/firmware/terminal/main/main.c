// 作業員の端末．眠って待ち，警報が届いたら鳴らし，返事と「確認しました」を送る．
#include "app.h"
#include "ota.h"
#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_pm.h"
#include "esp_random.h"
#include "esp_sleep.h"
#include "esp_system.h"
#include "esp_task_wdt.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

const __attribute__((section(".rodata_custom_desc"), used)) ota_mark_t ota_mark = {OTA_MAGIC,
#if CONFIG_GENBA_XIAO
  BOARD_XIAO,
#else
  BOARD_TERMINAL,
#endif
  GENBA_VERSION, 0};
static settings_t set;
static terminal me;
static bool looking, radio, lan;             // radio=LoRaの無線機が動く，lan=現場のWi-Fiも使う
static TaskHandle_t self;
static bool rang;                            // 新しい警報で鳴り始めた
#ifndef LORA_CHECK_MS
#define LORA_CHECK_MS 1800000                  // LoRaの無線機が答えるかを確かめる間隔
#define LORA_RETRY_MS 300000                   // 止まっているとき，直ったかを確かめる間隔
#endif
#ifndef ALONE_MS
#define ALONE_MS 60000
#endif
enum { AGAIN_MS = 1800000 };                   // 警報が届かない状態が続いたら震えるまでと，次に震えるまで
#ifndef PROVE_MS
#define PROVE_MS 600000                        // 新しいソフトで，基地局と話せるのを待つ時間
#endif
enum { HELLO_MS = 3000, HELLOS = 5, HELLO_ONLY_MS = 20000, HELLO_SLOW_MS = 120000, UPDATE_PERCENT = 40 };

static void send_(void *c, const uint8_t *d, size_t n, bool wor) { if (radio) e220_send(d, n, wor); }
static void lan_(void *c, const uint8_t *d, size_t n) { if (lan) lan_send(d, n); }
static void listen_(void *c, bool always) { if (radio) e220_listen(always); }
static void near_(void *c) { looking = true; near_look(); }
static void save_(void *c, uint32_t ctr, uint16_t alert) { settings_save_state(ctr, alert); }
static uint32_t random_(void *c) { return esp_random(); }
static uint32_t shown_at;
static void show_(void *c, tm_state s, uint8_t kind, bool training) {
  if (s == TM_ALARM) ota_cancel();                     // 警報が先．更新はやめる
  static bool told;                                    // 完了の声は，1つの警報で1回だけ
  shown_at = now_ms(); rang |= s == TM_ALARM; if (s == TM_ALARM) told = false;
  if (s == TM_ALARM) sound_alarm(kind, me.flags);
  else if (s == TM_SAFE_OK && ga_two(kind)) sound_guide(false);   // 途中なら続ける
  else if ((s == TM_SAFE_OK || s == TM_THERE_OK) && !told) { told = true; sound_done(); }   // ボタンを押しただけでなく，基地局に届いてから
  else if (s != TM_SAFE_WAIT || !ga_two(kind)) sound_alarm(0, 0);
}
static bool powered(void) { return usb_host() || (PIN_CHARGING >= 0 && !gpio_get_level(PIN_CHARGING)); }
static void update_(void *c, const uint8_t *d, size_t n) {
  ota_offer(d, n, lan_from(), me.active ? WHY_ALARM : set.lora && !radio ? WHY_RADIO :
            !powered() && battery_percent() < UPDATE_PERCENT ? WHY_BATTERY : 0);
}
static void light(bool red, bool green, bool blue) {   
  gpio_set_level(PIN_RED, red); gpio_set_level(PIN_GREEN, green); gpio_set_level(PIN_BLUE, blue);
}
// 光り方．次に変えるまでのmsを返す
static uint32_t lights(uint32_t now, bool charging, bool full, bool trouble) {
  uint32_t t = now - shown_at;
  switch (me.state) {
    case TM_ALARM: if (ga_calm(me.kind, me.flags)) {   // 帰還命令と作業の中止は黄のゆっくりした点滅．赤は災害と避難の指示だけに使う
        uint32_t every = t > 600000 ? 3000 : 1000, lit = t > 600000 ? 60 : 500, at = t % every;
        light(at < lit, at < lit, false); return at < lit ? lit - at : every - at;
      }
      if (t > 600000) { light(t % 3000 < 60, false, false); return t % 3000 < 60 ? 60 - t % 3000 : 3000 - t % 3000; }  // 音が止まったら，光も節約する
      light(t / 250 % 2 == 0, false, false); return 250 - t % 250;
    // 地震: 無事を押したら黄，集合を押したら緑．速い点滅は送っている途中．ほかの警報は，1回のボタンで緑
    case TM_SAFE_WAIT: { bool a = t / 250 % 2 == 0; light(a && ga_two(me.kind), a, false); return 250 - t % 250; }
    case TM_THERE_WAIT: light(false, t / 250 % 2 == 0, false); return 250 - t % 250;
    case TM_SAFE_OK: if (ga_two(me.kind)) {            // 短い黄を2回ずつ．帰還命令の，1秒ごとの長い黄と見分ける
        uint32_t lit = t > 600000 ? 60 : 150, at = t % 2000; bool a = at < lit || (at >= 350 && at < 350 + lit);
        light(a, a, false); return at < lit ? lit - at : at < 350 ? 350 - at : at < 350 + lit ? 350 + lit - at : 2000 - at;
      }
      if (t < 10000) { light(false, true, false); return 10000 - t; }                          // 届いた
      light(false, t % 3000 < 60, false); return t % 3000 < 60 ? 60 - t % 3000 : 3000 - t % 3000;
    case TM_THERE_OK: { uint32_t every = t < 60000 ? 1000 : 3000, lit = t < 60000 ? 500 : 60, at = t % every;
      light(false, at < lit, false); return at < lit ? lit - at : every - at; }
    default: break;
  }
  switch (ota_light(now)) {                            // ソフトの更新: 途中=白のゆっくり点滅，成功=緑の速い点滅，失敗=紫のゆっくり点滅
    case LIGHT_LOADING: { bool a = now / 1000 % 2; light(a, a, a); return 1000 - now % 1000; }
    case LIGHT_GOOD: light(false, now / 150 % 2, false); return 150 - now % 150;
    case LIGHT_BAD: { bool a = now / 1000 % 2; light(a, false, a); return 1000 - now % 1000; }
    default: break;
  }
  if (full) { light(false, true, false); return 1000; }
  if (charging) { light(false, now % 2000 < 1000, trouble && now % 2000 >= 1000); return 1000 - now % 1000; }   // つながらなければ青と交互
  uint32_t every = trouble ? 5000 : 30000, at = now % every;   // 待っている間は，30秒に1回だけ短く光る．警報が届かないときは5秒に1回
  bool low = me.battery <= 20;                         // 赤=電池が少ない，青=警報が届かない，緑=正常
  if (low && trouble) low = now / every % 2;           // 両方なら，赤と青を交互に
  light(at < 15 && low, at < 15 && !trouble && !low, at < 15 && trouble && !low);
  return at < 15 ? 15 - at : every - at;
}
static void nap(uint32_t ms) {
  if (radio) uart_wait_tx_idle_polling(UART_NUM_1);
  esp_sleep_enable_timer_wakeup((uint64_t)ms * 1000);
  esp_light_sleep_start(); sound_wake();               // 無線機のAUXかボタンでも起きる
}
static void IRAM_ATTR on_pin(void *pin) {
  gpio_intr_disable((int)pin); BaseType_t up = pdFALSE; vTaskNotifyGiveFromISR(self, &up); if (up) portYIELD_FROM_ISR();
}
// Wi-Fiにつなぐ端末は，つないだまま自動で眠らせる．napで眠らせると，Wi-Fiが切れてしまう
static void rest(uint32_t ms) {
  if (radio) gpio_intr_enable(PIN_AUX);
  if (gpio_get_level(PIN_BUTTON)) gpio_intr_enable(PIN_BUTTON);
  ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(ms));         // 無線機，ボタン，Wi-Fiの電文でも起きる
}
void app_main(void) {
  const uint32_t born = now_ms();                      // 再起動しても，時計が0に戻るとは限らない
  settings_load(&set); battery_start();
  gpio_config_t leds = {.pin_bit_mask = 1ULL << PIN_RED | 1ULL << PIN_GREEN | 1ULL << PIN_BLUE, .mode = GPIO_MODE_OUTPUT};
  light(false, false, false); gpio_config(&leds);
  gpio_config_t in = {.pin_bit_mask = 1ULL << PIN_BUTTON | (PIN_CHARGING < 0 ? 0 : 1ULL << (PIN_CHARGING & 63)), .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE};
  gpio_config(&in);
#if CONFIG_GENBA_XIAO                                  // 基板の上のWi-Fiアンテナを選ぶ
  gpio_config_t ant = {.pin_bit_mask = 1ULL << PIN_ANT_ON | 1ULL << PIN_ANT_OUT, .mode = GPIO_MODE_OUTPUT};
  gpio_set_level(PIN_ANT_ON, 0); gpio_set_level(PIN_ANT_OUT, 0); gpio_config(&ant); keep_in_sleep((int[]){PIN_ANT_ON, PIN_ANT_OUT}, 2);
#endif
  sound_start(); settings_speaks(sound_speaks()); motion_start();
  keep_in_sleep((int[]){PIN_RED, PIN_GREEN, PIN_BLUE, PIN_CHARGING, PIN_AMP, PIN_MOTOR, PIN_BUTTON}, 7);
  radio = set.lora && e220_start(set.channel); self = xTaskGetCurrentTaskHandle();
  uint32_t ctr; uint16_t alert; settings_state(&ctr, &alert);
  if (set.ready && (radio || set.ssid[0])) {
    near_start(&set); lan = lan_start(&set, !radio); if (lan) near_share();
    tm_init(&me, (tm_io){.send = send_, .lan = lan_, .listen = listen_, .show = show_, .look_near = near_, .save = save_, .random = random_, .update = update_},
            set.key, set.site, set.id, ctr, alert, now_ms());
    me.lan_only = !radio;
  }
  ota_start(&set);
  const bool works = set.ready && (radio || lan);
  if (radio) gpio_wakeup_enable(PIN_AUX, GPIO_INTR_LOW_LEVEL);
  gpio_wakeup_enable(PIN_BUTTON, GPIO_INTR_LOW_LEVEL);
  esp_sleep_enable_gpio_wakeup(); esp_task_wdt_add(NULL);
  esp_pm_lock_handle_t awake = NULL; bool locked = false, was_up = false, was_lost = true; int hellos = 0; uint32_t hello_at = 0;
  if (lan) {
    esp_pm_lock_create(ESP_PM_NO_LIGHT_SLEEP, 0, "work", &awake);
    esp_pm_config_t pm = {.max_freq_mhz = 160, .min_freq_mhz = 40, .light_sleep_enable = true}; ESP_ERROR_CHECK(esp_pm_configure(&pm));
    gpio_install_isr_service(0);
    if (radio) gpio_isr_handler_add(PIN_AUX, on_pin, (void *)PIN_AUX);
    gpio_isr_handler_add(PIN_BUTTON, on_pin, (void *)PIN_BUTTON);
  }
  uint32_t full_until = 0; bool was_charging = false, stuck = false, was_busy = false;
  uint32_t checked = now_ms(), alone_at = 0, shaken = 0; bool shook = false;
  uint32_t pressed = 0, sensed = 0, awake_until = now_ms() + 3000; bool held = false;
  for (;;) {
    uint32_t now = now_ms(); uint8_t frame[GA_MAX]; int rssi; size_t n; ga_near near[2];
    esp_task_wdt_reset();
    if (settings_console(&set)) sound_once(1, 0);
    if (ota_proving()) {                               // 新しいソフトの試し運転．基地局と話せたら確定，10分たっても話せなければ前に戻す
      if (lan && lan_met() && (radio || !set.lora) && !sound_broken()) ota_proven(); else if (now - born > PROVE_MS && !me.active) ota_give_up();
    }
    if (sound_stuck(now)) esp_restart();               // 起動し直し，警報の途中なら，次の呼びかけで鳴り直す
    if (!works) {
      if (set.ready && set.lora && !usb_host() && now - born > LORA_RETRY_MS) esp_restart();    // 無線機が直っていないか，起動から試す
      // 設定がまだか，無線機の故障．青を速く点滅
      light(false, false, now / 200 % 2); if (usb_host()) vTaskDelay(pdMS_TO_TICKS(20)); else { light(false, false, now / 3000 % 2); nap(3000); } continue;
    }
    if (radio && e220_busy()) awake_until = now + 60;
    while (radio && (n = e220_receive(frame, &rssi))) tm_receive(&me, frame, n, now_ms());
    while (lan && (n = lan_receive(frame))) if (tm_receive(&me, frame, n, now_ms())) lan_trust();
    if (looking && near_result(near)) { looking = false; tm_near_found(&me, near, now_ms()); }
    bool charging = PIN_CHARGING >= 0 && !gpio_get_level(PIN_CHARGING);
    if (!sensed || now - sensed > 60000) { sensed = now | 1; tm_sense(&me, battery_percent(), motion_recent(now), charging); }
    if (was_charging && !charging) full_until = battery_percent() >= 90 ? (now + 600000) | 1 : 0;   // 充電が終わったら10分だけ緑をつけておく
    was_charging = charging; if (full_until && (int32_t)(now - full_until) >= 0) full_until = 0;
    if (rang) { rang = false; if (pressed) held = true; }   // 警報の前から押していたボタンを，退避と受け取らない．一度離してもらう
    if (!gpio_get_level(PIN_BUTTON)) {                  // 退避ボタンは2秒の長押し
      if (!pressed) { pressed = now | 1; held = false; ota_seen(); }
      if (!held && now - pressed >= 2000) {
        held = true; tm_sense(&me, battery_percent(), true, charging);
        if (me.active) {
          const bool took = tm_hold(&me, now);
          if (tm_half(&me)) sound_guide(true); else if (took) sound_buzz(1);   // 1回目のすぐあとなら，案内をもう一度
        } else sound_once(SOUND_TEST, 0);   // 警報がないときは，音の確認
      }
      if (now - pressed > 15000 && !stuck) { stuck = true; gpio_wakeup_disable(PIN_BUTTON); }   // 押されたままなら，眠って電池を守る
    } else {
      if (pressed && !held && now - pressed > 50 && me.active && me.state != TM_ALARM) { if (tm_half(&me)) sound_guide(true); else sound_once(me.kind, me.flags); }   // 短押しで聞き直す
      if (stuck) { stuck = false; gpio_wakeup_enable(PIN_BUTTON, GPIO_INTR_LOW_LEVEL); }
      pressed = 0;
    }
    uint32_t lan_next = 60000;
    if (lan) {
      lan_next = lan_tick(now_ms(), me.active, charging || usb_host());
      bool up = lan_up();
      if (up != was_up) { was_up = up; hellos = up ? HELLOS : 0; hello_at = now_ms(); if (!up) tm_lan(&me, false, now_ms()); }
      if (me.lost && !was_lost) { lan_forget(); hello_at = now_ms(); }   // 基地局の宛先が変わったかもしれない
      if (up && !lan_met()) {                           // 基地局から答えが来るまで，名乗り続ける
        if ((int32_t)(now_ms() - hello_at) >= 0) {
          tm_lan(&me, true, now_ms()); if (hellos) hellos--;
          hello_at = now_ms() + (hellos ? HELLO_MS : radio ? HELLO_SLOW_MS : HELLO_ONLY_MS);
        }
        int32_t left = hello_at - now_ms(); if (left < 1) left = 1;
        if ((uint32_t)left < lan_next) lan_next = left;
      }
      was_lost = me.lost;
    }
    // LoRaの無線機が，使っている途中で止まっていないか．警報の間は，じゃまをしない
    if (set.lora && !me.active && !me.beat_wait && !ota_busy() && !sound_playing() && !(radio && e220_busy() && !e220_suspect())) {
      uint32_t t = now_ms();
      if (t - checked > (radio ? LORA_CHECK_MS : LORA_RETRY_MS) || (radio && e220_suspect())) {
        bool ok = e220_check(radio ? 3 : 1); checked = now_ms();
        if (ok != radio) {
          radio = ok; me.lan_only = !radio; if (lan) lan_alone(!radio);
          if (radio) gpio_wakeup_enable(PIN_AUX, GPIO_INTR_LOW_LEVEL);
          else { gpio_wakeup_disable(PIN_AUX); if (lan) gpio_intr_disable(PIN_AUX); }              // 止まった無線機に，起こされ続けない
          if (lan && radio) gpio_isr_handler_add(PIN_AUX, on_pin, (void *)PIN_AUX);
        }
      }
    }
    me.lan_met = lan && lan_met();
    tm_fault(&me, (sound_broken() ? GA_R_MUTE : 0) | (set.lora && !radio ? GA_R_NOLORA : 0), now_ms());
    if (ota_busy() != was_busy) { was_busy = !was_busy; lan_fast(was_busy); }
    uint8_t news[5]; if (lan && lan_met() && ota_report(news)) tm_say(&me, GA_VERSION, news, sizeof news);
    if (ota_written() && !me.active && !sound_playing()) { vTaskDelay(pdMS_TO_TICKS(300)); esp_restart(); }
    // LoRaをつけた端末では，無線機の故障も青で知らせる．試作機では，基地局からの答えがあるかを見る
    bool trouble = sound_broken() || (set.lora && !radio) || me.lost || me.blind || (!radio && !lan_met());
    // 光だけでは気づきにくい．1分続いたら，2回震えて知らせる
    if (!trouble) alone_at = 0; else if (!alone_at) { alone_at = now_ms() | 1; shook = false; }
    if (alone_at && !shook && !me.active && !ota_busy() && (int32_t)(now_ms() - alone_at) > ALONE_MS &&
        (!shaken || now_ms() - shaken + 1 > AGAIN_MS)) { shook = true; shaken = now_ms() | 1; sound_buzz(2); }
    uint32_t next = tm_tick(&me, now_ms()), other = lights(now_ms(), charging, full_until, trouble);
    if (lan_next < next) next = lan_next;
    if (other < next) next = other;
    other = sound_next(now_ms()); if (other < next) next = other;
    bool stay = (pressed && !stuck) || ota_busy() || usb_host() || sound_playing() || near_busy() || (radio && e220_busy()) || (int32_t)(awake_until - now_ms()) > 0;
    if (lan && stay != locked) { locked = stay; if (stay) esp_pm_lock_acquire(awake); else esp_pm_lock_release(awake); }
    if (stay || next < 20) vTaskDelay(pdMS_TO_TICKS(next < 5 ? 1 : 5)); else if (lan) rest(next > 20000 ? 20000 : next); else nap(next > 60000 ? 60000 : next);
  }
}
