"""端末のソフトの配信と更新．端末の側は，仮想のマイコンを使う firmware/qemu_test/run.py で確かめる．"""
import os
import shutil
import socket
import struct
import sys
import tempfile
import threading
import time
import types
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..")]
import publish  # noqa: E402
import update  # noqa: E402


def firmware(version, board=2, size=5000):
    data = bytearray(os.urandom(size))
    data[0] = 0xE9
    struct.pack_into("<4I", data, update.MARK_AT, update.MAGIC, board, version, 0)
    return bytes(data)


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


class UpdateTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.admin, self.home, self.feed = (os.path.join(folder.name, n) for n in ("admin", "home", "feed"))
        for f in (self.admin, self.home, self.feed):
            os.makedirs(f)
        publish.make_key(self.admin)
        with open(os.path.join(self.home, "release.pub"), "w") as f:      # 現場に渡すのは公開鍵だけ
            f.write(update.public_key(self.admin))
        web = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory=self.feed))
        threading.Thread(target=web.serve_forever, daemon=True).start()
        self.addCleanup(web.server_close)
        self.addCleanup(web.shutdown)
        self.now, self.sent = 100.0, []
        self.link = types.SimpleNamespace(active=None, lan=types.SimpleNamespace(known={}), on_version=None, hub=types.SimpleNamespace(names={1: "甲", 2: "乙"}),
                                          tell_update=lambda n, body=b"": self.sent.append((n, body)))
        self.up = update.Updater(self.link, self.home, 0, f"http://127.0.0.1:{web.server_port}/latest.json", "127.0.0.1", lambda: self.now)
        self.addCleanup(self.up.sock.close)

    def release(self, version, note="", board=2):
        path = os.path.join(self.admin, "new.bin")
        data = firmware(version, board)
        with open(path, "wb") as f:
            f.write(data)
        publish.make([path], note, self.admin, self.feed)
        return data

    def text(self, n):
        return next(r["text"] for r in self.up.state()["rows"] if r["id"] == n)

    def test_news_appears_only_when_a_terminal_is_older(self):
        self.up.look()
        self.assertEqual(self.up.state()["checked"], "配信はまだありません")
        self.release(2, "音を直した")
        self.up.look()
        self.assertFalse(self.up.state()["available"])       # 版の分かる端末が，まだない
        self.link.on_version(1, 2, 1, update.IDLE, 0)
        s = self.up.state()
        self.assertEqual((s["available"], s["newest"], s["note"]), (True, 2, "音を直した"))
        self.link.on_version(1, 2, 2, update.IDLE, 0)
        self.assertFalse(self.up.state()["available"])
        self.up.look()
        self.assertEqual(self.up.state()["checked"], "新しい配信はありません")

    def test_changed_or_foreign_files_are_not_used(self):
        self.release(2)
        name = os.path.join(self.feed, "terminal-2-v2.bin")
        with open(name, "r+b") as f:
            f.seek(4000)
            f.write(b"xx")
        self.up.look()
        self.assertEqual(self.up.find(), {})
        self.assertIn("署名", self.up.checked)
        other = os.path.join(self.admin, "other")
        os.makedirs(other)
        publish.make_key(other)
        with open(os.path.join(self.admin, "x.bin"), "wb") as f:
            f.write(firmware(3))
        publish.make([os.path.join(self.admin, "x.bin")], "", other, self.feed)      # 別の人の鍵
        self.up.look()
        self.assertEqual(self.up.find(), {})
        with open(os.path.join(self.feed, "latest.json"), "w") as f:
            f.write('{"files":[{"board":2,"version":4,"sign":"00"}]}')
        self.up.look()                                         # 止まらない
        with open(os.path.join(self.feed, "latest.json"), "w") as f:
            f.write("[]")
        self.up.look()
        self.assertEqual(self.up.find(), {})

    def test_first_software_for_a_blank_terminal(self):
        app, boot = firmware(4), b"\xe9" + bytes(update.APP_AT - 1)
        path = os.path.join(self.admin, "whole.bin")
        with open(path, "wb") as f:
            f.write(boot + app)
        self.assertRaisesRegex(ValueError, "ソフトがありません", self.up.first, 2)
        publish.make([path], "", self.admin, self.feed)
        self.assertEqual(self.up.first(2), (4, boot + app))     # サーバーから取ってくる
        self.assertEqual(self.up.find()[2][0].version, 4)       # 無線の更新にも同じものを使える
        self.assertRaises(ValueError, self.up.first, 1)
        kept = os.path.join(self.up.images_at, "terminal-2-v4.boot")
        self.up.feed = ""
        with open(kept, "r+b") as f:                           # 起動の部分だけ変えられた
            f.seek(100)
            f.write(b"x")
        self.assertRaises(ValueError, self.up.first, 2)
        self.up.kit = [path, "/ない"]                           # ネットがなければ，一式に入っているもの
        self.assertEqual(self.up.first(2), (4, boot + app))

    def test_bad_first_part_on_the_server_is_not_used(self):
        path = os.path.join(self.admin, "whole.bin")
        with open(path, "wb") as f:
            f.write(b"\xe9" + bytes(update.APP_AT - 1) + firmware(4))
        publish.make([path], "", self.admin, self.feed)
        with open(os.path.join(self.feed, "terminal-2-v4.boot"), "r+b") as f:
            f.seek(100)
            f.write(b"x")
        self.assertRaises(ValueError, self.up.first, 2)
        self.assertIn("署名", self.up.checked)
        self.assertEqual(self.up.find(), {})

    def test_files_can_be_carried_by_hand_and_are_served(self):
        data = self.release(5)
        os.makedirs(self.up.images_at)
        for end in (".bin", ".json"):
            shutil.copy(os.path.join(self.feed, "terminal-2-v5" + end), self.up.images_at)
        self.up.start()
        threading.Thread(target=self.up._serve_forever, daemon=True).start()
        for want, size in ((update.Image(2, 5, data).sha, len(data)), (bytes(32), 0)):
            with socket.create_connection(self.up.sock.getsockname(), 5) as s:
                s.sendall(want)
                got = b""
                while part := s.recv(65536):
                    got += part
            self.assertEqual(len(got), size)

    def test_one_by_one_and_stops_at_the_first_failure(self):
        self.release(2)
        self.up.look()
        self.up.start()
        self.up.tick()
        self.assertEqual(self.sent[-1], (1, b""))
        self.link.on_version(1, 2, 1, update.IDLE, 0)
        self.up.tick()
        self.assertEqual((self.sent[-1][0], len(self.sent[-1][1])), (1, 39 + 64))
        self.assertRaises(ValueError, self.up.start)
        self.link.on_version(1, 2, 1, update.LOADING, 40)
        self.assertEqual((self.text(1), self.text(2)), ("送っています 40%", "順番を待っています"))
        self.link.on_version(1, 2, 1, update.WRITTEN, 0)
        self.link.on_version(1, 2, 2, update.PROVING, 0)       # まだ成功と言わない
        self.assertTrue(self.up.state()["busy"])
        self.link.on_version(1, 2, 1, update.FAILED, 10)       # 前のソフトに戻った
        self.assertIn("戻りました", self.text(1))
        self.assertIn("まだ更新していません", self.text(2))
        self.assertFalse(self.up.state()["busy"])

    def test_one_terminal_can_be_chosen_and_others_wait_their_turn(self):
        self.release(2)
        self.up.look()
        self.assertRaises(ValueError, self.up.start, [9])
        self.up.start([2])
        self.up.tick()
        self.assertEqual([n for n, _ in self.sent], [2])
        self.assertRaises(ValueError, self.up.start, [2])       # 同じ端末を2回押した
        self.up.start([1])
        self.assertEqual((self.up.queue, self.text(1)), ([1], "順番を待っています"))
        self.link.on_version(2, 2, 2, update.IDLE, 0)
        self.up.tick()
        self.up.tick()
        self.assertEqual(self.sent[-1][0], 1)

    def test_base_asks_the_version_after_its_own_restart(self):
        self.link.lan.known = {1 - 200: ("10.0.0.2", 47100), 3: ("10.0.0.3", 47100)}     # 端末1番と中継機3番
        for _ in range(3):
            self.up.tick()
        self.assertEqual(self.sent, [(1, b"")])
        self.link.on_version(1, 2, 1, update.IDLE, 0)
        self.now += 100
        self.up.tick()
        self.assertEqual(len(self.sent), 1)

    def test_update_never_blocks_an_alert(self):
        """更新の処理が何をしていても，警報の側は待たされない(互いに待ち合って止まったことがある)．"""
        from base_link import BaseLink, Counter
        from dashboard import Hub
        import protocol as p
        quiet = types.SimpleNamespace(send=lambda *a: None, people=lambda *a: None, known={})
        link = BaseLink(Hub({1: "甲"}, {"基地局": (0, 0)}), quiet, quiet, bytes(16), 1, Counter(), time.monotonic)
        up = update.Updater(link, self.home, 0, "", "127.0.0.1")
        self.addCleanup(up.sock.close)
        done = threading.Event()

        def alert():
            link.receive(p.seal(bytes(16), p.VERSION, 1, 1, 1, struct.pack("<BHBB", 2, 1, 0, 0)), relay=1 - p.RELAY)
            link.start(p.QUAKE, "試験")
            done.set()
        with up.lock:                                          # 更新の処理が，鍵を持ったまま止まっている
            threading.Thread(target=alert, daemon=True).start()
            self.assertTrue(done.wait(5))
        self.assertEqual(up.state()["rows"][0]["version"], 1)

    def test_silent_terminal_and_alert(self):
        self.release(2)
        self.up.look()
        self.up.start()
        self.up.tick()
        self.now += 46
        self.up.tick()
        self.assertIn("答えがありません", self.text(1))
        self.link.active = {"kind": 1}
        self.assertRaises(ValueError, self.up.start)

    def test_wrong_files_are_refused_by_the_publisher(self):
        path = os.path.join(self.admin, "x.bin")
        with open(path, "wb") as f:
            f.write(b"\xe9" + bytes(5000))
        self.assertRaises(ValueError, publish.make, [path], "", self.admin, self.feed)
        self.assertEqual(os.stat(os.path.join(self.admin, "release.key")).st_mode & 0o77, 0)

    def test_address_must_be_https(self):
        self.up.feed = "http://example.com/latest.json"
        self.up.look()
        self.assertIn("https", self.up.checked)


if __name__ == "__main__":
    unittest.main()
