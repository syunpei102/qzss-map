"""端末と中継機の基板を，下の部品表から作る．回路図，基板，部品表，製造データが同じ元から出るので食い違わない．

  python3 make_board.py terminal place     部品を置き，配線前の基板と配線用のDSNを作る
  python3 make_board.py terminal finish    自動配線の結果(SES)を読み，検査して製造データを出す
KiCad 7のpcbnewが要る．配線は freerouting 1.9.0．通しの手順は build.sh．
"""
import csv
import math
import os
import re
import sys
import uuid

import pcbnew
from pcbnew import B_Cu, F_Cu, In1_Cu, In2_Cu, VECTOR2I, FromMM

HERE = os.path.dirname(os.path.abspath(__file__))
KICAD = "/usr/share/kicad/footprints"
OX, OY = 100, 130        # 図面の原点．uは部品面(ボタンのある面)から見た右，vは上(どちらもmm，3Dモデルのx=u，z=v)

R, C, C8 = "Resistor_SMD:R_0603_1608Metric", "Capacitor_SMD:C_0603_1608Metric", "Capacitor_SMD:C_0805_2012Metric"
SOT3, SOT5, SOT6 = (f"Package_TO_SOT_SMD:SOT-23{s}" for s in ("", "-5", "-6"))
MODULE_GND = [1, 2, 11, 14, *range(36, 54)]


def pins(text, **more):
    """'1=GND 2=VCC' を辞書にする．"""
    return {**dict(p.split("=") for p in text.split()), **more}


def two(a, b):
    return {"1": a, "2": b}


def mcu(names):
    table = {"3": "+3V3", "8": "EN", "23": "BOOT", "17": "USB_DM", "18": "USB_DP", "12": "VBAT_SENSE", "13": "LORA_AUX",
             "5": "BUTTON", "30": "CHG", "24": "LORA_RXD", "25": "LORA_TXD", "26": "LORA_M0", "27": "LORA_M1", **names}
    return {**{str(n): "GND" for n in MODULE_GND}, **table}


E220 = pins("1=GND 2=GND 3=GND 4=GND 5=LORA_M0 6=LORA_M1 7=LORA_RXD 8=LORA_TXD 9=LORA_AUX 10=VBAT 11=GND "
            "13=GND 19=GND 20=GND 22=GND")
CHARGER = pins("1=NTC 2=VBAT 3=CHG 4=ISET 5=GND 6=VUSB")
LDO = pins("1=VBAT 2=GND 3=VBAT 5=+3V3")
ESD = pins("1=USB_DP 6=USB_DP 3=USB_DM 4=USB_DM 2=GND 5=VUSB")


def fet(gate, drain):
    return {"1": gate, "2": "GND", "3": drain}


def common(at):
    """端末と中継機で同じ回路．atは部品の場所: 名前 -> (u, v, 向き, 面)"""
    rows = [
        ("U1", "ESP32-C6-MINI-1-N4", "Espressif ESP32-C6-MINI-1-N4", "genba:ESP32-C6-MINI-1", None),
        ("U2", "E220-900T22S(JP)", "CLEALINK E220-900T22S(JP)", "genba:E220-900T22S", E220),
        ("U3", "BQ21040", "TI BQ21040DBVR", SOT6, CHARGER),
        ("U4", "XC6220B331MR", "Torex XC6220B331MR-G", SOT5, LDO),
        ("U5", "USBLC6-2SC6", "ST USBLC6-2SC6", SOT6, ESD),
        ("F1", "1.1A PTC", "Littelfuse 1206L110相当", "Fuse:Fuse_1206_3216Metric", two("VBUS", "VUSB")),
        ("C1", "4.7uF 16V", "", C8, two("VUSB", "GND")), ("C2", "10uF 10V", "", C8, two("VBAT", "GND")),
        ("C3", "10uF 10V", "", C8, two("VBAT", "GND")), ("C4", "22uF 6.3V", "", C8, two("+3V3", "GND")),
        ("C5", "10uF 10V", "", C8, two("+3V3", "GND")), ("C6", "100nF", "", C, two("+3V3", "GND")),
        ("C7", "10uF 10V", "", C8, two("VBAT", "GND")), ("C8", "100nF", "", C, two("VBAT", "GND")),
        ("C9", "10nF", "", C, two("LORA_AUX", "GND")), ("C10", "1uF", "", C, two("EN", "GND")),
        ("C11", "100nF", "", C, two("VBAT_SENSE", "GND")), ("C12", "100nF", "", C, two("BUTTON", "GND")),
        ("R3", "10k", "", R, two("+3V3", "EN")), ("R4", "10k", "", R, two("+3V3", "BOOT")),
        ("R5", "1M 1%", "", R, two("VBAT", "VBAT_SENSE")), ("R6", "1M 1%", "", R, two("VBAT_SENSE", "GND")),
        ("R7", "100k", "", R, two("+3V3", "BUTTON")), ("R8", "100k", "", R, two("+3V3", "CHG")),
        ("R9", "1M", "", R, two("+3V3", "LORA_M0")), ("R10", "1M", "", R, two("+3V3", "LORA_M1")),
        ("TP1", "EN", "", "TestPoint:TestPoint_Pad_D1.5mm", {"1": "EN"}),
        ("TP2", "BOOT", "", "TestPoint:TestPoint_Pad_D1.5mm", {"1": "BOOT"}),
        ("TP3", "GND", "", "TestPoint:TestPoint_Pad_D1.5mm", {"1": "GND"}),
        ("TP4", "3V3", "", "TestPoint:TestPoint_Pad_D1.5mm", {"1": "+3V3"}),
        ("TP5", "BAT", "", "TestPoint:TestPoint_Pad_D1.5mm", {"1": "VBAT"}),
    ]
    return [(r, v, m, f, n, *at[r]) for r, v, m, f, n in rows]


def usb_pins(u, v, side):
    """端末の主基板と充電口の小基板を重ねて，ピンか線で上下につなぐ6つの穴．"""
    nets = (("CC1", "CC2", "GND"), ("VBUS", "USB_DM", "USB_DP"))
    return [(f"J{11 + i}", "主基板と小基板をつなぐ穴", "φ0.6mmのすずめっき線を通してはんだ付け", "genba:WIRE_1x03_P1.9mm",
             {str(k + 1): net for k, net in enumerate(row)}, u, v + (6.7, -6.7)[i], 0, side) for i, row in enumerate(nets)]


