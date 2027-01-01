// 作業員の端末．眠って待ち，警報が届いたら鳴らし，返事と「退避した」を送る．
#include "app.h"
#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_random.h"
#include "esp_sleep.h"
#include "esp_task_wdt.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static settings_t set;
static terminal me;
static bool looking;

static void send_(void *c, const uint8_t *d, size_t n, bool wor) { e220_send(d, n, wor); }
static void listen_(void *c, bool always) { e220_listen(always); }
static void near_(void *c) { looking = true; near_look(); }
static void save_(void *c, uint32_t ctr, uint16_t alert) { settings_save_state(ctr, alert); }
static uint32_t random_(void *c) { return esp_random(); }
static uint32_t shown_at;
static void show_(void *c, tm_state s, uint8_t kind, bool training) {
  shown_at = now_ms(); sound_alarm(s == TM_ALARM ? kind : 0, training);
}
static void light(bool red, bool green, bool blue) {   
  gpio_set_level(PIN_RED, red); gpio_set_level(PIN_GREEN, green); gpio_set_level(PIN_BLUE, blue);
}
// 光り方．次に変えるまでのmsを返す
static uint32_t lights(uint32_t now, bool charging, bool full, bool trouble) {
  uint32_t t = now - shown_at;
  switch (me.state) {
    case TM_ALARM: if (me.kind == GA_RETURN) {         // 帰還命令は黄のゆっくりした点滅．赤は災害だけに使う
        uint32_t every = t > 600000 ? 3000 : 1000, lit = t > 600000 ? 60 : 500, at = t % every;
        light(at < lit, at < lit, false); return at < lit ? lit - at : every - at;
      }
      if (t > 600000) { light(t % 3000 < 60, false, false); return t % 3000 < 60 ? 60 - t % 3000 : 3000 - t % 3000; }  // 音が止まったら，光も節約する
      light(t / 250 % 2 == 0, false, false); return 250 - t % 250;
    case TM_SAFE_WAIT: light(false, t / 250 % 2 == 0, false); return 250 - t % 250;            // 送っている途中
    case TM_SAFE_OK: if (t < 10000) { light(false, true, false); return 10000 - t; }           // 届いた
      light(false, t % 3000 < 60, false); return t % 3000 < 60 ? 60 - t % 3000 : 3000 - t % 3000;
    default: break;
  }
  if (full) { light(false, true, false); return 1000; }
  if (charging) { light(false, now % 2000 < 1000, trouble && now % 2000 >= 1000); return 1000 - now % 1000; }   // つながらなければ青と交互
  uint32_t every = 30000, at = now % every;            // 待っている間は，30秒に1回だけ短く光る
  bool low = me.battery <= 20;                         // 赤=電池が少ない，青=つながらない，緑=正常
  light(at < 15 && low, at < 15 && !trouble && !low, at < 15 && trouble);
  return at < 15 ? 15 - at : every - at;
}
static void nap(uint32_t ms) {
  uart_wait_tx_idle_polling(UART_NUM_1);
  esp_sleep_enable_timer_wakeup((uint64_t)ms * 1000);
  esp_light_sleep_start();                             // 無線機のAUXかボタンでも起きる
}
void app_main(void) {
  settings_load(&set); battery_start();
  gpio_config_t leds = {.pin_bit_mask = 1ULL << PIN_RED | 1ULL << PIN_GREEN | 1ULL << PIN_BLUE, .mode = GPIO_MODE_OUTPUT};
  light(false, false, false); gpio_config(&leds);
  gpio_config_t in = {.pin_bit_mask = 1ULL << PIN_BUTTON | 1ULL << PIN_CHARGING, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE};
  gpio_config(&in);
  sound_start(); motion_start();
  keep_in_sleep((int[]){PIN_RED, PIN_GREEN, PIN_BLUE, PIN_CHARGING, PIN_AMP, PIN_MOTOR}, 6);
  bool radio = e220_start(set.channel);
  uint32_t ctr; uint16_t alert; settings_state(&ctr, &alert);
  if (set.ready && radio) {
    near_start(&set);
    tm_init(&me, (tm_io){.send = send_, .listen = listen_, .show = show_, .look_near = near_, .save = save_, .random = random_},
            set.key, set.site, set.id, ctr, alert, now_ms());
  }
  gpio_wakeup_enable(PIN_AUX, GPIO_INTR_LOW_LEVEL); gpio_wakeup_enable(PIN_BUTTON, GPIO_INTR_LOW_LEVEL);
  esp_sleep_enable_gpio_wakeup(); esp_task_wdt_add(NULL);
  uint32_t full_until = 0; bool was_charging = false, stuck = false;
  uint32_t pressed = 0, sensed = 0, awake_until = now_ms() + 3000; bool held = false;
  for (;;) {
    uint32_t now = now_ms(); uint8_t frame[GA_MAX]; int rssi; size_t n; ga_near near[2];
    esp_task_wdt_reset();
    if (settings_console(&set)) sound_once(1);
    if (!set.ready || !radio) {                         // 設定がまだか，無線機の故障．青を速く点滅
      light(false, false, now / 200 % 2); if (usb_host()) vTaskDelay(pdMS_TO_TICKS(20)); else { light(false, false, now / 3000 % 2); nap(3000); } continue;
    }
    if (e220_busy()) awake_until = now + 60;
    while ((n = e220_receive(frame, &rssi))) tm_receive(&me, frame, n, now_ms());
    if (looking && near_result(near)) { looking = false; tm_near_found(&me, near, now_ms()); }
    bool charging = !gpio_get_level(PIN_CHARGING);
    if (!sensed || now - sensed > 60000) { sensed = now | 1; tm_sense(&me, battery_percent(), motion_recent(now), charging); }
    if (was_charging && !charging) full_until = battery_percent() >= 90 ? (now + 600000) | 1 : 0;   // 充電が終わったら10分だけ緑をつけておく
    was_charging = charging; if (full_until && (int32_t)(now - full_until) >= 0) full_until = 0;
    if (!gpio_get_level(PIN_BUTTON)) {                  // 退避ボタンは2秒の長押し
      if (!pressed) { pressed = now | 1; held = false; }
      if (!held && now - pressed >= 2000) {
        held = true; tm_sense(&me, battery_percent(), true, charging);
        if (me.active) { tm_hold(&me, now); sound_buzz(); } else sound_once(SOUND_TEST);   // 警報がないときは，音の確認
      }
      if (now - pressed > 15000 && !stuck) { stuck = true; gpio_wakeup_disable(PIN_BUTTON); }   // 押されたままなら，眠って電池を守る
    } else {
      if (pressed && !held && now - pressed > 50 && me.active && me.state != TM_ALARM) sound_once(me.kind);   // 短押しで聞き直す
      if (stuck) { stuck = false; gpio_wakeup_enable(PIN_BUTTON, GPIO_INTR_LOW_LEVEL); }
      pressed = 0;
    }
    uint32_t next = tm_tick(&me, now_ms()), other = lights(now_ms(), charging, full_until, me.beat_tries && !me.link_ok && !me.beat_wait);
    if (other < next) next = other;
    other = sound_next(now_ms()); if (other < next) next = other;
    bool stay = (pressed && !stuck) || usb_host() || sound_playing() || near_busy() || e220_busy() || (int32_t)(awake_until - now_ms()) > 0;
    if (stay || next < 20) vTaskDelay(pdMS_TO_TICKS(next < 5 ? 1 : 5)); else nap(next > 60000 ? 60000 : next);
  }
}
