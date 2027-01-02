// 仮想のマイコンにない部品の代わり．何が起きたかを「@」で始まる行で知らせ，「!」で始まる行で操作を受ける．
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/i2s_std.h"
#include "driver/uart.h"
#include "driver/usb_serial_jtag.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_adc/adc_oneshot.h"
#include "esp_eth.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_pm.h"
#include "esp_rom_crc.h"
#include "esp_rom_uart.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/sockets.h"

#define AS(type, name, ...) type __wrap_##name(__VA_ARGS__)
#define OK(name, ...) AS(esp_err_t, name, __VA_ARGS__) { return ESP_OK; }
static unsigned ms(void) { return esp_timer_get_time() / 1000; }

// ---- 音．本物と同じ速さ(16kHz)で受け取り，中身の確認の値を出す
enum { ROOM = 1440 };                       // 送り待ちに入る数(6×240)．これがなくなると，音が途切れる
static volatile int sound_fault;            // 1=音を受け取らない，2=固まる
static bool on; static uint32_t crc, samples, gaps; static int64_t empty_at;
AS(esp_err_t, i2s_new_channel, const i2s_chan_config_t *c, i2s_chan_handle_t *tx, i2s_chan_handle_t *rx) { *tx = (void *)1; return ESP_OK; }
AS(esp_err_t, i2s_channel_init_std_mode, i2s_chan_handle_t h, const i2s_std_config_t *c) {
  printf("@i2s rate=%u bclk=%d ws=%d dout=%d\n", (unsigned)c->clk_cfg.sample_rate_hz, c->gpio_cfg.bclk, c->gpio_cfg.ws, c->gpio_cfg.dout); return ESP_OK;
}
AS(esp_err_t, i2s_channel_enable, i2s_chan_handle_t h) { if (on) printf("@bad enable twice\n"); on = true; crc = samples = gaps = 0; empty_at = 0; return ESP_OK; }
AS(esp_err_t, i2s_channel_disable, i2s_chan_handle_t h) {
  if (!on) printf("@bad disable twice\n");
  on = false; printf("@audio t=%u n=%u crc=%08x gaps=%u stack=%u\n", ms(), (unsigned)samples, (unsigned)crc, (unsigned)gaps, (unsigned)uxTaskGetStackHighWaterMark(NULL)); return ESP_OK;
}
AS(esp_err_t, i2s_channel_write, i2s_chan_handle_t h, const void *d, size_t n, size_t *done, uint32_t wait) {
  if (!on) printf("@bad write while off\n");
  if (sound_fault == 1) { vTaskDelay(pdMS_TO_TICKS(wait)); *done = 0; return ESP_ERR_TIMEOUT; }
  while (sound_fault == 2) vTaskDelay(100);                            // 固まる
  int64_t now = esp_timer_get_time();
  if (!samples) printf("@sound t=%u\n", ms());
  if (samples && now > empty_at) gaps++;
  if (now > empty_at) empty_at = now;
  empty_at += (int64_t)(n / 2) * 1000000 / 16000; crc = esp_rom_crc32_le(crc, d, n); samples += n / 2; *done = n;
  int64_t over = empty_at - now - (int64_t)ROOM * 1000000 / 16000;
  if (over > 0) vTaskDelay(pdMS_TO_TICKS(over / 1000 + 1));
  return ESP_OK;
}

// ---- ピン．ボタンは「!button 0」で押す
static int level[64]; static bool button_up = true, irq[64]; static gpio_isr_t handler[64]; static void *arg_of[64];
AS(esp_err_t, gpio_set_level, gpio_num_t p, uint32_t v) {
  if (p >= 0 && p < 64 && level[p] != (int)v) { level[p] = v; printf("@pin %d %d t=%u\n", p, (int)v, ms()); }
  return ESP_OK;
}
AS(int, gpio_get_level, gpio_num_t p) { return p == 2 ? button_up : 1; }
OK(gpio_config, const gpio_config_t *c) OK(gpio_install_isr_service, int f) OK(gpio_sleep_sel_dis, gpio_num_t p)
OK(gpio_wakeup_enable, gpio_num_t p, gpio_int_type_t t) OK(gpio_wakeup_disable, gpio_num_t p)
AS(esp_err_t, gpio_isr_handler_add, gpio_num_t p, gpio_isr_t f, void *a) { handler[p] = f; arg_of[p] = a; return ESP_OK; }
AS(esp_err_t, gpio_intr_enable, gpio_num_t p) { irq[p] = true; return ESP_OK; }
AS(esp_err_t, gpio_intr_disable, gpio_num_t p) { irq[p] = false; return ESP_OK; }

