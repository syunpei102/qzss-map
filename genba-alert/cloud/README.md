# クラウドの管理画面

離れた所から，退避の状況を**見るだけ**の画面．現場の機械が，ネットにつながっている間だけ状況を送る．

- 帰還命令，端末のWi-Fi，ソフトの更新は，現場の画面でだけできる．クラウドが止まっても，乗っ取られても，現場の警報は動き続ける．
- 名前と場所がクラウドへ送られる．送らないときは，`config.toml` の `[office]` に `names = false` と書く．
- 実際のサーバーではまだ試していない．

## 載せる

Ubuntu 22.04以上のサーバーなら，A1(ARM)でもほかの型でもよい．Pythonだけで動く．

1. サーバーの公開IPv4に，画面のホスト名(例: `genba.example.com`)のAレコードを向ける．IPはOracleの画面の「インスタンスの詳細」で分かる．
2. 地図と別のサーバーに載せるときは，Oracleの画面で，そのサーバーのVCNの受信規則に，TCPの80番と443番(送信元 `0.0.0.0/0`)を足す．
3. サーバーにログインし，ソフトを取ってきて動かす．

```bash
git clone --depth 1 https://github.com/syunpei102/qzss-map.git genba-src
```

```bash
sudo bash genba-src/genba-alert/cloud/install.sh genba.example.com
```

最後に，URLと12桁の暗証番号が出る．証明書は自動で取る．設定の控えは `/root/genba-caddy.*` に残る．

- **地図と同じサーバー:** 地図のHTTPSの中継(Caddy)に足す．地図の応答がおかしければ元に戻す．`ops/` の中継のひな型を入れ替えたときは，もう一度動かす．
- **地図と別のサーバー:** Caddyを入れ，サーバーの中の防火壁(iptables)で80番と443番を開ける．80番か443番をほかのソフトが使っているときは，何も変えずに止まる．

## 現場から送る

1. サーバーの `/etc/genba-office/office.key` を，現場の機械の `office.key` と入れ替える．**チャットやメールに貼らない．** ラズパイは `config.toml` と同じ場所，パソコンで試すときは `state/try_wifi/` に置く．
2. ラズパイは `config.toml` の `[office]` の `url` に `https://ホスト名/api/report` と書いて，起動し直す．パソコンで試すときは，次のように動かす．

```bash
python3 try_wifi.py --office https://genba.example.com/api/report
```

## やめる

`sudo systemctl disable --now genba-office` で止まる．`/etc/qzss-jp-access/` の `Caddyfile` とひな型(別のサーバーなら `/etc/caddy/Caddyfile`)から，このホスト名の部分を消す．
