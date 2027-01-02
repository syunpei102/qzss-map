set(voice voice)
if(GENBA_VOICE)                       # 試験で，声だけが違うソフトを作る
  set(voice ${GENBA_VOICE})
endif()
idf_component_register(SRCS main.c sound.c near.c lan.c motion.c INCLUDE_DIRS . REQUIRES core device driver esp_wifi esp_netif esp_event esp_pm lwip
  EMBED_FILES ${voice}/siren.adpcm ${voice}/kind1.adpcm ${voice}/kind2.adpcm ${voice}/kind3.adpcm ${voice}/kind4.adpcm ${voice}/kind5.adpcm ${voice}/kind6.adpcm ${voice}/kind7.adpcm ${voice}/lead.adpcm ${voice}/out.adpcm ${voice}/ask.adpcm ${voice}/w2.adpcm ${voice}/w3.adpcm ${voice}/quick.adpcm ${voice}/r2.adpcm ${voice}/r3.adpcm ${voice}/r4.adpcm ${voice}/r5.adpcm ${voice}/r6.adpcm ${voice}/r7.adpcm ${voice}/r8.adpcm ${voice}/next.adpcm ${voice}/done.adpcm ${voice}/training.adpcm ${voice}/chime.adpcm)
