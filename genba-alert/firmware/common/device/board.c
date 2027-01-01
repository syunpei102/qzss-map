#include "device.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_adc/adc_oneshot.h"
#include "esp_timer.h"
#include "esp_rom_sys.h"
#include "driver/gpio.h"

static adc_oneshot_unit_handle_t adc;
static adc_cali_handle_t cali;
void keep_in_sleep(const int *pins, int n) { for (int i = 0; i < n; i++) if (pins[i] >= 0) gpio_sleep_sel_dis(pins[i]); }
uint32_t now_ms(void) { return esp_timer_get_time() / 1000; }

void battery_start(void) {
  adc_oneshot_unit_init_cfg_t u = {.unit_id = ADC_UNIT_1};
  ESP_ERROR_CHECK(adc_oneshot_new_unit(&u, &adc));
  adc_oneshot_chan_cfg_t c = {.atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_DEFAULT};
  ESP_ERROR_CHECK(adc_oneshot_config_channel(adc, ADC_CHANNEL_0, &c));
  adc_cali_curve_fitting_config_t f = {.unit_id = ADC_UNIT_1, .atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_DEFAULT};
  if (adc_cali_create_scheme_curve_fitting(&f, &cali) != ESP_OK) cali = NULL;
}
int battery_percent(void) {
  // リチウムイオン電池の，電流が小さいときの目安．実物の電池で測って直す
  static const int mv[] = {3300, 3600, 3700, 3750, 3800, 3870, 3950, 4050, 4150}, pc[] = {0, 10, 20, 35, 50, 65, 78, 90, 100};
  int raw = 0, v = 0, sum = 0;
#if CONFIG_GENBA_XIAO                   // 青のライトと同じ線．測る間だけ，出力をやめる
  adc_oneshot_chan_cfg_t c = {.atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_DEFAULT};
  adc_oneshot_config_channel(adc, ADC_CHANNEL_0, &c); esp_rom_delay_us(500);
#endif
  bool ok = true;
  for (int i = 0; i < 8 && ok; i++) { ok = adc_oneshot_read(adc, ADC_CHANNEL_0, &raw) == ESP_OK; sum += raw; }
#if CONFIG_GENBA_XIAO
  gpio_config_t g = {.pin_bit_mask = 1ULL << PIN_BATTERY, .mode = GPIO_MODE_OUTPUT}; gpio_config(&g);
  keep_in_sleep((int[]){PIN_BATTERY}, 1);
#endif
  if (!ok) return 0;
  if (!cali || adc_cali_raw_to_voltage(cali, sum / 8, &v) != ESP_OK) v = sum / 8 * 3300 / 4095;
  v *= 2;                              // 同じ抵抗2本で半分にして測っている
  if (v <= mv[0]) return 0;
  for (int i = 1; i < 9; i++) if (v <= mv[i]) return pc[i-1] + (v - mv[i-1]) * (pc[i] - pc[i-1]) / (mv[i] - mv[i-1]);
  return 100;
}
