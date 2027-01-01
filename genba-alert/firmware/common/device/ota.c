#include "ota.h"
#include <string.h>
#include "esp_ota_ops.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "mbedtls/ecdsa.h"
#include "mbedtls/sha256.h"

enum { PORT = 47101, MARK_AT = 24 + 8 + 256, OFFER = 1 + 2 + 4 + 32, SIGN = 64, GOOD_MS = 60000, BAD_MS = 600000, STALL_S = 10 };
static const char HEAD[] = "genba-update";
static const settings_t *set;
static TaskHandle_t task;
static uint8_t offer[OFFER + SIGN];        // [基板][版2][大きさ4][SHA-256][署名]
static uint32_t from;
static volatile ota_state state;
static volatile uint8_t detail;
static volatile bool news, busy, cancel, good;
static volatile uint32_t light_at;

static void tell(ota_state s, uint8_t d) { detail = d; state = s; news = true; }
static void fail(uint8_t why) { light_at = now_ms(); tell(OTA_FAILED, why); }

static bool signed_ok(void) {
  uint8_t text[sizeof HEAD - 1 + OFFER], hash[32], point[65] = {4}; bool ok = false;
  memcpy(text, HEAD, sizeof HEAD - 1); memcpy(text + sizeof HEAD - 1, offer, OFFER); memcpy(point + 1, set->update_key, 64);
  if (mbedtls_sha256(text, sizeof text, hash, 0)) return false;
  mbedtls_ecp_group g; mbedtls_ecp_point q; mbedtls_mpi r, s;
  mbedtls_ecp_group_init(&g); mbedtls_ecp_point_init(&q); mbedtls_mpi_init(&r); mbedtls_mpi_init(&s);
  ok = !mbedtls_ecp_group_load(&g, MBEDTLS_ECP_DP_SECP256R1) && !mbedtls_ecp_point_read_binary(&g, &q, point, sizeof point) &&
       !mbedtls_ecp_check_pubkey(&g, &q) && !mbedtls_mpi_read_binary(&r, offer + OFFER, 32) &&
       !mbedtls_mpi_read_binary(&s, offer + OFFER + 32, 32) && !mbedtls_ecdsa_verify(&g, hash, 32, &q, &r, &s);
  mbedtls_ecp_group_free(&g); mbedtls_ecp_point_free(&q); mbedtls_mpi_free(&r); mbedtls_mpi_free(&s);
  return ok;
}
static int load(void) {                    // 失敗の理由を返す．0なら書き終えた
  static uint8_t buf[4096];
  const uint32_t size = offer[3] | offer[4] << 8 | offer[5] << 16 | (uint32_t)offer[6] << 24;
  const esp_partition_t *to = esp_ota_get_next_update_partition(NULL);
  if (!to || size < MARK_AT + sizeof ota_mark || size > to->size) return WHY_BROKEN;
  int s = socket(AF_INET, SOCK_STREAM, 0); if (s < 0) return WHY_LINK;
  struct timeval wait = {.tv_sec = STALL_S}; setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &wait, sizeof wait); setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &wait, sizeof wait);
  struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(PORT), .sin_addr.s_addr = from};
  esp_ota_handle_t h = 0; bool open = false; int why = WHY_LINK; uint32_t done = 0;
  mbedtls_sha256_context sha; mbedtls_sha256_init(&sha); mbedtls_sha256_starts(&sha, 0);
  if (connect(s, (struct sockaddr *)&a, sizeof a) || send(s, offer + 7, 32, 0) != 32) goto out;      // 欲しいファイルを，SHA-256で伝える
  while (done < size) {
    uint32_t want = size - done < sizeof buf ? size - done : sizeof buf, n = 0;
    while (n < want) { int got = cancel ? 0 : recv(s, buf + n, want - n, 0); if (got <= 0) { why = cancel ? WHY_ALARM : WHY_LINK; goto out; } n += got; }
    if (!done) {                           // 書く前に，別の基板のソフトでないかを見る
      const ota_mark_t *m = (const void *)(buf + MARK_AT);
      if (m->magic != OTA_MAGIC || m->board != ota_mark.board || m->version != (offer[1] | offer[2] << 8)) { why = WHY_BOARD; goto out; }
      // 少しずつ消しながら書く．先に全部消すと，その間は警報の音が途切れる
      if (esp_ota_begin(to, OTA_WITH_SEQUENTIAL_WRITES, &h) != ESP_OK) { why = WHY_FLASH; goto out; }
      open = true;
    }
    mbedtls_sha256_update(&sha, buf, n);
    if (esp_ota_write(h, buf, n) != ESP_OK) { why = WHY_FLASH; goto out; }
    done += n; uint8_t pc = (uint64_t)done * 100 / size;
    if (pc / 10 != detail / 10) tell(OTA_LOADING, pc); else detail = pc;
  }
  uint8_t hash[32]; mbedtls_sha256_finish(&sha, hash);
  if (memcmp(hash, offer + 7, 32)) { why = WHY_BROKEN; goto out; }
  open = false; why = esp_ota_end(h) == ESP_OK ? 0 : WHY_BROKEN;
  if (!why && cancel) why = WHY_ALARM;
  if (!why) {
    settings_try(offer[1] | offer[2] << 8);
    if (esp_ota_set_boot_partition(to) != ESP_OK) { settings_try(0); why = WHY_FLASH; }
  }
