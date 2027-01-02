"""基地局の無線機(E220)，構内LAN，画面を動かし，base_link.py につなぐ．

config.toml の [terminals] を設定したときだけ使う．無線機が動かなくても，放送と回転灯は止めない．
"""
import collections
import os
import socket
import sys
import threading
import time

import map_view
import orders
import languages
import protocol as p
from base_link import BaseLink, Counter, read_state, write_state
from dashboard import Hub, make_server
from layout import Layout
from order_book import OrderBook
from update import FEED, Updater, public_key
from usb_setup import UsbSetup

HERE = os.path.dirname(os.path.abspath(__file__))
LAN_PORT = 47100
NORMAL, WOR_SEND, CONFIG = 0, 1, 3     # E220のM1，M0の組み合わせ
CHECK_S, STUCK_S = 600, 10              # 無線機が答えるかを確かめる間隔，忙しいままなら故障とみなす時間
GAP_S = 0.012                          # この時間途切れたら，1つの電文の終わり


class E220:
    """E220-900T22S(JP)．設定は firmware/common/device/e220.c と同じ．"""

    def __init__(self, port, pins, channel=0, serial_=None, clock=time.monotonic, sleep=time.sleep):
        self.pins, self.channel, self.clock, self.sleep = pins, channel, clock, sleep
        if serial_ is None:
            import serial
            serial_ = serial.Serial(port, 9600, timeout=0)
        self.serial, self.mode, self.data, self.at = serial_, None, b"", 0
        self.queue = collections.deque()
        self.idle_at = self.checked_at = clock()

    def _ready(self, seconds):
        until = self.clock() + seconds
        while not self.pins.idle():
            if self.clock() > until:
                return False
            self.sleep(.002)
        return True

    def _set_mode(self, mode):
        if mode != self.mode:
            self._ready(1.5)
            self.sleep(.003)
            self.pins.mode(mode & 1, mode >> 1)
            self.sleep(.005)
            self._ready(1.5)
            self.mode = mode

    def _command(self, data, size):
        self.serial.reset_input_buffer()
        self.serial.write(data)
        got, until = b"", self.clock() + .5
        while len(got) < size and self.clock() < until:
            got += self.serial.read(size - len(got))
            self.sleep(.005)
        return got

    def start(self):
        """設定を読み，違うときだけ書く(書ける回数に限りがあるため)．"""
        want = bytes((0xFF, 0xFF, 0x70, 0x01, self.channel, 0x81))
        self._set_mode(CONFIG)
        for _ in range(3):
            got = self._command(b"\xc1\x00\x06", 9)
            if len(got) == 9 and got[0] == 0xC1 and got[3:] != want:
                got = self._command(b"\xc0\x00\x06" + want, 9)
            if got[3:] == want:
                self._set_mode(NORMAL)
                self.serial.reset_input_buffer()
                self.idle_at = self.checked_at = self.clock()
                return
        raise OSError("無線機から答えがありません．配線とUARTの設定を確かめてください")

    def send(self, frame, wor):
        self.queue.append((frame, wor))

    def step(self):
        """届いた電文があれば(電文，強さ)を返す．なければ，待っている送信を1つ行う．"""
        chunk = self.serial.read(256)
        if chunk:
            self.data, self.at = self.data + chunk, self.clock()
        if self.data:
            if self.clock() - self.at < GAP_S:
                return None
            data, self.data = self.data, b""
            return data[:-1], data[-1] - 256
        idle = self.pins.idle()
        if idle:
            self.idle_at = self.clock()
        elif self.clock() - self.idle_at > STUCK_S:
            raise OSError("無線機が忙しいまま戻りません")
        if idle and not self.queue and self.clock() - self.checked_at > CHECK_S:
            self.start()                     # 答えなければ例外になり，画面に故障と出る
        if self.queue and idle:
            frame, wor = self.queue.popleft()
            self._set_mode(WOR_SEND if wor else NORMAL)
            self.serial.write(frame)
            self.serial.flush()
            self.sleep(.01)
            self._ready(4)
            self._set_mode(NORMAL)
        return None


