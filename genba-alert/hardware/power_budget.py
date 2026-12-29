"""端末と基地局の電池持ちを計算する．実測ではなく，部品の公表値と仮定からの見積もり．

使い方: python3 power_budget.py
"""

# E220-900T22S(JP) データシート(firmware ver2.0): 送信43mA，受信8.2mA，
# WOR受信の平均は周期500msで330uA，3000msで60uA．待機は約5uA．
TX_MA, RX_MA, WOR_SLEEP_UA = 43, 8.2, 5
WOR_ON_S = (330 - WOR_SLEEP_UA) * 1e-3 * 0.5 / RX_MA  # 1周期あたりの受信時間

# ここから下は設計上の仮定．試作で測って置き換える．
MCU_MA = 25          # マイコン動作中
USABLE = 0.64        # 寒さ0.8 x 劣化0.8
SELF_DISCHARGE = 0.03 / 30
ALARM_MA = {"スピーカー": 150, "振動": 40, "ライト": 20, "マイコン": MCU_MA}


def wor_ua(cycle_s):
    """WOR受信の平均電流(uA)．"""
    return WOR_SLEEP_UA + RX_MA * 1000 * WOR_ON_S / cycle_s


def heartbeat_mah():
    """つながり確認1回分: 起動0.6秒，送信0.1秒，返事待ち0.5秒．"""
    return (MCU_MA * 0.6 + TX_MA * 0.1 + RX_MA * 0.5) / 3600


def terminal_day(work_cycle, rest_cycle, work_beat_min, rest_beat_min,
                 sleep_ua, blink_ua, alarm_min, work_h=10):
    """1日の消費(mAh)の内訳．"""
    rest_h = 24 - work_h
    return {
        "受信待ち": (wor_ua(work_cycle) * work_h + wor_ua(rest_cycle) * rest_h) / 1000,
        "眠っている回路": sleep_ua * 24 / 1000,
        "つながり確認": heartbeat_mah() * 60 * (work_h / work_beat_min + rest_h / rest_beat_min),
        "点滅": blink_ua * 24 / 1000,
        "警報": sum(ALARM_MA.values()) * alarm_min / 60,
    }


def alarm_minutes(limit_min=10, steady_s=30, on_s=5, every_s=30):
    """ボタンが押されないまま鳴り終えたときの，1回分の鳴動時間(分)．

    はじめの30秒は鳴らし続け，その後は30秒ごとに5秒だけ鳴らし，10分で止める．
    """
    return (steady_s + (limit_min * 60 - steady_s) / every_s * on_s) / 60


def days(use, capacity=1000):
    return capacity * USABLE / (sum(use.values()) + capacity * SELF_DISCHARGE)


def base_hours(watt, battery_wh=12.8 * 6, depth=0.8, efficiency=0.85):
    """停電時に基地局が動く時間．"""
    return battery_wh * depth * efficiency / watt


# 改良前: 評価用マイコン基板(44uA)＋その他，いつも0.5秒周期，5分ごとの確認，最長10分鳴り続ける
BEFORE = dict(work_cycle=0.5, rest_cycle=0.5, work_beat_min=5, rest_beat_min=5,
              sleep_ua=60, blink_ua=20, alarm_min=10)
# 改良後: 単体マイコン，作業中1秒・動きがない間3秒周期，鳴動は区切る
AFTER = dict(work_cycle=1, rest_cycle=3, work_beat_min=10, rest_beat_min=30,
             sleep_ua=25, blink_ua=5, alarm_min=2)


def main():
    cases = [("改良前", BEFORE), ("改良後", AFTER),
             ("改良後，毎日10分鳴った場合", dict(AFTER, alarm_min=10)),
             ("改良後，動きの判定が働かない場合",
              dict(AFTER, rest_cycle=1, rest_beat_min=10))]
    for name, case in cases:
        use = terminal_day(**case)
        print(f"{name}: 1日{sum(use.values()):.1f}mAh → 1000mAhで約{days(use):.0f}日")
        print("   " + "，".join(f"{k}{v:.1f}" for k, v in use.items()))
    once = alarm_minutes()
    print(f"\n警報1回(押されず10分続いたとき)の鳴動は{once:.1f}分")
    for capacity in (1000, 1500):
        for scale in (1, 2):
            row = []
            for times in (1, 3, 5):
                use = terminal_day(**dict(AFTER, alarm_min=0))
                use["警報"] = sum(ALARM_MA.values()) * scale * once * times / 60
                row.append(f"1日{times}回 約{days(use, capacity):.0f}日")
            print(f"{capacity}mAh，警報の電流が想定の{scale}倍: " + "，".join(row))
    for watt in (4, 5, 6):
        print(f"基地局 {watt}W: 停電後 約{base_hours(watt):.0f}時間")


if __name__ == "__main__":
    main()
