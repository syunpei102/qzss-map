"""警報のあとの受信と退避の状況を，現場のLANの中だけで見る画面．

使い方:
  python3 dashboard.py --demo                      作り物のデータで画面を試す
  python3 dashboard.py --demo --lan --pin 123456   同じLANのタブレットからも見る

ブラウザで http://127.0.0.1:8090/ を開く．インターネットは使わない．
本番は，config.toml の [terminals] を設定すると main.py がこの画面を動かす．
"""
import argparse
import functools
import hmac
import json
import os
import random
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from math import log10

import languages
import map_view
import orders
import protocol as p
import relay_map
from layout import IMAGE_MAX, image_kind
from safety_check import GOING, NO_BUTTON, NO_REPLY, SAFE, STALE_S, Heard, SafetyCheck

PAGE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dashboard.html")
APP = {"/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"), "/sw.js": ("sw.js", "text/javascript; charset=utf-8"),
       **{f"/app/icon-{n}.png": (f"icon-{n}.png", "image/png") for n in (180, 192, 512)},
       **{f"/app/voice/{n}.mp3": (f"voice/{n}.mp3", "audio/mpeg") for n in ("siren", "quick", "chime", "training", "lead", "out", "ask", "next", "done", "w2", "w3",
                                                                          *(f"kind{k}" for k in range(1, 8)), *(f"r{k}" for k in range(2, 9)))}}   # アプリのように開くための部品と，ダミーの端末の声
VOICES = {f"/voices/{k}.voice": k for k in languages.listed()}        # 端末に書く声．基地局が，言葉を切り替えるときに取りに来る
APP.update({path.replace("voice/", f"voice/{k}/"): (name.replace("voice/", f"voice/{k}/"), kind) for path, (name, kind) in list(APP.items()) if kind == "audio/mpeg"
            for k in languages.listed() if not path.endswith(("/siren.mp3", "/quick.mp3", "/chime.mp3"))})
FONTS = {f"/fonts/{name}-{weight}.woff2" for name in ("NotoSansJP", "Roboto") for weight in (400, 700)}
CODES = {SAFE: "safe", GOING: "going", NO_BUTTON: "waiting", NO_REPLY: "silent"}
WEB_FONTS = ("<link rel=\"stylesheet\" href=\"https://fonts.googleapis.com/css2?"
             "family=Noto+Sans+JP:wght@400;700&family=Roboto:wght@400;700&display=swap\">\n")
LINK_LOST_S = {"LAN": 180, "LoRa": 1500}   # 知らせはLANで1分ごと，LoRaで10分ごと．続けてなければ切断とみなす
LOG_MAX = 50
SATELLITE_LOST_S = 300


def fault_text(flags):
    return "．".join(t for bit, t in ((p.R_MUTE, "端末から音が出ません．振動と光だけです"), (p.R_NOLORA, "端末のLoRaが動いていません")) if flags & bit) or None


