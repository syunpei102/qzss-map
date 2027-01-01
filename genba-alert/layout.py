"""中継機の位置: 距離を測る，図面を置く，人が確かめた位置を覚える．

距離はWi-Fiの往復時間で測った目安．位置を図に合わせて決めるのは人で，画面(dashboard.html)で行う．
"""
import json
import os
import threading
import time

import relay_map

IMAGE_MAX = 6_000_000
ASPECT = 1.5                                      # 図面がないときの，横÷縦
SIGNS = {b"\x89PNG\r\n\x1a\n": "image/png", b"\xff\xd8\xff": "image/jpeg"}


def image_kind(data):
    return next((kind for sign, kind in SIGNS.items() if data.startswith(sign)), None)


def _number(value, low, high):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
        raise ValueError("値が範囲の外です")
    return float(value)


class Layout:
    def __init__(self, hub, link, folder, wall=time.time):
        self.hub, self.link, self.wall = hub, link, wall
        self.path, self.image = os.path.join(folder, "layout.json"), os.path.join(folder, "layout.img")
        self.lock = threading.RLock()
        self.saved = dict(names=list(hub.receivers), spots={}, pinned=[], flip=False, aspect=ASPECT, ranges=[], at=None, plan=None)
        self.found, self.ends = None, None
        try:
            with open(self.path, encoding="utf-8") as f:
                saved = json.load(f)
            if saved["names"] == self.saved["names"]:           # 中継機の並びが変わったら，前の位置は使わない
                self.saved |= saved
        except (OSError, ValueError, KeyError, TypeError):
            pass
        link.on_survey = self._measured
        self._apply()

    def _apply(self):
        with self.hub.lock:
            for name, (x, y) in self.saved["spots"].items():
                if name in self.hub.receivers:
                    self.hub.receivers[name].update(x=x, y=y)
            self.hub.plan = dict(id=self.saved["plan"], aspect=self.saved["aspect"]) if self.saved["spots"] or self.saved["plan"] else None

    @staticmethod
    def _write(path, data):
        new = path + ".new"
        with open(os.open(new, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(new, path)

    def _keep(self):
        self._write(self.path, json.dumps(self.saved, ensure_ascii=False).encode())

    def _measured(self, ranges):
        with self.lock:
            self.ends = None
            if ranges:                                          # 1つも測れなければ，前の結果を残す
                self.saved.update(ranges=[[a, b, round(m, 1)] for (a, b), m in ranges.items()], at=self.wall())
                self.found = None
                self._keep()
            else:
                self.saved["at"] = self.saved["at"] or -1

    def state(self):
        with self.lock:
            names = self.saved["names"]
            if self.found is None:
                self.found = relay_map.shape({(a, b): m for a, b, m in self.saved["ranges"]})
            f = self.found
            return dict(names=names, spots=self.saved["spots"], pinned=self.saved["pinned"], flip=self.saved["flip"],
                        aspect=self.saved["aspect"], plan=self.saved["plan"],
                        busy=max(0, round(self.ends - self.link.clock())) if self.ends and self.link.survey else None,
                        failed=self.saved["at"] == -1,
                        age=round(self.wall() - self.saved["at"]) if self.saved["ranges"] else None,
                        shape={names[n]: at for n, at in f["spots"].items()}, loose=[names[n] for n in f["loose"]],
                        odd=[[names[a], names[b]] for a, b in f["odd"]], alone=[names[n] for n in f["alone"]])

    def measure(self):
        seconds = self.link.start_survey()                      # self.lockを持ったまま呼ばない．測り終わった知らせと待ち合い，警報が止まる
        if not seconds:
            raise ValueError("警報の間か測っている途中，または中継機が1台のときは測れません")
        with self.lock:
            self.ends = self.link.clock() + seconds
            if self.saved["at"] == -1:
                self.saved["at"] = None

    def save(self, body):
        with self.lock:
            names, spots = set(self.saved["names"]), {}
            for name, at in dict(body["spots"]).items():
                x, y = at
                if name not in names:
                    raise ValueError("知らない中継機です")
                spots[name] = [_number(x, 0, 100), _number(y, 0, 100)]
            if set(spots) != names:
                raise ValueError("位置の決まっていない中継機があります")
            self.saved.update(spots=spots, pinned=[n for n in body.get("pinned", []) if n in names], flip=body.get("flip") is True)
            self._keep()
            self._apply()

    def put_plan(self, data, aspect):
        """図面か写真を置く．大きさをそろえ，撮影場所などの記録を消すのは画面側で済ませてある．"""
        if not image_kind(data) or len(data) > IMAGE_MAX:
            raise ValueError("PNGかJPEGの画像にしてください")
        with self.lock:
            self._write(self.image, data)
            self.saved.update(plan=(self.saved["plan"] or 0) + 1, aspect=_number(aspect, .3, 4))
            self._keep()
            self._apply()

    def drop_plan(self):
        with self.lock:
            self.saved.update(plan=None, aspect=ASPECT)
            self._keep()
            self._apply()
            if os.path.exists(self.image):
                os.remove(self.image)

    def plan(self):
        with self.lock:
            with open(self.image, "rb") as f:
                return f.read()
