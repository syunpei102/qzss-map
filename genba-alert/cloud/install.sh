#!/bin/bash
# Oracleのサーバーに，退避の状況を見る画面を載せる．地図(Q-STAR)と同じサーバーの，HTTPSの中継(Caddy)につなぐ．
#   sudo bash install.sh genba.example.com
# もう一度動かすと，鍵と暗証番号はそのままで，ソフトだけ新しくなる．
set -euo pipefail
NAME=${1:?"使い方: sudo bash install.sh 画面のホスト名"}
HERE=$(cd "$(dirname "$0")/.." && pwd)
PROXY=qzss-proxy; CADDY=/etc/qzss-jp-access; KEYS=/etc/genba-office; APP=/opt/genba-office
TEMPLATE=$CADDY/jp-access-Caddyfile.template
[[ $NAME =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || { echo "ホスト名が違います"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "sudo を付けて動かしてください"; exit 1; }

# 何も変えないうちに，条件を確かめる
MINE=$(curl -fsS4 --max-time 10 https://ifconfig.me || true)
DNS=$(getent ahostsv4 "$NAME" | awk 'NR==1{print $1}' || true)
[ -n "$DNS" ] || { echo "$NAME のDNSがまだありません．Aレコードを $MINE に向けてから，もう一度動かしてください"; exit 1; }
[ "$DNS" = "$MINE" ] || { echo "$NAME は $DNS を向いています．このサーバーは $MINE です"; exit 1; }
[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' $PROXY)" = host ] || { echo "中継 $PROXY の作りが想定と違います．何も変えていません"; exit 1; }
[ -f $CADDY/Caddyfile ] && [ -f $TEMPLATE ] || { echo "$CADDY に中継の設定がありません．何も変えていません"; exit 1; }
if ! systemctl is-active -q genba-office && ss -Hltn 'sport = :8091' | grep -q .; then echo "8091番を，ほかのソフトが使っています"; exit 1; fi

install -d -m 755 $APP $APP/fonts; install -d -m 700 $KEYS
for f in office dashboard map_view protocol relay_map layout safety_check base_link; do install -m 644 "$HERE/$f.py" $APP/; done
install -m 644 "$HERE/dashboard.html" $APP/; install -m 644 "$HERE"/fonts/*.woff2 $APP/fonts/
umask 077
[ -s $KEYS/office.key ] || python3 -c 'import secrets;print(secrets.token_hex(32))' > $KEYS/office.key
[ -s $KEYS/pin ] || python3 -c 'import secrets;print("".join(secrets.choice("0123456789") for _ in range(12)))' > $KEYS/pin
install -m 644 "$HERE/cloud/genba-office.service" /etc/systemd/system/
systemctl daemon-reload; systemctl enable -q genba-office; systemctl restart genba-office
for _ in $(seq 20); do curl -fsS -o /dev/null http://127.0.0.1:8091/ 2>/dev/null && break; sleep .5; done
curl -fsS -o /dev/null http://127.0.0.1:8091/ || { journalctl -u genba-office -n 20 --no-pager; exit 1; }

# 中継に足す．毎日の更新で消えないよう，ひな型にも足す．だめなら元に戻す
if ! grep -qF "$NAME {" $CADDY/Caddyfile; then
  BACK=$(mktemp -d /root/genba-caddy.XXXXXX); cp -p $CADDY/Caddyfile $TEMPLATE "$BACK/"
  BLOCK=$(printf '\n%s {\n    reverse_proxy 127.0.0.1:8091\n}\n' "$NAME")
  { cat $CADDY/Caddyfile; echo "$BLOCK"; } > "$BACK/new"
  docker cp -q "$BACK/new" $PROXY:/tmp/genba-Caddyfile
  docker exec $PROXY caddy validate --config /tmp/genba-Caddyfile --adapter caddyfile >/dev/null 2>&1 || { echo "中継の設定を確かめられませんでした．中継は変えていません"; exit 1; }
  undo() { cat "$BACK/Caddyfile" > $CADDY/Caddyfile; cat "$BACK/$(basename $TEMPLATE)" > $TEMPLATE; docker exec $PROXY caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile || true; echo "中継の設定を元に戻しました"; exit 1; }
  echo "$BLOCK" >> $CADDY/Caddyfile; echo "$BLOCK" >> $TEMPLATE
  docker exec $PROXY caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile || undo
  [ "$(curl -ksS --max-time 8 -o /dev/null -w '%{http_code}' --resolve eq.shum10.com:443:127.0.0.1 https://eq.shum10.com/)" = 200 ] || { echo "地図の応答がおかしくなりました"; undo; }
fi
for _ in $(seq 30); do curl -fsS --max-time 5 -o /dev/null "https://$NAME/" 2>/dev/null && OK=1 && break; sleep 2; done
[ "${OK:-}" ] || { echo "https://$NAME/ がまだ開きません．証明書を待って，もう一度動かしてください"; exit 1; }
echo "✅ https://$NAME/"
echo "暗証番号: $(cat $KEYS/pin)"
echo "現場の機械に入れる鍵: $KEYS/office.key (チャットやメールに貼らない)"