class Hub:
    """無線の受信部と画面の間に立ち，今の状態を持つ．"""

    def __init__(self, names, receivers, clock=time.time, demo=False):
        self.voices = {}                         # {端末の番号: 声の言葉}．なければ日本語
        self.names = dict(names)                 # {端末の番号: 名前}
        self.faults = {}                         # {端末の番号: 故障の印}
        self.terminals = {}                      # {端末の番号: (最後に聞こえた時刻, 電池%)}
        self.receivers = {name: dict(x=x, y=y, link=None, seen=None, battery=None, via=None)
                          for name, (x, y) in receivers.items()}   # x, yは画面の中の位置(0〜100)
        self.clock, self.demo = clock, demo
        self.lock = threading.RLock()
        self.check = self.title = self.next_call = None
        self.info = ()                           # 災害の詳しい内容 ((項目, 値), …)
        self.satellite_at, self.satellite_lost_s = None, SATELLITE_LOST_S   # 衛星を最後に受信した時刻
        self.troubles = {}                       # 直るまで画面に出す故障 {場所: 説明}
        self.plan = None                         # 図面: dict(id, aspect=横÷縦)．中継機の位置を画面で決めたとき
        self.returning = False                   # 今の知らせが，災害ではなく帰還命令か
        self.drill, self.swap = False, None      # 訓練か．災害の警報中に，指示へ替えられるか("all"，避難だけなら"escape")
        self.word = None                         # 監督者の指示のときの，確認の言い方．災害ならNone
        self.log = []

    def _say(self, status):
        return self.word + "完了" if self.word and status == SAFE else status

    def _note(self, text):
        self.log = [dict(at=self.clock(), text=text), *self.log][:LOG_MAX]

    def start_alert(self, number, title, returning=False, two=False, info=(), word=None):
        with self.lock:
            self.check, self.title = SafetyCheck(number, self.names, self.clock(), two), title
            self.returning, self.log, self.info, self.word = returning, [], info, word or ("帰還" if returning else None)
            self._note("全員へ: " + "，".join(v for _, v in info) + "の指示を送信" if word else f"全員へ: 警報を送信({title})")

    def resume_alert(self, number, title, started_at, safe, returning=False, two=False, there=(), info=(), word=None):
        """再起動の前の警報を続ける．場所の手がかりは残していない．"""
        with self.lock:
            self.check, self.title = SafetyCheck(number, self.names, started_at, two), title
            self.returning, self.info, self.word = returning, info, word or ("帰還" if returning else None)
            for terminal in safe:
                if terminal in self.names:
                    self.check.people[terminal].safe_at = started_at
            for terminal in there:
                if terminal in self.names:
                    self.check.people[terminal].there_at = started_at
            self.check.call_now()
            self._note("基地局が再起動しました．" + ("指示" if self.word else "警報") + "を続けています")

    def finish_alert(self):
        """対応の終わり．場所の記録も一緒に捨てる．"""
        with self.lock:
            self.check = self.title = None
            self.returning, self.log, self.info, self.word = False, [], (), None

    def heard(self, heard):
        with self.lock:
            if self.check is None or heard.receiver not in self.receivers:
                return False
            before = self.check.status(heard.terminal) if heard.terminal in self.names else None
            if not self.check.add(heard):
                return False
            after = self.check.status(heard.terminal)
            if before != after and after in (SAFE, GOING):
                self._note(f"{self.names[heard.terminal]}: {self._say(after)}")
            return True

    def satellite_seen(self):
        self.satellite_at = self.clock()

    def terminal_seen(self, terminal, battery, flags=0):
        with self.lock:
            self.terminals[terminal] = (self.clock(), battery)
            faults = flags & (p.R_MUTE | p.R_NOLORA)
            if faults & ~self.faults.get(terminal, 0) and terminal in self.names:
                self._note(f"{self.names[terminal]}: {fault_text(faults)}")
            self.faults[terminal] = faults

    def call_due(self):
        """呼びかける相手を返す．受信部が1秒ごとに呼び，返った番号へ送る．"""
        with self.lock:
            asked = self.check.due_call(self.clock()) if self.check else []
            if asked:
                self._note(f"未確認の{len(asked)}人へ: もう一度呼びかけ")
            return asked

    def receiver_seen(self, name, link, battery=None, via=None):
        """中継機や基地局からの知らせ．linkは"LAN"か"LoRa"．viaは，間に入ってLoRaでつないでいる中継機．"""
        with self.lock:
            spot = self.receivers[name]
            if spot["link"] not in (None, link):
                self._note(f"中継機 {name}: 通信を{link}に切り替え")
            if via != spot["via"] and via:
                self._note(f"中継機 {name}: {via}を経由してLoRaで接続")
            spot.update(via=via, link=link, seen=self.clock(), battery=battery if battery is not None else spot["battery"])

    def state(self):
        with self.lock:
            now, people = self.clock(), []
            for number, name in self.names.items():
                row = dict(id=number, name=name, voice=self.voices.get(number, "ja"), code=None, fault=fault_text(self.faults.get(number, 0)))
                if number in self.terminals:
                    seen, battery = self.terminals[number]
                    row.update(battery=battery, seen=max(0, int(now - seen)))
                if self.check:
                    person, place = self.check.people[number], self.check.place(number)
                    status = self.check.status(number)
                    got, done = self.check.times(number)
                    row.update(code=CODES[status], status=self._say(status), moving=person.moving, got=got, done=done)
                    if place and status != SAFE:   # 確認できた人の場所は出さない
                        age = max(0, now - place.at)
                        row["place"] = dict(receivers=place.receivers, age=int(age), old=age > STALE_S,
                                            metres=place.metres, by=place.by)
                people.append(row)
            spots = [dict(name=name, x=s["x"], y=s["y"], battery=s["battery"], via=s["via"],
                          link=s["link"] if s["seen"] is not None and now - s["seen"] <= LINK_LOST_S[s["link"]] else "切断")
                     for name, s in self.receivers.items()]
            quiet = None if self.satellite_at is None else int(now - self.satellite_at)
            return dict(satellite=dict(age=quiet, lost=quiet is None or quiet > self.satellite_lost_s), trouble="．".join([*self.troubles.values(), *(f"{r['name']}: {r['fault']}" for r in people if r["fault"])]) or None,
                        demo=self.demo, now=now, people=people, receivers=spots, plan=self.plan,
                        log=[dict(ago=int(now - e["at"]), text=e["text"]) for e in self.log],
                        alert=dict(title=self.title, elapsed=int(now - self.check.started_at), returning=self.returning, word=self.word, drill=self.drill, swap=self.swap, two=self.check.two, info=[list(x) for x in self.info]) if self.check else None)


