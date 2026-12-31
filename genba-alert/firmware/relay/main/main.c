// 中継機．基地局とはLoRaと構内LAN(Wi-Fi 2.4GHz)の両方でつながり，警報を送り直し，端末の返事を集める．
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include "device.h"
#include "relay.h"
#include "driver/gpio.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_pm.h"
#include "esp_sleep.h"
#include "esp_task_wdt.h"
#include "esp_wifi.h"
#include "esp_wifi_he.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "lwip/sockets.h"

enum { PIN_USB = 3, PIN_RED = 22, PIN_GREEN = 23, PORT = 47100 };
typedef struct { uint8_t len, data[GA_MAX]; } packet;    // len 0は，無線機かボタンで起きた印
static settings_t set;
static relay me;
static QueueHandle_t queue;
static int sock = -1;
static struct sockaddr_in base;                          // 基地局の宛先．正しい電文が届いたら，その送り元に直す
static volatile bool joined, beacon;
static bool lit, alarm_on;
static uint8_t lan_ok;
static esp_pm_lock_handle_t awake;

static void send_(void *c, const uint8_t *d, size_t n, bool wor) { e220_send(d, n, wor); }
static void listen_(void *c, bool always) { e220_listen(always); }
static void lan_(void *c, const uint8_t *d, size_t n) { if (joined && sock >= 0) sendto(sock, d, n, MSG_DONTWAIT, (struct sockaddr *)&base, sizeof base); }
static void save_(void *c, uint32_t ctr, uint16_t alert) { settings_save_state(ctr, alert); }
static void show_(void *c, bool alarm, uint8_t kind, bool lan) { alarm_on = alarm; lan_ok = lan; }

