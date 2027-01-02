// サイレンと定型の音声．はじめの30秒は続けて，その後は30秒ごとに1回，10分まで鳴らす．
#include "app.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/gpio.h"
#include "driver/i2s_std.h"
#include "esp_partition.h"
#include "esp_system.h"
#include "mbedtls/sha256.h"
#include "opus.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define CLIP(n, kind) extern const uint8_t n##_a[] asm("_binary_" #n "_" #kind "_start"), n##_z[] asm("_binary_" #n "_" #kind "_end");
CLIP(siren, adpcm) CLIP(chime, adpcm)
CLIP(kind1, opus) CLIP(kind2, opus) CLIP(kind3, opus) CLIP(kind4, opus) CLIP(kind5, opus) CLIP(kind6, opus) CLIP(kind7, opus) CLIP(lead, opus) CLIP(out, opus) CLIP(ask, opus) CLIP(w2, opus) CLIP(w3, opus) CLIP(r2, opus) CLIP(r3, opus) CLIP(r4, opus) CLIP(r5, opus) CLIP(r6, opus) CLIP(r7, opus) CLIP(r8, opus) CLIP(next, opus) CLIP(done, opus) CLIP(training, opus)
enum { QUICK_BYTES = 17280, QUICK_REST = 9, VOICE_REST = 28 };      // 短いサイレンは，サイレンの初めの鐘9回．音のあとの無音(256個ずつ，16ミリ秒)は，入れずにここで作る
static const uint8_t *clips[][2] = {{siren_a, siren_z}, {kind1_a, kind1_z}, {kind2_a, kind2_z}, {kind3_a, kind3_z}, {kind4_a, kind4_z}, {kind5_a, kind5_z}, {kind6_a, kind6_z}, {kind7_a, kind7_z}, {training_a, training_z}, {chime_a, chime_z}, {next_a, next_z}, {done_a, done_z}, {lead_a, lead_z}, {out_a, out_z}, {ask_a, ask_z}, {w2_a, w2_z}, {w3_a, w3_z}, {siren_a, siren_a + QUICK_BYTES}, {r2_a, r2_z}, {r3_a, r3_z}, {r4_a, r4_z}, {r5_a, r5_z}, {r6_a, r6_z}, {r7_a, r7_z}, {r8_a, r8_z}};
// ほかの言葉の声は，ソフトとは別の場所(partitions.csv の voice)に1つだけ書く．中身は languages.py の pack()
//   ["GVOICE1" と0][言葉 8文字][続きの大きさ 4][続きのSHA-256 32] [声ごとの大きさ 4 × 22][声 …]
// 読めないか壊れていれば，まるごと使わず日本語で読む．1回の放送の中で，言葉を混ぜない
enum { PACKED = SOUND_REASON + SOUND_REASONS - 3, PACK_HEAD = 52 };
static char lang[16] = "ja";          // ほかの言葉なら "vi:1a2b"(うしろは，中身の確認の値の初め)
static bool foreign(int c) { return c && c != SOUND_CHIME && c != SOUND_QUICK; }       // サイレンとチャイムは，どの言葉でも同じ
static void load_voice(void) {
  const esp_partition_t *at = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x40, "voice");
  const void *map; esp_partition_mmap_handle_t h; uint8_t hash[32];
  if (!at || esp_partition_mmap(at, 0, at->size, ESP_PARTITION_MMAP_DATA, &map, &h) != ESP_OK) return;
  const uint8_t *p = map; uint32_t size, sizes[PACKED], sum = sizeof sizes; memcpy(&size, p + 16, 4);
  bool ok = !memcmp(p, "GVOICE1", 8) && p[8] >= 'a' && p[8] <= 'z' && !p[15] && size > sizeof sizes && size <= at->size - PACK_HEAD &&
            !mbedtls_sha256(p + PACK_HEAD, size, hash, 0) && !memcmp(hash, p + 20, 32);
  if (ok) { memcpy(sizes, p + PACK_HEAD, sizeof sizes); for (int i = 0; i < PACKED; i++) { if (!sizes[i] || sizes[i] > size - sum) { ok = false; break; } sum += sizes[i]; } }
  if (!ok || sum != size) { esp_partition_munmap(h); return; }
  snprintf(lang, sizeof lang, "%.7s:%02x%02x", (const char *)p + 8, p[20], p[21]); p += PACK_HEAD + sizeof sizes;
  for (int c = 0, i = 0; c < SOUND_REASON + SOUND_REASONS; c++) if (foreign(c)) { clips[c][0] = p; p += sizes[i++]; clips[c][1] = p; }
}
const char *sound_speaks(void) { return lang; }
enum { SIREN = 0 };     // 緊急地震速報は，早く読み始めるため短い方(SOUND_QUICK)．帰還命令は，災害のサイレンと聞き分けられるようチャイムで始める
enum { STEADY_MS = 30000, EVERY_MS = 30000, STUCK_MS = 5000, SHAKE_MS = 1500, LIMIT_MS = 600000, STILL_MS = 300, BUZZ_MS = 300,
       GUIDE_LIMIT_MS = 1800000 };
