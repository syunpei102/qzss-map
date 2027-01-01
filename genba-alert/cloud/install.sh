#!/bin/bash
# Oracleのサーバー(UbuntuのA1など)に，退避の状況を見る画面を載せる．
# 地図(Q-STAR)のHTTPSの中継があればそれにつなぎ，なければCaddyを入れる．
#   sudo bash install.sh genba.example.com
# もう一度動かすと，鍵と暗証番号はそのままで，ソフトだけ新しくなる．
set -euo pipefail
NAME=${1:?"使い方: sudo bash install.sh 画面のホスト名"}
HERE=$(cd "$(dirname "$0")/.." && pwd)
PROXY=qzss-proxy; CADDY=/etc/qzss-jp-access; KEYS=/etc/genba-office; APP=/opt/genba-office
TEMPLATE=$CADDY/jp-access-Caddyfile.template; OWN=/etc/caddy/Caddyfile; RULES=/etc/iptables/rules.v4
[[ $NAME =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || { echo "ホスト名が違います"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "sudo を付けて動かしてください"; exit 1; }

# 何も変えないうちに，条件を確かめる
MINE=$(curl -fsS4 --max-time 10 https://ifconfig.me || true)
DNS=$(getent ahostsv4 "$NAME" | awk 'NR==1{print $1}' || true)
[ -n "$DNS" ] || { echo "$NAME のDNSがまだありません．Aレコードを $MINE に向けてから，もう一度動かしてください"; exit 1; }
[ "$DNS" = "$MINE" ] || { echo "$NAME は $DNS を向いています．このサーバーは $MINE です"; exit 1; }
python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || { echo "Python 3.10以上が要ります(Ubuntu 22.04以上)．何も変えていません"; exit 1; }
if docker inspect $PROXY >/dev/null 2>&1; then
  SHARED=1
  [ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' $PROXY)" = host ] || { echo "中継 $PROXY の作りが想定と違います．何も変えていません"; exit 1; }
  [ -f $CADDY/Caddyfile ] && [ -f $TEMPLATE ] || { echo "$CADDY に中継の設定がありません．何も変えていません"; exit 1; }
else
  SHARED=
  command -v apt-get >/dev/null || { echo "Ubuntuではないので，自動では入れられません．何も変えていません"; exit 1; }
  if ! systemctl is-active -q caddy; then
    USED=$(ss -Hltnp 'sport = :80 or sport = :443')
    [ -z "$USED" ] || { echo "80番か443番を，ほかのソフトが使っています．何も変えていません"; echo "$USED"; exit 1; }
  fi
fi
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

BLOCK=$(printf '%s {\n    reverse_proxy 127.0.0.1:8091\n}' "$NAME")
if [ "$SHARED" ]; then
  # 中継に足す．毎日の更新で消えないよう，ひな型にも足す．だめなら元に戻す
  if ! grep -qF "$NAME {" $CADDY/Caddyfile; then
    BACK=$(mktemp -d /root/genba-caddy.XXXXXX); cp -p $CADDY/Caddyfile $TEMPLATE "$BACK/"
    { cat $CADDY/Caddyfile; echo; echo "$BLOCK"; } > "$BACK/new"
    docker cp -q "$BACK/new" $PROXY:/tmp/genba-Caddyfile
    docker exec $PROXY caddy validate --config /tmp/genba-Caddyfile --adapter caddyfile >/dev/null 2>&1 || { echo "中継の設定を確かめられませんでした．中継は変えていません"; exit 1; }
    undo() { cat "$BACK/Caddyfile" > $CADDY/Caddyfile; cat "$BACK/$(basename $TEMPLATE)" > $TEMPLATE; docker exec $PROXY caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile || true; echo "中継の設定を元に戻しました"; exit 1; }
    printf '\n%s\n' "$BLOCK" >> $CADDY/Caddyfile; printf '\n%s\n' "$BLOCK" >> $TEMPLATE
    docker exec $PROXY caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile || undo
    [ "$(curl -ksS --max-time 8 -o /dev/null -w '%{http_code}' --resolve eq.shum10.com:443:127.0.0.1 https://eq.shum10.com/)" = 200 ] || { echo "地図の応答がおかしくなりました"; undo; }
  fi
else
  umask 022
  if ! command -v caddy >/dev/null; then
    apt-get update -q; NEW=1
    if ! apt-cache show caddy >/dev/null 2>&1; then      # 古いUbuntuにはないので，Caddyの公式の置き場を足す
      apt-get install -y -q gnupg
      curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
      chmod 644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list; apt-get update -q
    fi
    apt-get install -y -q caddy
  fi
  if ! grep -qF "$NAME {" $OWN; then
    BACK=$(mktemp -d /root/genba-caddy.XXXXXX); cp -p $OWN "$BACK/"
    { [ "${NEW:-}" ] || cat $OWN; echo; echo "$BLOCK"; } > "$BACK/new"      # 入れたばかりなら，見本のページは消す
    caddy validate --config "$BACK/new" --adapter caddyfile >/dev/null 2>&1 || { echo "Caddyの設定を確かめられませんでした．設定は変えていません"; exit 1; }
    cat "$BACK/new" > $OWN
    systemctl enable -q caddy; systemctl reload-or-restart caddy || { cat "$BACK/Caddyfile" > $OWN; systemctl reload-or-restart caddy || true; echo "Caddyの設定を元に戻しました"; exit 1; }
  fi
  # OracleのUbuntuは，中の防火壁が80番と443番を断っている．今の分と，再起動のあとの分を開ける
  if grep -q 'REJECT\|DROP' <<< "$(iptables -S INPUT)"; then
    iptables -C INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT
    if [ -f $RULES ] && ! grep -q 'dports 80,443 -j ACCEPT' $RULES; then
      cp -p $RULES "$RULES.genba"; sed -i '0,/^-A INPUT .*-j \(REJECT\|DROP\)/s//-A INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT\n&/' $RULES
    fi
  fi
fi
for _ in $(seq 30); do curl -fsS --max-time 5 -o /dev/null "https://$NAME/" 2>/dev/null && OK=1 && break; sleep 2; done
[ "${OK:-}" ] || { echo "https://$NAME/ がまだ開きません．"; [ "$SHARED" ] || echo "Oracleの画面で，このサーバーのVCNの受信規則に，TCPの80番と443番(送信元 0.0.0.0/0)を足してください．"; echo "そのあと，もう一度動かしてください"; exit 1; }
echo "✅ https://$NAME/"
echo "暗証番号: $(cat $KEYS/pin)"
echo "現場の機械に入れる鍵: $KEYS/office.key (チャットやメールに貼らない)"