// ---- 電池と動きセンサー
static int battery_mv = 4000; static bool usb = true, moving;
AS(esp_err_t, adc_oneshot_new_unit, const adc_oneshot_unit_init_cfg_t *c, adc_oneshot_unit_handle_t *h) { *h = (void *)1; return ESP_OK; }
OK(adc_oneshot_config_channel, adc_oneshot_unit_handle_t h, adc_channel_t c, const adc_oneshot_chan_cfg_t *f)
AS(esp_err_t, adc_oneshot_read, adc_oneshot_unit_handle_t h, adc_channel_t c, int *v) { *v = battery_mv / 2; return ESP_OK; }
AS(esp_err_t, adc_cali_create_scheme_curve_fitting, const adc_cali_curve_fitting_config_t *c, adc_cali_handle_t *h) { *h = (void *)1; return ESP_OK; }
AS(esp_err_t, adc_cali_raw_to_voltage, adc_cali_handle_t h, int raw, int *v) { *v = raw; return ESP_OK; }
AS(esp_err_t, i2c_new_master_bus, const i2c_master_bus_config_t *c, i2c_master_bus_handle_t *h) { *h = (void *)1; return ESP_OK; }
AS(esp_err_t, i2c_master_bus_add_device, i2c_master_bus_handle_t b, const i2c_device_config_t *c, i2c_master_dev_handle_t *h) { *h = (void *)1; return ESP_OK; }
OK(i2c_master_transmit, i2c_master_dev_handle_t h, const uint8_t *d, size_t n, int w)
AS(esp_err_t, i2c_master_transmit_receive, i2c_master_dev_handle_t h, const uint8_t *d, size_t n, uint8_t *o, size_t m, int w) {
  *o = d[0] == 0x0F ? 0x33 : d[0] == 0x31 && moving ? 0x40 : 0; return ESP_OK;
}
OK(esp_pm_configure, const void *c) OK(esp_pm_lock_acquire, esp_pm_lock_handle_t h) OK(esp_pm_lock_release, esp_pm_lock_handle_t h)
AS(esp_err_t, esp_pm_lock_create, esp_pm_lock_type_t t, int a, const char *n, esp_pm_lock_handle_t *h) { *h = (void *)1; return ESP_OK; }

// ---- Wi-Fi．つなぐ，切れるの知らせだけをまね，中の通信は仮想のLANで行う
static esp_netif_t *net; static esp_eth_handle_t eth; static volatile bool joined, linked, away; static ip_event_got_ip_t got;
static void up(void) {
#if TEST_BROKEN == 2                          // Wi-Fiにつながらなくなった，できの悪いソフト
  return;
#endif
  if (joined && linked && !away) esp_event_post(IP_EVENT, IP_EVENT_STA_GOT_IP, &got, sizeof got, 0);
}
static void on_ip(void *a, esp_event_base_t b, int32_t id, void *d) { got = *(ip_event_got_ip_t *)d; got.ip_info.netmask.addr = 0;   // 仮想のLANは，10.0.2.255あてを通さない．255.255.255.255あてにさせる
  linked = true; up(); }
AS(esp_netif_t *, esp_netif_create_default_wifi_sta, void) {
  esp_netif_config_t c = ESP_NETIF_DEFAULT_ETH(); net = esp_netif_new(&c);
  eth_mac_config_t m = ETH_MAC_DEFAULT_CONFIG(); eth_phy_config_t p = ETH_PHY_DEFAULT_CONFIG(); p.phy_addr = 1; p.reset_gpio_num = -1; p.autonego_timeout_ms = 100;
  esp_eth_config_t e = ETH_DEFAULT_CONFIG(esp_eth_mac_new_openeth(&m), esp_eth_phy_new_dp83848(&p));
  ESP_ERROR_CHECK(esp_eth_driver_install(&e, &eth)); ESP_ERROR_CHECK(esp_netif_attach(net, esp_eth_new_netif_glue(eth)));
  esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_GOT_IP, on_ip, NULL); ESP_ERROR_CHECK(esp_eth_start(eth)); return net;
}
OK(esp_wifi_init, const wifi_init_config_t *c) OK(esp_wifi_deinit, void) OK(esp_wifi_start, void) OK(esp_wifi_set_mode, wifi_mode_t m)
OK(esp_wifi_set_storage, wifi_storage_t s) OK(esp_wifi_set_country_code, const char *c, bool p) OK(esp_wifi_set_bandwidth, wifi_interface_t i, wifi_bandwidth_t b)
AS(esp_err_t, esp_wifi_set_ps, wifi_ps_type_t t) { printf("@wifi sleep=%d\n", t); return ESP_OK; }
AS(esp_err_t, esp_wifi_set_config, wifi_interface_t i, wifi_config_t *c) { printf("@wifi ssid=%.32s\n", c->sta.ssid); return ESP_OK; }
AS(esp_err_t, esp_wifi_connect, void) { joined = true; up(); return ESP_OK; }
static esp_err_t leave(void) {
  static wifi_event_sta_disconnected_t d; if (joined) { joined = false; esp_event_post(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, &d, sizeof d, 0); } return ESP_OK;
}
AS(esp_err_t, esp_wifi_disconnect, void) { return leave(); }
AS(esp_err_t, esp_wifi_stop, void) { return leave(); }