def usb():
    """端末の充電口の小基板．主基板の裏に重ねる(直付けすると，口がケースのパッキンの溝に当たるため)．"""
    wiring = {**{k: "GND" for k in ("A1", "A12", "B1", "B12", "S1")}, **{k: "VBUS" for k in ("A4", "A9", "B4", "B9")},
              "A5": "CC1", "B5": "CC2", "A6": "USB_DP", "B6": "USB_DP", "A7": "USB_DM", "B7": "USB_DM"}
    return dict(title="Genba Alert USB v0.1", size=(7.4, 16), center=0, corner=.8, holes=[], keepouts=[], label=None, layers=2, wide=300,
                parts=[*usb_pins(.2, 0, "B"),
                       ("J1", "USB-C 16P", "HRO TYPE-C-31-M-12", "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12", wiring, 1.4, 0, 90, "B")])


def terminal():
    F, B = "F", "B"
    at = dict(U1=(13.2, 60.9, 0, B), U2=(-13, 63.2, 180, B), U3=(19.2, 54.6, 0, F), U4=(24.6, 45.9, 0, F), U5=(24, 60.4, 270, F),
              F1=(25.6, 50.2, 270, F), C1=(20, 58.4, 0, F), C2=(20, 50.6, 0, F), C3=(20, 45.2, 0, F), C4=(20, 47.6, 0, F),
              C5=(16.2, 48.9, 90, F), C6=(13.6, 45.6, 90, F), C7=(-24.6, 71, 0, F), C8=(-24.6, 68.6, 0, F), C9=(-24.6, 66.6, 0, F),
              C10=(9.6, 40.6, 0, F), C11=(-10, 38.8, 0, F), C12=(8.5, 26, 0, F), R3=(9.6, 42.6, 0, F), R4=(14.6, 41.6, 0, F),
              R5=(-10, 42.4, 0, F), R6=(-10, 40.6, 0, F), R7=(8.5, 30, 0, F), R8=(19.6, 42.6, 0, F), R9=(-24.6, 64.6, 0, F), R10=(-24.6, 62.8, 0, F),
              TP1=(9.6, 36.5, 0, F), TP2=(13.2, 36.5, 0, F), TP3=(16.8, 36.5, 0, F), TP4=(20.4, 36.5, 0, F), TP5=(24, 36.5, 0, F))
    parts = common(at)
    parts[0] = (*parts[0][:4], mcu({"6": "ACC_INT", "9": "LED_B", "10": "I2S_DIN", "15": "LED_G", "16": "SCL", "22": "SDA", "19": "I2S_LRCLK",
                                    "20": "LED_R", "31": "AMP_SD", "28": "I2S_BCLK", "29": "MOTOR"}), *parts[0][5:])
    # USB-Cと充電スタンドのどちらからも充電できるように，2つのダイオードで合わせる．
    # つながっていない方の端子へ電気が戻らず，外に出ている金属端子に電池の電圧が出ない
    parts = [(*p[:4], two("VBUS", "VFUSE"), *p[5:]) if p[0] == "F1" else p for p in parts]
    parts = [(*p[:4], {**p[4], "5": "VBUS"}, *p[5:]) if p[0] == "U5" else p for p in parts]
    schottky = ("1N5819W", "ショットキー 40V 1A SOD-123", "Diode_SMD:D_SOD-123")
    parts += usb_pins(24.6, 60.9, B) + [
        ("D5", *schottky, two("VUSB", "VFUSE"), 24.6, 41.2, 0, F), ("D6", *schottky, two("VUSB", "DOCK"), 24.6, 32.6, 0, F),
        ("D7", "SMF5.0A", "TVS 5V 200W SOD-123F", "Diode_SMD:D_SOD-123F", two("DOCK", "GND"), -8.6, 7.5, 0, F),
        ("J7", "スタンド＋", "底の金属端子へ．電線をはんだ付け", "TestPoint:TestPoint_Pad_2.0x2.0mm", {"1": "DOCK"}, -10.1, 7.5, 0, B),
        ("J8", "スタンド－", "", "TestPoint:TestPoint_Pad_2.0x2.0mm", {"1": "GND"}, -7.1, 7.5, 0, B),
        ("R1", "5.1k 1%", "", R, two("CC1", "GND"), 18.2, 62.2, 0, F), ("R2", "5.1k 1%", "", R, two("CC2", "GND"), 18.2, 60.4, 0, F),
        ("R11", "1.1k 1%", "", R, two("ISET", "GND"), 16.2, 54.4, 90, F),
        ("J2", "電池 3P", "JST SM03B-GHS-TB", "Connector_JST:JST_GH_SM03B-GHS-TB_1x03-1MP_P1.25mm_Horizontal",
         {"1": "VBAT", "2": "NTC", "3": "GND", "MP": "GND"}, 0.8, 57.15, 0, B),
        ("U6", "MAX98357A", "ADI MAX98357AETE+", "Package_DFN_QFN:TQFN-16-1EP_3x3mm_P0.5mm_EP1.23x1.23mm",
         pins("1=I2S_DIN 3=GND 11=GND 15=GND 17=GND 4=AMP_SD 7=VBAT 8=VBAT 9=SPK_A 10=SPK_B 14=I2S_LRCLK 16=I2S_BCLK"), 14, 78, 0, B),
        ("U7", "LIS2DH12", "ST LIS2DH12TR", "Package_LGA:LGA-12_2x2mm_P0.5mm",
         pins("1=SCL 2=+3V3 3=GND 4=SDA 5=GND 6=GND 7=GND 8=GND 9=+3V3 10=+3V3 12=ACC_INT"), 6, 78, 0, B),
        ("C13", "10uF 10V", "", C8, two("VBAT", "GND"), 20.1, 77.6, 90, B), ("C14", "100nF", "", C, two("VBAT", "GND"), 17.7, 77.6, 90, B),
        ("C15", "100nF", "", C, two("+3V3", "GND"), 6, 75, 0, B), ("C16", "470pF", "", C, two("SPK_P", "GND"), 15.9, 74.4, 0, F),
        ("C17", "470pF", "", C, two("SPK_N", "GND"), 15.9, 76.2, 0, F),
        ("FB1", "220Ω 2A", "Murata BLM18KG221SN1相当", "Inductor_SMD:L_0603_1608Metric", two("SPK_A", "SPK_P"), 19.5, 74.4, 0, F),
        ("FB2", "220Ω 2A", "Murata BLM18KG221SN1相当", "Inductor_SMD:L_0603_1608Metric", two("SPK_B", "SPK_N"), 19.5, 76.2, 0, F),
        ("R12", "100k", "", R, two("AMP_SD", "GND"), 11.6, 74.8, 0, B),
        ("R13", "4.7k", "", R, two("+3V3", "SDA"), 4.75, 75.2, 90, F), ("R14", "4.7k", "", R, two("+3V3", "SCL"), -4.75, 75.2, 90, F),
        ("J3", "スピーカー＋", "直径28mm 8Ω 1W級(電線をはんだ付け)", "TestPoint:TestPoint_Pad_2.0x2.0mm", {"1": "SPK_P"}, 24.6, 73.6, 0, F),
        ("J4", "スピーカー－", "", "TestPoint:TestPoint_Pad_2.0x2.0mm", {"1": "SPK_N"}, 24.6, 70.5, 0, F),
        ("J5", "モーター＋", "直径10mm コイン形 3V(電線をはんだ付け)", "TestPoint:TestPoint_Pad_2.0x2.0mm", {"1": "+3V3"}, -1.4, 63.6, 0, B),
        ("J6", "モーター－", "", "TestPoint:TestPoint_Pad_2.0x2.0mm", {"1": "MOTOR_N"}, 2.2, 63.6, 0, B),
        ("Q4", "AO3400A", "AOS AO3400A", SOT3, fet("MOTOR", "MOTOR_N"), -18, 47.6, 0, F),
        ("D4", "1N5819W", "ショットキー 40V 1A SOD-123", "Diode_SMD:D_SOD-123", two("+3V3", "MOTOR_N"), -23.4, 47.6, 0, F),
        ("R15", "100k", "", R, two("MOTOR", "GND"), -18, 44.4, 0, F),
        ("SW1", "退避ボタン", "C&K PTS645SM43SMTR92相当(6mm角)", "Button_Switch_SMD:SW_SPST_PTS645", two("BUTTON", "GND"), 0, 28, 0, F),
    ]
    for i, (color, ohm) in enumerate((("R", "150"), ("G", "82"), ("B", "82"))):
        v = 60 - 4 * i
        parts += [(f"Q{i + 1}", "AO3400A", "AOS AO3400A", SOT3, fet(f"LED_{color}", f"LED_{color}_K"), -20, v, 0, F),
                  (f"R{16 + i}", "100k", "", R, two(f"LED_{color}", "GND"), -24.8, v, 0, F)]
        for n, u in enumerate((-9.5, 0, 9.5)):
            parts.append((f"R{19 + 3 * i + n}", ohm, "", R, two(f"L{n + 1}_{color}", f"LED_{color}_K"), u - 1.8 + 1.8 * i, 75.2, 90, F))
    for n, u in enumerate((-9.5, 0, 9.5)):
        parts.append((f"D{n + 1}", "RGB LED", "PLCC-4 3528(1=アノード 2=青 3=緑 4=赤．Broadcom ASMB-MTB0-0A3A2の並び)",
                      "LED_SMD:LED_Avago_PLCC4_3.2x2.8mm_CW",
                      {"1": "VBAT", "2": f"L{n + 1}_B", "3": f"L{n + 1}_G", "4": f"L{n + 1}_R"}, u, 79.2, 0, F))
    return dict(title="Genba Alert TERMINAL v0.1", size=(56.4, 79.2), center=43.4, corner=5.4,
                holes=[(u, v, 2.4) for u in (-24.8, 24.8) for v in (9, 79)], parts=parts,
                keepouts=[(5.7, 20.7, 63.7, 71.4, "all"), (-19.6, -6.4, 50.6, 75.8, B)], label=(-14, 14, F),
                note="Thickness 1.6 mm, 4 layers")


