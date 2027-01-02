"""電波の届く距離を見積もる．実測ではなく，地面の反射を入れた簡単な計算．

使い方: python3 range_budget.py
"""
from math import log10

SENSITIVITY = {"SF7": -124, "SF9": -129}  # E220-900T22S/L(JP) データシート，BW125kHz
# ここから下は仮定．実測で置き換える．
BODY_DB = 15       # 端末のアンテナがケースの中・体のそばにあることによる損
MARGIN_DB = 20     # 電波の強弱のゆれを見込む余裕
OBSTACLE_DB = 20   # 重機や足場の陰


def distance(tx_dbm, gain_db, cable_db, base_m, far_m, spread="SF9",
             body_db=BODY_DB, obstacle_db=0):
    """届く距離(m)．平らな地面の反射と，自由空間の短いほうを取る．"""
    loss = (tx_dbm + gain_db - cable_db - body_db - obstacle_db
            - MARGIN_DB - SENSITIVITY[spread])
    ground = 10 ** ((loss + 20 * log10(base_m * far_m)) / 40)
    free = 10 ** ((loss - 31.7) / 20)
    return min(ground, free)


CASES = [
    ("比較用の前の設定(SF7): 20mW，高さ3m", dict(tx_dbm=13, gain_db=0, cable_db=0, base_m=3, spread="SF7")),
    ("今の設定(SF9): 20mW，高さ3m", dict(tx_dbm=13, gain_db=0, cable_db=0, base_m=3)),
    ("＋アンテナを高さ6mへ", dict(tx_dbm=13, gain_db=1, cable_db=1.5, base_m=6)),
    ("＋160mWの無線機", dict(tx_dbm=22, gain_db=1, cable_db=1.5, base_m=6)),
]


def main():
    for name, case in CASES:
        clear = distance(far_m=1.4, **case)
        blocked = distance(far_m=1.4, obstacle_db=OBSTACLE_DB, **case)
        print(f"{name}: 開けた所 約{clear:.0f}m，重機や足場の陰 約{blocked:.0f}m")
    back = dict(tx_dbm=13, gain_db=1, cable_db=1.5, base_m=6, far_m=1.4)
    print(f"端末→基地局の返事: 開けた所 約{distance(**back):.0f}m，"
          f"陰 約{distance(obstacle_db=OBSTACLE_DB, **back):.0f}m")


if __name__ == "__main__":
    main()