class Demo:
    """作り物の現場．画面の確認にだけ使う．"""
    PLACES = {"事務所(基地局)": (16, 74), "資材置場": (40, 30), "坑口": (66, 62), "沢側": (86, 24), "谷の奥": (90, 66)}
    LENGTH = 420

    def __init__(self, clock=time.time, seed=4, returning=False):
        self.rng = random.Random(seed)
        names = {i: f"{'ABC'[i // 4]}班 作業員{i % 4 + 1}" for i in range(12)}
        self.hub = Hub(names, self.PLACES, clock, demo=True)
        self.homes = {i: (self.rng.uniform(10, 95), self.rng.uniform(15, 85)) for i in names}
        self.homes[8], self.homes[10] = (84, 27), (76, 44)
        self.press = {i: self.rng.uniform(12, 75) for i in names}
        self.press.update({6: 190, 8: None, 10: None, 11: None})   # ボタンを押さない人
        self.start = clock()
        self.done, self.asked = set(), []
        if returning:                                  # 帰還命令では，歩いて戻るので時間がかかる
            self.press = {i: t and t * 3 for i, t in self.press.items()}
            self.press.update({6: 300, 10: 280})
        self.hub.start_alert(1, "帰還を命令しています" if returning else "緊急地震速報 強い揺れに警戒（訓練）", returning, not returning,
                             () if returning else (("発生", "9月1日 10:00"), ("震源", "静岡県西部，深さ10km"), ("規模", "M6.8"), ("予想される最大震度", "震度6弱"), ("強い揺れに警戒する地域", "静岡県、愛知県、長野県南部")))

    def _reply(self, i, at, safe=False, there=False):
        x, y = self.homes[i]
        for name, (a, b) in self.PLACES.items():
            away = max(1, ((x - a) ** 2 + (y - b) ** 2) ** .5 * 5)
            rssi = -34 - 35 * log10(away)
            self.hub.heard(Heard(1, i, at, name, rssi + self.rng.gauss(0, 3), safe=safe, there=there, moving=i != 8))

    def tick(self):
        """1秒ごとに進める．"""
        now = self.hub.clock()
        t = now - self.start
        self.hub.satellite_seen()
        for name in self.PLACES:
            far = name == "谷の奥"               # LANが届かず，沢側の中継機からLoRaでつながる
            self.hub.receiver_seen(name, "LoRa" if far or name == "沢側" and t > 90 else "LAN",
                                   None if "基地局" in name else 82, "沢側" if far else None)
        for i in self.hub.names:
            if i == 11:       # 電波が届いていない人
                continue
            if t >= 2 + i * .3 and (i, "auto") not in self.done:
                self.done.add((i, "auto"))
                self._reply(i, now)
            if self.press[i] and t >= self.press[i] and (i, "safe") not in self.done:
                self.done.add((i, "safe"))
                self._reply(i, now, safe=True)
            if self.hub.check and self.hub.check.two and self.press[i] and t >= self.press[i] + 60 + i * 6 and (i, "there") not in self.done:
                self.done.add((i, "there"))
                self._reply(i, now, safe=True, there=True)
        for i in self.hub.call_due():
            if i != 11 and not (i == 10 and t > 130):   # 途中から返事が来なくなる人
                self._reply(i, now)


