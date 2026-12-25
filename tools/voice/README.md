# 音声アナウンスの部品

公開サイトとYouTube配信で流す声の部品(`public/voice/nemo-1/`)を作る．キオスクでは使わない．

- 声：VOICEVOX Nemo 女声1．[利用規約](https://voicevox.hiroshiba.jp/nemo/term/)により商用・非商用とも利用でき，クレジット表記が必要．配信の画面には「音声：VOICEVOX Nemo」，公開サイトは紹介ページ(`public/info.html`)に記載する．この記載を外さない．
- 公開サイトも配信も最初からONで，切り替えボタンは置かない．ブラウザの制限により，公開サイトでは画面を最初に押した時点から鳴る．
- 部品は事前に作り，ブラウザ(`public/voice-announcer.js`)がつなげて再生する．サーバーでは音声合成をしない．
- 注意音は`build_clips.py`で作る自作の音．NHKのチャイムや緊急地震速報の報知音は使わない．

## 作り直し

1. [VOICEVOX Nemoエンジン](https://github.com/VOICEVOX/voicevox_nemo_engine/releases)を展開し，`./run --host 127.0.0.1 --port 50121`で起動する．
2. `venv/bin/python tools/voice/build_clips.py --check`で読みを確かめる．読み違いは`READING`に加える．震央と津波予報区は地図データの読み仮名と自動で照合する．
3. `venv/bin/python tools/voice/build_clips.py`で作る(数分かかる)．
4. ブラウザは部品を30日キャッシュする．公開後に声や文を変えるときは`SET_NAME`と`CLIP_BASE`の番号を上げる．
5. `node --test test/voice-announcer.test.js`

## 読み方の決まり

- 初めての情報は全体を読む．続報は「情報が更新されました」の後に，前に読んだ内容から変わった項目だけを読む．
- 「5強」は「ごきょう」，「5弱」は「ごじゃく」．
- 緊急地震速報とJアラートは，ほかの読み上げに割り込む．割り込まれた情報は後で読み直す．
- 訓練は「これは、訓練です」，テストは「これは、テストです」を先に読む．
- 仮定震源要素の規模・深さは読まない．Lアラート，気象警報，洪水，火山，北西太平洋津波情報は対象外．