def dock():
    """充電スタンドの基板．上へ出たばねピン2本が，端末の底の金属端子に当たる．uはスタンドの左右，vは奥行き．"""
    B = "B"
    wiring = {**{k: "GND" for k in ("A1", "A12", "B1", "B12", "S1")}, **{k: "VBUS" for k in ("A4", "A9", "B4", "B9")}, "A5": "CC1", "B5": "CC2"}
    pin = ("基板用のばねピン 1A以上，出ている長さ7.5mm，縮み2mm以上，40〜60gf", "genba:POGO_D2.0")
    return dict(title="Genba Alert DOCK v0.1", size=(34, 29), center=4.5, corner=1.5, layers=2, wide=300, label=None, keepouts=[],
                holes=[(u, v, 2.2) for u in (-14.5, 14.5) for v in (-7.5, 16)],
                parts=[("P1", "ばねピン－", *pin, {"1": "GND"}, -7, -5.6, 0, "F"), ("P2", "ばねピン＋", *pin, {"1": "DOCK"}, 6, -5.6, 0, "F"),
                       ("J1", "USB-C 16P", "HRO TYPE-C-31-M-12", "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12", wiring, 0, 16.7, 180, B),
                       ("R1", "5.1k 1%", "", R, two("CC1", "GND"), -6, 8, 90, B), ("R2", "5.1k 1%", "", R, two("CC2", "GND"), 6, 8, 90, B),
                       ("F1", "0.75A PTC", "Littelfuse 1206L075相当", "Fuse:Fuse_1206_3216Metric", two("VBUS", "DOCK"), 0, 5, 0, B),
                       ("C1", "10uF 16V", "", C8, two("DOCK", "GND"), 0, 0, 0, B),
                       ("D1", "SMF5.0A", "TVS 5V 200W SOD-123F", "Diode_SMD:D_SOD-123F", two("DOCK", "GND"), 0, -4, 0, B)])