class Handler(BaseHTTPRequestHandler):
    hub, pin, layout = None, None, None
    updates = None               # 端末のソフトの更新(update.py)
    book = None                  # 登録した緊急の連絡(order_book.py)
    usb = None                   # USBでつないだ端末へのWi-Fiの書き込み(usb_setup.py)
    map_url = None               # 同じ機械で地図が動いていないときに出す，公開の地図
    map_port, order = None, None     # 同じラズパイで動くQ-STARの地図の番号と，帰還命令を受ける関数(始めるならTrue)
    timeout = 20                 # 何も送ってこない相手を，いつまでも待たない
    missed = {}                  # 送り元 -> (続けて間違えた回数, 受け付けない終わりの時刻)
    guard = threading.Lock()

    def _map(self, path):
        """地図は公開の災害情報だけなので，暗証番号なしで見せる．名前や場所は通らない．"""
        try:
            code, headers, data = map_view.fetch(self.map_port, path, self.headers)
        except OSError:
            return self._send(502, dict(error="地図のソフトが動いていません"))
        self.send_response(code)
        for key, value in {**headers, "Content-Length": str(len(data)), "Cache-Control": "no-cache",
                           "X-Content-Type-Options": "nosniff", "X-Frame-Options": "SAMEORIGIN"}.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def _send(self, code, body, kind="application/json; charset=utf-8", cache="no-store"):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        for key, value in {"Content-Type": kind, "Content-Length": str(len(data)), "Cache-Control": cache,
                           "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
                           "Content-Security-Policy": f"default-src 'none'; frame-src 'self' {self.map_url or ''}; style-src 'unsafe-inline'; "
                           "script-src 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src 'self' blob:; manifest-src 'self'; worker-src 'self'; base-uri 'none'"}.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def _source(self):
        return self.client_address[0]

    def _here(self):
        """この機械の画面から開いているか．合言葉を，暗号にしていないLANに流さないため．"""
        return self.client_address[0] in ("127.0.0.1", "::1")

    def _allowed(self):
        """暗証番号を確かめる．5回続けて間違えた送り元は，30秒受け付けない．"""
        cls = type(self)
        if cls.pin is None:
            # 暗証番号がない画面は，この機械の中だけで使う．名前を偽ったよそのページからの操作を断る
            host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
            if cls.order is None or host in ("127.0.0.1", "localhost", "[::1]"):
                return True
            self._send(403, dict(error="この機械の画面から操作してください"))
            return False
        source = self._source()
        with cls.guard:
            misses, until = cls.missed.get(source, (0, 0.0))
            if time.monotonic() < until:
                self._send(429, dict(error="しばらく待ってから入れ直してください"))
                return False
            given = self.headers.get("X-Pin", "")
            if hmac.compare_digest(given.encode("utf-8", "replace"), cls.pin.encode()):
                cls.missed.pop(source, None)
                return True
            if given:
                if len(cls.missed) > 500:
                    cls.missed.clear()
                cls.missed[source] = (0, time.monotonic() + 30) if misses >= 4 else (misses + 1, 0.0)
        self._send(401, dict(error="暗証番号が必要です"))
        return False

    def do_GET(self):
        if self.map_port and map_view.wants_socket(self.headers):
            self.close_connection = True
            if self.path != "/" or not map_view.tunnel(self.map_port, self.connection, self.headers):
                self._send(403, dict(error="つなげません"))
        elif self.path == "/api/map":
            up = bool(self.map_port) and map_view.running(self.map_port)
            self._send(200, dict(on=bool(self.map_port or self.map_url), up=up, url=None if up else self.map_url))
        elif self.map_port and map_view.target(self.path):
            self._map(map_view.target(self.path))
        elif self.path == "/":
            with open(PAGE, "rb") as page:
                self._send(200, page.read(), "text/html; charset=utf-8")
        elif self.path in APP:
            name, kind = APP[self.path]
            with open(os.path.join(os.path.dirname(PAGE), "app", name), "rb") as part:
                self._send(200, part.read(), kind, "no-cache")
        elif self.path in VOICES:
            try:
                with open(os.path.join(os.path.dirname(PAGE), "voices", VOICES[self.path] + ".voice"), "rb") as voice:
                    self._send(200, voice.read(), "application/octet-stream", "no-cache")
            except OSError:
                self._send(404, dict(error="声がありません"))
        elif self.path in FONTS:
            with open(os.path.dirname(PAGE) + self.path, "rb") as font:
                self._send(200, font.read(), "font/woff2", "max-age=86400")
        elif self.path == "/api/sample":
            self._send(200, sample())                 # 作り物だけなので，暗証番号は要らない
        elif self.path == "/api/state":
            if self._allowed():
                state = self.hub.state()              # 離れた所の画面には，現場から届いた更新の様子が入っている
                self._send(200, dict(state, layout=bool(self.layout), order=self.order and orders.choices(self.book.items if self.book else ()), updates=self.updates.state() if self.updates else state.get("updates"), wifi=self.usb and dict(self.usb.state(), here=self._here())))
        elif self.path == "/api/layout" and self.layout:
            if self._allowed():
                self._send(200, self.layout.state())
        elif self.path == "/api/plan" and self.layout:
            if self._allowed():
                try:
                    data = self.layout.plan()
                    self._send(200, data, image_kind(data) or "application/octet-stream")
                except OSError:
                    self._send(404, dict(error="図面がありません"))
        else:
            self._send(404, dict(error="ありません"))

    def do_POST(self):
        """帰還命令，端末のソフトの更新，端末のWi-Fi，中継機の位置を決める操作だけ．X-Pinを必ず付けさせ，ほかのページからの操作を防ぐ．"""
        self.close_connection = True
        if not (self.path == "/api/return" and self.order or self.path == "/api/orders" and self.order and self.book or self.path == "/api/update" and self.updates or self.path == "/api/wifi" and self.usb or self.path in ("/api/layout", "/api/plan") and self.layout):
            return self._send(404, dict(error="ありません"))
        if self.headers.get("X-Pin") is None:
            return self._send(403, dict(error="画面から操作してください"))
        if not self._allowed():
            return
        try:
            size = int(self.headers.get("Content-Length", ""))
            if not 0 < size <= (IMAGE_MAX if self.path == "/api/plan" else 20000):
                return self._send(413, dict(error="大きすぎます"))
            self.connection.settimeout(20)
            data = self.rfile.read(size)
            if self.path == "/api/return":
                body = json.loads(data)
                on = {"start": True, "end": False}[body["do"]]
                if on and "kind" in body:
                    if type(body["training"]) is not bool:
                        raise ValueError("訓練かどうかを選んでください")
                    self.order(True, body["kind"], body["reason"], body["training"])
                else:
                    self.order(on)
                return self._send(200, dict(ok=True))
            if self.path == "/api/orders":                   # 登録だけ．流すのは /api/return
                body = json.loads(data)
                if body["do"] == "add":
                    self.book.add(body["name"], body["kind"], body["reason"])
                else:
                    {"drop": self.book.drop}[body["do"]](body["id"])
                return self._send(200, dict(ok=True))
            if self.path == "/api/update":
                body = json.loads(data)
                if body["do"] == "start" and "number" in body:     # 1台だけ
                    self.updates.start([body["number"]])
                else:
                    {"start": self.updates.start, "look": self.updates.ask}[body["do"]]()
                return self._send(200, dict(ok=True))
            if self.path == "/api/wifi" and not self._here():
                return self._send(403, dict(error="端末のWi-Fiは，この画面を動かしている機械で開いて設定してください"))
            if self.path == "/api/wifi":                     # 合言葉は，返事にも記録にも残さない
                body = json.loads(data)
                if body["do"] == "look":
                    return self._send(200, self.usb.look())
                if body["do"] == "voice":
                    self.usb.voice(body["voice"])
                elif body["do"] == "remove":
                    self.usb.remove(body["number"])
                else:
                    {"save": self.usb.save}[body["do"]](body["number"], body["ssid"], body["password"], body["lora"], body.get("name"), body.get("board"), body.get("voice"))
                return self._send(200, dict(ok=True))
            if self.path == "/api/plan":
                self.layout.put_plan(data, float(self.headers.get("X-Aspect", "")))
            else:
                body = json.loads(data)
                jobs = dict(measure=self.layout.measure, save=lambda: self.layout.save(body), noplan=self.layout.drop_plan)
                jobs[body["do"]]()
            self._send(200, self.layout.state())
        except (ValueError, KeyError, TypeError, AttributeError) as e:
            self._send(400, dict(error=str(e) if type(e) is ValueError and str(e).endswith(("です", "ません", "ませんでした", "ください", "あります", "います")) else "受け付けられません"))
        except OSError:
            self._send(500, dict(error="保存できません．SDカードを確かめてください"))

    def log_message(self, *_):
        pass


