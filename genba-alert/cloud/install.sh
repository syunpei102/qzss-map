#!/bin/bash
# Oracleのサーバー(UbuntuのA1など)に，退避の状況を見る画面を載せる．
# 80番と443番をDockerのCaddyが使っていれば，その設定に足す．なければCaddyを入れる．
#   sudo bash install.sh genba.example.com
#   sudo bash install.sh genba.example.com --restart   (動かしたまま設定を読み直せないCaddyを，再起動して反映する)
# もう一度動かすと，鍵と暗証番号はそのままで，ソフトだけ新しくなる．
set -euo pipefail
NAME=${1:?"使い方: sudo bash install.sh 画面のホスト名"}
RESTART=${2:-}; [ -z "$RESTART" ] || [ "$RESTART" = --restart ] || { echo "使い方: sudo bash install.sh 画面のホスト名 [--restart]"; exit 1; }
HERE=$(cd "$(dirname "$0")/.." && pwd)
KEYS=/etc/genba-office; APP=/opt/genba-office; OWN=/etc/caddy/Caddyfile; RULES=/etc/iptables/rules.v4
[[ $NAME =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || { echo "ホスト名が違います"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "sudo を付けて動かしてください"; exit 1; }

# 何も変えないうちに，条件を確かめる
MINE=$(curl -fsS4 --max-time 10 https://ifconfig.me || true)
DNS=$(getent ahostsv4 "$NAME" | awk 'NR==1{print $1}' || true)
# サーバーが「まだない」という古い答えを覚えていることがあるので，公開のDNSにも聞く
[ -n "$DNS" ] || DNS=$(curl -fsS --max-time 10 -H 'accept: application/dns-json' "https://1.1.1.1/dns-query?name=$NAME&type=A" | grep -oE '"data": *"[0-9.]+"' | grep -oE '[0-9]+(\.[0-9]+){3}' | head -1 || true)
[ -n "$DNS" ] || { echo "$NAME のDNSがまだありません．Aレコードを $MINE に向けてから，もう一度動かしてください"; exit 1; }
[ "$DNS" = "$MINE" ] || { echo "$NAME は $DNS を向いています．このサーバーは $MINE です"; exit 1; }
python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || { echo "Python 3.10以上が要ります(Ubuntu 22.04以上)．何も変えていません"; exit 1; }
# 443番を使っているのがDockerのCaddyなら，その入れ物の名前と，設定の置き場所を調べる
SHARED=; FILES=()
PID=$(ss -Hltnp 'sport = :443' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true)
BOX=$([ -z "$PID" ] || grep -oE 'docker[-/][0-9a-f]{64}' "${PROC:-/proc}/$PID/cgroup" | head -1 | grep -oE '[0-9a-f]{64}' || true)
if [ -n "$BOX" ] && docker exec "$BOX" caddy version >/dev/null 2>&1; then
  SHARED=1
  PROXY=$(docker inspect --format '{{.Name}}' "$BOX"); PROXY=${PROXY#/}
  [ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$BOX")" = host ] || { echo "中継 $PROXY の作りが想定と違います．何も変えていません"; exit 1; }
  CONF=$(docker inspect --format '{{range .Mounts}}{{.Source}}|{{.Destination}}{{println}}{{end}}' "$BOX" |
    awk -F'|' '$2=="/etc/caddy/Caddyfile"{print $1} $2=="/etc/caddy"{print $1 "/Caddyfile"}' | head -1)
  [ -n "$CONF" ] && [ -f "$CONF" ] || { echo "中継 $PROXY の設定が見つかりません．何も変えていません"; exit 1; }
  # 直したのに読み込んでいない設定があると，足したときに一緒に動いてしまう
  docker exec "$BOX" cat /etc/caddy/Caddyfile | cmp -s - "$CONF" || { echo "$CONF と，中継 $PROXY が見ている設定が違います．何も変えていません"; exit 1; }
  FILES=("$CONF"); TEMPLATE=$(dirname "$CONF")/jp-access-Caddyfile.template      # 地図の中継は，毎日ひな型から作り直される
  [ ! -f "$TEMPLATE" ] || FILES+=("$TEMPLATE")
else
  command -v apt-get >/dev/null || { echo "Ubuntuではないので，自動では入れられません．何も変えていません"; exit 1; }
  if ! systemctl is-active -q caddy; then
    USED=$(ss -Hltnp 'sport = :80 or sport = :443')
    [ -z "$USED" ] || { echo "80番か443番を，ほかのソフトが使っています．何も変えていません"; echo "$USED"; exit 1; }
  fi
fi
if ! systemctl is-active -q genba-office && ss -Hltn 'sport = :8091' | grep -q .; then echo "8091番を，ほかのソフトが使っています"; exit 1; fi

install -d -m 755 $APP $APP/fonts $APP/app $APP/app/voice; install -d -m 700 $KEYS
for f in office dashboard map_view orders languages protocol relay_map layout safety_check base_link; do install -m 644 "$HERE/$f.py" $APP/; done
install -m 644 "$HERE/dashboard.html" $APP/; install -m 644 "$HERE"/fonts/*.woff2 $APP/fonts/; install -m 644 "$HERE"/app/*.* $APP/app/; install -m 644 "$HERE"/app/voice/*.mp3 $APP/app/voice/
# 端末に書く声．基地局が，言葉を切り替えるときに取りに来る
if [ -f "$HERE/voices.json" ]; then
  install -m 644 "$HERE/voices.json" $APP/; install -d -m 755 $APP/voices; install -m 644 "$HERE"/voices/*.voice $APP/voices/
  for d in "$HERE"/app/voice/*/; do install -d -m 755 "$APP/app/voice/$(basename "$d")"; install -m 644 "$d"*.mp3 "$APP/app/voice/$(basename "$d")/"; done
fi
umask 077
[ -s $KEYS/office.key ] || python3 -c 'import secrets;print(secrets.token_hex(32))' > $KEYS/office.key
[ -s $KEYS/pin ] || python3 -c 'import secrets;print("".join(secrets.choice("0123456789") for _ in range(12)))' > $KEYS/pin
install -m 644 "$HERE/cloud/genba-office.service" /etc/systemd/system/
systemctl daemon-reload; systemctl enable -q genba-office; systemctl restart genba-office
for _ in $(seq 20); do curl -fsS -o /dev/null http://127.0.0.1:8091/ 2>/dev/null && break; sleep .5; done
curl -fsS -o /dev/null http://127.0.0.1:8091/ || { journalctl -u genba-office -n 20 --no-pager; exit 1; }

BLOCK=$(printf '%s {\n    reverse_proxy 127.0.0.1:8091\n}' "$NAME")
if [ "$SHARED" ]; then
  # 中継に足す．ほかのサイトの応答が変わったら，元に戻す
  if ! grep -qF "$NAME {" "$CONF"; then
    if [ -z "$RESTART" ] && grep -qE '^[[:space:]]*admin[[:space:]]+off' "$CONF"; then
      echo "中継 $PROXY は，動かしたまま設定を読み直せません(admin off)．中継は変えていません．"
      echo "再起動して反映するなら，最後に --restart を付けて動かしてください．その間，$PROXY のサイトは少しの間開けなくなります"; exit 1
    fi
    apply() { if [ "$RESTART" ]; then docker restart "$BOX" >/dev/null; else docker exec "$BOX" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; fi; }
    SITES=$(grep -E '^[^[:space:]#({].*\{[[:space:]]*$' "$CONF" | tr -d '{' | tr ', \t' '\n\n\n' | sed -E 's#^https?://##; s#[:/].*##' | grep -E '^[a-z0-9-]+(\.[a-z0-9-]+)+$' | sort -u || true)
    answers() { local h; for h in $SITES; do echo "$h $(curl -ksS --max-time 8 -o /dev/null -w '%{http_code}' --resolve "$h:443:127.0.0.1" "https://$h/" 2>/dev/null || true)"; done; }
    BEFORE=$(answers)
    BACK=$(mktemp -d /root/genba-caddy.XXXXXX); for f in "${FILES[@]}"; do cp -p "$f" "$BACK/"; done
    { cat "$CONF"; echo; echo "$BLOCK"; } | docker exec -i "$BOX" sh -c 'for d in /tmp /config /data; do f=$d/genba-check; { cat > $f; } 2>/dev/null && break; done; caddy validate --config $f --adapter caddyfile; r=$?; rm -f $f; exit $r' > "$BACK/check.log" 2>&1 ||
      { tail -3 "$BACK/check.log"; echo "中継の設定を確かめられませんでした．中継は変えていません"; exit 1; }
    undo() { for f in "${FILES[@]}"; do cat "$BACK/$(basename "$f")" > "$f"; done; apply || true; echo "中継の設定を元に戻しました"; exit 1; }
    for f in "${FILES[@]}"; do printf '\n%s\n' "$BLOCK" >> "$f"; done      # 入れ替えると中継から見えなくなるので，書き足す
    apply || undo
    for _ in $(seq 10); do AFTER=$(answers); [ "$AFTER" = "$BEFORE" ] && break; sleep 2; done
    [ "$AFTER" = "$BEFORE" ] || { echo "ほかのサイトの応答が変わりました"; diff <(echo "$BEFORE") <(echo "$AFTER") || true; undo; }
    echo "中継 $PROXY に足しました"
    if grep -qv ' 000$' <<< "$AFTER" && [ -n "$AFTER" ]; then echo "ほかのサイトの応答は，足す前と同じです:"; echo "$AFTER"
    else echo "ほかのサイトの応答は比べられませんでした．ブラウザーで開くか確かめてください"; fi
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
# 証明書は，外から届かないと取れない．正しい証明書で開けば，外からも届いている
for _ in $(seq 30); do curl -fsS --max-time 5 -o /dev/null --resolve "$NAME:443:127.0.0.1" "https://$NAME/" 2>/dev/null && OK=1 && break; sleep 2; done
[ "${OK:-}" ] || { echo "https://$NAME/ がまだ開きません．"; echo "Oracleの画面で，このサーバーのVCNの受信規則(NSG)に，TCPの80番と443番(送信元 0.0.0.0/0)を足してください．"; echo "そのあと，もう一度動かしてください"; exit 1; }
echo "✅ https://$NAME/"
echo "暗証番号: $(cat $KEYS/pin)"
echo "現場の機械に入れる鍵: $KEYS/office.key (チャットやメールに貼らない)"