def relay():
    F = "F"
    at = dict(U1=(10, 82, 0, F), U2=(-10, 82, 180, F), U3=(-26, 23, 0, F), U4=(25, 27, 0, F), U5=(-10, 21, 0, F), F1=(-19.5, 17, 0, F),
              C1=(-26, 19.4, 0, F), C2=(-26, 26.8, 0, F), C3=(25, 23, 0, F), C4=(25, 30.6, 0, F), C5=(21, 80.6, 0, F), C6=(21, 78.4, 0, F),
              C7=(-23, 79, 0, F), C8=(-23, 76.8, 0, F), C9=(-23, 74.8, 0, F), C10=(21, 74.4, 0, F), C11=(20.6, 64.4, 0, F), C12=(12, 50, 0, F),
              R3=(21, 76.4, 0, F), R4=(21, 72.4, 0, F), R5=(20.6, 68, 0, F), R6=(20.6, 66.2, 0, F), R7=(12, 53, 0, F), R8=(-26, 30, 0, F),
              R9=(-23, 72.8, 0, F), R10=(-23, 70.8, 0, F),
              TP1=(27, 74, 0, F), TP2=(27, 70, 0, F), TP3=(27, 66, 0, F), TP4=(27, 62, 0, F), TP5=(27, 58, 0, F))
    parts = common(at)
    parts[0] = (*parts[0][:4], mcu({"6": "USB_SENSE", "28": "LED_R", "29": "LED_G"}), *parts[0][5:])
    parts += [
        ("J1", "USB-C小基板へ 4P", "JST SM04B-GHS-TB．相手は5.1kΩ×2つきのUSB-C小基板", "Connector_JST:JST_GH_SM04B-GHS-TB_1x04-1MP_P1.25mm_Horizontal",
         {"1": "VBUS", "2": "USB_DM", "3": "USB_DP", "4": "GND", "MP": "GND"}, -12, 11, 0, F),
        ("J2", "電池 3P", "JST S3B-PH-SM4-TB", "Connector_JST:JST_PH_S3B-PH-SM4-TB_1x03-1MP_P2.00mm_Horizontal",
         {"1": "VBAT", "2": "NTC", "3": "GND", "MP": "GND"}, 12, 13, 0, F),
        ("R11", "680 1%", "", R, two("ISET", "GND"), -30, 23, 90, F),
        ("R1", "68k", "", R, two("VUSB", "USB_SENSE"), -26, 35, 0, F), ("R2", "100k", "", R, two("USB_SENSE", "GND"), -26, 37, 0, F),
        ("SW1", "電波チェック", "C&K PTS125SM73SMTR21M相当(12mm角)", "Button_Switch_SMD:SW_Push_1P1T_NO_CK_PTS125Sx43PSMTR", two("BUTTON", "GND"), 0, 45, 0, F),
    ]
    for i, (color, ohm) in enumerate((("R", "150"), ("G", "82"))):
        parts += [(f"Q{i + 1}", "AO3400A", "AOS AO3400A", SOT3, fet(f"LED_{color}", f"LED_{color}_K"), 24, 104 - 4.5 * i, 0, F),
                  (f"R{16 + i}", "100k", "", R, two(f"LED_{color}", "GND"), 28.6, 104 - 4.5 * i, 90, F)]
        for n in range(5):
            parts.append((f"R{20 + 5 * i + n}", ohm, "", R, two(f"L{n + 1}_{color}", f"LED_{color}_K"), -17 + 8 * n + 2 * i, 99.6, 90, F))
    for n in range(5):
        parts.append((f"D{n + 1}", "RGB LED", "PLCC-4 3528(端末と同じ部品．青は使わない)", "LED_SMD:LED_Avago_PLCC4_3.2x2.8mm_CW",
                      {"1": "VBAT", "3": f"L{n + 1}_G", "4": f"L{n + 1}_R"}, -16 + 8 * n, 104, 0, F))
    return dict(title="Genba Alert RELAY v0.1", size=(66, 113), center=61.5, corner=6,
                holes=[(s * u, v, 4) for s in (-1, 1) for u, v in ((30, 10), (30, 113), (24.5, 92))], parts=parts,
                keepouts=[(2.8, 17.2, 84.8, 93, "all"), (-16.6, -3.4, 69.4, 94.6, F)], label=(-12, 110, F),
                note="Thickness 1.6 mm, 4 layers")


def mirrored(make, side=()):
    """左右を入れ替える．端末と中継機の部品表は，裏(人の体の側)から見た位置で書いてあるため．部品そのものは裏返さない"""
    def spec():
        s = make()
        # sideの部品は，端子の左右も入れ替わる向きに回す
        s["parts"] = [(*p[:5], -p[5], p[6], ((180 if p[3].startswith(side) else 0) - p[7]) % 360, p[8]) for p in s["parts"]]
        s["keepouts"] = [(-k[1], -k[0], *k[2:]) for k in s["keepouts"]]
        s["holes"] = [(-u, v, d) for u, v, d in s["holes"]]
        s["label"] = s["label"] and (-s["label"][0], *s["label"][1:])
        return s
    return spec


SMALL = ("Resistor", "Capacitor", "Diode", "Fuse", "Inductor", "Package_TO", "genba:WIRE")
BOARDS = dict(terminal=mirrored(terminal, SMALL), usb=mirrored(usb, SMALL), relay=mirrored(relay), dock=dock)


# ---- E220のフットプリント(説明書の推奨ランドから)
def e220_footprint():
    y1 = [-11 + 1.27 * i for i in range(8)]
    y2 = [y1[-1] + 11.2 + 1.27 * i for i in range(3)]
    right = list(zip([11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1], y1 + y2))
    left = list(zip(range(12, 23), y1 + y2))
    rows = [f'  (pad "{n}" smd rect (at {x} {y:.3f}) (size 1.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask"))'
            for x, side in ((8, right), (-8, left)) for n, y in side]

    def box(w, h, layer, width):
        return (f'  (fp_rect (start {-w / 2} {-h / 2}) (end {w / 2} {h / 2}) (stroke (width {width}) (type solid)) (fill none) (layer "{layer}"))')
    text = "\n".join(['(footprint "E220-900T22S" (version 20221018) (generator genba) (layer "F.Cu") (attr smd)',
                      '  (fp_text reference "REF**" (at 0 -14.2) (layer "F.SilkS") (effects (font (size 0.8 0.8) (thickness 0.12))))',
                      '  (fp_text value "E220-900T22S" (at 0 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))',
                      box(16, 26, "F.Fab", .1), box(18.4, 26.5, "F.CrtYd", .05),
                      '  (fp_line (start -8 -13.15) (end 8 -13.15) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))',
                      '  (fp_line (start -8 13.15) (end 8 13.15) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))',
                      '  (fp_text user "ANT" (at -5 11.3) (layer "F.SilkS") (effects (font (size 0.8 0.8) (thickness 0.12))))', *rows, ")"])
    with open(os.path.join(HERE, "genba.pretty", "E220-900T22S.kicad_mod"), "w") as f:
        f.write(text + "\n")


def pogo_footprint():
    text = """(footprint "POGO_D2.0" (version 20221018) (generator genba) (layer "F.Cu") (attr through_hole)
  (fp_text reference "REF**" (at 0 -2.2) (layer "F.SilkS") hide (effects (font (size 0.8 0.8) (thickness 0.12))))
  (fp_text value "POGO" (at 0 2.2) (layer "F.Fab") (effects (font (size 0.8 0.8) (thickness 0.12))))
  (fp_circle (center 0 0) (end 1.6 0) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))
  (pad "1" thru_hole circle (at 0 0) (size 2.4 2.4) (drill 1.1) (layers "*.Cu" "*.Mask")))
"""
    with open(os.path.join(HERE, "genba.pretty", "POGO_D2.0.kicad_mod"), "w") as f:
        f.write(text)


def wire_footprint():
    rows = [f'  (pad "{i + 1}" thru_hole circle (at {1.9 * (i - 1):.1f} 0) (size 1.5 1.5) (drill 0.8) (layers "*.Cu" "*.Mask"))' for i in range(3)]
    text = "\n".join(['(footprint "WIRE_1x03_P1.9mm" (version 20221018) (generator genba) (layer "F.Cu") (attr through_hole)',
                      '  (fp_text reference "REF**" (at 0 -1.6) (layer "F.SilkS") hide (effects (font (size 0.8 0.8) (thickness 0.12))))',
                      '  (fp_text value "WIRE" (at 0 1.6) (layer "F.Fab") (effects (font (size 0.8 0.8) (thickness 0.12))))',
                      '  (fp_rect (start -2.8 -0.9) (end 2.8 0.9) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))', *rows, ")"])
    with open(os.path.join(HERE, "genba.pretty", "WIRE_1x03_P1.9mm.kicad_mod"), "w") as f:
        f.write(text + "\n")