def make_server(hub, host="127.0.0.1", port=8090, pin=None, base=Handler, map_port=None, layout=None, order=None, updates=None, usb=None, map_url=None, book=None):
    handler = type("SiteHandler", (base,), dict(hub=hub, pin=pin, map_port=map_port, map_url=map_url, layout=layout, updates=updates, usb=usb, book=book, order=order and staticmethod(order), missed={}, guard=threading.Lock()))
    return ThreadingHTTPServer((host, port), handler)


@functools.lru_cache(1)
def sample():
    """現場がまだつながっていないときに見せる，作り物の状態．"""
    now = [0.0]
    calm = Demo(clock=lambda: now[0], returning=True)
    calm.hub.finish_alert()
    alarm = Demo(clock=lambda: now[0])
    for second in range(127):
        now[0] = float(second)
        alarm.tick()
    for name in Demo.PLACES:
        calm.hub.receiver_seen(name, "LoRa" if name == "谷の奥" else "LAN", None if "基地局" in name else 82, "沢側" if name == "谷の奥" else None)
    calm.hub.satellite_seen()
    for hub in (calm.hub, alarm.hub):
        hub.voices = {i: k for i, k in ((4, "vi"), (5, "vi"), (7, "id"), (9, "easy")) if k in languages.listed()}
        for i in hub.names:
            if i != 11:
                hub.terminal_seen(i, 15 if i == 6 else 96 - 3 * i)
    rows = [dict(id=i, name=name, version=2 if i < 2 else 1, text="版2" if i < 2 else "版1", ok=True, newer=i >= 2) for i, name in calm.hub.names.items() if i != 11]
    updates = dict(busy=False, ready=True, newest=2, available=True, note="声を聞き取りやすくしました", checked="見本", rows=rows)
    return dict({k: dict(hub.state(), office=dict(age=0), updates=updates) for k, hub in (("calm", calm.hub), ("alarm", alarm.hub))}, order=orders.choices(orders.FIRST), voices={k: languages.TEXTS[k] for k in languages.listed()})


