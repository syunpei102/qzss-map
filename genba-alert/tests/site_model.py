"""基地局，中継機，端末を，作り物の電波でつないで動かす模型．実際の電波の届き方ではない．

端末と中継機は，実機に入れるCのソフトをそのまま動かす．時間は1/100秒ずつ進める．
"""
import ctypes
import math
import os
import random
import shutil
import subprocess
import tempfile

import protocol as p
from base_link import BaseLink, Counter
from dashboard import Hub

HERE = os.path.dirname(os.path.abspath(__file__))
KEY, SITE = bytes(range(16)), 7
SEND, SEND_WOR, LISTEN, SHOW, NEAR, SAVE, LAN, BEACON, RANGE = range(9)
CALLBACK = ctypes.CFUNCTYPE(None, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_uint8), ctypes.c_int)
_core = None


def core():
    global _core
    if _core is None:
        cc = shutil.which("cc") or shutil.which("gcc")
        if not cc:
            return None
        folder = tempfile.mkdtemp(prefix="genba-core-")
        out, src = os.path.join(folder, "core.so"), os.path.join(HERE, "..", "firmware", "core")
        subprocess.run([cc, "-std=c11", "-O1", "-Wall", "-Wextra", "-Werror", "-shared", "-fPIC", "-o", out,
                        os.path.join(HERE, "core_shim.c"),
                        *(os.path.join(src, f) for f in ("frame.c", "terminal.c", "relay.c"))], check=True)
        _core = ctypes.CDLL(out)
        shutil.rmtree(folder)
        _core.make.restype = ctypes.c_void_p
        _core.make.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_int,
                               ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32, CALLBACK]
        for name, args in dict(drop=[], receive=[ctypes.c_char_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint32],
                               tick=[ctypes.c_uint32], hold=[ctypes.c_uint32], sense=[ctypes.c_int] * 3, on_lan=[ctypes.c_int, ctypes.c_uint32], lost=[], reason=[], blind=[], fault=[ctypes.c_int, ctypes.c_uint32], lan_met=[ctypes.c_int], lan_only=[ctypes.c_int], ranged=[ctypes.c_char_p, ctypes.c_int, ctypes.c_uint32],
                               near_found=[ctypes.c_char_p, ctypes.c_uint32]).items():
            getattr(_core, name).argtypes = [ctypes.c_void_p, *args]
            getattr(_core, name).restype = dict(tick=ctypes.c_uint32, lost=ctypes.c_int, reason=ctypes.c_int, blind=ctypes.c_int).get(name)
    return _core


class Node:
    def __init__(self, xy):
        self.xy, self.always, self.queue, self.busy_until = xy, True, [], -1
        self.shown, self.device, self.saved, self.wifi = [], None, (0, 0), False
        self.air_s, self.looks, self.found = 0.0, 0, 0       # Wi-Fiを出した秒数，調べた回数，見つかった回数


