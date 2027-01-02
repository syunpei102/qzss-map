import json
import os
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
import urllib.error
import urllib.request
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))

import main as alarm
import office
import orders
import protocol as p
import register
import site_radio
from alert_rules import Alert
from base_link import BaseLink, Counter
from dashboard import Hub, make_server
from site_radio import E220, SiteSystem

KEY = bytes(range(16))


class FakeE220:
    """説明書どおりに答える，無線機の代わり．"""

    def __init__(self, registers=bytes(9)):
        self.registers, self.out, self.level, self.sent, self.writes = bytearray(registers), b"", (0, 0), [], 0

    def mode(self, m0, m1):
        self.level = (m0, m1)

    def idle(self):
        return True

    def reset_input_buffer(self):
        self.out = b""

    def flush(self):
        pass

    def read(self, size):
        data, self.out = self.out[:size], self.out[size:]
        return data

    def write(self, data):
        if self.level != (1, 1):
            self.sent.append((bytes(data), self.level))
            return
        kind, at, size = data[:3]
        if kind == 0xC0:
            self.registers[at:at + size] = data[3:]
            self.writes += 1
        self.out = bytes((0xC1, at, size)) + bytes(self.registers[at:at + size])


class RadioTest(unittest.TestCase):
    def radio(self, chip):
        now = [0.0]
        radio = E220(None, chip, 5, chip, lambda: now[0], lambda s: now.__setitem__(0, now[0] + s))
        return radio, now

    def test_settings_are_written_only_when_different(self):
        chip = FakeE220()
        radio, _ = self.radio(chip)
        radio.start()
        self.assertEqual((chip.registers[:6], chip.writes, chip.level), (b"\xff\xff\x70\x01\x05\x81", 1, (0, 0)))
        radio.start()
        self.assertEqual(chip.writes, 1)

    def test_no_answer_is_an_error(self):
        chip = FakeE220()
        chip.write = lambda data: None
        with self.assertRaises(OSError):
            self.radio(chip)[0].start()

    def test_wake_up_mode_and_strength_byte(self):
        chip = FakeE220()
        radio, now = self.radio(chip)
        radio.start()
        radio.send(b"alert", True)
        radio.send(b"ack", False)
        radio.step(), radio.step()
        self.assertEqual(chip.sent, [(b"alert", (1, 0)), (b"ack", (0, 0))])
        self.assertEqual(chip.level, (0, 0))
        chip.out = b"hel"
        self.assertIsNone(radio.step())
        chip.out = b"lo" + bytes((256 - 97,))
        now[0] += .005
        self.assertIsNone(radio.step())
        now[0] += .02
        self.assertEqual(radio.step(), (b"hello", -97))


class PriorityTest(unittest.TestCase):
    def test_which_alert_replaces_which(self):
        now = [0.0]
        hub = Hub({1: "a"}, {"基地局": (0, 0)}, clock=lambda: now[0])
        link = BaseLink(hub, mock.Mock(), mock.Mock(), KEY, 1, Counter(), lambda: now[0])
        quake, level = Alert("eew|1", 2, "地震"), Alert("intensity|1|5強|", 2, "震度")
        wave, flood = Alert("tsunami|", 2, "津波", regions=("甲", "乙")), Alert("flood|川|", 2, "洪水")

        def kind(alert):
            link.on_alert(alert)
            return link.active and (link.active["number"], link.active["kind"])
        self.assertIsNone(kind(Alert("weather|", 1, "注意")))
        self.assertEqual(kind(quake), (1, p.QUAKE))
        self.assertEqual(kind(level), (1, p.QUAKE))
        self.assertEqual(kind(wave), (2, p.HIGH_GROUND))
        self.assertEqual(kind(flood), (2, p.HIGH_GROUND))
        self.assertEqual(kind(Alert("eew|2", 2, "余震")), (2, p.HIGH_GROUND))
        self.assertEqual(kind(Alert("tsunami|", 2, "", clear=True, regions=("甲",))), (2, p.HIGH_GROUND))
        self.assertIsNone(kind(Alert("tsunami|", 2, "", clear=True, regions=("甲", "乙"))))


class SystemTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        register.make_keys(self.folder)

    def test_terminals_are_told_when_the_satellite_is_lost(self):
        system = SiteSystem(self.config(), mock.Mock(), mock.Mock(), self.folder)
        self.assertFalse(system.link.blind())                  # 受信機を使わない試作では，いつも正常
        with mock.patch("site_radio.time.monotonic", return_value=1000.0):
            system.watch_satellite()
        for now, seen, blind in ((1100, None, False), (1400, None, True), (1400, 1390, False), (1700, 1390, True)):
            system.hub.satellite_at = seen
            with mock.patch("site_radio.time.monotonic", return_value=float(now)):
                self.assertEqual(system.link.blind(), blind, (now, seen))

    def config(self):
        config = alarm.load_config(os.path.join(HERE, "..", "config.example.toml"))
        config["terminals"].update(screen_port=0, relays=[dict(name="資材置場", place=[40, 30])])
        return config

    def test_keys_are_private_and_never_replaced(self):
        path = os.path.join(self.folder, "radio.key")
        before = open(path).read()
        register.make_keys(self.folder)
        self.assertEqual(open(path).read(), before)
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)

    def test_example_config_starts_and_alert_is_sent(self):
        radio, lan = mock.Mock(), mock.Mock()
        radio.step.return_value = None
        lan.receive_forever.return_value = None
        system = SiteSystem(self.config(), radio, lan, self.folder)
        self.addCleanup(system.server.server_close)
        system.on_alert(Alert("eew|1", 2, "緊急地震速報です。"))
        frame, wake = radio.send.call_args.args
        self.assertTrue(wake)
        opened = p.unseal(system.link.key, 1, frame)
        self.assertEqual((opened.type, opened.body[2]), (p.ALERT, p.QUAKE))
        self.assertEqual(lan.send.call_args.args[1], 1)

    def test_return_order_is_broadcast_until_a_disaster(self):
        system = SiteSystem(self.config(), mock.Mock(), mock.Mock(), self.folder)
        self.addCleanup(system.server.server_close)
        system.announcer = mock.Mock()
        system.order(True)
        system.order(True)
        self.assertEqual(system.announcer.order.call_args_list, [mock.call("緊急の連絡です。作業を止めて、事務所へ戻ってください。", False)])
        system.order(False)
        system.order(True, p.SLOPE_RIVER, 3, True)
        self.assertEqual(system.announcer.order.call_args, mock.call("これは訓練です。緊急の連絡です。川の水が増えています。すぐに作業を止めて、崖や斜面から離れ、川にも近づかないでください。", True))
        system.order(True, p.SLOPE_RIVER, 3)
        for kind in orders.ACTIONS:
            for reason in orders.REASONS:
                for sentence in orders.office_text(kind, reason).split("。")[:-1]:
                    self.assertIn(sentence + "。", alarm.FIXED_SENTENCES)
        system.on_alert(Alert("eew|1", 2, "緊急地震速報です。"))
        self.assertEqual(system.announcer.order.call_args, mock.call(None))
        with self.assertRaises(ValueError):
            system.order(True)

    def test_radio_trouble_never_stops_the_speaker(self):
        radio, announcer = mock.Mock(), mock.Mock()
        radio.send.side_effect = OSError("抜けた")
        system = SiteSystem(self.config(), radio, mock.Mock(), self.folder)
        self.addCleanup(system.server.server_close)
        app = alarm.App({"alarm": {"training": True}}, announcer, terminals=system)
        app.on_sentence(alarm.TESTS["jalert"])
        self.assertTrue(announcer.submit.called)

    def test_bad_settings_are_refused(self):
        for change in (dict(site=0), dict(channel=15), dict(screen_lan=True), dict(names={"97": "x"})):
            config = self.config()
            config["terminals"].update(change)
            with self.assertRaises(ValueError):
                SiteSystem(config, mock.Mock(), mock.Mock(), self.folder)


class LanTest(unittest.TestCase):
    def lan(self, path=None):
        lan = site_radio.Lan(port=0, host="127.0.0.1", everyone="127.0.0.1", path=path)
        self.addCleanup(lan.sock.close)
        return lan

    def test_failed_sending_is_remembered_until_it_works(self):
        lan = self.lan()
        real, lan.sock = lan.sock, mock.Mock()
        lan.sock.sendto.side_effect = OSError("no route")
        lan.people(b"x")
        self.assertIn("no route", lan.failed)
        lan.sock, lan.everyone = real, real.getsockname()
        lan.people(b"x")
        self.assertIsNone(lan.failed)

    def test_terminal_places_survive_a_restart_and_odd_frames_do_not_stop_receiving(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "lan.json")
            lan, link = self.lan(path), mock.Mock()
            link.receive.side_effect = [ValueError("odd"), True]
            threading.Thread(target=lan.receive_forever, args=(link,), daemon=True).start()
            other = self.lan()
            for _ in range(2):
                other.sock.sendto(bytes((0x14, 1, 3, 0)), lan.sock.getsockname())
            until = time.monotonic() + 3
            while not os.path.exists(path) and time.monotonic() < until:
                time.sleep(.01)
            self.assertEqual(self.lan(path).known, {3 - p.RELAY: other.sock.getsockname()})