def demo_frames(step=3):
    """デモを早回しして，画面に渡す状態を順に作る．"""
    now = [0.0]
    demo, frames = Demo(clock=lambda: now[0]), []
    for second in range(Demo.LENGTH + 1):
        now[0] = float(second)
        demo.tick()
        if second % step == 0:
            frames.append(demo.hub.state())
    now[0] = 0.0
    demo = Demo(clock=lambda: now[0], returning=True)
    demo.hub.finish_alert()
    for i in demo.hub.names:
        demo.hub.terminal_seen(i, 96 - 3 * i)
    demo.tick()
    back = [demo.hub.state()]                             # 先頭は，命令の前の待機中
    demo = Demo(clock=lambda: now[0], returning=True)
    for second in range(Demo.LENGTH + 1):
        now[0] = float(second)
        demo.tick()
        if second % 6 == 0:
            back.append(demo.hub.state())
    frames[0]["back"] = back
    frames[0]["order"] = orders.choices(orders.FIRST)
    names, rng = list(Demo.PLACES), random.Random(2)      # 中継機の位置を決める画面の見本
    at = [(x * 3.6, y * 2.4) for x, y in Demo.PLACES.values()]
    found = relay_map.shape({(a, b): ((at[a][0] - at[b][0]) ** 2 + (at[a][1] - at[b][1]) ** 2) ** .5 + rng.gauss(0, 3)
                             for a in range(1, len(at)) for b in range(a + 1, len(at))})
    frames[0]["place"] = dict(names=names, spots={}, pinned=[], flip=False, aspect=1.5, plan=None, busy=None, failed=False, age=60, alone=[],
                              shape={names[n]: at for n, at in found["spots"].items()}, loose=[names[n] for n in found["loose"]], odd=[])
    return frames


