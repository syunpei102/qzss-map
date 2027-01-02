"""仮想のマイコンで端末のソフトを動かし，登録，警報の音，ボタン，更新，失敗したときの戻りを，通しで確かめる．

  python3 run.py <qemu-system-riscv32> <試験用のファイルのフォルダー> [123]     1=音とボタン 2=正しい更新 3=失敗する更新 4=部品の故障 7=ほかの言葉の声
フォルダーには，flash1_0.bin(最初に書く全体)と，更新用の v2_0.bin(正常)，v3_1.bin(起動してすぐ止まる)，v4_2.bin(Wi-Fiにつながらない)，v5_0.bin(正常)を置く．
パソコン側は，本物の try_wifi.py，register.py，update.py をそのまま使う．
"""
import contextlib
import hashlib
import json
import urllib.error
import urllib.request
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..", "..")
sys.path.insert(0, ROOT)
sys.path.insert(1, os.path.join(HERE, ".."))
import numpy as np  # noqa: E402
import make_voice  # noqa: E402
from functools import partial  # noqa: E402
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer  # noqa: E402

import languages  # noqa: E402
import protocol as p  # noqa: E402
import publish  # noqa: E402
import register  # noqa: E402
import try_wifi  # noqa: E402
import update  # noqa: E402
from base_link import first_number  # noqa: E402
from site_radio import read_key  # noqa: E402

RED, GREEN, BLUE, AMP = 16, 6, 0, 23
VOICE = os.path.join(HERE, "..", "terminal", "main", "voice")


def sound(*names, gain=240, folder=VOICE):
    """その並びで鳴るはずの波の，(長さ，確認の値)．"""
    x = [v for n in names for v in make_voice.clip(VOICE if n in ("siren", "quick", "chime") else folder, n)]
    wave = (np.array(x) * gain >> 8).astype("<i2").tobytes()
    return len(x), f"{zlib.crc32(wave):08x}"


