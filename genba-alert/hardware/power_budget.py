"""端末と基地局の電池持ちを計算する．実測ではなく，部品の公表値と仮定からの見積もり．

使い方: python3 power_budget.py
"""

# E220-900T22S(JP) データシート(firmware ver2.0): 送信43mA，受信8.2mA，
# WOR受信の平均は周期500msで330uA，3000msで60uA．待機は約5uA．
TX_MA, RX_MA, WOR_SLEEP_UA = 43, 8.2, 5
WOR_ON_S = (330 - WOR_SLEEP_UA) * 1e-3 * 0.5 / RX_MA  # 1周期あたりの受信時間

# ESP32-C6がWi-Fiにつながったまま眠るときの平均(mA)．Espressifの公表値(ESP-IDF，Auto Light-sleep)．
# DTIMは，アクセスポイントが何回の合図ごとに端末を起こすか．TWTのときの値は公表されていない．
WIFI_SLEEP_MA = {"DTIM1": 0.919, "DTIM3": 0.368, "DTIM10": 0.172}
WIFI_AWAKE_MA = 27.48   # つないだまま，マイコンを眠らせないとき(Modem-sleep，DTIM1)

# ここから下は設計上の仮定．試作で測って置き換える．
MCU_MA = 25          # マイコン動作中
USABLE = 0.64        # 寒さ0.8 x 劣化0.8
SELF_DISCHARGE = 0.03 / 30
ALARM_MA = {"スピーカー": 150, "振動": 80, "ライト": 20, "マイコン": MCU_MA}


def wor_ua(cycle_s):
    """WOR受信の平均電流(uA)．"""
    return WOR_SLEEP_UA + RX_MA * 1000 * WOR_ON_S / cycle_s


def heartbeat_mah():
    """つながり確認1回分: 起動0.6秒，送信0.1秒，返事待ち1.5秒(ソフトは最長3.5秒待つ)．"""
    return (MCU_MA * 0.6 + TX_MA * 0.1 + RX_MA * 1.5) / 3600


def after_alarm_mah(minutes=30):
    """警報1回のあと，全員の確認がそろうまで受信し続ける分．30分は仮定で，ソフトの上限は2時間．"""
    return RX_MA * minutes / 60


def after_sound_light_mah():
    """音の合間も10分までは赤く点滅する(半分の時間，20mAの仮定)．その後は3秒に0.06秒だけ光る．"""
    return 20 * 0.5 * 10 / 60 + 20 * 0.02 * 20 / 60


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


def alarm_minutes(limit_min=10, steady_s=30, on_s=19, gap_s=30):
    """ボタンが押されないまま鳴り終えたときの，1回分の鳴動時間(分)．

    はじめの30秒は鳴らし続け，その後は30秒あけて1回ずつ鳴らし，10分で止める．
    1回の長さは，いちばん長い大雨・土砂の警報(サイレンと合わせて約19秒)．
    """
    return (steady_s + (limit_min * 60 - steady_s) / (on_s + gap_s) * on_s) / 60


def after_guide_mah(times=10, sound_s=5.3, buzz_s=0.3):
    """地震で，集合のボタンが押されるまでの案内．3分ごとに30分まで．黄の光は，平均で1割の時間．"""
    light = ALARM_MA["ライト"] * 0.1 * 30 / 60
    return light + times * ((sum(ALARM_MA.values()) - ALARM_MA["振動"]) * sound_s + ALARM_MA["振動"] * buzz_s) / 3600


def days(use, capacity=1000):
    return capacity * USABLE / (sum(use.values()) + capacity * SELF_DISCHARGE)


def relay_day(wifi_ma, lora_ma, beat_min=1, wifi_scale=1):
    """中継機の1日の消費(mAh)．警報と中継の送信は含まない．

    つながり確認は，Wi-Fiで100mAを0.2秒と仮定．その他の回路は0.05mAと仮定．
    """
    return {
        "Wi-Fi": wifi_ma * wifi_scale * 24,
        "LoRaの受信待ち": lora_ma * 24,
        "つながり確認": 100 * 0.2 / 3600 * 60 * 24 / beat_min,
        "その他": 0.05 * 24,
    }