def main():
    parser = argparse.ArgumentParser(description="退避の状況を見る画面")
    parser.add_argument("--demo", action="store_true", help="作り物のデータで動かす")
    parser.add_argument("--lan", action="store_true", help="同じLANの端末からも見られるようにする(--pinが必要)")
    parser.add_argument("--pin", help="6桁以上の暗証番号")
    parser.add_argument("--port", type=int, default=8090)
    parser.add_argument("--map-port", type=int, default=8080, help="同じ機械で動くQ-STARの地図の番号(0か，動いていなければ，公開中の地図を出す)")
    parser.add_argument("--export-demo", metavar="FILE", help="デモの状態を埋め込んだ1枚のHTMLを書き出す")
    args = parser.parse_args()
    if args.export_demo:
        with open(PAGE, encoding="utf-8") as page:
            text = page.read()
        start, end = text.index("/*FONT*/"), text.index("/*FONT-END*/")   # 書き出した1枚はフォントをネットから読む
        text = text[:start] + text[end:]
        start, end = text.index("<!--APP-->"), text.index("<!--APP-END-->")
        text = text[:start] + text[end + len("<!--APP-END-->"):]
        text = text.replace("<style>", WEB_FONTS + "<style>", 1)
        frames = json.dumps(demo_frames(), ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
        with open(args.export_demo, "w", encoding="utf-8") as out:
            out.write(text.replace("/*DEMO*/null", frames, 1))
        return
    if not args.demo:
        parser.error("本番の画面は，config.toml の [terminals] を設定すると main.py が動かします．ここでは --demo だけ使えます")
    if args.pin is not None and not (args.pin.isdigit() and len(args.pin) >= 6):
        parser.error("--pin は6桁以上の数字にしてください")
    if args.lan and not args.pin:
        parser.error("--lan には --pin が必要です")
    demo = Demo()
    server = make_server(demo.hub, "0.0.0.0" if args.lan else "127.0.0.1", args.port, args.pin,
                         map_port=args.map_port or None, map_url=map_view.PUBLIC)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f"http://127.0.0.1:{args.port}/ を開いてください(止めるのは Ctrl+C)")
    try:
        while True:
            demo.tick()
            time.sleep(1)
    except KeyboardInterrupt:
        server.shutdown()


if __name__ == "__main__":
    main()
