// サイレンと定型の音声．はじめの30秒は続けて，その後は30秒ごとに1回，10分まで鳴らす．
#include "app.h"
#include "driver/gpio.h"
#include "driver/i2s_std.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define CLIP(n) extern const uint8_t n##_a[] asm("_binary_" #n "_pcm_start"), n##_z[] asm("_binary_" #n "_pcm_end");
CLIP(siren) CLIP(kind1) CLIP(kind2) CLIP(kind3) CLIP(kind4) CLIP(kind5) CLIP(training) CLIP(chime)
static const uint8_t *const clips[][2] = {{siren_a, siren_z}, {kind1_a, kind1_z}, {kind2_a, kind2_z}, {kind3_a, kind3_z}, {kind4_a, kind4_z}, {kind5_a, kind5_z}, {training_a, training_z}, {chime_a, chime_z}};
enum { SIREN = 0, CHIME = SOUND_TEST + 1 };     // 帰還命令は，災害のサイレンと聞き分けられるようチャイムで始める
enum { STEADY_MS = 30000, EVERY_MS = 30000, LIMIT_MS = 600000, STILL_MS = 300, BUZZ_MS = 300 };
static i2s_chan_handle_t out;
static TaskHandle_t task;
static int gain = 240;
static volatile uint8_t want;
static volatile bool drill, once, playing, buzz;
static volatile uint32_t began, next_at, serial;

static bool play(int c, uint32_t mine) {
  int16_t buf[256]; size_t done;
  for (const uint8_t *p = clips[c][0]; p < clips[c][1];) {
    if (mine != serial) return false;             // 止められたか，新しい警報が来た
    int n = 0; for (; n < 256 && p < clips[c][1]; n++) buf[n] = (*p++ - 128) * gain;
    i2s_channel_write(out, buf, n * 2, &done, portMAX_DELAY);
  }
  return true;
}
static void rest(int ms) { for (; ms > 0 && !want; ms -= 10) vTaskDelay(pdMS_TO_TICKS(10)); }   // 次の警報が来たら，すぐやめる
static void run(void *arg) {
  for (;;) {
    if (buzz) {                                    // 警報の振動と区別できるよう，止めてから1回だけ震わせる
      playing = true; buzz = false; rest(STILL_MS);
      if (!want) { gpio_set_level(PIN_MOTOR, 1); rest(BUZZ_MS); gpio_set_level(PIN_MOTOR, 0); }
      playing = false; continue;
    }
    if (!want) { ulTaskNotifyTake(pdTRUE, portMAX_DELAY); continue; }
    uint32_t mine = serial, now = now_ms();
    if (!once && now - began > LIMIT_MS) { want = 0; continue; }
    int32_t wait = next_at - now;
    if (wait > 0) { ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait)); continue; }
    playing = true; gpio_set_level(PIN_MOTOR, 1);
    i2s_channel_enable(out); gpio_set_level(PIN_AMP, 1); vTaskDelay(pdMS_TO_TICKS(10));
    bool whole = play(want == GA_RETURN ? CHIME : SIREN, mine) && (!drill || play(SOUND_TEST, mine)) && play(want, mine);
    if (whole) vTaskDelay(pdMS_TO_TICKS(120));   // たまっている分を鳴らし切る
    gpio_set_level(PIN_AMP, 0); i2s_channel_disable(out); gpio_set_level(PIN_MOTOR, 0);
    if (whole) { if (once) want = 0; else next_at = now_ms() - began < STEADY_MS ? now_ms() + 300 : now_ms() + EVERY_MS; }
    playing = false;
  }
}
void sound_start(void) {
  if (esp_reset_reason() == ESP_RST_BROWNOUT) gain = 120;   // 電圧が落ちて止まったあとは，小さめに鳴らして止まりにくくする
  gpio_config_t g = {.pin_bit_mask = 1ULL << PIN_AMP | 1ULL << PIN_MOTOR, .mode = GPIO_MODE_OUTPUT};
  gpio_set_level(PIN_AMP, 0); gpio_set_level(PIN_MOTOR, 0); gpio_config(&g);
  i2s_chan_config_t c = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_AUTO, I2S_ROLE_MASTER); c.auto_clear = true;
  ESP_ERROR_CHECK(i2s_new_channel(&c, &out, NULL));
  i2s_std_config_t s = {.clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(16000),
    .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO),
    .gpio_cfg = {.mclk = I2S_GPIO_UNUSED, .bclk = PIN_BCLK, .ws = PIN_LRCLK, .dout = PIN_DIN, .din = I2S_GPIO_UNUSED}};
  s.slot_cfg.slot_mask = I2S_STD_SLOT_BOTH;
  ESP_ERROR_CHECK(i2s_channel_init_std_mode(out, &s));
  xTaskCreate(run, "sound", 4096, NULL, 10, &task);
}
static void begin(uint8_t kind, bool training, bool single) {
  want = 0; drill = training; once = single; began = next_at = now_ms(); serial++; want = kind; xTaskNotifyGive(task);
}
void sound_alarm(uint8_t kind, bool training) { begin(kind, training, false); }
void sound_once(uint8_t kind) { begin(kind, false, true); }
void sound_wake(void) { if (want) xTaskNotifyGive(task); }
void sound_buzz(void) { buzz = true; xTaskNotifyGive(task); }
bool sound_playing(void) { return playing || buzz || (want && (int32_t)(next_at - now_ms()) < 50); }
uint32_t sound_next(uint32_t now) { if (!want) return 60000; int32_t d = next_at - now; return d < 1 ? 1 : d; }