class Pins:
    def __init__(self, m0, m1, aux):
        from gpiozero import DigitalInputDevice, DigitalOutputDevice
        self.m0, self.m1 = DigitalOutputDevice(m0), DigitalOutputDevice(m1)
        self.aux = DigitalInputDevice(aux, pull_up=True)

    def mode(self, m0, m1):
        self.m0.value, self.m1.value = m0, m1

    def idle(self):
        return not self.aux.is_active       # pull_up=True では，Highのとき is_active が False


class Lan:
    """構内LAN．中継機と端末のアドレスは，正しい電文が届いたときに覚える．それまでは全体へ送る．"""

    def __init__(self, port=LAN_PORT, host="0.0.0.0", everyone="255.255.255.255", path=None):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        self.sock.bind((host, port))
        self.known, self.everyone = {}, (everyone, port)
        self.path, self.failed = path, None      # 端末のアドレスを残すファイルと，続けて送れていない理由
        for relay, to in (read_state(path) if path else {}).items():
            try:                                 # 再起動のあとも，全体への電文を通さないWi-Fiの端末へ送れる
                self.known[int(relay)] = (str(to[0]), int(to[1]))
            except (ValueError, TypeError, IndexError):
                pass

    def send(self, frame, relay):
        self._send(frame, [self.known.get(relay, self.everyone)])

    def _send(self, frame, places):
        """LANがなくても，LoRaで届ける．どこへも送れなかったことは，画面に出すため覚えておく．"""
        error = None
        for to in places:
            try:
                self.sock.sendto(frame, to)
                self.failed = None
                error = False
            except OSError as e:
                error = e if error is None else error
        if error:
            self.failed = str(error)

    def people(self, frame):
        """Wi-Fiにいる端末へ．全体へ送り，アドレスを知っている端末へは1台ずつも送る(全体への電文を通さないWi-Fiがあるため)．"""
        self._send(frame, [self.everyone, *(to for n, to in list(self.known.items()) if n < 0)])

    def receive_forever(self, link):
        while True:
            try:
                data, source = self.sock.recvfrom(512)
            except OSError:
                if self.sock.fileno() < 0:
                    return
                time.sleep(1)
                continue
            relay = data[2] - p.RELAY if len(data) > 2 else 0
            try:
                if link.receive(data, relay=relay) and self.known.get(relay) != source:
                    self.known[relay] = source
                    if self.path and relay < 0:
                        write_state(self.path, {n: to for n, to in self.known.items() if n < 0})
            except Exception as e:               # 1つの電文の異常で，受信を止めない
                print(f"❌ LANの受信の処理で異常: {e!r}", file=sys.stderr)


def read_key(path):
    with open(path, encoding="ascii") as f:
        key = bytes.fromhex(f.read().strip())
    if len(key) != 16:
        raise ValueError(f"{path} の鍵の長さが違います")
    return key




