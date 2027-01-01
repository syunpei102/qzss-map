idf_component_register(SRCS e220.c settings.c board.c ota.c INCLUDE_DIRS .
                       REQUIRES core driver nvs_flash esp_adc esp_timer app_update mbedtls lwip)
