// 現場のWi-Fi．LoRaと同じ電文を，基地局との間でやり取りする．どちらか一方だけでも警報は届く．
// 届かない所では，親機を探す間隔を10分まで広げて電池を守る．その間はLoRaだけで受ける．
#include <string.h>
#include "app.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "lwip/sockets.h"

enum { PORT = 47100, TRY_MS = 12000, FIRST_MS = 5000, LONGEST_MS = 600000, ACTIVE_MS = 60000, ONLY_MS = 60000, USB_MS = 15000 };
typedef struct { uint8_t len, data[GA_MAX]; struct in_addr from; } packet;
static const settings_t *set;
static QueueHandle_t queue;
static TaskHandle_t owner;
static int sock = -1;
static struct sockaddr_in base;                  // 基地局の宛先．新しい正しい電文が届いたら，その送り元に直す
static volatile bool up, met, gone, paused;
static struct in_addr last, everyone;
static bool on, trying, only;                    // only=LoRaがなく，警報の道がWi-Fiしかない
static uint32_t tried, wait = FIRST_MS;

static void on_event(void *a, esp_event_base_t kind, int32_t id, void *data) {
  if (kind == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) { up = met = false; gone = true; }
  if (kind == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
    ip_event_got_ip_t *e = data;                 // はじめは，その網の全員へ
    everyone.s_addr = e->ip_info.ip.addr | ~e->ip_info.netmask.addr; base.sin_addr = everyone; met = false; up = true;
  }
  xTaskNotifyGive(owner);
}
static void listen_forever(void *arg) {
  packet p; struct sockaddr_in from; socklen_t n; ga_frame f;
  for (;;) {
    n = sizeof from; int got = recvfrom(sock, p.data, sizeof p.data, 0, (struct sockaddr *)&from, &n);
    if (got <= 0) { vTaskDelay(pdMS_TO_TICKS(200)); continue; }
    if (!ga_open(&f, set->key, set->site, p.data, got) || f.sender) continue;    // ほかの機械や，鍵の違うものは捨てる
    p.from = from.sin_addr; p.len = got;          // 録音した古い電文かもしれない．宛先は，番号を確かめてから直す
    xQueueSend(queue, &p, 0); xTaskNotifyGive(owner);
  }
}
bool lan_start(const settings_t *s, bool alone) {             // near_startのあとに呼ぶ
  if (!s->ssid[0]) return false;
  set = s; only = alone; owner = xTaskGetCurrentTaskHandle(); queue = xQueueCreate(8, sizeof(packet));
  esp_netif_create_default_wifi_sta();
  wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT(); init.nvs_enable = 0;
  if (esp_wifi_init(&init) != ESP_OK) return false;
  esp_event_handler_register(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, on_event, NULL);
  esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL);
  wifi_config_t c = {.sta = {.listen_interval = 3, .channel = s->wifi_channel, .threshold.authmode = WIFI_AUTH_WPA2_PSK, .pmf_cfg = {.capable = true}}};
  memcpy(c.sta.ssid, s->ssid, 32); memcpy(c.sta.password, s->password, 64);
  esp_wifi_set_storage(WIFI_STORAGE_RAM); esp_wifi_set_mode(WIFI_MODE_STA); esp_wifi_set_config(WIFI_IF_STA, &c);
  int yes = 1; sock = socket(AF_INET, SOCK_DGRAM, 0);
  base = (struct sockaddr_in){.sin_family = AF_INET, .sin_port = htons(PORT)};
  struct sockaddr_in here = base;
  if (sock < 0 || setsockopt(sock, SOL_SOCKET, SO_BROADCAST, &yes, sizeof yes) || bind(sock, (struct sockaddr *)&here, sizeof here)) {
    esp_wifi_deinit(); return false;
  }
  return xTaskCreate(listen_forever, "lan", 4096, NULL, 6, NULL) == pdPASS;
}
bool lan_up(void) { return up; }
bool lan_met(void) { return met; }
void lan_send(const uint8_t *d, size_t n) { if (up) sendto(sock, d, n, MSG_DONTWAIT, (struct sockaddr *)&base, sizeof base); }
size_t lan_receive(uint8_t out[GA_MAX]) {
  packet p; if (!queue || xQueueReceive(queue, &p, 0) != pdTRUE) return 0;
  memcpy(out, p.data, p.len); last = p.from; return p.len;
}
uint32_t lan_from(void) { return last.s_addr; }
void lan_fast(bool fast) { if (on) esp_wifi_set_ps(fast ? WIFI_PS_NONE : only ? WIFI_PS_MIN_MODEM : WIFI_PS_MAX_MODEM); }
void lan_trust(void) { if (up) { base.sin_addr = last; met = true; } }
void lan_alone(bool alone) { only = alone; if (on) esp_wifi_set_ps(only ? WIFI_PS_MIN_MODEM : WIFI_PS_MAX_MODEM); }
void lan_forget(void) { base.sin_addr = everyone; met = false; }
static void radio(bool want) {
  if (want == on) return;
  on = want;
  if (!want) { esp_wifi_stop(); return; }
  esp_wifi_start(); esp_wifi_set_country_code("JP", false); esp_wifi_set_ps(only ? WIFI_PS_MIN_MODEM : WIFI_PS_MAX_MODEM);
}
// つながっていなければ，つなぎ直す．次に呼んでほしいまでのmsを返す
uint32_t lan_tick(uint32_t now, bool active, bool usb) {
  if (paused) return 1000;
  if (up) { trying = false; wait = FIRST_MS; gone = false; return 60000; }
  if (trying) {
    if (!gone && now - tried < TRY_MS) return 200;
    trying = false; esp_wifi_disconnect(); radio(false);          // 見つからなかった．次まで止めておく
  }
  uint32_t every = usb && wait > USB_MS ? USB_MS : active && wait > ACTIVE_MS ? ACTIVE_MS : wait;
  if (tried && now - tried < every) return every - (now - tried);
  const uint32_t longest = only ? ONLY_MS : LONGEST_MS;            // ほかに道がなければ，電池より警報を優先する
  if (tried) wait = wait * 2 > longest ? longest : wait * 2;
  tried = now | 1; gone = false; trying = true; radio(true); esp_wifi_connect();
  return 200;
}
// 中継機までの距離を測る間だけ，親機から離れる．測るとチャンネルが変わるため．その間の警報はLoRaで受ける
void lan_pause(void) {
  paused = true; vTaskDelay(pdMS_TO_TICKS(5));
  esp_wifi_disconnect(); radio(true); up = false; vTaskDelay(pdMS_TO_TICKS(20));
}
void lan_resume(void) { up = false; trying = false; tried = 0; wait = FIRST_MS; paused = false; xTaskNotifyGive(owner); }
