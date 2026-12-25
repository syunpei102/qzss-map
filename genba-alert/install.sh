#!/bin/bash
# ラズパイへの導入．最初の1回だけインターネットが必要．以後は圏外で動く．
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
[ "$(id -u)" -ne 0 ] || { echo "sudoを付けずに実行してください"; exit 1; }

sudo apt-get update
sudo apt-get install -y python3-venv python3-gpiozero python3-lgpio python3-numpy alsa-utils \
  open-jtalk open-jtalk-mecab-naist-jdic hts-voice-nitech-jp-atr503-m001

# gpiozeroはOSのものを使う
python3 -m venv --system-site-packages venv
./venv/bin/pip install -r requirements.txt
[ -f config.toml ] || cp config.example.toml config.toml

echo "決まった文の音声を作っています…"
./venv/bin/python3 main.py --prepare

sudo usermod -aG dialout,audio,gpio "$USER"
sed -e "s|@USER@|$USER|" -e "s|@DIR@|$PWD|" genba-alert.service \
  | sudo tee /etc/systemd/system/genba-alert.service > /dev/null
sudo systemctl daemon-reload

# 受信機は1つのプログラムしか使えない．地図用の受信プログラムと同時に動かすと，
# 両方が電文を取り合い，公開中の地図の受信まで止まるおそれがある．
if systemctl is-active --quiet "qzss-decoder@$USER" || systemctl is-enabled --quiet "qzss-decoder@$USER" 2>/dev/null; then
  echo "⚠️ 地図用の受信プログラム(qzss-decoder)があるため，自動起動は有効にしませんでした．"
  echo "   音と回転灯は ./venv/bin/python3 main.py --test eew で試せます(地図の受信には影響しません)．"
  exit 0
fi
sudo systemctl enable genba-alert

echo "✅ 導入しました．config.toml で現場の都道府県を設定し，sudo reboot してください．"
