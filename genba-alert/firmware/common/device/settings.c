#include "device.h"
#include "ota.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/usb_serial_jtag.h"
#include "esp_system.h"
#include "nvs_flash.h"

static nvs_handle_t nvs;
static const char *speaks;  // 声の言葉．端末だけが入れる
static bool rewritten;       // 登録し直した．再起動するまで，前の番号で上書きしない
static uint8_t number(const char *name, uint8_t otherwise) { uint8_t v = otherwise; nvs_get_u8(nvs, name, &v); return v; }

void settings_load(settings_t *s) {
  esp_err_t e = nvs_flash_init();
  if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) { ESP_ERROR_CHECK(nvs_flash_erase()); e = nvs_flash_init(); }
  ESP_ERROR_CHECK(e); ESP_ERROR_CHECK(nvs_open("genba", NVS_READWRITE, &nvs));
  memset(s, 0, sizeof *s);
  s->site = number("site", 0); s->id = number("id", 0); s->channel = number("channel", 0); s->wifi_channel = number("wifi_channel", 1); s->lora = number("lora", 1);
  size_t n = sizeof s->key; bool key = nvs_get_blob(nvs, "key", s->key, &n) == ESP_OK && n == sizeof s->key;
  n = sizeof s->ssid; nvs_get_str(nvs, "ssid", s->ssid, &n); n = sizeof s->password; nvs_get_str(nvs, "password", s->password, &n);
  n = sizeof s->update_key; s->signed_ = nvs_get_blob(nvs, "update_key", s->update_key, &n) == ESP_OK && n == sizeof s->update_key;
  s->ready = key && s->site && s->id;
  usb_serial_jtag_driver_config_t c = {.rx_buffer_size = 256, .tx_buffer_size = 512};
  usb_serial_jtag_driver_install(&c);
}
void settings_state(uint32_t *ctr, uint16_t *alert) { *ctr = 0; *alert = 0; nvs_get_u32(nvs, "ctr", ctr); nvs_get_u16(nvs, "alert", alert); }
void settings_save_state(uint32_t ctr, uint16_t alert) { if (rewritten) return; nvs_set_u32(nvs, "ctr", ctr); nvs_set_u16(nvs, "alert", alert); nvs_commit(nvs); }
uint16_t settings_tried(void) { uint16_t v = 0; nvs_get_u16(nvs, "tried", &v); return v; }
void settings_try(uint16_t v) { nvs_set_u16(nvs, "tried", v); nvs_commit(nvs); }
void settings_speaks(const char *lang) { speaks = lang; }
bool usb_host(void) { return usb_serial_jtag_is_connected(); }

static void say(const char *text) { usb_serial_jtag_write_bytes(text, strlen(text), pdMS_TO_TICKS(100)); usb_serial_jtag_write_bytes("\r\n", 2, 0); }
static bool hex(const char *text, uint8_t *out, size_t n) {
  if (strlen(text) != 2 * n) return false;
  for (size_t i = 0; i < n; i++) { char h[3] = {text[2*i], text[2*i+1]}, *end; out[i] = strtoul(h, &end, 16); if (*end) return false; }
  return true;
}
static bool set(const char *name, const char *value) {
  // 別の現場へ移したとき，前の現場の警報の番号が残ると，新しい警報を古いとみなしてしまう
  if (!strcmp(name, "key") || !strcmp(name, "site")) { rewritten = true; nvs_set_u16(nvs, "alert", 0); }
  if (!strcmp(name, "ctr")) {                    // 電文の番号．代わりの端末が，前の端末より大きい番号から始めるため
    char *stop; uint32_t was = 0, v = strtoul(value, &stop, 10); if (!*value || *stop) return false;
    nvs_get_u32(nvs, "ctr", &was); rewritten = true; return v <= was || nvs_set_u32(nvs, "ctr", v) == ESP_OK;
  }
  if (!strcmp(name, "key")) {
    uint8_t key[GA_KEY]; return hex(value, key, sizeof key) && nvs_set_blob(nvs, name, key, sizeof key) == ESP_OK;
  }
  if (!strcmp(name, "update_key")) {
    uint8_t key[64]; return hex(value, key, sizeof key) && nvs_set_blob(nvs, name, key, sizeof key) == ESP_OK;
  }
  if (!strcmp(name, "ssid")) return strlen(value) <= 32 && nvs_set_str(nvs, name, value) == ESP_OK;
  if (!strcmp(name, "password")) return strlen(value) <= 64 && nvs_set_str(nvs, name, value) == ESP_OK;
  static const struct { const char *name; int low, high; } numbers[] = {   // チャンネルは，起こす合図が使える0〜14
    {"site", 1, 255}, {"id", 1, GA_TERMINALS}, {"channel", 0, 14}, {"wifi_channel", 1, 13}, {"lora", 0, 1}};
  char *end; long v = strtol(value, &end, 10);
  for (int i = 0; i < 5; i++) if (!strcmp(name, numbers[i].name))
    return *value && !*end && v >= numbers[i].low && v <= numbers[i].high && nvs_set_u8(nvs, name, v) == ESP_OK;
  return false;
}
bool settings_console(settings_t *s) {
  static char line[160]; static size_t n; char c, out[180];
  while (usb_serial_jtag_read_bytes(&c, 1, 0) == 1) {
    if (c != '\n' && c != '\r') { if (n < sizeof line - 1) line[n++] = c; continue; }
    line[n] = 0; bool any = n; n = 0; if (!any) continue;
    char *name = strchr(line, ' '), *value = NULL;
    if (name) { *name++ = 0; value = strchr(name, ' '); if (value) *value++ = 0; }
    if (!strcmp(line, "show")) {
      uint8_t mark[32]; ga_hmac(s->key, (const uint8_t *)"mark", 4, mark);   // 鍵そのものは出さない
      snprintf(out, sizeof out, "site=%d id=%d channel=%d wifi_channel=%d key=%02x%02x ssid=%s lora=%d battery=%d%% ready=%d version=%d%s%s",
               s->site, s->id, s->channel, s->wifi_channel, mark[0], mark[1], s->ssid, s->lora, battery_percent(), s->ready, (int)ota_mark.version, speaks ? " voice=" : "", speaks ? speaks : "");
      say(out);
    } else if (!strcmp(line, "set") && value) { bool ok = set(name, value); nvs_commit(nvs); say(ok ? "ok" : "error"); }
    else if (!strcmp(line, "restart")) { say("ok"); vTaskDelay(pdMS_TO_TICKS(100)); esp_restart(); }
    else if (!strcmp(line, "test")) { say("ok"); return true; }
    else say("show | set <site|id|channel|wifi_channel|lora|ctr|key|update_key|ssid|password> <value> | test | restart");
  }
  return false;
}
