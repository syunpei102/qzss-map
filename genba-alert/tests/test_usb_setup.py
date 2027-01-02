"""管理画面から，USBでつないだ端末にWi-Fiを書き込む．端末の代わりに，同じ答え方をする作り物のUSBを使う．"""
import contextlib
import functools
import hashlib
import hmac
import json
import os
import sys
import tempfile
import time
import unittest
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock
import urllib.error
import urllib.request
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..")]
import protocol as p  # noqa: E402
import languages  # noqa: E402
import register  # noqa: E402
import usb_setup  # noqa: E402
import try_wifi  # noqa: E402
from site_radio import Lan  # noqa: E402


class FakeUsb:
    """settings.c と同じ答え方をする端末．"""
    in_waiting = 0

    def __init__(self):
        self.has = dict(site="0", id="0", channel="0", wifi_channel="1", ssid="", lora="1")
        self.voice = "ja"                                       # Noneは，声を替えられない前のソフト
        self.got, self.out, self.restarts, self.blank = [], b"", 0, False

    def write(self, data):
        line = data.decode().rstrip("\n")
        if self.blank:
            return
        if line == "show":
            h = self.has
            mark = hmac.new(bytes.fromhex(h.get("key", "00" * 16)), b"mark", hashlib.sha256).hexdigest()[:4]
            ready = int("key" in h and h["id"] != "0")
            self.out = (f"site={h['site']} id={h['id']} channel={h['channel']} wifi_channel={h['wifi_channel']} key={mark} ssid={h['ssid']} "
                        f"lora={h['lora']} battery=80% ready={ready} version=1{" voice=" + self.voice if self.voice else ""}\r\n").encode()
            return
        if line == "restart":
            self.restarts += 1
        else:
            _, name, value = line.split(" ", 2)
            self.has[name] = value
            self.got.append(name)
        self.out = b"ok\r\n"

    def read(self, _):
        out, self.out = self.out, b""
        return out


class UsbSetupTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        register.make_keys(self.folder)
        with open(os.path.join(self.folder, "release.pub"), "w") as f:
            f.write("ab" * 64)
        lan = Lan(port=0, host="127.0.0.1", everyone="127.0.0.1")
        self.addCleanup(lan.sock.close)
        self.system = try_wifi.make_system(screen=0, lan=lan, folder=self.folder, home=self.folder)
        self.addCleanup(self.system.server.server_close)
        self.addCleanup(self.system.server.shutdown)
        threading.Thread(target=self.system.server.serve_forever, daemon=True).start()
        self.device, self.found = FakeUsb(), ["usb"]
        self.usb = self.system.usb
        self.usb.ports, self.usb.opener = lambda: self.found, lambda _: contextlib.nullcontext(self.device)

    def post(self, headers=None, **body):
        r = urllib.request.Request(f"http://127.0.0.1:{self.system.server.server_port}/api/wifi", json.dumps(body).encode(),
                                   {"X-Pin": ""} if headers is None else headers)
        try:
            with urllib.request.urlopen(r, timeout=10) as a:
                return a.status, json.load(a)
        except urllib.error.HTTPError as e:
            return e.code, json.load(e)

    def save(self, **more):
        return self.post(**dict(dict(do="save", number=1, ssid="現場 2F", password="pass word#1", lora=False), **more))

    def test_new_terminal_then_only_wifi_is_changed(self):
        code, t = self.post(do="look")
        self.assertEqual((code, t["same"], t["number"], t["lora"]), (200, False, None, False))
        self.assertEqual(self.save()[0], 200)
        h = self.device.has
        self.assertEqual((h["id"], h["ssid"], h["password"], h["lora"], h["update_key"]), ("1", "現場 2F", "pass word#1", "0", "ab" * 64))
        self.assertEqual(bytes.fromhex(h["key"]), self.system.link.key)
        self.assertEqual(self.device.restarts, 1)
        self.assertEqual(self.post(do="look")[1]["number"], 1)
        self.device.got.clear()                                 # 同じ端末なら，鍵や電文の番号は書き直さない
        self.assertEqual(self.save(ssid="別のWi-Fi")[0], 200)
        self.assertEqual(self.device.got, ["channel", "wifi_channel", "update_key", "ssid", "password", "lora"])

    def test_password_is_never_shown_or_kept(self):
        self.save()
        screen = json.dumps([self.system.hub.state(), self.usb.state(), self.post(do="look")[1]], ensure_ascii=False)
        self.assertNotIn("pass word#1", screen)
        for root, _, files in os.walk(self.folder):
            for name in files:
                with open(os.path.join(root, name), "rb") as f:
                    self.assertNotIn(b"pass word#1", f.read())

    def test_joined_only_after_wifi_message_from_the_restarted_terminal(self):
        self.save()
        link, now = self.system.link, time.monotonic()
        self.assertFalse(self.usb.state()["joined"])
        link.lan_heard[1] = now                                 # 再起動の前の電文
        self.assertFalse(self.usb.state()["joined"])
        self.usb.clock = lambda: now + 200
        self.assertTrue(self.usb.state()["late"])
        link.clock = lambda: now + 5
        beat = p.seal(link.key, p.BEAT, 1, 1, 1, bytes(8))
        self.assertTrue(link.receive(beat, relay=1 - p.RELAY))
        self.assertTrue(self.usb.state()["joined"])

    def test_bad_input_and_wrong_moment_are_refused_without_writing(self):
        for more in (dict(ssid=""), dict(ssid="あ" * 11), dict(ssid="a\nset id 9"), dict(password="short"), dict(password="a" * 64), dict(password="12345678\nx"),
                     dict(password="ぱすわーどです"), dict(number=0), dict(number=97), dict(number=True), dict(lora="1"), dict(ssid=5)):
            with self.subTest(more):
                self.assertEqual(self.save(**more)[0], 400)
        for found, word in (([], "見つかりません"), (["a", "b"], "1台だけ")):
            self.found = found
            self.assertIn(word, self.save()[1]["error"])
        self.found = ["usb"]
        self.system.link.start(p.QUAKE, "試験")
        self.assertIn("警報", self.save()[1]["error"])
        self.system.link.end()
        self.assertEqual(self.device.got, [])

    def test_number_in_use_is_refused_and_new_number_appears(self):
        self.system.hub.terminal_seen(1, 80)
        self.assertIn("ほかの端末が使っています", self.save()[1]["error"])
        self.assertEqual(self.save(number=2)[0], 200)
        self.assertEqual([x["name"] for x in self.system.hub.state()["people"]], ["試作機1", "端末2"])
        self.assertEqual(self.system.link.highest, 2)
        self.usb.new = None                                     # 本番は，登録した番号だけ
        self.assertIn("登録されていません", self.save(number=5)[1]["error"])

    def test_add_rename_and_remove_survive_a_restart(self):
        for name in ("", " ", "あ" * 21, "甲:乙", "a\x00b", 5, "試作機1"):
            self.assertEqual(self.save(number=2, name=name)[0], 400, name)
        self.assertEqual(self.device.got, [])                   # 名前が使えないときは，端末にも書かない
        self.assertEqual(self.save(number=3, name=" A班　山田 ")[0], 200)
        self.system.hub.terminals.clear()
        self.assertEqual(self.save(number=1, name="B班 佐藤")[0], 200)

        def again():
            lan = Lan(port=0, host="127.0.0.1", everyone="127.0.0.1")
            self.addCleanup(lan.sock.close)
            system = try_wifi.make_system(screen=0, lan=lan, folder=self.folder, home=self.folder)
            self.addCleanup(system.server.server_close)
            return system
        self.assertEqual(again().hub.names, {1: "B班 佐藤", 3: "A班 山田"})
        self.assertEqual(again().link.highest, 3)
        self.system.link.start(p.QUAKE, "試験")
        self.assertEqual(self.post(do="remove", number=1)[0], 400)      # 警報の間に，確認の対象から消さない
        self.system.link.end()
        self.assertEqual(self.post(do="remove", number=9)[0], 400)
        self.assertEqual(self.post(do="remove", number=1)[0], 200)
        self.assertEqual((self.system.hub.names, again().hub.names), ({3: "A班 山田"},) * 2)

    def test_other_pages_cannot_write(self):
        self.assertEqual(self.post(headers={}, do="look")[0], 403)
        self.assertEqual(self.post(headers={"X-Pin": "", "Host": "evil.example"}, do="look")[0], 403)

    def test_only_the_screen_of_this_machine_can_write(self):
        self.system.server.RequestHandlerClass._here = lambda _: False      # LANのほかの機械から開いた
        code, answer = self.save()
        self.assertEqual((code, self.device.got), (403, []))
        self.assertIn("この画面を動かしている機械", answer["error"])

    def blank(self):
        """まだソフトのない端末をつなぐ．書き込むと，答えるようになる．"""
        self.device.blank, self.flashed = True, []
        ask = register.ask
        patch = mock.patch.object(register, "ask", lambda port, line, seconds=3: ask(port, line, .05))
        patch.start()
        self.addCleanup(patch.stop)

        def flash(port, whole):
            self.flashed.append((port, whole, self.usb.state()["step"]))
            self.device.blank = False
        self.usb.flash, self.usb.first = flash, lambda board: (3, b"soft%d" % board)

    def test_blank_terminal_gets_software_then_number(self):
        self.blank()
        t = self.post(do="look")[1]
        self.assertEqual((t["blank"], t["boards"], t["number"]), (True, [[2, "試作の端末"]], None))
        self.assertEqual(self.save()[0], 400)                   # 画面で知らせる前に，勝手に消して書かない
        self.assertEqual(self.save(board=1)[0], 400)            # 選べない種類
        self.assertEqual(self.flashed, [])
        self.assertEqual(self.save(board=2, name="A班 山田")[0], 200)
        self.assertEqual([f[:2] for f in self.flashed], [("usb", b"soft2")])
        self.assertIn("ソフトを入れています", self.flashed[0][2])
        self.assertEqual((self.device.has["id"], self.device.restarts, self.usb.state()["step"]), ("1", 1, ""))
        self.assertEqual(bytes.fromhex(self.device.has["key"]), self.system.link.key)
        self.assertEqual(self.system.hub.names[1], "A班 山田")
        self.assertEqual(self.save(board=2)[0], 200)            # もう動いている端末には，ソフトを書き直さない
        self.assertEqual(len(self.flashed), 1)

    def test_failed_software_leaves_nothing_registered(self):
        self.blank()

        def none(_):
            raise ValueError("はじめての端末に入れるソフトがありません")
        good, self.usb.first = self.usb.first, none
        self.assertIn("ソフトがありません", self.save(number=2, board=2, name="乙")[1]["error"])

        def alarm(board):
            self.system.link.start(p.QUAKE, "試験")
            return good(board)
        self.usb.first = alarm                                  # 取ってくる間に警報が来た
        self.assertIn("警報", self.save(number=2, board=2, name="乙")[1]["error"])
        self.system.link.end()
        self.assertEqual((self.flashed, self.device.got, 2 in self.system.hub.names, self.usb.state()["step"]), ([], [], False, ""))

    def test_screen_notices_the_cable(self):
        self.usb.clock = lambda: self.now
        for self.now, self.found, want in ((100, [], 0), (101, ["usb"], 0), (103, ["usb"], 1), (106, [], 0)):
            self.assertEqual(self.usb.state()["plugged"], want)

    def test_writing_tool_is_called_and_its_failures_are_told(self):
        def run(args, **_):
            self.assertEqual(args[1:3] + args[-3:-1], ["-m", "esptool", "write_flash", "0x0"])
            with open(args[-1], "rb") as f:
                self.assertEqual(f.read(), b"whole")
            return mock.Mock(returncode=self.code, stdout=self.said)
        with mock.patch.object(usb_setup.subprocess, "run", run):
            self.code, self.said = 0, b""
            usb_setup.flash("usb", b"whole")
            self.code = 2
            self.assertRaisesRegex(ValueError, "BOOT", usb_setup.flash, "usb", b"whole")
            self.said = b"No module named esptool"
            self.assertRaisesRegex(ValueError, "pip install", usb_setup.flash, "usb", b"whole")

    def speaks(self):
        """声のサーバーと，声を書ける端末．"""
        self.shelf = os.path.join(self.folder, "shelf")
        os.makedirs(self.shelf)
        self.pack = languages.pack("vi", {n: bytes([i + 1]) * (i + 5) for i, n in enumerate(languages.CLIPS)})
        self.put(self.pack)
        handler = functools.partial(type("Quiet", (SimpleHTTPRequestHandler,), dict(log_message=lambda *_: None)), directory=self.shelf)
        web = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=web.serve_forever, daemon=True).start()
        self.addCleanup(web.server_close)
        self.addCleanup(web.shutdown)
        self.usb.voices.server = f"http://127.0.0.1:{web.server_port}/"
        self.usb.voices.list = {"vi": dict(size=len(self.pack), sha256=hashlib.sha256(self.pack).hexdigest())}
        self.wrote = []

        def flash(port, data, at=0):
            self.wrote.append((data, at, self.usb.state()["step"]))
            self.device.voice = "ja" if data == languages.BLANK else languages.spoken(data)
        self.usb.flash = flash
        patch = mock.patch.object(usb_setup.time, "sleep", lambda _: None)
        patch.start()
        self.addCleanup(patch.stop)

    def put(self, data):
        with open(os.path.join(self.shelf, "vi.voice"), "wb") as f:
            f.write(data)

    def voice_of(self, number=1):
        return next(x["voice"] for x in self.system.hub.state()["people"] if x["id"] == number)

    def test_voice_comes_from_the_server_and_can_go_back(self):
        self.speaks()
        self.assertEqual([v[0] for v in self.usb.state()["voices"]], ["ja", "vi"])
        self.assertEqual(self.save(voice="vi")[0], 200)
        self.assertEqual([w[:2] for w in self.wrote], [(self.pack, languages.AT)])
        self.assertIn("声を入れています", self.wrote[0][2])
        self.assertEqual((self.voice_of(), self.usb.state()["step"]), ("vi", ""))
        self.assertEqual(self.save(voice="vi")[0], 200)
        self.assertEqual(len(self.wrote), 1)                    # もう入っている声は，書き直さない
        self.device.got.clear()
        self.assertEqual(self.post(do="voice", voice="ja")[0], 200)
        self.assertEqual((self.wrote[-1][0], self.voice_of(), self.device.got), (languages.BLANK, "ja", []))     # 名前とWi-Fiには触らない
        os.remove(os.path.join(self.shelf, "vi.voice"))         # 一度取った声は，ネットがなくても使える
        self.assertEqual(self.post(do="voice", voice="vi")[0], 200)
        lan = Lan(port=0, host="127.0.0.1", everyone="127.0.0.1")
        self.addCleanup(lan.sock.close)
        again = try_wifi.make_system(screen=0, lan=lan, folder=self.folder, home=self.folder)
        self.addCleanup(again.server.server_close)
        self.assertEqual(again.hub.voices, {1: "vi"})
        self.system.register(1, None)
        self.assertEqual(self.system.hub.voices, {})            # 外した番号を次に使う人へ，前の言葉を引き継がない

    def test_wrong_voice_is_never_written(self):
        self.speaks()
        for bad in (self.pack[:-1], self.pack[:-1] + b"x", b""):
            self.put(bad)
            code, answer = self.save(voice="vi")
            self.assertEqual((code, self.wrote, self.device.got), (400, [], []))
            self.assertIn("使いません", answer["error"])
        os.remove(os.path.join(self.shelf, "vi.voice"))
        self.assertIn("見つかりません", self.save(voice="vi")[1]["error"])
        self.usb.voices.server = "http://127.0.0.1:9/"
        self.assertIn("インターネット", self.save(voice="vi")[1]["error"])
        self.usb.voices.server = "http://example.invalid/"
        self.assertIn("https", self.save(voice="vi")[1]["error"])
        self.assertEqual(self.save(voice="../x")[0], 400)
        self.assertEqual(self.device.got, [])

    def test_voice_troubles_are_told(self):
        self.speaks()
        self.assertIn("登録されていない", self.post(do="voice", voice="vi")[1]["error"])
        self.device.voice = None                                # 前のソフト
        self.assertIn("ソフトは古く", self.save(voice="vi")[1]["error"])
        self.device.voice = "ja"
        good, self.usb.flash = self.usb.flash, lambda *_: None  # 書いたのに，端末が読めない
        self.assertIn("日本語で鳴ります", self.post(do="voice", voice="vi")[1]["error"])
        self.assertEqual((self.voice_of(), self.usb.state()["step"]), ("ja", ""))
        self.usb.flash = good
        self.system.link.start(p.QUAKE, "試験")
        self.assertIn("警報", self.post(do="voice", voice="vi")[1]["error"])
        self.system.link.end()
        self.assertEqual(self.wrote, [])

    def test_unplugged_while_writing(self):
        self.device.write = lambda _: (_ for _ in ()).throw(OSError("gone"))
        self.assertIn("挿し直して", self.save()[1]["error"])


if __name__ == "__main__":
    unittest.main()
