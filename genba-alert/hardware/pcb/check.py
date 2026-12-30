"""回路図から取り出した接続と，配線済みの基板の接続が，全部の端子で同じかを確かめる．検査の結果もまとめて見る．

  python3 check.py terminal relay
"""
import collections
import os
import re
import subprocess
import sys
import tempfile

import pcbnew

HERE = os.path.dirname(os.path.abspath(__file__))
ALLOWED = {"lib_footprint_issues", "silk_overlap", "silk_over_copper", "silk_edge_clearance"}   # 文字の重なりなど，動作に関わらないもの


def main():
    bad = False
    for name in sys.argv[1:]:
        folder = os.path.join(HERE, name)
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "net")
            subprocess.run(["kicad-cli", "sch", "export", "netlist", "-o", out, os.path.join(folder, f"{name}.kicad_sch")],
                           check=True, stdout=subprocess.DEVNULL)
            with open(out, encoding="utf-8") as f:
                text = f.read()
        drawn = {}
        for net in re.split(r'\n    \(net ', text)[1:]:
            label = re.search(r'\(name "([^"]*)"\)', net)[1]
            for ref, pin in re.findall(r'\(node \(ref "([^"]+)"\) \(pin "([^"]+)"\)', net):
                drawn[ref, pin] = label
        board = pcbnew.LoadBoard(os.path.join(folder, f"{name}.kicad_pcb"))
        made = {(p.GetParent().GetReference(), p.GetNumber()): p.GetNetname() for p in board.GetPads() if p.GetNetname()}
        same = drawn == made
        with open(os.path.join(folder, "drc.txt"), encoding="utf-8") as f:
            found = collections.Counter(re.findall(r"^\[(\w+)\]", f.read(), re.M))
        serious = {k: v for k, v in found.items() if k not in ALLOWED}
        print(f"{name}: 端子{len(made)}個，回路図と基板の接続は{'同じ' if same else '違う'}，動作に関わる検査の指摘 {serious or 'なし'}")
        bad |= not same or bool(serious)
    sys.exit(bad)


if __name__ == "__main__":
    main()
