#!/bin/bash
# 部品表から，回路図，基板，製造データまでを作る．
#   FREEROUTING=freerouting-1.9.0.jar ./build.sh terminal
# freeroutingは https://github.com/freerouting/freerouting/releases/tag/v1.9.0 から取る．画面がない所では xvfb-run を付ける
set -euo pipefail
cd "$(dirname "$0")"
name=$1
python3 make_board.py "$name" place
java -jar "$FREEROUTING" -de "$name/$name.dsn" -do "$name/$name.ses" -mp "${PASSES:-40}" -mt 0 -da > "$name/route.log" 2>&1
python3 make_board.py "$name" finish
python3 check.py "$name"
# 製造データ．検査に通ったときだけ作る
out=$(mktemp -d)
layers=F.Cu,In1.Cu,In2.Cu,B.Cu; case $name in usb|dock)  layers=F.Cu,B.Cu;; esac
kicad-cli pcb export gerbers "$name/$name.kicad_pcb" -o "$out/" -l "$layers",F.Paste,B.Paste,F.SilkS,B.SilkS,F.Mask,B.Mask,Edge.Cuts > /dev/null
kicad-cli pcb export drill "$name/$name.kicad_pcb" -o "$out/" --excellon-separate-th > /dev/null
python3 -m zipfile -c "$name/${name}_gerber.zip" "$out"/*
kicad-cli pcb export pos "$name/$name.kicad_pcb" -o "$name/${name}_position.csv" --format csv --units mm > /dev/null
kicad-cli sch export pdf "$name/$name.kicad_sch" -o "$name/${name}_schematic.pdf" > /dev/null
echo "できました: $name"