#ifndef GUIDE_MS
#define GUIDE_MS 180000
#endif
static i2s_chan_handle_t out;
static OpusDecoder *voice;                             // 声を戻す部品．用意できなければ，サイレンと振動と光だけで知らせる
static TaskHandle_t task;
static int gain = 240;
static volatile uint8_t want, reason;                  // reason=監督者の指示の理由．0は災害
static volatile bool drill, once, playing, broken;    // broken=音を送れない．次に最後まで鳴らせるまで残す
static bool failed;                                    // 今の1回で，音を送れなかった
static volatile uint8_t buzz;                          // 震わせる回数
static volatile uint32_t pulse;                        // 音の処理が最後に進んだ時刻
static volatile uint32_t began, next_at, serial;

// サイレンとチャイムは4ビット(IMA ADPCM)．声を戻す部品が働かなくても鳴るよう，計算を分ける．make_voice.py の unpack と同じ計算
static const int16_t steps[89] = {
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767};
static int unpack(int *value, int *at, int code) {
  static const int8_t move[8] = {-1, -1, -1, -1, 2, 4, 6, 8};
  int size = steps[*at], d = (size >> 3) + (code & 1 ? size >> 2 : 0) + (code & 2 ? size >> 1 : 0) + (code & 4 ? size : 0);
  int v = code & 8 ? *value - d : *value + d, n = *at + move[code & 7];
  *at = n < 0 ? 0 : n > 88 ? 88 : n;
  return *value = v < -32768 ? -32768 : v > 32767 ? 32767 : v;
}
static bool send(const int16_t *x, int n) {
  size_t done;
  if (i2s_channel_write(out, x, n * 2, &done, 1000) != ESP_OK) return !(failed = broken = true);   // 待ち続けて固まらない
  pulse = now_ms();
  return true;
}
// 声はOpus．20ミリ秒ごとに，長さ(1バイト)と中身が並ぶ
static bool speak(const uint8_t *p, const uint8_t *end, uint32_t mine) {
  enum { N = 320 };
  static int16_t pcm[N];
  if (!voice || opus_decoder_ctl(voice, OPUS_RESET_STATE) != OPUS_OK) return !(failed = broken = true);
  while (p < end) {
    if (mine != serial) return false;             // 止められたか，新しい警報が来た
    int size = *p++;
    if (size > end - p || opus_decode(voice, p, size, pcm, N, 0) != N) return !(failed = broken = true);
    p += size;
    for (int i = 0; i < N; i++) pcm[i] = (pcm[i] * gain) >> 8;
    if (!send(pcm, N)) return false;
  }
  return true;
}
static bool play(int c, uint32_t mine) {
  int16_t buf[256]; int value = 0, at = 0;
  if (!out) { failed = broken = true; return false; }
  const bool signal = c == SIREN || c == SOUND_QUICK || c == SOUND_CHIME;
  if (!signal && !speak(clips[c][0], clips[c][1], mine)) return false;
  for (const uint8_t *p = clips[c][0]; signal && p < clips[c][1];) {
    if (mine != serial) return false;             // 止められたか，新しい警報が来た
    int n = 0;
    for (; n < 256 && p < clips[c][1]; p++) {
      buf[n++] = (unpack(&value, &at, *p & 15) * gain) >> 8; buf[n++] = (unpack(&value, &at, *p >> 4) * gain) >> 8;
    }
    if (!send(buf, n)) return false;
  }
  memset(buf, 0, sizeof buf);
  for (int i = c == SIREN || c == SOUND_CHIME ? 0 : c == SOUND_QUICK ? QUICK_REST : VOICE_REST; i > 0; i--) {
    if (mine != serial) return false;
    if (!send(buf, 256)) return false;
  }
  return true;
}
// 始まりの音 → 訓練 → 前置き → 理由(災害なら，何が起きたか) → 行動 → ボタンの案内
static bool say(uint8_t kind, uint8_t why, uint32_t mine) {
  const bool order = why || kind == GA_RETURN;
  if (!play(ga_calm(kind, why << 3) ? SOUND_CHIME : kind == GA_QUAKE ? SOUND_QUICK : SIREN, mine) || (drill && !play(SOUND_TEST, mine))) return false;
  if (order && !play(SOUND_LEAD, mine)) return false;
  if (why >= 2 && why < 2 + SOUND_REASONS && !play(SOUND_REASON + why - 2, mine)) return false;
  if (!order && (kind == GA_HIGH || kind == GA_SLOPE) && !play(kind == GA_HIGH ? SOUND_TSUNAMI : SOUND_RAIN, mine)) return false;
  const bool press = kind == GA_HIGH || kind == GA_SLOPE || kind == GA_ASK || kind == GA_GATHER;   // ほかは，声の中にボタンの案内が入っている
  return play(kind, mine) && (!press || play(kind == GA_ASK ? SOUND_ASK : SOUND_OUT, mine));
}
static void rest(int ms) { for (; ms > 0 && !want; ms -= 10) { pulse = now_ms(); vTaskDelay(pdMS_TO_TICKS(10)); } }   // 次の警報が来たら，すぐやめる
static void run(void *arg) {
  for (;;) {
    if (buzz) {                                    // 警報の振動と区別できるよう，止めてから1回だけ震わせる
      int times = buzz; pulse = now_ms(); playing = true; buzz = 0;
      for (; times > 0 && !want; times--) {
        rest(STILL_MS); if (!want) { gpio_set_level(PIN_MOTOR, 1); rest(BUZZ_MS); gpio_set_level(PIN_MOTOR, 0); }
      }
      playing = false; continue;
    }
    if (!want) { ulTaskNotifyTake(pdTRUE, portMAX_DELAY); continue; }
    uint32_t mine = serial, now = now_ms();
    const bool guide = want == SOUND_NEXT, calm = guide || want == SOUND_DONE;   // 集合の案内と登録の完了．警報と間違えないよう，サイレンなしで，震えるのは初めだけ
    if (!once && now - began > (guide ? GUIDE_LIMIT_MS : LIMIT_MS)) { want = 0; continue; }
    int32_t wait = next_at - now;
    if (wait > 0) { ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait)); continue; }
    pulse = now; playing = true; failed = false; gpio_set_level(PIN_MOTOR, 1);
    if (out) i2s_channel_enable(out);
    gpio_set_level(PIN_AMP, 1); vTaskDelay(pdMS_TO_TICKS(10));
    if (calm) {
      for (int ms = 0; ms < BUZZ_MS && mine == serial; ms += 10) { pulse = now_ms(); vTaskDelay(pdMS_TO_TICKS(10)); }
      if (MOTOR_ALONE) gpio_set_level(PIN_MOTOR, 0);
    }
    bool whole = calm ? play(want, mine) : say(want, reason, mine);
    if (whole) { vTaskDelay(pdMS_TO_TICKS(120)); broken = false; }   // たまっている分を鳴らし切る
    bool bad = failed && mine == serial;
    if (bad) for (int ms = 0; ms < SHAKE_MS && mine == serial; ms += 10) { pulse = now_ms(); vTaskDelay(pdMS_TO_TICKS(10)); }   // 音の代わりに，振動だけで知らせる
    gpio_set_level(PIN_AMP, 0);
    if (out) i2s_channel_disable(out);
    gpio_set_level(PIN_MOTOR, 0);
    if (bad && mine == serial) { if (once) want = 0; else next_at = now_ms() + (guide ? GUIDE_MS : 1000); }
    else if (whole) { if (once) want = 0; else next_at = guide ? now_ms() + GUIDE_MS : now_ms() - began < STEADY_MS ? now_ms() + 300 : now_ms() + EVERY_MS; }
    playing = false;
  }
}
void sound_start(void) {
  load_voice();
  if (esp_reset_reason() == ESP_RST_BROWNOUT) gain = 120;   // 電圧が落ちて止まったあとは，小さめに鳴らして止まりにくくする
  gpio_config_t g = {.pin_bit_mask = 1ULL << PIN_AMP | 1ULL << PIN_MOTOR, .mode = GPIO_MODE_OUTPUT};
  gpio_set_level(PIN_AMP, 0); gpio_set_level(PIN_MOTOR, 0); gpio_config(&g);
  i2s_chan_config_t c = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_AUTO, I2S_ROLE_MASTER); c.auto_clear = true;
  if (i2s_new_channel(&c, &out, NULL) != ESP_OK) out = NULL;      // 音が使えなくても，振動と光と返事は動かす
  i2s_std_config_t s = {.clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(16000),
    .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO),
    .gpio_cfg = {.mclk = I2S_GPIO_UNUSED, .bclk = PIN_BCLK, .ws = PIN_LRCLK, .dout = PIN_DIN, .din = I2S_GPIO_UNUSED}};
  s.slot_cfg.slot_mask = I2S_STD_SLOT_BOTH;
  if (out && i2s_channel_init_std_mode(out, &s) != ESP_OK) { i2s_del_channel(out); out = NULL; }
  voice = opus_decoder_create(16000, 1, NULL);
  broken = !out || !voice;
  if (xTaskCreate(run, "sound", 20480, NULL, 10, &task) != pdPASS) abort();   // 起動し直す
}
static void begin(uint8_t kind, uint8_t flags, bool single) {
  want = 0; drill = flags & GA_F_TRAINING; reason = ga_reason(flags); once = single; began = next_at = now_ms(); serial++; want = kind; xTaskNotifyGive(task);
}
void sound_alarm(uint8_t kind, uint8_t flags) { begin(kind, flags, false); }
void sound_once(uint8_t kind, uint8_t flags) { begin(kind, flags, true); }
void sound_guide(bool again) { if (again || want != SOUND_NEXT) begin(SOUND_NEXT, 0, false); }
void sound_done(void) { begin(SOUND_DONE, 0, true); }
void sound_wake(void) { if (want) xTaskNotifyGive(task); }
void sound_buzz(int times) { buzz = times; xTaskNotifyGive(task); }
bool sound_broken(void) { return broken; }
// 鳴らしている途中か，鳴らす時刻を過ぎているのに，5秒間進んでいない
bool sound_stuck(uint32_t now) {
  const bool due = want && (int32_t)(now - next_at) > STUCK_MS;
  return (playing || due) && (int32_t)(now - pulse) > STUCK_MS;
}
bool sound_playing(void) { return playing || buzz || (want && (int32_t)(next_at - now_ms()) < 50); }
uint32_t sound_next(uint32_t now) { if (!want) return 60000; int32_t d = next_at - now; return d < 1 ? 1 : d; }
