"""端末のアンテナの向きを比べる計算(NEC2)．体，ケースの樹脂，配線は入れていない．

使い方: apt-get install nec2c のあと python3 antenna_sim.py
"""
import math
import subprocess
import tempfile
from pathlib import Path

MHZ = 922.0
REFLECT_DB = 6  # 向きの合わない電波が，反射で回り込むときの弱まり(仮定)


def grid(x0, x1, z0, z1, y, nx, nz):
    """基板を針金の網で表す(mm)．"""
    xs = [x0 + (x1 - x0) * i / nx for i in range(nx + 1)]
    zs = [z0 + (z1 - z0) * i / nz for i in range(nz + 1)]
    wires = [((x, y, a), (x, y, b)) for x in xs for a, b in zip(zs, zs[1:])]
    return wires + [((a, y, z), (b, y, z)) for z in zs for a, b in zip(xs, xs[1:])]


def split(points, count=21):
    total = sum(map(math.dist, points, points[1:]))

    def at(s):
        for a, b in zip(points, points[1:]):
            d = math.dist(a, b)
            if s <= d + 1e-9:
                return tuple(p + (q - p) * s / d for p, q in zip(a, b))
            s -= d
        return points[-1]
    cut = [at(total * i / count) for i in range(count + 1)]
    return list(zip(cut, cut[1:]))


def solve(antenna, others, reactance):
    """中央から給電したときの，入力インピーダンスと指向性．"""
    wires = [(i + 1, w) for i, w in enumerate(split(antenna))] + [(99, w) for w in others]
    deck = "CM antenna\nCE\n" + "".join(
        f"GW {tag} 1 " + " ".join(f"{v / 1000:.6f}" for v in (*a, *b, 1.5)) + "\n"
        for tag, (a, b) in wires)
    deck += "GE 0\n" + "".join(f"LD 4 {tag} 1 1 0 {reactance:.2f}\n" for tag in (6, 16))
    deck += f"EX 0 11 1 0 1 0\nFR 0 1 0 0 {MHZ} 0\nRP 0 37 36 1000 0 0 5 10\nEN\n"
    with tempfile.TemporaryDirectory() as folder:
        source, result = Path(folder, "a.nec"), Path(folder, "a.out")
        source.write_text(deck)
        subprocess.run(["nec2c", "-i", source, "-o", result], check=True, capture_output=True)
        text = result.read_text()
    field = text[text.index("ANTENNA INPUT PARAMETERS"):].splitlines()[3].split()
    rows = [r.split() for r in text[text.index("RADIATION PATTERNS"):].splitlines()[5:]]
    return complex(float(field[6]), float(field[7])), [
        [float(v) for v in r[:4]] for r in rows if len(r) >= 8 and r[0] != "DATA"]


def linear(db):
    return 10 ** (db / 10)


def decibel(value):
    return 10 * math.log10(max(value, 1e-9))


def tune(antenna):
    low, high = 50.0, 330.0
    for _ in range(14):
        middle = (low + high) / 2
        if solve(antenna, [], middle)[0].imag > 0:
            high = middle
        else:
            low = middle
    return (low + high) / 2


def lean(points, degrees):
    c, s = math.cos(math.radians(degrees)), math.sin(math.radians(degrees))
    return [(x * c - (z - 52) * s, y, x * s + (z - 52) * c + 52) for x, y, z in points]


def main():
    straight = [(0, 0, -30), (0, 0, 30)]
    load = tune(straight)
    free = solve(straight, [], load)[0].real
    board = grid(-28, 28, 4, 83, -10.6, 5, 7)
    shapes = {
        "上に横向き(前の形)": [(-28.2, -10.5, 96.6), (-26, -10.5, 100), (26, -10.5, 100), (28.2, -10.5, 96.6)],
        "正面側に縦向き(今の形)": [(21.9, -18.45, 42.6), (21.9, -18.45, 95), (21.9, -17, 97.6), (21.9, -12.5, 97.9)],
    }
    for name, shape in shapes.items():
        for degrees in (0, 30, 60, 90):
            z, pattern = solve(lean(shape, degrees), [lean(w, degrees) for w in board], load)
            match = decibel(1 - abs((z - free) / (z + free)) ** 2)
            near = [p for p in pattern if 75 <= p[0] <= 105]
            up = sum(linear(p[2]) for p in near) / len(near)
            side = sum(linear(p[3]) for p in near) / len(near)
            print(f"{name} {degrees}度傾けたとき: 縦の電波 {decibel(up) + match:.1f}dBi，"
                  f"反射込み {decibel(up + side * linear(-REFLECT_DB)) + match:.1f}dBi")


if __name__ == "__main__":
    main()
