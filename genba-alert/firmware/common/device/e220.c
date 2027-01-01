// E220-900T22S(JP)．920MHz帯，拡散率9，帯域125kHz，出力13dBm．宛先なしで，現場の全員に届ける．
#include <string.h>
#include "device.h"
#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define PORT UART_NUM_1
enum { NORMAL = 0, WOR_SEND = 1, WOR_LISTEN = 2, CONFIG = 3 };   // M1，M0の組み合わせ
static const char *TAG = "e220";
static int mode = -1, resting = NORMAL;
static uint8_t in[GA_MAX + 1];
static size_t in_len;
static uint32_t in_at;
static uint8_t air;                   // チャンネル
static bool suspect;

static bool ready(int ms) {           // AUXがHighなら，手が空いている
  for (int i = 0; i < ms; i += 2) { if (gpio_get_level(PIN_AUX)) return true; vTaskDelay(pdMS_TO_TICKS(2)); }
  return gpio_get_level(PIN_AUX);
}
static void set_mode(int m) {
  if (m == mode) return;
  ready(1500); vTaskDelay(pdMS_TO_TICKS(3));
  gpio_set_level(PIN_M0, m & 1); gpio_set_level(PIN_M1, m >> 1);
  vTaskDelay(pdMS_TO_TICKS(5)); ready(1500); mode = m;
}
static bool command(const uint8_t *cmd, size_t n, uint8_t *out, size_t want) {
  uart_flush_input(PORT); uart_write_bytes(PORT, cmd, n);
  return uart_read_bytes(PORT, out, want, pdMS_TO_TICKS(500)) == (int)want && out[0] == 0xC1;
}
bool e220_start(uint8_t channel) {
  gpio_config_t pins = {.pin_bit_mask = 1ULL << PIN_M0 | 1ULL << PIN_M1, .mode = GPIO_MODE_OUTPUT};
  gpio_config(&pins);
  gpio_config_t aux = {.pin_bit_mask = 1ULL << PIN_AUX, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE};
  gpio_config(&aux);
  keep_in_sleep((int[]){PIN_M0, PIN_M1, PIN_AUX, PIN_LORA_TX, PIN_BUTTON}, 5);
  uart_config_t u = {.baud_rate = 9600, .data_bits = UART_DATA_8_BITS, .stop_bits = UART_STOP_BITS_1, .source_clk = UART_SCLK_XTAL};
  ESP_ERROR_CHECK(uart_driver_install(PORT, 1024, 0, 0, NULL, 0));
  ESP_ERROR_CHECK(uart_param_config(PORT, &u));
  ESP_ERROR_CHECK(uart_set_pin(PORT, PIN_LORA_TX, PIN_LORA_RX, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE));
  vTaskDelay(pdMS_TO_TICKS(200)); air = channel; return e220_check(3);
}
bool e220_check(int tries) {
  suspect = false;
  if (!ready(tries > 1 ? 1500 : 100)) return false;      // 忙しいまま戻らない
  set_mode(CONFIG);
  // 宛先FFFF，9600bps・SF9/125kHz，200バイト・13dBm，チャンネル，強さをつける・起こす周期1秒，暗号なし(HMACで確かめる)
  const uint8_t want[8] = {0xFF, 0xFF, 0x70, 0x01, air, 0x81, 0, 0};
  uint8_t got[11] = {0}, write[11] = {0xC0, 0x00, 0x06};
  bool ok = false;
  for (int i = 0; i < tries && !ok; i++) {
    // 鍵(06，07)は読み出せないので，読めるところだけを比べる
    if (!command((uint8_t[]){0xC1, 0x00, 0x06}, 3, got, 9)) continue;
    if (memcmp(got + 3, want, 6)) {   // 書き込みの回数に限りがあるので，違うときだけ書く
      memcpy(write + 3, want, 6); command(write, 9, got, 9);
      ok = !memcmp(got + 3, want, 6);
    } else ok = true;
  }
  if (!ok) ESP_LOGE(TAG, "無線機から答えがありません．配線を確かめてください");
  set_mode(resting); uart_flush_input(PORT); in_len = 0;
  return ok;
}
bool e220_suspect(void) { return suspect; }
void e220_listen(bool always) { resting = always ? NORMAL : WOR_LISTEN; set_mode(resting); }
void e220_send(const uint8_t *data, size_t len, bool wor) {
  set_mode(wor ? WOR_SEND : NORMAL);
  uart_write_bytes(PORT, data, len); uart_wait_tx_done(PORT, pdMS_TO_TICKS(400));
  vTaskDelay(pdMS_TO_TICKS(10));
  if (!ready(4000)) { suspect = true; ESP_LOGW(TAG, "送信が終わりません"); }
  set_mode(resting);
}
bool e220_busy(void) { return in_len || !gpio_get_level(PIN_AUX); }
size_t e220_receive(uint8_t out[GA_MAX], int *rssi) {
  int n = uart_read_bytes(PORT, in + in_len, sizeof in - in_len, 0);
  if (n > 0) { in_len += n; in_at = now_ms(); }
  if (!in_len || (in_len < sizeof in && now_ms() - in_at < 12)) return 0;   // 12ms途切れたら，1つの電文の終わり
  size_t len = in_len - 1; *rssi = (int)in[len] - 256; memcpy(out, in, len); in_len = 0;
  return len;
}
