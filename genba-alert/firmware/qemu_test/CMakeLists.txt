# 端末のソフトを，仮想のマイコン(QEMUのESP32-C3)で動かす試験．実機には書き込まない．
# 中心部分，音，Wi-Fiの電文，更新，設定の保存は実機と同じコード．周りの部品だけ fake/fake.c に置き換える．
cmake_minimum_required(VERSION 3.16)
set(EXTRA_COMPONENT_DIRS ../core ../common/device ../terminal/main fake)
set(COMPONENTS main fake)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
if(NOT TEST_VERSION)
  set(TEST_VERSION 1)
endif()
idf_build_set_property(COMPILE_DEFINITIONS "GENBA_VERSION=${TEST_VERSION}" APPEND)
idf_build_set_property(COMPILE_DEFINITIONS "PROVE_MS=20000" APPEND)
project(genba_terminal)
