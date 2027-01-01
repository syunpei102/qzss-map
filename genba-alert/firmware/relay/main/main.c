// 中継機．基地局とはLoRaと構内LAN(Wi-Fi 2.4GHz)の両方でつながり，警報を送り直し，端末の返事を集める．
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include "device.h"
#include "ota.h"
#include "relay.h"
#include "driver/gpio.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_pm.h"
#include "esp_sleep.h"
#include "esp_system.h"
#include "esp_task_wdt.h"
#include "esp_wifi.h"
#include "esp_wifi_he.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "lwip/sockets.h"

enum { PIN_USB = 3, PIN_RED = 22, PIN_GREEN = 23, PORT = 47100 };
typedef struct { uint8_t len, data[GA_MAX]; } packet;    // len 0は，無線機かボタンで起きた印
const __attribute__((section(".rodata_custom_desc"), used)) ota_mark_t ota_mark = {OTA_MAGIC, BOARD_RELAY, GENBA_VERSION, 0};   // 中継機の更新は，まだUSBだけ
static settings_t set;
static relay me;
static QueueHandle_t queue;
static int sock = -1;
static struct sockaddr_in base;                          // 基地局の宛先．正しい電文が届いたら，その送り元に直す
static volatile bool joined, beacon, ranged;
static TaskHandle_t range_task; static ga_range found[GA_RELAYS]; static volatile int found_n; static volatile uint32_t ftm_cm;
enum { FTM_OK = 0x100, FTM_BAD = 0x200, RANGE_MS = 6500 };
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
// ほかの中継機のWi-Fiを探し，電波の往復の時間から距離を測る．1台につき3回測り，いちばん短いものを使う(遠回りすると長く出る)
static uint16_t range_one(const wifi_ap_record_t *ap, uint32_t until) {
  uint32_t best = UINT32_MAX;
  for (int i = 0; i < 3 && ap->ftm_responder && (int32_t)(until - now_ms()) > 0; i++) {
    wifi_ftm_initiator_cfg_t c = {.channel = ap->primary, .frm_count = 32, .burst_period = 2, .use_get_report_api = true};
    uint32_t got = 0; memcpy(c.resp_mac, ap->bssid, 6); xTaskNotifyStateClear(NULL); ulTaskNotifyValueClear(NULL, UINT32_MAX);
    if (esp_wifi_ftm_initiate_session(&c) != ESP_OK) { vTaskDelay(pdMS_TO_TICKS(50)); continue; }
    if (!xTaskNotifyWait(0, UINT32_MAX, &got, pdMS_TO_TICKS(300))) esp_wifi_ftm_end_session();
    if (got & FTM_OK && ftm_cm < best) best = ftm_cm;
  }
  return best / 10 < 65535 ? best / 10 : 65535;
}
static void range_run(void *arg) {
  static wifi_ap_record_t near[GA_RELAYS]; char head[12]; snprintf(head, sizeof head, "GNB-%u-", set.site); size_t at = strlen(head);
  for (;;) {
    xTaskNotifyWait(0, UINT32_MAX, NULL, portMAX_DELAY);
    uint32_t until = now_ms() + RANGE_MS; int n = 0; wifi_ap_record_t ap;
    wifi_scan_config_t s = {.channel = set.wifi_channel, .scan_type = WIFI_SCAN_TYPE_ACTIVE, .scan_time.active = {.min = 60, .max = 120}};
    for (int turn = 0; turn < 2; turn++) {
      if (esp_wifi_scan_start(&s, true) != ESP_OK) continue;
      while (esp_wifi_scan_get_ap_record(&ap) == ESP_OK) {
        const char *name = (const char *)ap.ssid; bool known = strncmp(name, head, at) || name[at] < '1' || name[at] > '8' || name[at + 1];
        for (int i = 0; i < n; i++) known |= !strcmp(name, (const char *)near[i].ssid);
        if (!known && n < GA_RELAYS) near[n++] = ap;
      }
      esp_wifi_clear_ap_list();
    }
    for (int i = 0; i < n; i++) found[i] = (ga_range){near[i].ssid[at] - '0', (uint8_t)near[i].rssi, range_one(&near[i], until)};
    found_n = n; ranged = true; static const packet wake = {0}; xQueueSend(queue, &wake, 0);
  }
}
static void range_(void *c) { if (range_task) xTaskNotify(range_task, 1, eSetBits); }
static void on_event(void *a, esp_event_base_t kind, int32_t id, void *data) {
  if (kind == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) joined = false;
  if (kind == WIFI_EVENT && id == WIFI_EVENT_FTM_REPORT) {
    wifi_event_ftm_report_t *r = data; ftm_cm = r->dist_est; esp_wifi_ftm_get_report(NULL, 0);
    if (range_task) xTaskNotify(range_task, r->status == FTM_STATUS_SUCCESS ? FTM_OK : FTM_BAD, eSetBits);
  }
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
  xTaskCreate(lan_task, "lan", 4096, NULL, 6, NULL); xTaskCreate(range_run, "range", 4096, NULL, 4, &range_task);
}
static void IRAM_ATTR on_pin(void *pin) {
  gpio_intr_disable((int)pin); static const packet wake = {0}; BaseType_t up = pdFALSE;
  xQueueSendFromISR(queue, &wake, &up); if (up) portYIELD_FROM_ISR();
}
static uint32_t lights(uint32_t now, bool trouble) {
  bool r = false, g = false; uint32_t next;
  if (alarm_on) { r = now / 250 % 2; next = 250 - now % 250; }
  else if (trouble) { r = g = now / 200 % 2; next = 200 - now % 200; }                 // 設定か無線機の問題
  else { uint32_t every = me.usb ? 3000 : 10000, at = now % every;
    // 緑1回=LANでつながる，緑2回=LoRaでつながる，赤1回=つながらない
    bool lora = !lan_ok && me.up_ok, first = at < 20, second = lora && at >= 250 && at < 270;
    g = (first && (lan_ok || lora)) || second; r = first && !lan_ok && !lora;
    next = first ? 20 - at : second ? 270 - at : lora && at < 250 ? 250 - at : every - at;
  }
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
    rl_init(&me, (rl_io){.send = send_, .lan = lan_, .listen = listen_, .show = show_, .beacon = beacon_, .save = save_, .range = range_},
            set.key, set.site, set.id, ctr, alert, now_ms());
  }
  esp_pm_config_t pm = {.max_freq_mhz = 160, .min_freq_mhz = 40, .light_sleep_enable = true}; ESP_ERROR_CHECK(esp_pm_configure(&pm));
  gpio_install_isr_service(0);
  for (int i = 0; i < 2; i++) {
    int pin = i ? PIN_BUTTON : PIN_AUX;
    gpio_wakeup_enable(pin, GPIO_INTR_LOW_LEVEL); gpio_isr_handler_add(pin, on_pin, (void *)pin);
  }
  esp_sleep_enable_gpio_wakeup(); esp_task_wdt_add(NULL);
  uint32_t checked = now_ms(), sensed = 0, joined_try = 0, hold_until = 0; bool locked = false;
  for (;;) {
    uint32_t now = now_ms(); uint8_t frame[GA_MAX]; int rssi; size_t n; packet p;
    esp_task_wdt_reset(); settings_console(&set);
    uint32_t next = 5000;
    // LoRaの無線機が止まったら，端末に届かない．起動し直し，直らなければLANの知らせも止めて，基地局の画面に出す
    if (!usb_host() && set.ready && (ready ? !me.active && !me.asking && !me.sv_on && (e220_suspect() || (now - checked > 1800000 && !e220_busy())) : now - checked > 300000)) {
      if (!ready || !e220_check(3)) esp_restart();
      checked = now_ms();
    }
    if (ready) {
      while ((n = e220_receive(frame, &rssi))) rl_receive(&me, frame, n, rssi, false, now_ms());
      bool usb = gpio_get_level(PIN_USB);
      if (!sensed || now - sensed > 30000 || usb != me.usb) { sensed = now | 1; rl_sense(&me, battery_percent(), usb); }
      // 警報の間は，親機を探すとチャンネルが動くので，はじめの切断から1分ごとにしか試さない
      if (!joined && set.ssid[0] && (me.usb || !me.airing) && (!joined_try || now - joined_try > (me.active ? 60000 : 15000))) { joined_try = now | 1; esp_wifi_connect(); }
      if (ranged) { ranged = false; rl_ranged(&me, found, found_n, now_ms()); }
      next = rl_tick(&me, now_ms());
    }
    uint32_t other = lights(now_ms(), !ready); if (other < next) next = other;
    if (e220_busy()) hold_until = now_ms() + 60;
    bool stay = usb_host() || (int32_t)(hold_until - now_ms()) > 0;
    if (stay != locked) { locked = stay; if (stay) esp_pm_lock_acquire(awake); else esp_pm_lock_release(awake); }
    if (!stay) gpio_intr_enable(PIN_AUX);
    if (gpio_get_level(PIN_BUTTON)) gpio_intr_enable(PIN_BUTTON);
    else { gpio_set_level(PIN_RED, !lan_ok); gpio_set_level(PIN_GREEN, lan_ok || me.up_ok); next = 50; }  // 押す間，緑=LAN，黄=LoRa，赤=つながらない
    if (stay && next > 5) next = 5;
    if (next > 20000) next = 20000;
    if (xQueueReceive(queue, &p, pdMS_TO_TICKS(next)) && p.len) rl_receive(&me, p.data, p.len, 0, true, now_ms());
  }
}
