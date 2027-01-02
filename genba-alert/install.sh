#!/bin/bash
# ラズパイへの導入．最初の1回だけインターネットが必要．以後は圏外で動く．
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
[ "$(id -u)" -ne 0 ] || { echo "sudoを付けずに実行してください"; exit 1; }

sudo apt-get update
sudo apt-get install -y python3-venv python3-gpiozero python3-lgpio python3-numpy alsa-utils opus-tools \
  open-jtalk open-jtalk-mecab-naist-jdic hts-voice-nitech-jp-atr503-m001

# gpiozeroはOSのものを使う
python3 -m venv --system-site-packages venv
./venv/bin/pip install -r requirements.txt
[ -f config.toml ] || cp config.example.toml config.toml

echo "決まった文の音声を作っています…"
./venv/bin/python3 main.py --prepare

sudo usermod -aG dialout,audio,gpio,systemd-journal "$USER"
sed -e "s|@USER@|$USER|" -e "s|@DIR@|$PWD|" genba-alert.service \
  | sudo tee /etc/systemd/system/genba-alert.service > /dev/null
sudo systemctl daemon-reload
sudo systemctl enable genba-alert
sudo systemctl restart genba-alert

echo "✅ 導入し，起動しました．config.toml を変えたら sudo systemctl restart genba-alert で反映します．"
echo "   動作の記録: journalctl -u genba-alert -f"