class Board:
    """仮想のマイコン1台．USBの線の代わりにTCPでつなぐ．"""

    def __init__(self, qemu, flash, folder, log):
        self.log = log
        efuse = os.path.join(folder, "efuse.bin")
        with open(efuse, "wb") as f:                 # チップの版 0.3，電池測定の校正済み
            f.write(bytes(38) + b"\x0c" + bytes(25) + b"\x01" + bytes(1024 - 65))
        self.monitor = os.path.join(folder, "monitor")
        self.command = lambda port: [qemu, "-M", "esp32c3", "-display", "none", *os.environ.get("QEMU_MORE", "").split(), "-monitor", f"unix:{self.monitor},server,nowait",
                                      "-drive", f"file={flash},if=mtd,format=raw", "-drive", f"file={efuse},if=none,format=raw,id=efuse",
                                      "-global", "driver=nvram.esp32c3.efuse,property=drive,value=efuse",
                                      "-global", "driver=timer.esp32c3.timg,property=wdt_disable,value=true",
                                      "-nic", "user,model=open_eth,id=lan", *(["-object", f"filter-dump,id=dump,netdev=lan,file={os.environ['PCAP']}"] if "PCAP" in os.environ else []), "-serial", f"tcp:127.0.0.1:{port}"]
        self.off = False
        boards.append(self)
        self._on()
        self.text, self.lock, self.in_waiting, self.taken = [], threading.Lock(), 0, 0
        threading.Thread(target=self._read, daemon=True).start()

    def _on(self):
        server = socket.create_server(("127.0.0.1", 0))
        server.settimeout(20)
        self.proc = subprocess.Popen(self.command(server.getsockname()[1]))
        self.line, _ = server.accept()
        server.close()

    def stop(self):
        self.off = True
        self.proc.kill()
        self.proc.wait()

    def _read(self):
        rest = b""
        while got := self.line.recv(4096):
            *lines, rest = (rest + got).split(b"\n")
            with open(self.log, "ab") as f:
                f.writelines(x + b"\n" for x in lines)
            with self.lock:
                self.text += [(time.monotonic(), x.decode("utf-8", "replace").strip("\r")) for x in lines]
            if any(x.startswith(b"@restart") for x in lines) and not self.off:      # フラッシュメモリーの中身だけを残して，入れ直す
                self.proc.kill()
                self.proc.wait()
                self._on()
                rest = b""

    def stalled(self):
        """仮想のマイコン(QEMU)の側の不具合で止まったか．
        タイマーの割り込みが許可されて発生中なのに，2秒間ずっと同じ所で待っている．ESP-IDFの部品だけのプログラムでも起きる(README)．
        ソフトの無限ループとは，これだけでは区別しきれない．だから合格には数えず，最後まで通るまでやり直す．"""
        seen = set()
        try:
            with socket.socket(socket.AF_UNIX) as s:
                s.connect(self.monitor)
                for _ in range(5):
                    s.sendall(b"info registers\nxp /1xw 0x60023070\nxp /1xw 0x600c2194\nxp /2xw 0x600cd004\n")
                    time.sleep(.4)
                    x = s.recv(1 << 20).decode("latin1").replace("\r", "")
                    pc, ra, status, st, least = (re.search(p, x)[1] for p in (
                        r"\n pc +(\w+)", r"x1/ra +(\w+)", r"\n mstatus +(\w+)", r"\n0+60023070: 0x(\w+)", r"\n0+600c2194: 0x(\w+)"))
                    seen.add((pc, ra, int(status, 16) & 8, int(st, 16) & 1, int(least, 16)))
        except (OSError, TypeError):
            return False
        net = re.findall(r"\n0+600cd004: (.*)", x)
        print(f"   仮想のLANの部品(割り込みの原因，許可): {net[-1:]}")
        print(f"   CPUの様子(場所，戻る先，割り込みの許可，タイマーの割り込み，受け付ける下限): {sorted(seen)}", flush=True)
        return len(seen) == 1 and min(seen)[2:4] == (8, 1)

    # register.py が使うUSBの口
    def write(self, data):
        self.taken = len(self.text)
        self.line.sendall(data)

    def read(self, _):
        time.sleep(.02)
        with self.lock:
            got = "".join(x + "\n" for _, x in self.text[self.taken:])
            self.taken = len(self.text)
        return got.encode()

    def find(self, pattern, since=0):
        with self.lock:
            return [(t, m) for t, x in self.text[since:] if (m := re.search(pattern, x))]

    def wait(self, pattern, seconds, since=0):
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            if got := self.find(pattern, since):
                return got[0]
            time.sleep(.02)
        raise AssertionError(f"「{pattern}」が{seconds}秒以内に出ない．最後の記録:\n" + "\n".join(x for _, x in self.text[-25:]))

    def mark(self):
        return len(self.text)

    def press(self, seconds):
        self.line.sendall(b"!button 0\n")
        time.sleep(seconds)
        self.line.sendall(b"!button 1\n")

    def blinks(self, pin, seconds):
        at = self.mark()
        time.sleep(seconds)
        return sum(m[1] == "1" for _, m in self.find(rf"^@pin {pin} (\d) ", at))


failed, boards = [], []


class Stalled(Exception):
    pass


def check(name, ok, more=""):
    print(("✅ " if ok else "❌ ") + name + (f"  ({more})" if more else ""), flush=True)
    if not ok:
        if boards and boards[-1].stalled():
            raise Stalled
        failed.append(name)


