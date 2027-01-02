set(voice voice)
if(GENBA_VOICE)                       # 試験で，声だけが違うソフトを作る
  set(voice ${GENBA_VOICE})
endif()
idf_component_register(SRCS main.c sound.c near.c lan.c motion.c INCLUDE_DIRS . REQUIRES core device opus driver esp_wifi esp_netif esp_event esp_pm lwip mbedtls esp_partition
  EMBED_FILES ${voice}/siren.adpcm ${voice}/kind1.opus ${voice}/kind2.opus ${voice}/kind3.opus ${voice}/kind4.opus ${voice}/kind5.opus ${voice}/kind6.opus ${voice}/kind7.opus ${voice}/lead.opus ${voice}/out.opus ${voice}/ask.opus ${voice}/w2.opus ${voice}/w3.opus ${voice}/r2.opus ${voice}/r3.opus ${voice}/r4.opus ${voice}/r5.opus ${voice}/r6.opus ${voice}/r7.opus ${voice}/r8.opus ${voice}/next.opus ${voice}/done.opus ${voice}/training.opus ${voice}/chime.adpcm)
