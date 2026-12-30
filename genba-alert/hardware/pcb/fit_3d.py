"""基板の全部品を，高さのある箱にして3Dモデルへ渡す．ケースや電池に当たらないかを調べるため．

  python3 fit_3d.py terminal > board_parts.part.txt
箱の広さは部品のまわりの余白まで，高さは部品の最大とはんだの分を見込んだ値(仮定)．
3Dモデルに個別に入っている大きな部品と，ボタンは除く．
"""
import collections
import os
import sys

import pcbnew

HERE = os.path.dirname(os.path.abspath(__file__))
FRONT = {"terminal": 11.4, "relay": 29.1}      # 3Dモデルでの，基板の表の位置(mm)
SKIP = {"terminal": "U1 U2 U6 U7 J2 SW1 D1 D2 D3", "relay": "U1 U2 SW1 D1 D2 D3 D4 D5"}
HEIGHT = [("0603", .95), ("0805", 1.45), ("1206", 1.2), ("SOT-23", 1.45), ("SOD-123", 1.35), ("GH_", 4.25), ("PH_", 6),
          ("TestPoint_Pad_2.0", 1.5), ("WIRE", 1.2)]


def boxes(name):
    mm, groups = pcbnew.ToMM, collections.defaultdict(list)
    for f in pcbnew.LoadBoard(os.path.join(HERE, name, f"{name}.kicad_pcb")).GetFootprints():
        kind, box = f.GetFPIDAsString().split(":")[-1], f.GetBoundingBox(False, False)
        if f.GetReference() in SKIP[name].split() or f.GetReference().startswith(("H", "TP")):
            continue
        high = next(h for key, h in HEIGHT if key in kind)
        rect = (box.GetWidth(), box.GetHeight(), 200 * 10**6 - 2 * box.GetCenter().x, 260 * 10**6 - 2 * box.GetCenter().y)
        rect = [mm(rect[0]), mm(rect[1]), mm(rect[2]) / 2, mm(rect[3]) / 2]
        front = FRONT[name]
        if "WIRE" in kind:                      # 線は，主基板の表と，重ねた小基板の裏の両方に出る
            groups[front, high].append(rect)
            groups[front - 1.6 - 1.2 - high, high].append(rect)
        else:
            groups[front - 1.6 - high if f.IsFlipped() else front, high].append(rect)
    return groups


def main():
    print('partdown 3\npart "基板の小さな部品" {\n  material "Component" (density: 2000 kg/m3)\n  color "#3a3f45"\n  bought')
    print("  // pcb/fit_3d.py が基板のデータから作る．箱は実物より少し大きい")
    for n, ((y, high), rects) in enumerate(sorted(boxes(sys.argv[1]).items())):
        shape = " + ".join(f"rect({w:.2f} mm, {h:.2f} mm, center: [{x:.2f} mm, {z:.2f} mm])" for w, h, x, z in rects)
        print(f"  sketch plan_{n} on xz({y:.2f} mm) {{ s = {shape} }}\n  parts_{n} = extrude(plan_{n}, {high} mm)")
    print("  frame base = place(origin: [0, 0, 0], z: [0, 0, 1])\n}")


main()