def until(job, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if job():
            return True
        time.sleep(.05)
    return False


def heard(board, since, names, seconds, folder=VOICE):
    """次に鳴り終わった音が，names のとおりかを確かめる．"""
    _, m = board.wait(r"^@audio t=\d+ n=(\d+) crc=(\w+) gaps=(\d+)", seconds, since)
    want = sound(*names, folder=folder)
    return (int(m[1]), m[2]) == want, f"{int(m[1]) / 16000:.1f}秒，値{m[2]}，途切れ{m[3]}回", int(m[3])


def alarm(kind):
    """訓練の災害の警報で，流れるはずの順．"""
    return {"1": ["quick", "training", "kind1"], "2": ["siren", "training", "w2", "kind2", "out"], "3": ["siren", "training", "w3", "kind3", "out"],
            "4": ["siren", "training", "kind4", "ask"], "6": ["siren", "training", "kind6"]}[str(kind)]


def finished(board, since):
    """完了の声が，途切れずに最後まで1回だけ鳴ったか．"""
    got = [(int(m[1]), m[2], m[3]) for _, m in board.find(r"^@audio t=\d+ n=(\d+) crc=(\w+) gaps=(\d+)", since)]
    return got.count((*sound("done"), "0")) == 1


def main(qemu, files, parts="123"):
    folder = tempfile.mkdtemp(prefix="genba-qemu-")
    flash = os.path.join(folder, "flash.bin")
    open(os.path.join(files, f"log{parts}.txt"), "wb").close()
    shutil.copy(os.path.join(files, "flash2_0.bin" if parts == "3" else "flash1_0.bin"), flash)
    register.make_keys(folder)
    publish.make_key(folder)
    feed = os.path.join(folder, "feed")               # 管理者が配信する場所(GitHubの代わり)
    os.makedirs(feed)
    web = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=feed))
    threading.Thread(target=web.serve_forever, daemon=True).start()
    system = try_wifi.make_system(screen=0, folder=folder, home=folder, update_url=f"http://127.0.0.1:{web.server_port}/latest.json")
    system.start(resume=False)
    board = Board(qemu, flash, folder, os.path.join(files, f"log{parts}.txt"))
    status = lambda: system.hub.state()["people"][0].get("code")  # noqa: E731
    row = lambda: (system.updates.state()["rows"] or [dict(text="", ok=True)])[0]  # noqa: E731
    try:
        board.wait(r"^@i2s rate=16000 bclk=22 ws=17 dout=5", 30)
        check("起動する", True)
        values = dict(site=1, id=1, channel=0, wifi_channel=1, lora=0, key=read_key(os.path.join(folder, "radio.key")).hex(), ctr=first_number(),
                      update_key=update.public_key(folder), ssid="test-wifi", password="test-pass")
        if "6" in parts:                                  # 管理画面から，まだ何も入っていない端末に書き込む
            def web_post(**body):
                r = urllib.request.Request(f"http://127.0.0.1:{system.server.server_port}/api/wifi", json.dumps(body).encode(), {"X-Pin": ""})
                try:
                    with urllib.request.urlopen(r, timeout=30) as a:
                        return json.load(a)
                except urllib.error.HTTPError as e:
                    return json.load(e)
            system.usb.ports, system.usb.opener = lambda: ["usb"], lambda _: contextlib.nullcontext(board)
            t = web_post(do="look")
            check("画面から，新しい端末を調べられる", t.get("same") is False and t["ssid"] == "", str(t))
            at = board.mark()
            t = web_post(do="save", number=1, ssid="現場 2F", password="pass word#1", lora=False)
            check("画面から，番号とWi-Fiを書き込める", t == dict(ok=True), str(t))
            check("日本語と空白のある名前が，そのまま入る", board.wait(r"^@wifi ssid=(.*)", 30, at)[1][1] == "現場 2F")
            check("つながったことが，画面に出る", until(lambda: system.usb.state()["joined"], 30))
            t = web_post(do="look")
            check("もう一度調べると，今の番号とWi-Fiが出る", (t.get("number"), t.get("ssid")) == (1, "現場 2F"), str(t))
            at = board.mark()
            web_post(do="save", number=1, ssid="test-wifi", password="test-pass", lora=False)
        else:
            register.write(board, values)
            at = board.mark()
            register.ask(board, "restart")
        check("鍵とWi-Fiの登録が，再起動しても残る", "test-wifi" in board.wait(r"^@wifi ssid=(.*)", 30, at)[1][1])
        check("パソコンとWi-Fiでつながる", until(lambda: 1 in system.hub.terminals, 30))
        at = board.mark()
        board.press(2.5)
        ok, more, _ = heard(board, at, ["siren", "training"], 20)
        check("ボタンの長押しで，音の確認が鳴る", ok, more)

        if "1" in parts:
            for key in "12364":
                at, began = board.mark(), time.monotonic()
                try_wifi.act(system, key)
                t, _ = board.wait(r"^@sound", 10, at)
                ok, more, gaps = heard(board, at, alarm(key), 40)
                check(f"警報{key}の音が，保存した音とぴったり同じ", ok and not gaps, more + f"，送ってから{t - began:.2f}秒で鳴り始め")
            check("鳴っている間，赤が点滅する", board.blinks(RED, 2) >= 3)
            check("鳴ったことがパソコンに届く", until(lambda: status() == "waiting", 15))
            at = board.mark()
            board.press(2.4)
            check("退避のボタンが，パソコンに届く", until(lambda: status() == "safe", 15))
            # 途中で止めた警報の音の記録が，先に出ることがある
            check("届いたら「安否登録が完了しました」と流れる", until(lambda: finished(board, at), 15))
            at = board.mark()
            time.sleep(5)
            check("退避のあとは鳴らない", not board.find(r"^@sound", at))
            try_wifi.act(system, "0")
            time.sleep(2)
            # 地震は，無事と集合の2回に分けて押す
            try_wifi.act(system, "1")
            until(lambda: status() == "waiting", 15)
            at = board.mark()
            board.press(2.4)
            check("地震の1回目のボタンは，「無事．集合は未確認」になる", until(lambda: status() == "going", 15))
            at = board.mark()                          # ここまでに，途中で止めた警報の音の記録が出ている
            ok, more, gaps = heard(board, at, ["next"], 20)
            check("すぐに，集合の案内が流れる", ok and not gaps, more)
            at = board.mark()
            time.sleep(6)
            red, green = (len(board.find(rf"^@pin {pin} 1", at)) for pin in (RED, GREEN))
            check("黄色(赤と緑)が点滅する", red >= 4 and green >= 4, f"赤{red}回，緑{green}回")
            ok, more, gaps = heard(board, at, ["next"], 30)
            check("集合のボタンを押すまで，案内をくり返す", ok and not gaps, more)
            at = board.mark()
            board.press(2.4)
            check("2回目のボタンで，集合を確認になる", until(lambda: status() == "safe", 15))
            check("2回目が届いたら，完了の声が流れる", until(lambda: finished(board, at), 15))
            time.sleep(1)
            at = board.mark()
            time.sleep(18)
            red, green = (len(board.find(rf"^@pin {pin} 1", at)) for pin in (RED, GREEN))
            check("緑だけが点滅し，案内は止まる", green >= 10 and not red and not board.find(r"^@sound", at), f"赤{red}回，緑{green}回")
            try_wifi.act(system, "0")
            time.sleep(2)
            at = board.mark()
            try_wifi.act(system, "5")
            ok, more, gaps = heard(board, at, ["chime", "lead", "kind5"], 30)
            check("帰還命令の音が，保存した音とぴったり同じ", ok and not gaps, more)
            for name, order, names in (("避難の指示は，サイレン，理由，行動，ボタンの順", (p.GATHER, 3), ["siren", "lead", "r3", "kind7", "out"]),
                                       ("理由なしの避難の指示", (p.HIGH_GROUND, 1), ["siren", "lead", "kind2", "out"]),
                                       ("作業の中止は，チャイムで始まる", (p.ASK, 8), ["chime", "lead", "r8", "kind4", "ask"]),
                                       ("帰還にも理由を付ける", (p.RETURN, 2), ["chime", "lead", "r2", "kind5"])):
                at = board.mark()
                system.order(True, *order)
                ok, more, gaps = heard(board, at, names, 40)
                check(name, ok and not gaps, more)
            at = board.mark()
            try_wifi.act(system, "0")
            time.sleep(4)
            at = board.mark()
            time.sleep(4)
            check("終わりの合図で止まる", not board.find(r"^@sound", at))

        # ---- 更新
        def put(name, note=""):
            """管理者が配信し，現場の画面が見つける．"""
            publish.make([os.path.join(files, name)], note, folder, feed)
            with system.updates.lock:
                os.makedirs(os.path.join(folder, "updates"), exist_ok=True)
                for old in os.listdir(os.path.join(folder, "updates")):
                    os.remove(os.path.join(folder, "updates", old))
            system.updates.ask()
            return until(lambda: "受け取り" in system.updates.state()["checked"], 20)

        def renew(seconds):
            at = board.mark()
            system.updates.start()
            done = until(lambda: not system.updates.state()["busy"], seconds)
            return at, done, row()

        version = lambda: int(re.search(r"version=(\d+)", register.ask(board, "show"))[1])  # noqa: E731
        if "2" in parts:
            check("端末の版が，つながるとすぐ画面に出る", row()["text"] == "版1", row()["text"])
            check("配信がないうちは，画面に出ない", not system.updates.state()["available"])
            found = put("v2_0.bin", "音を大きくしました")
            u = system.updates.state()
            check("配信すると，画面に「アップデートがあります」と出る", found and u["available"] and u["newest"] == 2 and u["note"] == "音を大きくしました", u["checked"])
            true_find, other = system.updates.find, tempfile.mkdtemp(dir=folder)
            publish.make_key(other)                       # 別の鍵で署名した，偽の指示
            system.updates.find = lambda: {b: (i, publish.sign(i, other)) for b, (i, _) in true_find().items()}
            _, done, r = renew(60)
            system.updates.find = true_find
            check("別の鍵で署名した更新を，端末が断る", done and not r["ok"] and "署名" in r["text"] and version() == 1, r["text"])
            check("失敗のライト(紫)がつく", board.blinks(RED, 4.2) >= 1 and board.blinks(BLUE, 4.2) >= 1)

            board.line.sendall(b"!usb 0\n!battery 3650\n")
            _, done, r = renew(60)
            board.line.sendall(b"!usb 1\n!battery 4000\n")
            check("電池が少ないと始めない", done and not r["ok"] and "電池" in r["text"], r["text"])

            # 送っている途中に警報
            at = board.mark()
            system.updates.start()
            until(lambda: (system.updates.now or {}).get("percent", 0) >= 10, 60)
            white = board.find(rf"^@pin {GREEN} 1", at)
            went, began = (system.updates.now or {}).get("percent"), time.monotonic()
            at = board.mark()
            try_wifi.act(system, "1")
            t, _ = board.wait(r"^@sound", 10, at)
            ok, more, gaps = heard(board, at, alarm(1), 40)
            check("更新の途中でも，警報が先に鳴る", ok and not gaps, f"{went}%のところで警報，{t - began:.2f}秒で鳴り始め，" + more)
            until(lambda: not system.updates.state()["busy"], 60)
            check("更新は中止され，前のソフトのまま", "警報" in row()["text"] and version() == 1, row()["text"])
            try_wifi.act(system, "0")
            time.sleep(3)

            at, done, r = renew(150)
            check("正しい更新が入り，新しいソフトで動く", done and r["ok"] and version() == 2, r["text"])
            check("更新の途中のライト(白)が点滅した", len(board.find(rf"^@pin {GREEN} 1", at)) >= 2 or bool(white))
            check("成功のライト(緑の速い点滅)がつく", board.blinks(GREEN, 2) >= 5)
            at = board.mark()
            try_wifi.act(system, "2")
            ok, more, gaps = heard(board, at, alarm(3), 40)      # 版2は，この声だけを替えてある
            check("更新で，流れる声が新しいものに替わる", ok and not gaps, more)
            board.press(2.4)
            check("更新したあとも，ボタンが届く", until(lambda: status() == "safe", 15))
            try_wifi.act(system, "0")
            time.sleep(3)
            _, done, r = renew(60)
            check("同じ版は，もう一度送らない", done and r["ok"] and "もう新しい" in r["text"], r["text"])

        if "3" in parts:
            put("v3_1.bin")
            at, done, r = renew(200)
            crashed = board.find(r"abort\(\) was called", at)
            check("起動してすぐ止まるソフトは，前のソフトに戻る", done and not r["ok"] and len(crashed) == 1 and version() == 2, r["text"])
            check("戻ったときも，失敗のライト(紫)がつく", board.blinks(RED, 4.2) >= 1 and board.blinks(BLUE, 4.2) >= 1)
            put("v4_2.bin")
            at, done, r = renew(200)
            check("つながらなくなるソフトは，前のソフトに戻る", done and not r["ok"] and version() == 2, r["text"])
            at = board.mark()
            try_wifi.act(system, "3")
            ok, more, gaps = heard(board, at, alarm(3), 40)
            check("戻ったあとも，警報が正しく鳴る", ok and not gaps, more)
            try_wifi.act(system, "0")

            # 更新の途中で電源が切れた
            if "v5_0.bin" in os.listdir(files) and put("v5_0.bin"):
                time.sleep(3)
                system.updates.start()
                cut = until(lambda: (system.updates.now or {}).get("percent", 0) >= 50, 60)
                board.stop()
                old, board = board, Board(qemu, flash, folder, os.path.join(files, f"log{parts}.txt"))
                until(lambda: not system.updates.state()["busy"], 90)
                check("更新の途中で電源が切れても，前のソフトで起動する", cut and version() == 2, row()["text"])
                time.sleep(3)
                at = board.mark()
                try_wifi.act(system, "4")
                ok, more, gaps = heard(board, at, alarm(4), 40)
                check("そのあとも，警報が正しく鳴る", ok and not gaps, more)
                try_wifi.act(system, "0")
                time.sleep(3)
                _, done, r = renew(150)
                check("もう一度更新すると，入る", done and r["ok"] and version() == 5, r["text"])
                board.text[:0] = old.text
        if "7" in parts:                                  # ほかの言葉の声を，画面から書き込む
            def flasher(_, data, at=0):
                """esptoolの代わり．線を抜き，フラッシュメモリーに書いて，起動し直す．"""
                nonlocal board
                board.stop()
                with open(flash, "r+b") as f:
                    f.seek(at)
                    f.write(data)
                board = Board(qemu, flash, folder, os.path.join(files, f"log{parts}.txt"))
                board.wait(r"^@i2s", 30)
            other = os.path.join(folder, "other")         # 日本語の声の順を入れ替えた，仮の言葉
            os.makedirs(os.path.join(folder, "updates", "voices"))
            os.makedirs(other)
            names = languages.CLIPS
            clips = {}
            for n, m in zip(names, names[1:] + names[:1]):
                shutil.copy(os.path.join(VOICE, m + ".opus"), os.path.join(other, n + ".opus"))
                with open(os.path.join(other, n + ".opus"), "rb") as f:
                    clips[n] = f.read()
            data = languages.pack("vi", clips)
            with open(os.path.join(folder, "updates", "voices", "vi.voice"), "wb") as f:
                f.write(data)
            system.usb.voices.list = {"vi": dict(size=len(data), sha256=hashlib.sha256(data).hexdigest())}
            system.usb.ports, system.usb.opener, system.usb.flash = lambda: ["usb"], lambda _: contextlib.nullcontext(board), flasher
            speaks = lambda: register.ask(board, "show").split("voice=")[1]  # noqa: E731

            def rings(title, folder_):
                until(lambda: system.link.lan_heard.get(1, -1) > began, 40)
                at = board.mark()
                try_wifi.act(system, "1")
                ok, more, gaps = heard(board, at, alarm(1), 40, folder_)
                check(title, ok and not gaps, more)
                try_wifi.act(system, "0")
                time.sleep(3)
            check("はじめは日本語", speaks() == "ja", speaks())
            began = system.link.clock()
            system.usb.voice("vi")
            check("画面から，ほかの言葉の声を書き込める", speaks() == languages.spoken(data) and system.hub.voices == {1: "vi"}, speaks())
            rings("警報が，その言葉で鳴る", other)
            broken = bytearray(data)
            broken[-1] ^= 1
            for title, bad in (("声が1ビット壊れていたら，まるごと使わない", bytes(broken)), ("書いている途中で抜けたら，使わない", data[:len(data) // 2] + b"\xff" * (len(data) - len(data) // 2))):
                flasher("", bad, languages.AT)
                check(title, speaks() == "ja", speaks())
            began = system.link.clock()
            system.usb.voice("vi")
            system.usb.voice("ja")
            check("日本語に戻せる", speaks() == "ja" and system.hub.voices == {1: "ja"}, speaks())
            rings("戻したあと，警報が日本語で鳴る", VOICE)
        if "4" in parts:
            people = lambda: system.hub.state()["people"][0]  # noqa: E731
            # 音を送れない
            board.line.sendall(b"!sound 1\n")
            at = board.mark()
            try_wifi.act(system, "1")
            check("音を送れないと，画面に「音が出ません」と出る", until(lambda: "音が出ません" in (people()["fault"] or ""), 15), people()["fault"] or "出ない")
            check("そのあいだも，振動と赤の光で知らせる", board.blinks(AMP, 8) >= 2 and board.blinks(RED, 2) >= 3)
            board.press(2.4)
            check("音が出なくても，ボタンは届く", until(lambda: status() == "going", 15))
            try_wifi.act(system, "0")
            time.sleep(2)
            board.line.sendall(b"!sound 0\n")
            at = board.mark()
            board.press(2.5)
            ok, more, _ = heard(board, at, ["siren", "training"], 20)
            check("直ると，音が出て，画面の表示も消える", ok and until(lambda: not people()["fault"], 20), more)
            # 音の処理が固まる
            board.line.sendall(b"!sound 2\n")
            time.sleep(1)
            at = board.mark()
            try_wifi.act(system, "2")
            restarted = until(lambda: board.find(r"^@restart", at), 20)
            check("音の処理が固まると，自動で起動し直す", restarted)
            ok, more, _ = heard(board, board.mark(), alarm(2), 90)
            check("起動し直したあと，同じ警報をもう一度鳴らす", ok, more)
            try_wifi.act(system, "0")
            time.sleep(3)
            # 衛星を受信できない
            system.link.blind = lambda: True
            at = board.mark()
            check("基地局が衛星を受信できないと，端末が青になる", until(lambda: board.find(rf"^@pin {BLUE} 1", at), 150))
            check("2回震えて知らせる", until(lambda: len(board.find(rf"^@pin {AMP} 1", at)) >= 2, 30))
            system.link.blind = lambda: False
            at = board.mark()
            green = until(lambda: board.find(rf"^@pin {GREEN} 1", at), 190)
            at = board.mark()
            time.sleep(12)
            check("受信が戻ると，青が消えて緑になる", green and not board.find(rf"^@pin {BLUE} 1", at))
        if "5" in parts:
            people = lambda: system.hub.state()["people"][0]  # noqa: E731
            register.write(board, dict(lora=1))
            at = board.mark()
            register.ask(board, "restart")
            board.wait(r"^@wifi ssid", 30, at)
            time.sleep(25)
            check("LoRaの無線機が動いていれば，故障と出ない", not people()["fault"], people()["fault"] or "なし")
            board.line.sendall(b"!lora 0\n")
            at = board.mark()
            check("使っている途中でLoRaが止まると，画面に出る", until(lambda: "LoRa" in (people()["fault"] or ""), 50), people()["fault"] or "出ない")
            check("端末も青になる", until(lambda: board.find(rf"^@pin {BLUE} 1", at), 15))
            at = board.mark()
            try_wifi.act(system, "3")
            ok, more, gaps = heard(board, at, alarm(3), 40)
            check("LoRaが止まっていても，Wi-Fiで届いた警報は正しく鳴る", ok and not gaps, more)
            try_wifi.act(system, "0")
            board.line.sendall(b"!lora 1\n")
            check("直ると，画面の表示が消える", until(lambda: not people()["fault"], 50))
        bad = board.find(r"^@bad|Guru|panic|assert|WDT|Backtrace|Brownout")
        room = [int(m[1]) for _, m in board.find(r"^@audio .* stack=(\d+)", 0)]
        if room:
            check("音の処理のメモリーが足りている", min(room) >= 2048, f"余りは最も少ないときで{min(room)}バイト")
        check("異常な止まり方がない(わざと壊したソフトを除く)", not bad and len(board.find(r"abort\(\) was called")) == ("3" in parts), f"記録{len(board.text)}行" + "".join("，" + m.string[:80] for _, m in bad[:3]))
    except Exception:
        if board.stalled():
            raise Stalled from None
        raise
    finally:
        board.stop()
    print(f"\n{'すべて合格' if not failed else f'不合格 {len(failed)}件: ' + '，'.join(failed)}")
    return bool(failed)


if __name__ == "__main__":
    try:
        sys.exit(main(*sys.argv[1:4]))
    except (Exception, KeyboardInterrupt) as e:
        stall = isinstance(e, Stalled) or bool(boards and boards[-1].stalled())
        for b in boards:
            b.stop()
        if not stall:
            raise
        print("⏸ 仮想のマイコンの側の不具合で止まった．この回は数えず，やり直す", flush=True)
        sys.exit(3)