def at(u, v):
    return VECTOR2I(FromMM(OX + u), FromMM(OY - v))


POWER = ("VBUS", "VUSB", "VBAT", "+3V3", "GND", "SPK_A", "SPK_B", "SPK_P", "SPK_N", "MOTOR_N", "DOCK", "VFUSE")


def place(spec, path):
    board = pcbnew.NewBoard(path)
    four = spec.get("layers", 4) == 4
    board.SetCopperLayerCount(4 if four else 2)
    board.SetLayerType(In1_Cu, pcbnew.LT_POWER)     # 1枚目の内側は，切れ目のないGNDにする
    rules = board.GetDesignSettings()
    rules.SetBoardThickness(FromMM(1.2 if spec["title"].startswith("Genba Alert USB") else 1.6))     # 製造データの中の厚さ
    rules.m_TrackMinWidth, rules.m_MinClearance = FromMM(.15), FromMM(.127)
    rules.m_ViasMinSize, rules.m_MinThroughDrill = FromMM(.5), FromMM(.3)
    rules.m_CopperEdgeClearance = FromMM(.2)
    rules.m_HoleClearance = FromMM(.2)
    default = rules.m_NetSettings.m_DefaultNetClass
    default.SetClearance(FromMM(.13)), default.SetTrackWidth(FromMM(.15))
    default.SetViaDiameter(FromMM(.5)), default.SetViaDrill(FromMM(.3))
    nets = {}
    for part in spec["parts"]:
        for net in part[4].values():
            if net not in nets:
                nets[net] = pcbnew.NETINFO_ITEM(board, net)
                board.Add(nets[net])
    for ref, value, _, footprint, wiring, u, v, turn, side in spec["parts"]:
        lib, name = footprint.split(":")
        fp = pcbnew.FootprintLoad(os.path.join(HERE, "genba.pretty") if lib == "genba" else f"{KICAD}/{lib}.pretty", name)
        fp.SetReference(ref), fp.SetValue(value if value.isascii() else ref)
        fp.SetFPID(pcbnew.LIB_ID(lib, name))
        fp.Reference().SetTextSize(VECTOR2I(FromMM(.8), FromMM(.8)))
        fp.Reference().SetTextThickness(FromMM(.12))
        if len(ref) > 1 and ref[0] in "RCFQD" and ref[1:].isdigit() or ref[0] in "JTF":
            fp.Reference().SetVisible(False)          # 小さい部品の記号は重なるので，組立図だけに出す
        board.Add(fp)
        fp.SetPosition(at(u, v))
        if side == "B":
            fp.Flip(at(u, v), True)
            fp.SetOrientationDegrees(turn + 180)
        else:
            fp.SetOrientationDegrees(turn)
        known = {p.GetNumber() for p in fp.Pads()}
        assert set(wiring) <= known, (ref, set(wiring) - known)
        for pad in fp.Pads():
            if pad.GetNumber() in wiring:
                pad.SetNet(nets[wiring[pad.GetNumber()]])
    w, h = spec["size"]
    edge = pcbnew.PCB_SHAPE(board, pcbnew.SHAPE_T_SEGMENT)
    r, left, right, top, bottom = spec["corner"], -w / 2, w / 2, spec["center"] + h / 2, spec["center"] - h / 2
    k = r * (1 - 2 ** -.5)
    for a, b in (((left + r, top), (right - r, top)), ((right, top - r), (right, bottom + r)),
                 ((right - r, bottom), (left + r, bottom)), ((left, bottom + r), (left, top - r))):
        edge = pcbnew.PCB_SHAPE(board, pcbnew.SHAPE_T_SEGMENT)
        edge.SetStart(at(*a)), edge.SetEnd(at(*b)), edge.SetLayer(pcbnew.Edge_Cuts), edge.SetWidth(FromMM(.1))
        board.Add(edge)
    for a, m, b in (((left, top - r), (left + k, top - k), (left + r, top)), ((right - r, top), (right - k, top - k), (right, top - r)),
                    ((right, bottom + r), (right - k, bottom + k), (right - r, bottom)), ((left + r, bottom), (left + k, bottom + k), (left, bottom + r))):
        arc = pcbnew.PCB_SHAPE(board, pcbnew.SHAPE_T_ARC)
        arc.SetArcGeometry(at(*a), at(*m), at(*b))
        arc.SetLayer(pcbnew.Edge_Cuts), arc.SetWidth(FromMM(.1))
        board.Add(arc)
    for i, (u, v, d) in enumerate(spec["holes"], 1):
        fp = pcbnew.FOOTPRINT(board)
        fp.SetReference(f"H{i}"), fp.Reference().SetVisible(False), fp.SetValue(f"{d}mm")
        fp.Value().SetVisible(False)
        fp.SetAttributes(pcbnew.FP_EXCLUDE_FROM_BOM | pcbnew.FP_EXCLUDE_FROM_POS_FILES)
        pad = pcbnew.PAD(fp)
        pad.SetAttribute(pcbnew.PAD_ATTRIB_NPTH), pad.SetShape(pcbnew.PAD_SHAPE_CIRCLE)
        pad.SetSize(VECTOR2I(FromMM(d), FromMM(d))), pad.SetDrillSize(VECTOR2I(FromMM(d), FromMM(d)))
        pad.SetLayerSet(pad.UnplatedHoleMask())
        fp.Add(pad)
        board.Add(fp)
        fp.SetPosition(at(u, v))
        area(board, [(u + a * (d / 2 + 1.1), v + b * (d / 2 + 1.1)) for a, b in ((-1, -1), (1, -1), (1, 1), (-1, 1))], "all", pour=True)   # ねじの頭
    for u0, u1, v0, v1, where in spec["keepouts"]:
        area(board, [(u0, v0), (u1, v0), (u1, v1), (u0, v1)], where, pour=where == "all")
    if four:
        pour(board, spec, In1_Cu, nets["GND"])
        fan_out(board, spec)
    u, v, side = spec["label"] or (0, -99, "F")
    for i, line in enumerate((spec["title"], "PROTOTYPE - NOT TESTED")):
        text = pcbnew.PCB_TEXT(board)
        text.SetText(line), text.SetPosition(at(u, v - 1.8 * i)), text.SetLayer(pcbnew.F_SilkS)
        text.SetTextSize(VECTOR2I(FromMM(1), FromMM(1))), text.SetTextThickness(FromMM(.15))
        if spec["label"]:
            board.Add(text)
    pcbnew.SaveBoard(path, board)
    return board


