# クラウドの管理画面

離れた所から，退避の状況を**見るだけ**の画面．現場の機械が，ネットにつながっている間だけ状況を送る．

- 帰還命令，端末のWi-Fi，ソフトの更新は，現場の画面でだけできる．クラウドが止まっても，乗っ取られても，現場の警報は動き続ける．
- 名前と場所がクラウドへ送られる．送らないときは，`config.toml` の `[office]` に `names = false` と書く．
- 実際のサーバーではまだ試していない．

## 載せる

1. 画面のホスト名(例: `genba.example.com`)のAレコードを，Oracleのサーバーに向ける．
2. サーバーにログインし，ソフトを取ってきて動かす．

```bash
git clone --depth 1 https://github.com/syunpei102/qzss-map.git genba-src
```

```bash
sudo bash genba-src/genba-alert/cloud/install.sh genba.example.com
```

最後に，URLと12桁の暗証番号が出る．地図と同じHTTPSの中継(Caddy)を使う．設定を確かめてから足し，地図の応答がおかしければ元に戻す．控えは `/root/genba-caddy.*` に残る．`ops/` の中継のひな型を入れ替えたときは，もう一度動かす．

## 現場から送る

1. サーバーの `/etc/genba-office/office.key` を，現場の機械の `office.key` と入れ替える．**チャットやメールに貼らない．** ラズパイは `config.toml` と同じ場所，パソコンで試すときは `state/try_wifi/` に置く．
2. ラズパイは `config.toml` の `[office]` の `url` に `https://ホスト名/api/report` と書いて，起動し直す．パソコンで試すときは，次のように動かす．

```bash
python3 try_wifi.py --office https://genba.example.com/api/report
```

## やめる

`sudo systemctl disable --now genba-office` で止まる．`/etc/qzss-jp-access/` の `Caddyfile` とひな型から，このホスト名の部分を消す．