static void ask_twt(void) {
  // 親機がWi-Fi 6の決まった時刻だけ起きるしくみ(TWT)に対応していれば頼む．対応していなければ，ふつうの省電力のまま
  wifi_ap_record_t ap;
  if (esp_wifi_sta_get_ap_info(&ap) != ESP_OK || !ap.phy_11ax) return;
  wifi_itwt_setup_config_t c = {.setup_cmd = TWT_REQUEST, .trigger = 1, .flow_type = 0, .wake_invl_expn = 10, .wake_invl_mant = 512,
                                .min_wake_dura = 64, .twt_id = 1, .timeout_time_ms = 5000};   // 約0.5秒ごと
  esp_wifi_sta_itwt_setup(&c);
}
static void beacon_(void *c, bool on) {                  // 端末が場所の手がかりにする．つながせない
  beacon = on; esp_wifi_set_ps(on ? WIFI_PS_NONE : WIFI_PS_MIN_MODEM);
  if (!on) { esp_wifi_set_mode(WIFI_MODE_STA); if (joined) ask_twt(); return; }
  if (joined) esp_wifi_sta_itwt_teardown(FLOW_ID_ALL);
  esp_wifi_set_mode(WIFI_MODE_APSTA);
  wifi_config_t ap = {.ap = {.channel = set.wifi_channel, .authmode = WIFI_AUTH_WPA2_PSK, .max_connection = 1, .beacon_interval = 100, .ftm_responder = true}};
  ap.ap.ssid_len = snprintf((char *)ap.ap.ssid, sizeof ap.ap.ssid, "GNB-%u-%u", set.site, set.id);
  uint8_t mac[32]; ga_hmac(set.key, (const uint8_t *)"beacon", 6, mac);     // 誰もつながらないよう，長い合言葉にする
  for (int i = 0; i < 31; i++) sprintf((char *)ap.ap.password + 2 * i, "%02x", mac[i]);
  esp_wifi_set_config(WIFI_IF_AP, &ap); esp_wifi_set_bandwidth(WIFI_IF_AP, WIFI_BW_HT20);
}
static void on_event(void *a, esp_event_base_t kind, int32_t id, void *data) {
  if (kind == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) joined = false;
  if (kind == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
    ip_event_got_ip_t *e = data; joined = true;
    if (!base.sin_addr.s_addr) base.sin_addr.s_addr = e->ip_info.ip.addr | ~e->ip_info.netmask.addr;   // はじめは，その網の全員へ
    if (!beacon) ask_twt();
  }
}
static void lan_task(void *arg) {
  packet p; struct sockaddr_in from; socklen_t n;
  for (;;) {
    n = sizeof from; int got = recvfrom(sock, p.data, sizeof p.data, 0, (struct sockaddr *)&from, &n); ga_frame f;
    if (got <= 0) { vTaskDelay(pdMS_TO_TICKS(200)); continue; }
    if (!ga_open(&f, set.key, set.site, p.data, got) || f.sender) continue;
    base.sin_addr = from.sin_addr; p.len = got; xQueueSend(queue, &p, 0);
  }
}
static void wifi_start(void) {
  esp_netif_init(); esp_event_loop_create_default(); esp_netif_create_default_wifi_sta(); esp_netif_create_default_wifi_ap();
  wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT(); init.nvs_enable = 0; ESP_ERROR_CHECK(esp_wifi_init(&init));
  esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL); esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL);
  wifi_config_t c = {.sta = {.listen_interval = 3, .channel = set.wifi_channel, .threshold.authmode = WIFI_AUTH_WPA2_PSK, .pmf_cfg = {.capable = true}}};
  strncpy((char *)c.sta.ssid, set.ssid, 32); memcpy(c.sta.password, set.password, 64);
  esp_wifi_set_storage(WIFI_STORAGE_RAM); esp_wifi_set_mode(WIFI_MODE_STA); esp_wifi_set_config(WIFI_IF_STA, &c);
  esp_wifi_start(); esp_wifi_set_country_code("JP", false);
  esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_11AX);
  esp_wifi_set_ps(WIFI_PS_MAX_MODEM);
  int on = 1; sock = socket(AF_INET, SOCK_DGRAM, 0); setsockopt(sock, SOL_SOCKET, SO_BROADCAST, &on, sizeof on);
  struct sockaddr_in here = {.sin_family = AF_INET, .sin_port = htons(PORT)}; base = here;
  bind(sock, (struct sockaddr *)&here, sizeof here);
  xTaskCreate(lan_task, "lan", 4096, NULL, 6, NULL);
}
static void IRAM_ATTR on_pin(void *pin) {
  gpio_intr_disable((int)pin); static const packet wake = {0}; BaseType_t up = pdFALSE;
  xQueueSendFromISR(queue, &wake, &up); if (up) portYIELD_FROM_ISR();
}
static uint32_t lights(uint32_t now, bool trouble) {
  bool r = false, g = false; uint32_t next;
  if (alarm_on) { r = now / 250 % 2; next = 250 - now % 250; }
  else if (trouble) { r = g = now / 200 % 2; next = 200 - now % 200; }                 // 設定か無線機の問題
  else { uint32_t every = me.usb ? 3000 : 10000, at = now % every; bool on = at < 20; g = on && lan_ok; r = on && !lan_ok; next = on ? 20 - at : every - at; }
  gpio_set_level(PIN_RED, r); gpio_set_level(PIN_GREEN, g); lit = r || g; return next;
}
void app_main(void) {
  settings_load(&set); battery_start(); queue = xQueueCreate(8, sizeof(packet));
  gpio_config_t led = {.pin_bit_mask = 1ULL << PIN_RED | 1ULL << PIN_GREEN, .mode = GPIO_MODE_OUTPUT}; gpio_config(&led);
  gpio_config_t in = {.pin_bit_mask = 1ULL << PIN_USB | 1ULL << PIN_BUTTON, .mode = GPIO_MODE_INPUT}; gpio_config(&in);
  keep_in_sleep((int[]){PIN_RED, PIN_GREEN, PIN_USB}, 3);
  bool radio = e220_start(set.channel), ready = set.ready && set.id <= GA_RELAYS && radio;
  uint32_t ctr; uint16_t alert; settings_state(&ctr, &alert);
  esp_pm_lock_create(ESP_PM_NO_LIGHT_SLEEP, 0, "work", &awake);
  if (ready) {
    wifi_start();
    rl_init(&me, (rl_io){.send = send_, .lan = lan_, .listen = listen_, .show = show_, .beacon = beacon_, .save = save_},
            set.key, set.site, set.id, ctr, alert, now_ms());
  }
  esp_pm_config_t pm = {.max_freq_mhz = 160, .min_freq_mhz = 40, .light_sleep_enable = true}; ESP_ERROR_CHECK(esp_pm_configure(&pm));
  gpio_install_isr_service(0);
  for (int i = 0; i < 2; i++) {
    int pin = i ? PIN_BUTTON : PIN_AUX;
    gpio_wakeup_enable(pin, GPIO_INTR_LOW_LEVEL); gpio_isr_handler_add(pin, on_pin, (void *)pin);
  }
  esp_sleep_enable_gpio_wakeup(); esp_task_wdt_add(NULL);
  uint32_t sensed = 0, joined_try = 0, hold_until = 0; bool locked = false;
  for (;;) {
    uint32_t now = now_ms(); uint8_t frame[GA_MAX]; int rssi; size_t n; packet p;
    esp_task_wdt_reset(); settings_console(&set);
    uint32_t next = 5000;
    if (ready) {
      while ((n = e220_receive(frame, &rssi))) rl_receive(&me, frame, n, rssi, false, now_ms());
      bool usb = gpio_get_level(PIN_USB);
      if (!sensed || now - sensed > 30000 || usb != me.usb) { sensed = now | 1; rl_sense(&me, battery_percent(), usb); }
      // 警報の間は，親機を探すとチャンネルが動くので，はじめの切断から1分ごとにしか試さない
      if (!joined && set.ssid[0] && (me.usb || !me.airing) && (!joined_try || now - joined_try > (me.active ? 60000 : 15000))) { joined_try = now | 1; esp_wifi_connect(); }
      next = rl_tick(&me, now_ms());
    }
    uint32_t other = lights(now_ms(), !ready); if (other < next) next = other;
    if (e220_busy()) hold_until = now_ms() + 60;
    bool stay = usb_host() || (int32_t)(hold_until - now_ms()) > 0;
    if (stay != locked) { locked = stay; if (stay) esp_pm_lock_acquire(awake); else esp_pm_lock_release(awake); }
    if (!stay) gpio_intr_enable(PIN_AUX);
    if (gpio_get_level(PIN_BUTTON)) gpio_intr_enable(PIN_BUTTON);
    else { gpio_set_level(PIN_RED, !lan_ok); gpio_set_level(PIN_GREEN, 1); next = 50; }  // 押す間，黄=LANなし，緑=LANあり
    if (stay && next > 5) next = 5;
    if (next > 20000) next = 20000;
    if (xQueueReceive(queue, &p, pdMS_TO_TICKS(next)) && p.len) rl_receive(&me, p.data, p.len, 0, true, now_ms());
  }
}