def base_hours(watt, battery_wh=12.8 * 6, depth=0.8, efficiency=0.85):
    """停電時に基地局が動く時間．"""
    return battery_wh * depth * efficiency / watt


# 改良前: 評価用マイコン基板(44uA)＋その他，いつも0.5秒周期，5分ごとの確認，最長10分鳴り続ける
BEFORE = dict(work_cycle=0.5, rest_cycle=0.5, work_beat_min=5, rest_beat_min=5,
              sleep_ua=60, blink_ua=20, alarm_min=10)
# 今のソフト: 単体マイコン，いつも1秒周期，鳴動は区切る．
# 眠っている回路は，ESP32-C6のlight sleep 約180uA＋電源，動きセンサーなど約20uAの仮定
AFTER = dict(work_cycle=1, rest_cycle=1, work_beat_min=10, rest_beat_min=10,
             sleep_ua=200, blink_ua=5, alarm_min=alarm_minutes())
# 周辺回路も眠らせられたとき(実験的な設定．今は使っていない)
DEEPER = dict(AFTER, sleep_ua=55)


def main():
    cases = [("改良前", BEFORE), ("今のソフト", AFTER), ("もっと深く眠らせられたとき", DEEPER),
             ("今のソフト，毎日10分鳴った場合", dict(AFTER, alarm_min=10)),
             ("今のソフト，警報が届かない状態が1日続いた場合(青を5秒ごと)", dict(AFTER, blink_ua=30))]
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
                use["警報後の受信"] = after_alarm_mah() * times
                use["警報中の光"] = after_sound_light_mah() * times
                row.append(f"1日{times}回 約{days(use, capacity):.0f}日")
            print(f"{capacity}mAh，警報の電流が想定の{scale}倍: " + "，".join(row))
    use = dict(terminal_day(**dict(AFTER, alarm_min=0)))
    print(f"地震で，無事のあと集合まで30分かかったとき，案内と光で{after_guide_mah():.1f}mAh増える")
    print(f"警報が1回もない日が続くとき 約{days(use):.0f}日")
    print(f"\n端末を現場のWi-Fiにもつなぐとき(1000mAh，警報は1日1回，{once:.1f}分)")
    for name, wifi in [("つながらない所に1日いる", 0), *WIFI_SLEEP_MA.items()]:
        # つながらなければ，10分ごとに約2.5秒探す(80mAの仮定)．つながれば，眠りながら合図を待つ
        extra = wifi * 24 if wifi else 80 * 2.5 / 3600 * 6 * 24
        use = terminal_day(**dict(AFTER, alarm_min=once))
        use["Wi-Fi"] = extra
        print(f"{name}: Wi-Fiの分は1日{extra:.1f}mAh → 約{days(use):.0f}日")
    print("\n中継機(6800mAh，LANにつないだまま)")
    for name, wifi, scale in [("マイコンを眠らせない", WIFI_AWAKE_MA, 1),
                              *[(f"眠らせる({k})", v, 1) for k, v in WIFI_SLEEP_MA.items()],
                              ("眠らせる(DTIM3)，Wi-Fiが想定の3倍", WIFI_SLEEP_MA["DTIM3"], 3)]:
        print(f"{name}: LoRaを0.5秒ごとに確かめる 約{days(relay_day(wifi, wor_ua(.5) / 1000, 1, scale), 6800):.0f}日，"
              f"LoRaを常に受信する 約{days(relay_day(wifi, RX_MA, 1, scale), 6800):.0f}日")
    print()
    for watt in (4, 5, 6):
        print(f"基地局 {watt}W: 停電後 約{base_hours(watt):.0f}時間")


if __name__ == "__main__":
    main()