// 仮想のLANは，パソコンからの電文の送り元を127.0.0.1と書く．本当の宛先(10.0.2.2)に直す
ssize_t __real_lwip_recvfrom(int s, void *d, size_t n, int f, struct sockaddr *a, socklen_t *l);
ssize_t __wrap_lwip_recvfrom(int s, void *d, size_t n, int f, struct sockaddr *a, socklen_t *l) {
  ssize_t got = __real_lwip_recvfrom(s, d, n, f, a, l); struct sockaddr_in *in = (void *)a;
  if (got > 0 && in && in->sin_addr.s_addr == htonl(0x7F000001)) in->sin_addr.s_addr = htonl(0x0A000202);
  return got;
}

// ---- LoRaの無線機．設定に答えるだけで，電波は出さない
static volatile bool lora = true; static uint8_t says[9]; static int says_n;
int __real_uart_write_bytes(uart_port_t p, const void *d, size_t n); int __real_uart_read_bytes(uart_port_t p, void *d, uint32_t n, TickType_t w);
int __wrap_uart_write_bytes(uart_port_t p, const void *d, size_t n) {
  if (p != UART_NUM_1) return __real_uart_write_bytes(p, d, n);
  const uint8_t *c = d; static uint8_t kept[6]; says_n = 0;
  if (lora && n == 9 && c[0] == 0xC0) memcpy(kept, c + 3, 6);
  if (lora && n >= 3 && (c[0] == 0xC0 || c[0] == 0xC1)) { says[0] = 0xC1; says[1] = 0; says[2] = 6; memcpy(says + 3, kept, 6); says_n = 9; }
  return n;
}
int __wrap_uart_read_bytes(uart_port_t p, void *d, uint32_t n, TickType_t w) {
  if (p != UART_NUM_1) return __real_uart_read_bytes(p, d, n, w);
  int got = says_n; says_n = 0; if (got) memcpy(d, says, got); else if (w) vTaskDelay(w); return got;
}
// ---- USBの代わりに，試験のプログラムとつなぐ
static void command(const char *s) {
  int v = 0; const char *space = strchr(s, ' '); if (space) v = atoi(space + 1);
  if (!strncmp(s, "button", 6)) { button_up = v; if (!v && irq[2] && handler[2]) handler[2](arg_of[2]); }
  else if (!strncmp(s, "battery", 7)) battery_mv = v;
  else if (!strncmp(s, "usb", 3)) usb = v;
  else if (!strncmp(s, "sound", 5)) sound_fault = v;
  else if (!strncmp(s, "lora", 4)) lora = v;
  else if (!strncmp(s, "wifi", 4)) { away = !v; if (away) leave(); else up(); }
  printf("@did %s\n", s);
}
// 再起動すると，仮想のマイコンは前のソフトの読み込み結果を使い続けることがある．run.py に，仮想のマイコンごと入れ直させる．
AS(void, esp_restart_noos, void) { esp_rom_printf("\n@restart\n"); esp_rom_output_tx_wait_idle(0); for (;;) {} }
AS(esp_err_t, usb_serial_jtag_driver_install, usb_serial_jtag_driver_config_t *c) {
#if TEST_BROKEN == 1
  printf("@crash\n"); abort();               // 起動してすぐ止まる，できの悪いソフト
#endif
  setvbuf(stdout, NULL, _IOLBF, 512);
  return uart_driver_install(UART_NUM_0, 1024, 0, 0, NULL, 0);
}
AS(bool, usb_serial_jtag_is_connected, void) { return usb; }
AS(int, usb_serial_jtag_write_bytes, const void *d, size_t n, TickType_t w) { fwrite(d, 1, n, stdout); fflush(stdout); return n; }
AS(int, usb_serial_jtag_read_bytes, void *out, uint32_t n, TickType_t w) {     // 1文字ずつ呼ばれる
  static char line[200], pass[204]; static int at, size, sent;
  if (sent < size) { *(char *)out = pass[sent++]; return 1; }
  char c; while (uart_read_bytes(UART_NUM_0, &c, 1, 0) == 1) {
    if (c == '\r') continue;
    if (c != '\n') { if (at < (int)sizeof line - 1) line[at++] = c; continue; }
    line[at] = 0; at = 0;
    if (line[0] == '!') { command(line + 1); continue; }
    size = snprintf(pass, sizeof pass, "%s\n", line); sent = 0; *(char *)out = pass[sent++]; return 1;
  }
  return 0;
}
