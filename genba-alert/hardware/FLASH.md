# ソフトの書き込み

`genba_terminal.bin` が端末，`genba_relay.bin` が中継機．どちらも1つにまとめてあり，先頭(0x0)から書く．

1. パソコンにPythonを入れ，書き込みの道具を入れる．

```bash
python3 -m pip install esptool
```

2. 端末か中継機をUSBでつなぐ．充電専用のケーブルは使えない．
3. そのファイルがあるフォルダーで，どちらか1つを動かす．

端末:

```bash
python3 -m esptool --chip esp32c6 write_flash 0x0 genba_terminal.bin
```

中継機:

```bash
python3 -m esptool --chip esp32c6 write_flash 0x0 genba_relay.bin
```

- この方法で書くと，**登録した番号と鍵が消える．** 書いたあとに，基地局のラズパイにつないで `register.py` で付け直す(`README.md`)．パソコンだけで試すときは `try_wifi.py setup`(`DEVBOARD.md`)．
- 見つからないときは，`--port COM3`(Windows)や `--port /dev/ttyACM0`(ラズパイ)を `write_flash` の前に足す．
- 専用の基板は，先に `pcb/README.md` の「最初に電源を入れるとき」を済ませる．
- 実物への書き込みは，まだ試していない．
