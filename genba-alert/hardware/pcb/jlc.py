#!/usr/bin/env python3
"""部品表と位置のデータを，JLCPCBの注文画面に入れられる形へ直す．  python3 jlc.py terminal relay

部品番号は PARTS，向きの直しは TURN にまとめてある．基板そのものは変えない．
"""
import csv
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
# (値，フットプリントの頭) -> (JLCPCBの部品番号, 品名)．番号がないものは手で付ける
PARTS = {
    ("ESP32-C6-MINI-1-N4", ""): ("C5736265", "ESP32-C6-MINI-1-N4"),
    ("BQ21040", ""): ("C202311", "BQ21040DBVR"),
    ("XC6220B331MR", ""): ("C86534", "XC6220B331MR-G"),
    ("USBLC6-2SC6", ""): ("C7519", "USBLC6-2SC6"),
    ("MAX98357A", ""): ("C910544", "MAX98357AETE+T"),
    ("LIS2DH12", ""): ("C110926", "LIS2DH12TR"),
    ("AO3400A", ""): ("C20917", "AO3400A"),
    ("1N5819W", ""): ("C8598", "1N5819W"),
    ("USB-C 16P", ""): ("C165948", "TYPE-C-31-M-12"),
    ("退避ボタン", ""): ("C221880", "PTS645SM43SMTR92LFS"),
    ("電波チェック", ""): ("C318913", "TS-1103ST-C-B"),
    ("RGB LED", ""): ("C5441007", "ASMB-MTB0-0B3A2"),
    ("SMF5.0A", ""): ("C19077497", "SMF5.0A"),
    ("1.1A PTC", ""): ("C126818", "1206L110THYR"), ("0.75A PTC", ""): ("C7542951", "1206L075/16NR"),
    ("220Ω 2A", ""): ("C88980", "BLM18KG221SN1D"),
    ("電池 3P", "JST_GH"): ("C514175", "SM03B-GHS-TB(LF)(SN)"),
    ("電池 3P", "JST_PH"): ("C265101", "S3B-PH-SM4-TB(LF)(SN)"),
    ("USB-C小基板へ 4P", ""): ("C189895", "SM04B-GHS-TB(LF)(SN)"),
    ("470pF", "C_0603"): ("C1620", ""), ("1.1k 1%", "R_0603"): ("C22764", ""), ("82", "R_0603"): ("C23255", ""),
    ("100nF", "C_0603"): ("C14663", ""), ("10nF", "C_0603"): ("C57112", ""), ("1uF", "C_0603"): ("C15849", ""),
    ("10uF 10V", "C_0805"): ("C15850", ""), ("10uF 16V", "C_0805"): ("C15850", ""),
    ("22uF 6.3V", "C_0805"): ("C45783", ""), ("4.7uF 16V", "C_0805"): ("C1779", ""),
    ("10k", "R_0603"): ("C25804", ""), ("100k", "R_0603"): ("C25803", ""), ("1M", "R_0603"): ("C22935", ""),
    ("1M 1%", "R_0603"): ("C22935", ""), ("5.1k 1%", "R_0603"): ("C23186", ""), ("4.7k", "R_0603"): ("C23162", ""),
    ("150", "R_0603"): ("C22808", ""), ("680 1%", "R_0603"): ("C23228", ""), ("68k", "R_0603"): ("C23231", ""),
}
# JLCPCBの部品の図は，KiCadと向きや中心が違うものがある．図の端子を基板のランドに重ねて求めた差
# 部品番号 -> 足す角度
TURN = {"C202311": 180, "C7519": 270, "C910544": 270, "C110926": 270, "C20917": 180, "C5441007": 180, "C265101": 180}
# 部品番号 -> 中心のずれ(mm．部品の図の向きで右，上)
SHIFT = {"C5736265": (0, -2.69), "C165948": (0, 1.57), "C514175": (0, .18), "C189895": (0, .25), "C265101": (0, -.08)}
BLANK = ("J3", "J4", "J5", "J6", "J7", "J8", "J11", "J12")   # 電線をはんだ付けする所


def find(value, footprint):
    return next((p for (v, f), p in PARTS.items() if v == value and footprint.startswith(f)), None)


def place(row, part):
    """(X, Y, 向き)．裏の部品の向きは，JLCPCBでは裏から見た角度で書く"""
    back = row["Side"] == "bottom"
    turn = ((180 - float(row["Rot"]) if back else float(row["Rot"])) + TURN.get(part, 0)) % 360
    dx, dy = SHIFT.get(part, (0, 0))
    c, s = math.cos(math.radians(turn)), math.sin(math.radians(turn))
    right = dx * c - dy * s
    return float(row["PosX"]) + (-right if back else right), float(row["PosY"]) + dx * s + dy * c, turn


def convert(name):
    folder = os.path.join(HERE, name)
    with open(os.path.join(folder, f"{name}_bom.csv"), encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    number, lines, by_hand = {}, {}, []
    for r in rows:
        part, refs = find(r["値"], r["フットプリント"]), r["記号"].split()
        if part:
            number.update({ref: part[0] for ref in refs})
            lines.setdefault(part[0], [part[1] or r["値"], [], r["フットプリント"]])[1].extend(refs)
        elif refs[0] not in BLANK:
            by_hand.append(f"{' '.join(refs)}: {r['値']}")
    with open(os.path.join(folder, f"{name}_jlc_bom.csv"), "w", newline="", encoding="utf-8") as f:
        out = csv.writer(f)
        out.writerow(["Comment", "Designator", "Footprint", "JLCPCB Part #"])
        out.writerows([comment, ",".join(refs), footprint, part] for part, (comment, refs, footprint) in lines.items())
    with open(os.path.join(folder, f"{name}_position.csv")) as f:
        spots = [r for r in csv.DictReader(f) if r["Ref"] in number]
    assert {r["Ref"] for r in spots} == set(number), "部品表と位置の部品がそろっていない"
    with open(os.path.join(folder, f"{name}_jlc_cpl.csv"), "w", newline="", encoding="utf-8") as f:
        out = csv.writer(f)
        out.writerow(["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])
        for r in spots:
            x, y, turn = place(r, number[r["Ref"]])
            out.writerow([r["Ref"], f"{x:.3f}mm", f"{y:.3f}mm", r["Side"].capitalize(), f"{turn:.0f}"])
    return len(number), len(lines), by_hand


if __name__ == "__main__":
    for name in sys.argv[1:] or ["terminal", "relay", "dock", "usb"]:
        n, kinds, by_hand = convert(name)
        print(f"{name}: 頼む部品 {kinds}種類 {n}個．手で付けるもの:", *(by_hand or ["なし"]), sep="\n  ")
