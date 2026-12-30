// 動きセンサーLIS2DH12．動いたことをセンサーに覚えさせ，ときどき読む．待つ電流を小さくするため，割り込みでは起こさない．
#include "app.h"
#include "driver/i2c_master.h"
static i2c_master_dev_handle_t dev;
static uint32_t moved_at;
static bool found;

static bool set(uint8_t reg, uint8_t v) { return i2c_master_transmit(dev, (uint8_t[]){reg, v}, 2, 50) == ESP_OK; }
static bool get(uint8_t reg, uint8_t *v) { return i2c_master_transmit_receive(dev, &reg, 1, v, 1, 50) == ESP_OK; }
void motion_start(void) {
  i2c_master_bus_handle_t bus; uint8_t who = 0;
  i2c_master_bus_config_t b = {.i2c_port = -1, .sda_io_num = PIN_SDA, .scl_io_num = PIN_SCL, .clk_source = I2C_CLK_SRC_DEFAULT, .glitch_ignore_cnt = 7};
  i2c_device_config_t d = {.dev_addr_length = I2C_ADDR_BIT_LEN_7, .device_address = 0x18, .scl_speed_hz = 100000};
  if (i2c_new_master_bus(&b, &bus) != ESP_OK || i2c_master_bus_add_device(bus, &d, &dev) != ESP_OK) return;
  found = get(0x0F, &who) && who == 0x33 &&
    set(0x20, 0x2F) &&     // 10Hz，低消費電力，3軸
    set(0x21, 0x01) &&     // 重力の分を除いて判定する
    set(0x24, 0x08) &&     // 読むまで覚えておく
    set(0x32, 0x08) &&     // 約0.13Gより大きい動き
    set(0x33, 0x01) &&     // 0.1秒以上
    set(0x30, 0x2A);       // どの向きでも
  moved_at = now_ms();
}
bool motion_recent(uint32_t now) {
  uint8_t v = 0;
  if (!found) return true;   // センサーが使えないときは，動いているものとして扱う
  if (get(0x31, &v) && v & 0x40) moved_at = now;
  return now - moved_at < 600000;
}
