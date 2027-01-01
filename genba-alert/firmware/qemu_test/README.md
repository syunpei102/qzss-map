# 端末のソフトの統合テスト(仮想のマイコン)

端末のソフトを，QEMUのESP32-C3で本当に起動し，パソコン側の `try_wifi.py` `register.py` `publish.py` `update.py` とつないで，登録，警報の音，ボタン，更新，失敗したときの戻りを通しで確かめる．

- 同じなのは，起動プログラム，OS，フラッシュメモリー，設定の保存，音の選び方と取り出し，警報と更新のやりとり．
- 代わりの物は，Wi-Fiの電波，LoRa，アンプとスピーカー，ライト，ボタン，電池，動きセンサー(`fake/fake.c`)．
- 実機のESP32-C6とはチップが違う．**音の大きさ，電波，電池，書き込み中の音の乱れは，ここでは分からない．**

```bash
cd firmware/qemu_test && idf.py -B build -D SDKCONFIG=build/sdkconfig -D TEST_VERSION=1 -D TEST_BROKEN=0 build
```

`TEST_VERSION` と `TEST_BROKEN` を変えて `run.py` の説明のファイルをそろえ，次で動かす．

```bash
python3 run.py qemu-system-riscv32 ファイルのフォルダー
```

QEMU 9.0.0では，タイマーの割り込みが出たままCPUに届かず，仮想のマイコンが止まることがある．そのときだけ終了の値が3になる．試験の結果として数えず，やり直す．再起動のときは，前のソフトの読み込み結果が残るので，`run.py` が仮想のマイコンごと入れ直す．