class Site:
    WALL = {}   # {(名前, 名前): 余分に弱くなるdB}

    def __init__(self, terminals, relays=(), lan=True, seed=1, base=(0, 0), wall=None, wifi=False):
        self.now, self.rng, self.lan_up, self.wifi = 0.0, random.Random(seed), lan, wifi
        self.wall, self.air, self.log = wall or {}, [], []
        self.lib, self.cb = core(), CALLBACK(self._event)
        self.nodes = {"base": Node(base)}
        self.nodes |= {200 + i: Node(xy) for i, xy in enumerate(relays, 1)}
        self.nodes |= {i: Node(xy) for i, xy in enumerate(terminals, 1)}
        self.hub = Hub({i: f"作業員{i}" for i in range(1, len(terminals) + 1)},
                       {"基地局": (0, 0), **{f"中継{i}": (0, 0) for i in range(1, len(relays) + 1)}}, clock=lambda: self.now)
        self.link = BaseLink(self.hub, self, self, KEY, SITE, Counter(), lambda: self.now, random.Random(seed))
        self.lan = self.radio = self
        self.offline = set()                               # LANにつながらない中継機
        self.on_wifi = set()                               # 現場のWi-Fiにつながっている端末
        self.known = set()                                 # 基地局が，LANの宛先を知っている端末
        self.no_broadcast = False                          # 全員あての電文を通さないWi-Fi
        self.lora_up = True
        self.lan_queue = []
        for name in self.nodes:
            if name != "base":
                self.boot(name)

    # 基地局の無線機とLANの代わり
    def send(self, frame, how):
        if isinstance(how, bool):
            self._queue("base", frame, how)
        else:
            self.lan_queue.append((self.now + .02, 200 + how, frame))

    def people(self, frame):
        for name in self.on_wifi if not self.no_broadcast else self.on_wifi & self.known:
            self.lan_queue.append((self.now + .02, name, frame))

    def join(self, name, up=True):
        (self.on_wifi.add if up else self.on_wifi.discard)(name)
        self.lib.on_lan(self.nodes[name].device, up, int(self.now * 1000))

    def boot(self, name):
        node = self.nodes[name]
        ctr, alert = node.saved
        node.device = self.lib.make(name, name > 200, KEY, SITE, name - 200 if name > 200 else name,
                                    ctr, alert, int(self.now * 1000), self.cb)

    def _event(self, who, what, data, size):
        node, data = self.nodes[who], bytes(data[:size])
        if what in (SEND, SEND_WOR):
            self._queue(who, data, what == SEND_WOR)
        elif what == LISTEN:
            node.always = bool(data[0])
        elif what == SHOW:
            node.shown.append((round(self.now, 2), *data))
        elif what == SAVE:
            node.saved = int.from_bytes(data[:4], "little"), int.from_bytes(data[4:], "little")
        elif what == BEACON:
            node.wifi = bool(data[0])
        elif what == RANGE:
            self.log.append((self.now + 4, who))               # 測るのに4秒かかる
        elif what == NEAR and self.wifi:
            node.looks += 1
            self.log.append((self.now + .3, who))              # 立ち上がりを待ってから，中継機が出しているかを見る
        elif what == LAN and (who > 200 or who in self.on_wifi):
            self.lan_queue.append((self.now + .02, "base", (who - 200, data)))

    def _queue(self, who, frame, wor):
        if self.lora_up:
            self.nodes[who].queue.append((frame, wor))

    def rssi(self, a, b):
        away = max(1, math.dist(self.nodes[a].xy, self.nodes[b].xy))
        wall = self.wall.get((a, b), self.wall.get((b, a), 0))
        return round(13 - 32 - 35 * math.log10(away) - 10 - wall)

    def step(self):
        self.now += .01
        now = self.now
        for name, node in self.nodes.items():
            node.air_s += .01 * node.wifi
            if node.device:
                self.lib.tick(node.device, int(now * 1000))
            if node.queue and now > node.busy_until:
                heard = [self.rssi(o[0], name) for o in self.air if o[1] <= now < o[2] and o[0] != name]
                if not heard or max(heard) < -80:            # 送る前に空きを確かめる
                    frame, wor = node.queue.pop(0)
                    end = now + .005 + p.airtime(len(frame) + 3) + (1.0 if wor else 0)
                    self.air.append((name, now, end, frame, wor))
                    node.busy_until = end + .05
        for tx in [t for t in self.air if t[2] <= now and len(t) == 5]:
            self.air.remove(tx)
            self._deliver(tx)
        self.past = [t for t in getattr(self, "past", []) if t[2] > now - 3]
        for due in [m for m in self.lan_queue if m[0] <= now]:
            self.lan_queue.remove(due)
            if self.lan_up and (due[2][0] + 200 if due[1] == "base" else due[1]) not in self.offline:
                if due[1] == "base":
                    if self.link.receive(due[2][1], relay=due[2][0]) and due[2][0] < 0:
                        self.known.add(due[2][0] + 200)
                elif self.nodes[due[1]].device:
                    self.lib.receive(self.nodes[due[1]].device, due[2], len(due[2]), 0, 1, int(now * 1000))
        for due in [m for m in self.log if m[0] <= now]:
            self.log.remove(due)
            (self._range if due[1] > 200 else self._scan)(due[1])
        self.link.tick()

    def _deliver(self, tx):
        sender, start, end, frame, wor = tx
        self.past = [*getattr(self, "past", []), tx]
        last = start if not wor else end - p.airtime(len(frame) + 3)      # 中身が流れている間
        for name, node in self.nodes.items():
            if name == sender or (node.device is None and name != "base") or not (node.always or wor):
                continue
            level = self.rssi(sender, name)
            others = [o for o in self.past + self.air if o is not tx and o[1] < end and o[2] > last]
            if level < -125 or any(o[0] == name or self.rssi(o[0], name) > level - 6 for o in others):
                continue
            if name == "base":
                self.link.receive(frame, rssi=level)
            else:
                self.lib.receive(node.device, frame, len(frame), level, 0, int(self.now * 1000))

    def _scan(self, who):
        found = sorted((math.dist(self.nodes[r].xy, self.nodes[who].xy), r) for r in self.nodes
                       if isinstance(r, int) and r > 200 and self.nodes[r].wifi)
        near = [bytes((r - 200, max(2, 256 - int(40 + 30 * math.log10(max(d, 1)))), int(d))) for d, r in found if d < 90][:2]
        self.nodes[who].found += bool(near)
        if self.nodes[who].device:
            self.lib.near_found(self.nodes[who].device, b"".join(near).ljust(6, b"\xff"), int(self.now * 1000))

    def _range(self, who):
        """Wi-Fiを出している中継機のうち，250m以内を±3mで測れたことにする．"""
        found = [(r - 200, math.dist(self.nodes[r].xy, self.nodes[who].xy)) for r in self.nodes
                 if isinstance(r, int) and r > 200 and r != who and self.nodes[r].wifi]
        data = b"".join(bytes((r, 200)) + int(max(0, d + self.rng.gauss(0, 3)) * 10).to_bytes(2, "little") for r, d in found if d < 250)
        self.lib.ranged(self.nodes[who].device, data, len(data) // 4, int(self.now * 1000))

    def run(self, seconds):
        until = self.now + seconds
        while self.now < until:
            self.step()

    def hold(self, terminal):
        self.lib.hold(self.nodes[terminal].device, int(self.now * 1000))

    def status(self, terminal):
        return self.hub.state()["people"][terminal - 1]["code"]

    def rang(self, terminal):
        """警報が鳴った時刻の一覧．"""
        return [s[0] for s in self.nodes[terminal].shown if s[1] == 1]