out:
  if (open) esp_ota_abort(h);
  mbedtls_sha256_free(&sha); close(s); return why;
}
static void run(void *arg) {
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    if (!signed_ok()) { light_at = now_ms(); tell(OTA_REFUSED, WHY_SIGNATURE); busy = false; continue; }
    tell(OTA_LOADING, 0); int why = load();
    if (why) fail(why); else tell(OTA_WRITTEN, 0);
    busy = false;
  }
}
void ota_start(const settings_t *s) {
  set = s; esp_ota_img_states_t is = ESP_OTA_IMG_UNDEFINED; uint16_t tried = settings_tried();
  esp_ota_get_state_partition(esp_ota_get_running_partition(), &is);
  if (is == ESP_OTA_IMG_PENDING_VERIFY) tell(OTA_PROVING, 0);
  else if (tried && tried != ota_mark.version) { settings_try(0); fail(WHY_REVERTED); }     // 新しいソフトが動かず，戻ってきた
  else if (!tried) news = true;             // 版を，はじめにつながったときに知らせる
  else ota_proven();                                                             // 確定の途中で電源が切れた
  xTaskCreate(run, "ota", 8192, NULL, 3, &task);
}
void ota_offer(const uint8_t *b, size_t len, uint32_t ip, int why_not) {
  if (busy || state == OTA_WRITTEN || state == OTA_PROVING || len != sizeof offer) { news = true; return; }   // 問い合わせ．今のようすを答える
  const uint16_t version = b[1] | b[2] << 8;
  int why = b[0] != ota_mark.board ? WHY_BOARD : version <= ota_mark.version ? WHY_OLD : !set->signed_ ? WHY_SIGNATURE : why_not;
  if (why) { light_at = now_ms(); tell(OTA_REFUSED, why); return; }
  memcpy(offer, b, sizeof offer); from = ip; cancel = good = false; busy = true; state = OTA_LOADING; detail = 0; xTaskNotifyGive(task);
}
void ota_cancel(void) { cancel = true; }
bool ota_report(uint8_t o[5]) {
  if (!news) return false;
  news = false; o[0] = ota_mark.board; o[1] = ota_mark.version; o[2] = ota_mark.version >> 8; o[3] = state; o[4] = detail; return true;
}
bool ota_busy(void) { return busy; }
bool ota_written(void) { return state == OTA_WRITTEN; }
bool ota_proving(void) { return state == OTA_PROVING; }
void ota_proven(void) { esp_ota_mark_app_valid_cancel_rollback(); settings_try(0); good = true; light_at = now_ms(); tell(OTA_IDLE, 0); }
void ota_give_up(void) { esp_ota_mark_app_invalid_rollback_and_reboot(); ota_proven(); }    // 戻る先がないときだけ，続きが動く
ota_light_t ota_light(uint32_t now) {
  if (busy || state == OTA_PROVING || state == OTA_WRITTEN) return LIGHT_LOADING;
  if (good && now - light_at < GOOD_MS) return LIGHT_GOOD;
  return (state == OTA_FAILED || (state == OTA_REFUSED && detail != WHY_OLD)) && now - light_at < BAD_MS ? LIGHT_BAD : LIGHT_NONE;
}
void ota_seen(void) { if (state == OTA_FAILED || state == OTA_REFUSED) { state = OTA_IDLE; detail = 0; } }
