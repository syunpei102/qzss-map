"""中継機どうしのWi-Fiで測った距離から，位置関係(形)を計算する．図に合わせるのは dashboard.html．

距離だけで分かるのは「形」まで．向き，大きさの基準，裏表は，人が図の上に置いた2台以上の中継機から決める．
計算は目安で，測量の代わりにはならない．電波が遠回りすると，実際より遠く出る．
"""
import math
import random

STARTS, ROUNDS, AGAIN, DOUBT_M = 40, 250, 5, 8
CLOSE_M, LOOSE_M = 15, 25          # 計算と測った距離がこれより違えば印を付ける．形の候補がこれだけ違えば「決まらない」


def pair_up(ranges):
    """{(測った側, 相手): m} を，向きのない1本ずつにまとめる．遠回りの分は長く出るので，短い方を使う．"""
    pairs = {}
    for (a, b), metres in ranges.items():
        key = (min(a, b), max(a, b))
        if a != b:
            pairs[key] = min(metres, pairs.get(key, metres))
    return pairs


def _weight(metres):
    return 1 / (3 + .05 * metres) ** 2


def _groups(pairs):
    """距離でつながっている中継機のまとまり．大きい順．"""
    left, groups = {n for pair in pairs for n in pair}, []
    while left:
        group, todo = set(), [left.pop()]
        while todo:
            n = todo.pop()
            group.add(n)
            more = {b if a == n else a for a, b in pairs if n in (a, b)} - group - set(todo)
            todo += more
        left -= group
        groups.append(sorted(group))
    return sorted(groups, key=lambda g: (-len(g), g))


def _settle(names, links, spots):
    """測った距離に近づくよう，1台ずつ少しずつ動かす(SMACOF法)．"""
    for turn in range(ROUNDS):
        moved = 0
        for n in names:
            x, y = spots[n]
            sx = sy = total = 0
            for other, metres, w in links[n]:
                ox, oy = spots[other]
                away = math.hypot(x - ox, y - oy) or 1e-6
                sx += w * (ox + metres * (x - ox) / away)
                sy += w * (oy + metres * (y - oy) / away)
                total += w
            new = sx / total, sy / total
            moved = max(moved, abs(new[0] - x) + abs(new[1] - y))
            spots[n] = new
        if moved < .02:
            break
    return sum(w * (math.dist(spots[n], spots[o]) - m) ** 2 for n in names for o, m, w in links[n]) / 2


def _undecided(best, other, links):
    """2つの形で，互いの距離が大きく違う組を，なるべく少ない中継機で説明する．"""
    pairs = {(a, b) for a in best for b in best if a < b
             and abs(math.dist(best[a], best[b]) - math.dist(other[a], other[b])) > LOOSE_M}
    loose = set()
    while pairs:
        count = {n: (sum(n in pair for pair in pairs), -len(links[n])) for pair in pairs for n in pair}
        worst = max(count.values())
        now = {n for n in count if count[n] == worst}
        loose |= now
        pairs = {pair for pair in pairs if not now & set(pair)}
    return loose


def shape(ranges, seed=1):
    """距離から形を出す(m)．返すのは dict(spots, loose, odd, alone)．

    loose: 測った数が足りず，2通り以上の場所がありうる中継機．odd: ほかと合わない距離．alone: 距離でつながらない中継機
    """
    pairs = pair_up(ranges)
    groups = _groups(pairs)
    if not groups:
        return dict(spots={}, loose=[], odd=[], alone=[])
    names, rng = groups[0], random.Random(seed)
    alone = [n for group in groups[1:] for n in group]
    pairs = {k: m for k, m in pairs.items() if k[0] in names}
    links = {n: [(b if a == n else a, m, _weight(m)) for (a, b), m in pairs.items() if n in (a, b)] for n in names}
    size = max(pairs.values())
    found = []
    for _ in range(STARTS if len(names) > 2 else 1):
        spots = {n: (rng.uniform(-size, size), rng.uniform(-size, size)) for n in names}
        found.append((_settle(names, links, spots), spots))
    found.sort(key=lambda f: f[0])
    cost, best = found[0]
    loose = set()
    for other_cost, spots in found[1:]:                 # 同じくらい合う，別の形があるか
        if other_cost > cost + max(3, cost):
            break
        loose |= _undecided(best, spots, links)
    loose |= {n for n in names if len(links[n]) < 2 and len(names) > 2}
    for _ in range(AGAIN):                              # 遠回りして長く出た距離は，軽く見て計算し直す
        lighter = {n: [(o, m, w / (1 + (max(0, m - math.dist(best[n], best[o])) / DOUBT_M) ** 2)) for o, m, w in links[n]] for n in names}
        _settle(names, lighter, best)
    odd = [(a, b) for (a, b), m in pairs.items() if abs(math.dist(best[a], best[b]) - m) > max(CLOSE_M, .15 * m)]
    return dict(spots=best, loose=sorted(loose), odd=sorted(odd), alone=sorted(alone))

