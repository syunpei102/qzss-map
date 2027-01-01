// 警報のとき，決めた時間だけ，近くの中継機のWi-Fiを探し，強さと，電波の往復の時間から分かる距離の目安を調べる．
// Wi-Fiにはつながない．名前はまねできるので，場所の手がかりにだけ使い，警報の判断には使わない．
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "app.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "freertos/event_groups.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"

enum { FTM_OK = 1, FTM_BAD = 2 };
static TaskHandle_t task;
static QueueHandle_t results;
static EventGroupHandle_t bits;
static volatile bool busy;
static volatile uint32_t distance_cm;
static char prefix[12];
static uint8_t channel;
static bool shared;                      // 現場のWi-Fiにもつなぐ端末では，同じWi-Fiを借りて使う

static void on_ftm(void *a, esp_event_base_t b, int32_t id, void *data) {
  wifi_event_ftm_report_t *r = data; distance_cm = r->dist_est;
  xEventGroupSetBits(bits, r->status == FTM_STATUS_SUCCESS ? FTM_OK : FTM_BAD);
  esp_wifi_ftm_get_report(NULL, 0);      // 細かい記録は使わないので捨てる
}
static uint8_t measure(const wifi_ap_record_t *ap) {
  if (!ap->ftm_responder) return GA_NONE;
  wifi_ftm_initiator_cfg_t c = {.channel = ap->primary, .frm_count = 32, .burst_period = 2, .use_get_report_api = true};
  memcpy(c.resp_mac, ap->bssid, 6); xEventGroupClearBits(bits, FTM_OK | FTM_BAD);
  if (esp_wifi_ftm_initiate_session(&c) != ESP_OK) return GA_NONE;
  EventBits_t got = xEventGroupWaitBits(bits, FTM_OK | FTM_BAD, pdTRUE, pdFALSE, pdMS_TO_TICKS(300));
  if (!got) esp_wifi_ftm_end_session();
  return got & FTM_OK ? (distance_cm >= 25400 ? 254 : distance_cm / 100) : GA_NONE;
}
static void search(ga_near out[2]) {
  esp_wifi_set_country_code("JP", false); esp_wifi_set_bandwidth(WIFI_IF_STA, WIFI_BW_HT20);
  wifi_scan_config_t s = {.channel = channel, .scan_type = WIFI_SCAN_TYPE_ACTIVE, .scan_time.active = {.min = 40, .max = 110}};
  wifi_ap_record_t best[2] = {0}; int n = 0;
  for (int turn = 0; turn < 2 && !n; turn++) {   // 中継機はもうWi-Fiを出している．聞き逃したときだけ，すぐもう一度
    if (esp_wifi_scan_start(&s, true) != ESP_OK) continue;
    wifi_ap_record_t ap;
    while (esp_wifi_scan_get_ap_record(&ap) == ESP_OK) {   // 強い順に出てくる
      const char *name = (const char *)ap.ssid; size_t at = strlen(prefix);
      if (n < 2 && !strncmp(name, prefix, at) && name[at] >= '1' && name[at] <= '8' && !name[at + 1]) best[n++] = ap;
    }
    esp_wifi_clear_ap_list();
  }
  for (int i = 0; i < n; i++)
    out[i] = (ga_near){((const char *)best[i].ssid)[strlen(prefix)] - '0', (uint8_t)best[i].rssi, measure(&best[i])};
}
static void look(ga_near out[2]) {
  memset(out, GA_NONE, 2 * sizeof *out);
  if (shared) { lan_pause(); search(out); lan_resume(); return; }
  wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT(); init.nvs_enable = 0;
  if (esp_wifi_init(&init) != ESP_OK) return;
  esp_wifi_set_storage(WIFI_STORAGE_RAM); esp_wifi_set_mode(WIFI_MODE_STA);
  if (esp_wifi_start() == ESP_OK) { search(out); esp_wifi_stop(); }
  esp_wifi_deinit();
}
static void run(void *arg) {
  ga_near out[2];
  for (;;) { ulTaskNotifyTake(pdTRUE, portMAX_DELAY); busy = true; look(out); xQueueOverwrite(results, out); busy = false; }
}
void near_start(const settings_t *s) {
  snprintf(prefix, sizeof prefix, "GNB-%u-", s->site); channel = s->wifi_channel;
  esp_netif_init(); esp_event_loop_create_default();
  esp_event_handler_register(WIFI_EVENT, WIFI_EVENT_FTM_REPORT, on_ftm, NULL);
  bits = xEventGroupCreate(); results = xQueueCreate(1, 2 * sizeof(ga_near));
  xTaskCreate(run, "near", 4096, NULL, 4, &task);
}
void near_share(void) { shared = true; }
void near_look(void) { if (!busy) xTaskNotifyGive(task); }
bool near_result(ga_near out[2]) { return xQueueReceive(results, out, 0) == pdTRUE; }
bool near_busy(void) { return busy || uxQueueMessagesWaiting(results); }