class SiteSystem:
    """[terminals] の設定から，無線，LAN，画面，本社への知らせをまとめて動かす．"""

    def __init__(self, config, radio=None, lan=None, folder=HERE, home=HERE):
        c = config["terminals"]
        names = {int(k): str(v) for k, v in c["names"].items()}
        self.names_at = os.path.join(folder, "state", "names.json")      # 画面で付けた名前．外した番号はnull
        for number, name in read_state(self.names_at).items():
            if name is None:
                names.pop(int(number), None)
            else:
                names[int(number)] = str(name)
        places = {c.get("base_name", "基地局"): tuple(c.get("base_place", (50, 50)))}
        for relay in c.get("relays", []):
            places[relay["name"]] = tuple(relay.get("place", (50, 50)))
        if len(places) != 1 + len(c.get("relays", [])):
            raise ValueError("中継機の名前が重なっています")
        if not 1 <= c.get("site", 1) <= 255 or not 0 <= c.get("channel", 0) <= 14:
            raise ValueError("siteは1〜255，channelは0〜14です")
        pin = str(c.get("pin", ""))
        if c.get("screen_lan", False) and not (pin.isdigit() and len(pin) >= 6):
            raise ValueError("画面をLANで見るには，6桁以上の数字の pin が必要です")
        self.settings, self.hub = c, Hub(names, places, time.monotonic)
        self.voices_at = os.path.join(folder, "state", "voices.json")    # 端末ごとの，声の言葉
        self.hub.voices = {int(n): v for n, v in read_state(self.voices_at).items() if v in languages.LANGUAGES}
        self.radio = radio or (_Later(c) if c.get("lora", True) else NoRadio())
        os.makedirs(os.path.join(folder, "state"), exist_ok=True)
        self.lan = lan or Lan(path=os.path.join(folder, "state", "lan.json"))
        self.link = BaseLink(self.hub, self.radio, self.lan, read_key(os.path.join(folder, c.get("key_file", "radio.key"))),
                             c.get("site", 1), Counter(os.path.join(folder, "state", "radio.json")), time.monotonic,
                             path=os.path.join(folder, "state", "alert.json"))
        self.hub.satellite_lost_s = config.get("receiver", {}).get("lost_seconds", 300)
        self.ticked = time.monotonic()
        self.announcer = None                # 事務所の放送．main.pyが入れる
        self.updates = Updater(self.link, home, c.get("update_port", 47101), c.get("update_url", FEED))
        self.usb = UsbSetup(self.hub, self.link, dict(site=c.get("site", 1), channel=c.get("channel", 0), wifi_channel=c.get("wifi_channel", 1)),
                            lambda: public_key(home), c.get("lora", True), new=self.register, first=self.updates.first, voices=languages.Voices(home, c.get("voice_url", languages.SERVER)))
        self.usb.voiced = self.voiced
        self.layout = Layout(self.hub, self.link, os.path.join(folder, "state"))
        self.server = make_server(self.hub, "0.0.0.0" if c.get("screen_lan", False) else "127.0.0.1",
                                  c.get("screen_port", 8090), pin or None, map_port=c.get("map_port", 8080) or None, map_url=c.get("map_url", map_view.PUBLIC) or None, layout=self.layout, order=self.order, book=OrderBook(os.path.join(folder, "state", "orders.json")), updates=self.updates, usb=self.usb)
        self.office = None
        if "office" in config:
            from office import Uploader
            self.office = Uploader(self.hub, config["office"], folder, updates=self.updates)

    def register(self, number, name):
        """画面から，端末を足す，名前を変える，外す(name=None)．再起動のあとも残す．"""
        names = {n: v for n, v in self.hub.names.items() if n != number}
        self.hub.names = dict(sorted({**names, number: name}.items())) if name else names
        self.hub.troubles.pop("未登録", None)
        if not name and number in self.hub.voices:
            self.voiced(number, None)
        with self.link.lock:
            self.link.highest = max(self.link.highest, number)
        if not write_state(self.names_at, {**read_state(self.names_at), str(number): name}):
            self.hub.troubles["名前"] = "端末の名前を保存できません．基地局を再起動すると，登録が元に戻ります"

    def voiced(self, number, lang):
        """端末の声の言葉を変えた．画面とシールに使うので，再起動のあとも残す．"""
        self.hub.voices = {n: v for n, v in {**self.hub.voices, number: lang}.items() if v}
        if not write_state(self.voices_at, {str(n): v for n, v in self.hub.voices.items()}):
            self.hub.troubles["名前"] = "端末の言葉を保存できません．基地局を再起動すると，画面の言葉の表示が元に戻ります"

    def watch_satellite(self):
        """衛星を受信できない間は，端末にも知らせる．緑(正常)のまま待たせない．"""
        began = time.monotonic()

        def blind():
            at = self.hub.satellite_at
            return time.monotonic() - (began if at is None else at) > self.hub.satellite_lost_s
        self.link.blind = blind

    def start(self, resume=True):
        if resume:
            self.link.resume()
        jobs = [self._radio_forever, self._tick_forever, self.server.serve_forever, lambda: self.lan.receive_forever(self.link), *self.updates.jobs()]
        if self.office:
            jobs.append(self.office.run_forever)
        for job in jobs:
            threading.Thread(target=job, daemon=True).start()
        print(f"📟 端末{len(self.hub.names)}台，中継機{self.link.relays}台．画面: http://127.0.0.1:{self.server.server_port}/")

    def order(self, on, kind=p.RETURN, reason=1, training=False):
        """画面からの，監督者の指示．"""
        if not on:
            self.link.end_order()
            if self.announcer:
                self.announcer.order(None)
        elif self.link.order(kind, reason, training) and self.announcer:
            self.announcer.order(("これは訓練です。" if training else "") + orders.office_text(kind, reason), kind in orders.ESCAPE)
            self._keep_disaster()                # ちょうど災害が来ていたら，すぐ取り消す

    def _keep_disaster(self):
        a = self.link.active
        if self.announcer and a and not a["reason"]:
            self.announcer.order(None)

    def alive(self):
        return time.monotonic() - self.ticked < 60

    def on_alert(self, alert):
        """放送を止めないよう，ここで起きた異常は記録だけする．"""
        try:
            self.link.on_alert(alert)
            self._keep_disaster()
        except Exception as e:
            print(f"❌ 端末へ送れませんでした: {e!r}", file=sys.stderr)

    def _radio_forever(self):
        base = self.link.names[0]
        while True:
            try:
                self.radio.start()
                if not isinstance(self.radio, NoRadio):
                    print("✅ 端末用の無線機とつながりました")
                self.hub.troubles.pop("無線機", None)
                while True:
                    got = self.radio.step()
                    self.hub.receiver_seen(base, "LAN")
                    if got:
                        self.link.receive(*got)
                    else:
                        time.sleep(.004)
            except Exception as e:
                print(f"⚠️ 端末用の無線機が使えません．端末には直接届きません: {e}", file=sys.stderr)
                self.hub.troubles["無線機"] = "基地局の無線機が動いていません．端末には中継機か現場のWi-Fiからしか届きません"
                time.sleep(10)

    def _tick_forever(self):
        while True:
            try:
                self.link.tick()
                self.ticked = time.monotonic()
                if self.link.counter.ok:
                    self.hub.troubles.pop("保存", None)
                else:
                    self.hub.troubles["保存"] = "基地局に記録を保存できません．SDカードを確かめてください"
                if getattr(self.lan, "failed", None) and (isinstance(self.radio, NoRadio) or self.lan.known):
                    self.hub.troubles["LAN"] = "現場のWi-FiやLANへ送れていません．この機械のネットワークの接続と，許可の設定を確かめてください"
                else:
                    self.hub.troubles.pop("LAN", None)
            except Exception as e:
                print(f"❌ 無線の処理で異常: {e!r}", file=sys.stderr)
                time.sleep(1)
            time.sleep(.02)


class NoRadio:
    """LoRaの無線機をつながないとき(lora = false)．現場のWi-Fiだけで端末とつながる．"""

    def start(self):
        pass

    def send(self, frame, wor):
        pass

    def step(self):
        return None


class _Later:
    """無線機を，使えるようになるまで何度でも開き直す．開けない間の送信は，古くなるので捨てる．"""

    def __init__(self, c):
        self.c, self.real, self.pins = c, None, None

    def start(self):
        if self.pins is None:
            self.pins = Pins(self.c.get("m0_gpio", 22), self.c.get("m1_gpio", 27), self.c.get("aux_gpio", 17))
        old, self.real = self.real, None
        if old:
            old.serial.close()
        radio = E220(self.c.get("port", "/dev/serial0"), self.pins, self.c.get("channel", 0))
        radio.start()
        self.real = radio

    def send(self, frame, wor):
        if self.real:
            self.real.send(frame, wor)

    def step(self):
        return self.real.step()
