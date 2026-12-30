"""返事の強さから場所の目安を出すとき，どのくらい当たるかを試す．実測ではない．

使い方: python3 locate_sim.py
電波は距離とともに一定の割合で弱まり，山や重機の影響は場所ごとのばらつきとして入れた，簡単な模型．
"""
import os
import random
import sys
from math import hypot, log10

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from safety_check import Heard, SafetyCheck  # noqa: E402

TX_DBM, BODY_DB, SENSITIVITY = 13, 15, -129  # range_budget.py と同じ値
FALL = 3.5    # 弱まり方(開けた所で約2〜3，障害物が多いと約4)


def trial(rng, spacing, columns, rows, spread_db):
    spots = {f"{i}-{j}": (i * spacing, j * spacing) for i in range(columns) for j in range(rows)}
    x = rng.uniform(-0.5, columns - 0.5) * spacing
    y = rng.uniform(-0.5, rows - 0.5) * spacing
    away = {name: max(1, hypot(x - a, y - b)) for name, (a, b) in spots.items()}
    check = SafetyCheck(1, [1], 0)
    for name, d in away.items():
        rssi = TX_DBM - BODY_DB - 31.7 - 10 * FALL * log10(d) + rng.gauss(0, spread_db)
        if rssi > SENSITIVITY:
            check.add(Heard(1, 1, 1, name, rssi))
    place = check.place(1)
    if place is None:
        return None
    return min(away, key=away.get) in place.receivers, away[place.receivers[0]], place.clear


def main(count=5000):
    rng = random.Random(1)
    for columns, rows, shape in ((4, 1, "一列に4台"), (3, 3, "格子に9台")):
        for spacing in (100, 200, 300):
            for spread_db in (6, 10):
                got = [t for t in (trial(rng, spacing, columns, rows, spread_db) for _ in range(count)) if t]
                errors = sorted(e for _, e, _ in got)
                print(f"{shape} 間隔{spacing}m ばらつき{spread_db}dB: "
                      f"示した1〜2か所に最寄りが入る{sum(hit for hit, _, _ in got) / len(got):.0%}，"
                      f"1か所に絞れる{sum(c for _, _, c in got) / len(got):.0%}，"
                      f"最も強い中継機までの距離 半分の人{errors[len(errors) // 2]:.0f}m・"
                      f"9割の人{errors[int(len(errors) * .9)]:.0f}m")


if __name__ == "__main__":
    main()