class RegisterTest(unittest.TestCase):
    def test_values_are_written_and_errors_are_noticed(self):
        port = mock.Mock(in_waiting=0)
        port.read.side_effect = [b"o", b"k\r\n", b"error\r\n"]
        register.write(port, dict(site=1))
        self.assertEqual(port.write.call_args.args[0], b"set site 1\n")
        with self.assertRaises(ValueError):
            register.write(port, dict(id=400))


class OfficeTest(unittest.TestCase):
    def setUp(self):
        self.hub = Hub({1: "山田", 2: "佐藤"}, {"基地局": (0, 0)}, clock=time.monotonic)
        self.hub.start_alert(1, "地震")
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        register.make_keys(self.folder)
        self.now = [time.time()]
        self.mirror = office.Mirror(office.read_key(os.path.join(self.folder, "office.key")), lambda: self.now[0])
        self.server = make_server(self.mirror, port=0, pin="123456", base=office.OfficeHandler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.root = f"http://127.0.0.1:{self.server.server_port}"

    def uploader(self, **more):
        return office.Uploader(self.hub, dict(url=self.root + "/api/report", **more), self.folder)

    def get(self, pin="123456"):
        with urllib.request.urlopen(urllib.request.Request(self.root + "/api/state", headers={"X-Pin": pin})) as r:
            return json.load(r)

    def test_office_sees_the_site_and_how_old_it_is(self):
        self.assertIsNone(self.get()["office"]["age"])
        self.uploader().send()
        state = self.get()
        self.assertEqual((state["alert"]["title"], state["people"][0]["name"], state["office"]["age"]), ("地震", "山田", 0))
        self.now[0] += 300
        state = self.get()
        self.assertEqual((state["office"]["age"], state["alert"]["elapsed"]), (300, 300))
        self.now[0] += office.KEEP_S
        self.assertEqual(self.get()["people"], [])

    def test_wrong_signature_replay_and_missing_pin_are_refused(self):
        up = self.uploader()
        body = up.body()
        self.assertFalse(self.mirror.accept(body, "x"))
        self.assertTrue(self.mirror.accept(body, office.sign(up.key, body)))
        self.assertFalse(self.mirror.accept(body, office.sign(up.key, body)))
        with self.assertRaises(urllib.error.HTTPError) as e:
            self.get(pin="")
        self.assertEqual(e.exception.code, 401)
        e.exception.close()

    def test_wrong_pins_from_one_place_do_not_lock_out_others(self):
        def code(pin, source):
            r = urllib.request.Request(self.root + "/api/state", headers={"X-Pin": pin, "X-Forwarded-For": source})
            try:
                with urllib.request.urlopen(r) as a:
                    return a.status
            except urllib.error.HTTPError as e:
                with e:
                    return e.code
        self.assertEqual([code("000000", "203.0.113.1") for _ in range(6)], [401] * 5 + [429])
        self.assertEqual(code("123456", "203.0.113.1"), 429)
        self.assertEqual(code("123456", "203.0.113.1, 203.0.113.2"), 200)

    def test_names_can_stay_on_site(self):
        up = self.uploader(names=False)
        up.updates = self.updates()
        self.assertNotIn("山田", up.body().decode())

    def updates(self):
        return SimpleNamespace(state=lambda: dict(busy=False, available=True, newest=2, rows=[dict(id=1, name="山田", text="版1", newer=True)]))

    def test_office_sees_updates_but_cannot_start_them(self):
        self.assertIsNone(self.get()["updates"])
        up = self.uploader()
        up.updates = self.updates()
        up.send()
        self.assertEqual((self.get()["updates"]["newest"], self.get()["updates"]["rows"][0]["name"]), (2, "山田"))
        with self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(urllib.request.Request(self.root + "/api/update", b'{"do":"start"}', {"X-Pin": "123456"}))
        self.assertEqual(e.exception.code, 404)
        e.exception.close()

    def test_browsers_are_told_to_stay_on_https(self):
        for proto, told in (("https", True), ("http", False)):
            with urllib.request.urlopen(urllib.request.Request(self.root + "/", headers={"X-Forwarded-Proto": proto})) as page:
                self.assertEqual("Strict-Transport-Security" in page.headers, told)

    def test_only_https_is_used(self):
        with self.assertRaises(ValueError):
            office.Uploader(self.hub, dict(url="http://example.com/api/report"), self.folder)


if __name__ == "__main__":
    unittest.main()
