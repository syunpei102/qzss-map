"""端末と中継機がWi-Fiで会える確率と，そのための電池を比べる．実測ではなく，仮定からの計算．

使い方: python3 rendezvous_sim.py
"""
import random

ROUND_S, SLOT_S = 60, 0.3        # 呼びかけの間隔と，端末1台の順番(firmware/core/frame.h と同じ)
LEAD_S, GUARD_S = 1.0, 0.3       # 端末が返事の前に調べ始める時間，中継機が早めに出す時間
WIFI_MA = 80                     # Wi-Fiを受けられる状態の電流．仮定．試作で測って置き換える
BOOT_S, BOOT_RELAY_S = 0.15, 0.2 # Wi-Fiの立ち上がり．仮定
SCAN_S, SCANS = 0.11, 2          # 1回に探す時間と，見つからないときの回数
RANGE_S = 0.4                    # 2台分の距離を測る時間．仮定
HIT = 0.9                        # 両方が起きているとき，1回で見つかる確率．仮定
PRIMES = 37, 43                  # ずれた周期で起きる方法(Disco方式)の周期．0.1秒のこま


def relay_on(called):
    """中継機がWi-Fiを出す秒数(1回の呼びかけ)．"""
    return LEAD_S + GUARD_S + (called - 1) * SLOT_S if called else 0


def scan(rng, start, is_on):
    return any(is_on(start + k * SCAN_S) and is_on(start + k * SCAN_S + .04) and rng.random() < HIT for k in range(SCANS))


def meet(method, called, error, rng):
    """1台が，1回の呼びかけで中継機に会えたか．errorは時計のずれの最大(秒)．"""
    on, rank = relay_on(called), rng.randrange(called)
    if method == "出しっぱなし":
        return scan(rng, 0, lambda t: True)
    if method == "時刻を合わせる":
        begin = rng.uniform(-error, error) + BOOT_RELAY_S
        return scan(rng, GUARD_S + rank * SLOT_S + BOOT_S + rng.uniform(-error, error), lambda t: begin <= t < on)
    if method == "ばらばらに起きる":        # 中継機の電池は同じだけ使う
        begin = rng.uniform(0, ROUND_S)
        return scan(rng, rng.uniform(0, ROUND_S), lambda t: (t - begin) % ROUND_S < on)
    a, b = rng.randrange(PRIMES[0]), rng.randrange(PRIMES[1])    # 素数の周期: 端末も1回の間に何度も起きる
    return any((k + a) % PRIMES[0] == 0 and (k + b) % PRIMES[1] == 0 and rng.random() < HIT for k in range(ROUND_S * 10))


def rate(method, called, error=0.05, tries=20000, seed=1):
    rng = random.Random(seed)
    return sum(meet(method, called, error, rng) for _ in range(tries)) / tries


def main():
    for called in (50, 5):
        print(f"\n呼ばれた端末 {called}台．1回(60秒)の呼びかけで会える確率")
        for method in ("出しっぱなし", "ばらばらに起きる", "素数の周期", "時刻を合わせる"):
            p = rate(method, called)
            seconds = ROUND_S if method == "出しっぱなし" else ROUND_S / PRIMES[1] if method == "素数の周期" else relay_on(called)
            print(f"  {method}: {p:.1%}，3回のうちに {1 - (1 - p) ** 3:.2%}．中継機のWi-Fi {seconds:.1f}秒")
    print("\n時計のずれと，会える確率(50台，5台)")
    for error in (0.05, 0.1, 0.15, 0.2, 0.3, 0.5):
        print(f"  ±{error * 1000:.0f}ms: {rate('時刻を合わせる', 50, error):.1%}，{rate('時刻を合わせる', 5, error):.1%}")
    # 30分の警報．はじめ50台で，退避の確認が進んで減っていくとする
    called = [50, 40, 30, 20, 15, 10, 8, 6, 5, 4] + [3] * 20
    before, after = ROUND_S * len(called), sum(map(relay_on, called))
    print(f"\n30分の警報で中継機がWi-Fiを出す時間: 前 {before / 60:.0f}分 {before * WIFI_MA / 3600:.0f}mAh → "
          f"今 {after / 60:.1f}分 {after * WIFI_MA / 3600:.1f}mAh ({1 - after / before:.0%}減)")
    one = BOOT_S + SCAN_S + RANGE_S
    print(f"端末1台が1回調べるとき: 約{one:.2f}秒 {one * WIFI_MA / 3600:.3f}mAh")


if __name__ == "__main__":
    main()