def fan_out(board, spec):
    """GNDと3.3Vの端子は，すぐ横のビアで内側の面へ落とす．"""
    pads = list(board.GetPads())
    rules = [z for z in board.Zones() if z.GetIsRuleArea()] + [z for f in board.GetFootprints() for z in f.Zones()]
    w, h = spec["size"]
    added, joined = [], []

    def distance(p, box):
        dx = max(box.GetLeft() - p.x, 0, p.x - box.GetRight())
        dy = max(box.GetTop() - p.y, 0, p.y - box.GetBottom())
        return math.hypot(dx, dy)

    def free(p, net, radius, layer=None):
        """pを中心に，半径radiusの銅を置けるか．layerを省くとビア(全部の層)．"""
        if abs(p.x - FromMM(OX)) > FromMM(w / 2 - .4) - radius or abs(p.y - FromMM(OY - spec["center"])) > FromMM(h / 2 - .4) - radius:
            return False
        for z in rules:
            if (layer is None or z.IsOnLayer(layer)) and z.Outline().Collide(p, radius + FromMM(.05)):
                return False
        for q in pads:
            hole = q.GetDrillSize().x > 0
            if layer is not None and not (q.IsOnLayer(layer) or hole):
                continue
            if q.GetNetname() == net and not (layer is None and not hole):
                continue
            if distance(p, q.GetBoundingBox()) < radius + FromMM(.16):      # ビアは，同じ信号の端子にも重ねない(はんだが流れるため)
                return False
        for a, b, r, n, on in added:
            if n == net and not (layer is None and on is None):
                continue
            if layer is not None and on is not None and on != layer:
                continue
            length = max(1, math.hypot(b.x - a.x, b.y - a.y))
            t = min(1, max(0, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / length ** 2))
            if math.hypot(p.x - a.x - t * (b.x - a.x), p.y - a.y - t * (b.y - a.y)) < r + radius + FromMM(.25 if on is None and layer is None else .16):
                return False
        return True

    for pad in pads:
        net, ref = pad.GetNetname(), pad.GetParent().GetReference()
        if net not in ("GND", "+3V3") or pad.GetDrillSize().x:
            continue
        layer = F_Cu if pad.IsOnLayer(F_Cu) else B_Cu
        c, number = pad.GetPosition(), pad.GetNumber()
        inside = ref == "U1" and number.isdigit() and 36 <= int(number) <= 49 or ref == "U6" and number == "17"   # 放熱の端子
        if ref == "U6" and net == "GND" and not inside:          # アンプのGNDは，まん中の放熱端子へつなぐ
            centre = next(q for q in pad.GetParent().Pads() if q.GetNumber() == "17").GetPosition()
            d = c - centre
            end = VECTOR2I(centre.x, c.y) if abs(d.x) > abs(d.y) else VECTOR2I(c.x, centre.y)
            track = pcbnew.PCB_TRACK(board)
            track.SetStart(c), track.SetEnd(end), track.SetWidth(FromMM(.2)), track.SetLayer(layer), track.SetNet(pad.GetNet()), track.SetLocked(True)
            board.Add(track)
            added.append((c, end, FromMM(.1), net, layer))
            continue
        if inside:
            via, track = c, None
        else:
            via, start = None, 0
            if ref == "U1":                     # モジュールの内側へ逃がし，外側を信号の通り道に残す
                m = pad.GetParent().GetPosition()
                start = math.atan2(m.y - c.y, m.x - c.x)
            order = sorted(range(16), key=lambda k: min(k, 16 - k)) if ref == "U1" else range(16)
            for reach in range(8, 34, 2):
                for k in order:
                    p = VECTOR2I(round(c.x + FromMM(reach / 10) * math.cos(start + k * math.pi / 8)), round(c.y + FromMM(reach / 10) * math.sin(start + k * math.pi / 8)))
                    steps = [VECTOR2I(round(c.x + (p.x - c.x) * i / 12), round(c.y + (p.y - c.y) * i / 12)) for i in range(13)]
                    if free(p, net, FromMM(.3)) and all(free(q, net, FromMM(.125), layer) for q in steps):
                        via = p
                        break
                if via:
                    break
            if via is None:
                joined.append(f"{ref}.{number}")
                continue
            track = pcbnew.PCB_TRACK(board)
            track.SetStart(c), track.SetEnd(via), track.SetWidth(FromMM(.25)), track.SetLayer(layer), track.SetNet(pad.GetNet()), track.SetLocked(True)
            board.Add(track)
            added.append((c, via, FromMM(.125), net, layer))
        v = pcbnew.PCB_VIA(board)
        v.SetPosition(via), v.SetWidth(FromMM(.5 if inside else .6)), v.SetDrill(FromMM(.3)), v.SetNet(pad.GetNet()), v.SetLocked(True)
        board.Add(v)
        added.append((via, via, v.GetWidth() // 2, net, None))
    print("ビアを置けなかった端子:", joined)


def polygon(zone, points):
    outline = zone.Outline()
    outline.NewOutline()
    for p in points:
        q = at(*p)
        outline.Append(q.x, q.y)


def area(board, points, where, pour):
    zone = pcbnew.ZONE(board)
    zone.SetIsRuleArea(True)
    zone.SetDoNotAllowTracks(True), zone.SetDoNotAllowVias(True), zone.SetDoNotAllowCopperPour(pour)
    zone.SetDoNotAllowPads(False), zone.SetDoNotAllowFootprints(False)
    layers = pcbnew.LSET()
    for layer in [n for n in (F_Cu, In1_Cu, In2_Cu, B_Cu) if board.IsLayerEnabled(n)] if where == "all" else ((F_Cu,) if where == "F" else (B_Cu,)):
        layers.AddLayer(layer)
    zone.SetLayerSet(layers)
    polygon(zone, points)
    board.Add(zone)


def pour(board, spec, layer, net):
    w, h = spec["size"]
    zone = pcbnew.ZONE(board)
    zone.SetLayer(layer), zone.SetNet(net)
    zone.SetLocalClearance(FromMM(.2)), zone.SetMinThickness(FromMM(.2))
    zone.SetThermalReliefGap(FromMM(.25)), zone.SetThermalReliefSpokeWidth(FromMM(.35))
    if spec.get("layers", 4) == 2:                   # 小さい基板は，GNDをすき間なくつなぐ
        zone.SetPadConnection(pcbnew.ZONE_CONNECTION_FULL)
    zone.SetIslandRemovalMode(pcbnew.ISLAND_REMOVAL_MODE_ALWAYS)
    c, i, j = spec["center"], w / 2 - .5, h / 2 - .5
    k = spec["corner"] * .35
    polygon(zone, [(-i + k, c - j), (i - k, c - j), (i, c - j + k), (i, c + j - k), (i - k, c + j), (-i + k, c + j), (-i, c + j - k), (-i, c - j + k)])
    board.Add(zone)
    return zone


def widen_dsn(path, spec):
    """電源の線を太くする．KiCad 7のAPIでは配線の種類を分けにくいので，配線用のファイルに書き足す．"""
    with open(path) as f:
        text = f.read()
    names = {n for p in spec["parts"] for n in p[4].values()}
    wide = [n for n in POWER if n in names]
    start = text.index("(class kicad_default")
    end = text.index("(circuit", start)
    body = text[start:end]
    for n in wide:
        for form in (f'"{n}"', n):
            body = body.replace(f" {form} ", " ", 1).replace(f" {form}\n", "\n", 1)
    close = text.index("\n    )", end)
    old = text[start:close + 6]
    rule = old[old.index("(circuit"):].replace("(width 150", f"(width {spec.get('wide', 350)}", 1)
    new = "(class power " + " ".join(f'"{n}"' for n in wide) + "\n      " + rule
    text = text[:start] + body + text[end:close + 6] + "\n    " + new + text[close + 6:]
    with open(path, "w") as f:
        f.write(text)


PIN_NAMES = {   # 回路図に出す端子の名前(各社の資料から)
    "ESP32-C6-MINI-1-N4": pins("3=3V3 5=IO2 6=IO3 8=EN 9=IO4 10=IO5 12=IO0 13=IO1 15=IO6 16=IO7 17=IO12 18=IO13 19=IO14 20=IO15 22=IO8 23=IO9 "
                               "24=IO18 25=IO19 26=IO20 27=IO21 28=IO22 29=IO23 30=IO17 31=IO16"),
    "E220-900T22S(JP)": pins("5=M0 6=M1 7=RXD 8=TXD 9=AUX 10=VCC"), "BQ21040": pins("1=TS 2=OUT 3=CHG 4=ISET 5=VSS 6=IN"),
    "XC6220B331MR": pins("1=VIN 2=VSS 3=CE 5=VOUT"), "USBLC6-2SC6": pins("1=IO1 6=IO1 3=IO2 4=IO2 2=GND 5=VBUS"),
    "MAX98357A": pins("1=DIN 4=SD_MODE 7=VDD 8=VDD 9=OUTP 10=OUTN 14=LRCLK 16=BCLK 17=EP"),
    "LIS2DH12": pins("1=SCL 2=CS 3=SA0 4=SDA 5=RES 9=VDD 10=VDD_IO 12=INT1"), "AO3400A": pins("1=G 2=S 3=D"), "RGB LED": pins("1=A 2=B 3=G 4=R"),
}
SECTIONS = (("電源と充電", "J1 J11 J12 J2 J7 J8 D7 F1 D5 D6 P1 P2 U5 U3 U4 R1 R2 R11 C1 C2 C3 C4 TP3 TP4 TP5"), ("マイコン", "U1 C5 C6 C10 C11 R3 R4 R5 R6 R7 R8 C12 SW1 TP1 TP2"),
            ("LoRa無線", "U2 C7 C8 C9 R9 R10"), ("音と振動", "U6 C13 C14 R12 FB1 FB2 C16 C17 J3 J4 Q4 R15 D4 J5 J6"), ("動きセンサー", "U7 C15 R13 R14"))


# ---- 回路図．部品を箱で描き，つながりは線の代わりに名前で示す
def schematic(spec, path):
    def uid():
        return str(uuid.uuid4())
    symbols, placed, x, y = [], [], 45.72, 45.72
    group = {ref: i for i, (_, refs) in enumerate(SECTIONS) for ref in refs.split()}
    parts, last = sorted(spec["parts"], key=lambda p: group.get(p[0], 9)), None
    font = "(effects (font (size 1.27 1.27)){})"
    root = uid()
    for ref, value, model, footprint, wiring, *_ in parts:
        numbers = sorted(wiring, key=lambda n: (not n.isdigit(), int(n) if n.isdigit() else 0, n))
        half = (len(numbers) + 1) // 2
        sides = [(numbers[:half], -1), (numbers[half:], 1)]
        tall = half * 2.54 + 2.54
        new = group.get(ref, 9) != last
        if y + tall + 16 * new > 360:
            x, y = x + 86.36, 45.72
        if new:
            y += 15.24 if last is not None and y > 46 else 0
            last = group.get(ref, 9)
            title = SECTIONS[last][0] if last < 9 else "ライト"
            placed.append(f'(text "{title}" (at {x - 20:.2f} {y - 10:.2f} 0) (effects (font (size 3 3) bold) (justify left)) (uuid {uid()}))')
        name = f"genba:{ref}"
        out = [f'(symbol "{name}" (in_bom yes) (on_board yes)',
               f'(property "Reference" "{ref[0]}" (at 0 2.54 0) {font.format("")})', f'(property "Value" "{value}" (at 0 0 0) {font.format("")})',
               f'(property "Footprint" "" (at 0 0 0) {font.format(" hide")})', f'(property "Datasheet" "" (at 0 0 0) {font.format(" hide")})',
               f'(symbol "{ref}_0_1" (rectangle (start -7.62 0) (end 7.62 {-tall:.2f}) (stroke (width 0.254) (type default)) (fill (type background))))',
               f'(symbol "{ref}_1_1"']
        labels, names = [], PIN_NAMES.get(value, {})
        for column, s in sides:
            for i, n in enumerate(column):
                py = -(i + 1) * 2.54
                out.append(f'(pin passive line (at {s * 12.7} {py:.2f} {0 if s < 0 else 180}) (length 5.08) (name "{names.get(n, "GND" if wiring[n] == "GND" else n)}" {font.format("")}) (number "{n}" {font.format("")}))')
                labels.append(f'(global_label "{wiring[n]}" (shape passive) (at {x + s * 12.7:.2f} {y - py:.2f} {180 if s < 0 else 0}) '
                              f'{font.format(" (justify right)" if s < 0 else " (justify left)")} (uuid {uid()}))')
        symbols.append(" ".join(out) + "))")
        placed.append(f'(symbol (lib_id "{name}") (at {x:.2f} {y:.2f} 0) (unit 1) (in_bom yes) (on_board yes) (dnp no) (uuid {uid()}) '
                      f'(property "Reference" "{ref}" (at {x:.2f} {y - 3.4:.2f} 0) {font.format("")}) (property "Value" "{value}" (at {x:.2f} {y - 1.3:.2f} 0) {font.format("")}) '
                      f'(property "Footprint" "{footprint}" (at {x:.2f} {y:.2f} 0) {font.format(" hide")}) (property "Datasheet" "" (at {x:.2f} {y:.2f} 0) {font.format(" hide")}) '
                      f'(property "MPN" "{model}" (at {x:.2f} {y:.2f} 0) {font.format(" hide")}) '
                      + " ".join(f'(pin "{n}" (uuid {uid()}))' for n in numbers)
                      + f' (instances (project "genba" (path "/{root}" (reference "{ref}") (unit 1)))))\n' + "\n".join(labels))
        y += -(-(tall + 10.16) // 2.54) * 2.54
    with open(path, "w", encoding="utf-8") as f:
        f.write(f'(kicad_sch (version 20230121) (generator genba) (uuid {root}) (paper "A2")\n(title_block (title "{spec["title"]}") '
                '(comment 1 "Prototype. Not tested. Review by a qualified engineer before making"))\n(lib_symbols\n' + "\n".join(symbols) + ")\n"
                + "\n".join(placed) + '\n(sheet_instances (path "/" (page "1"))))\n')


def generic(value, footprint):
    """型番を決めない抵抗とコンデンサーに，選ぶときの条件を書く．"""
    if footprint.startswith("R_"):
        return "厚膜 ±1% 0.1W以上"
    if footprint.startswith("C_"):
        return "X5R/X7R 10V以上" if value.endswith("uF") else "X7R 16V以上" if "V" not in value else "X5R/X7R"
    return ""


def bom(spec, path):
    groups = {}
    for ref, value, model, footprint, *_ in spec["parts"]:
        if not ref.startswith("TP"):
            groups.setdefault((value, model, footprint.split(":")[1]), []).append(ref)
    with open(path, "w", newline="", encoding="utf-8-sig") as f:
        out = csv.writer(f)
        out.writerow(["記号", "数", "値", "型番の例", "フットプリント"])
        for (value, model, footprint), refs in groups.items():
            out.writerow([" ".join(refs), len(refs), value, model or generic(value, footprint), footprint])


def read_session(board, path):
    """自動配線の結果を読む(KiCad 7の読み込みは，画面のある時しか使えないため)．"""
    with open(path) as f:
        words = re.findall(r'"[^"]*"|[()]|[^\s()"]+', f.read())
    stack, tree = [], []
    for word in words:
        if word == "(":
            stack.append(tree)
            tree = []
        elif word == ")":
            done, tree = tree, stack.pop()
            tree.append(done)
        else:
            tree.append(word.strip('"'))
    for old in list(board.GetTracks()):              # 結果には，先に置いたビアも入っている
        if not old.IsLocked():
            board.Remove(old)
    routes = next(x for x in tree[0] if x[0] == "routes")
    unit = int(next(x for x in routes if x[0] == "resolution")[2])      # 1umをいくつに分けているか

    def point(x, y):
        return VECTOR2I(round(float(x) / unit * 1000), round(-float(y) / unit * 1000))
    for net in next(x for x in routes if x[0] == "network_out")[1:]:
        code = board.FindNet(net[1])
        for item in net[2:]:
            if item[0] == "wire":
                _, layer, width, *xy = item[1]
                points = [point(*xy[i:i + 2]) for i in range(0, len(xy), 2)]
                for a, b in zip(points, points[1:]):
                    track = pcbnew.PCB_TRACK(board)
                    track.SetStart(a), track.SetEnd(b), track.SetWidth(round(float(width) / unit * 1000))
                    track.SetLayer(board.GetLayerID(layer)), track.SetNet(code)
                    board.Add(track)
            elif item[0] == "via":
                via = pcbnew.PCB_VIA(board)
                via.SetPosition(point(*item[2:4])), via.SetWidth(FromMM(.5)), via.SetDrill(FromMM(.3)), via.SetNet(code)
                board.Add(via)


def finish(name, spec):
    path = os.path.join(HERE, name, f"{name}.kicad_pcb")
    board = pcbnew.LoadBoard(path)
    read_session(board, os.path.join(HERE, name, f"{name}.ses"))
    gnd = board.FindNet("GND")
    for layer in (F_Cu, B_Cu):
        pour(board, spec, layer, gnd)
    if spec.get("layers", 4) == 4:
        pour(board, spec, In2_Cu, board.FindNet("+3V3"))
    stitch(board, spec, gnd)
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    board.BuildConnectivity()
    pcbnew.SaveBoard(path, board)
    report = os.path.join(HERE, name, "drc.txt")
    pcbnew.WriteDRCReport(board, report, pcbnew.EDA_UNITS_MILLIMETRES, True)
    print(name, "未配線", board.GetConnectivity().GetUnconnectedCount(False), "配線", len(board.GetTracks()))


def stitch(board, spec, net):
    """表と裏のGNDを，空いている場所で縫い合わせる．"""
    w, h = spec["size"]
    gap = FromMM(.55)
    items = [*board.GetTracks(), *board.GetPads()]
    areas = [z for z in board.Zones() if z.GetIsRuleArea()]
    for i in range(int(w / 5) + 1):
        for j in range(int(h / 5) + 1):
            p = at(-w / 2 + 2.2 + i * 5, spec["center"] - h / 2 + 2.2 + j * 5)
            if abs(p.x - FromMM(OX)) > FromMM(w / 2 - 1.2) or abs(p.y - FromMM(OY - spec["center"])) > FromMM(h / 2 - 1.2):
                continue
            if any(z.Outline().Collide(p, gap) for z in areas) or any(t.HitTest(p, gap) for t in items):
                continue
            via = pcbnew.PCB_VIA(board)
            via.SetPosition(p), via.SetWidth(FromMM(.6)), via.SetDrill(FromMM(.3)), via.SetNet(net)
            board.Add(via)


def main():
    name, step = sys.argv[1:3]
    spec = BOARDS[name]()
    folder = os.path.join(HERE, name)
    os.makedirs(folder, exist_ok=True)
    if step == "place":
        e220_footprint(), wire_footprint(), pogo_footprint()
        path = os.path.join(folder, f"{name}.kicad_pcb")
        board = place(spec, path)
        dsn = os.path.join(folder, f"{name}.dsn")
        assert pcbnew.ExportSpecctraDSN(board, dsn)
        widen_dsn(dsn, spec)
        schematic(spec, os.path.join(folder, f"{name}.kicad_sch"))
        bom(spec, os.path.join(folder, f"{name}_bom.csv"))
        pcbnew.WriteDRCReport(board, os.path.join(folder, "place_drc.txt"), pcbnew.EDA_UNITS_MILLIMETRES, True)
    else:
        finish(name, spec)


if __name__ == "__main__":
    main()
