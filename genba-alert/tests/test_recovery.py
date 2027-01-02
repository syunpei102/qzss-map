"""再起動，故障，保存の失敗が起きても，警報と画面が正しく続くこと．品質レビューで見つかった不具合の再発を防ぐ．"""
import os
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, ".."), HERE]

import main as alarm
import protocol as p
import site_model
from alert_rules import Alert
from base_link import BaseLink, Counter, first_number
from dashboard import Hub
from site_radio import E220
from test_site_radio import FakeE220

KEY = site_model.KEY
NEAR = [(30, 0), (0, 40), (50, 20)]


@unittest.skipUnless(site_model.core(), "Cコンパイラーがない")
class DeviceRestart(unittest.TestCase):
    def test_terminal_restarted_during_alert_rings_again_and_can_confirm(self):
        site = site_model.Site(NEAR)
        site.link.start(p.HIGH_GROUND, "地震")
        site.run(10)
        self.assertEqual(site.status(1), "waiting")
        site.boot(1)
        before = len(site.rang(1))
        site.run(75)
        self.assertGreater(len(site.rang(1)), before)
        site.hold(1)
        site.run(15)
        self.assertEqual(site.status(1), "safe")

    def test_confirmed_terminal_stays_quiet_after_restart(self):
        site = site_model.Site(NEAR)
        site.link.start(p.HIGH_GROUND, "地震")
        site.run(10)
        site.hold(1)
        site.run(15)
        site.boot(1)
        before = len(site.rang(1))
        site.run(130)
        self.assertEqual((len(site.rang(1)), site.status(1)), (before, "safe"))

    def test_finished_alert_never_rings_after_restart(self):
        site = site_model.Site(NEAR)
        site.link.start(p.QUAKE, "地震")
        site.run(10)
        site.link.end()
        site.run(10)
        site.boot(1)
        before = len(site.rang(1))
        site.run(60)
        self.assertEqual(len(site.rang(1)), before)

    def test_relay_restarted_during_alert_keeps_relaying(self):
        # 端末1は，中継機を通さないと基地局に届かない
        site = site_model.Site([(700, 0)], relays=[(350, 0)], lan=False, wall={("base", 1): 60})
        site.link.start(p.HIGH_GROUND, "地震")
        site.run(12)
        site.boot(201)
        site.run(80)
        site.hold(1)
        site.run(80)
        self.assertEqual(site.status(1), "safe")

    def test_terminal_ahead_of_the_base_still_gets_the_alert(self):
        site = site_model.Site(NEAR)
        site.nodes[1].saved = (0, 300)
        site.boot(1)
        site.run(20)                     # はじめのつながり確認で，基地局が番号を合わせる
        site.link.start(p.QUAKE, "地震")
        site.run(10)
        self.assertTrue(site.rang(1))
        self.assertEqual(site.status(1), "waiting")

    def test_new_terminal_accepts_any_number(self):
        site = site_model.Site(NEAR)
        site.link.counter.alert = 40000
        site.link.start(p.QUAKE, "地震")
        site.run(10)
        self.assertTrue(site.rang(1))


class BaseRestart(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = os.path.join(folder.name, "alert.json")
        self.radio, self.now = mock.Mock(), 1000.0

    def link(self):
        hub = Hub({1: "a", 2: "b"}, {"基地局": (0, 0)}, clock=lambda: self.now)
        return BaseLink(hub, self.radio, mock.Mock(), KEY, 1, Counter(), lambda: self.now, path=self.path)

    def test_alert_and_confirmations_survive(self):
        quake = Alert("eew|1", 2, "地震です", regions=("甲",), info=(("規模", "M6.0"),))
        first = self.link()
        first.on_alert(quake)
        first._reply(1, 1, 5, p.R_SAFE, 90, -60, b"\xff" * 6, "基地局")
        self.now = 5.0                                   # 時計は起動のたびに変わる
        again = self.link()
        self.assertTrue(again.resume())
        state = again.hub.state()
        self.assertEqual((state["alert"]["title"], [x["code"] for x in state["people"]]), ("地震です", ["going", "silent"]))
        self.assertEqual(state["alert"]["info"], [["規模", "M6.0"]])
        first = again
        first._reply(1, 1, 6, p.R_SAFE | p.R_THERE, 90, -60, b"\xff" * 6, "基地局")
        again = self.link()
        self.assertTrue(again.resume())
        self.assertEqual([x["code"] for x in again.hub.state()["people"]], ["safe", "silent"])
        self.radio.send.reset_mock()
        again.tick()                                     # すぐに，まだの人だけ呼ぶ
        body = p.unseal(KEY, 1, self.radio.send.call_args_list[0].args[0]).body
        self.assertEqual((body[0], body[-1]), (1, 0b10))
        again.on_alert(quake)                            # 衛星は同じ通報をくり返す
        self.assertEqual(again.active["number"], 1)
        again.end()
        self.assertFalse(os.path.exists(self.path))
        self.assertFalse(self.link().resume())

    def test_return_order_survives_and_gives_way_to_disasters(self):
        first = self.link()
        first.order()
        first.on_alert(Alert("training|eew|1", 2, "訓練", training=True))
        self.assertEqual(first.active["kind"], p.RETURN)          # 訓練は，本当の命令を消さない
        again = self.link()
        self.assertTrue(again.resume())
        self.assertTrue(again.hub.state()["alert"]["returning"])
        again.on_alert(Alert("weather|1|", 2, "大雨"))
        self.assertEqual(again.active["kind"], p.ASK)
        self.assertFalse(again.hub.state()["alert"]["returning"])

    def test_order_with_a_reason_survives_a_restart(self):
        first = self.link()
        first.order(p.HIGH_GROUND, 3)
        again = self.link()
        self.assertTrue(again.resume())
        alert = again.hub.state()["alert"]
        self.assertEqual((alert["word"], alert["info"]), ("避難", [["理由", "川の増水"], ["指示", "高い所へ避難"]]))
        self.radio.send.reset_mock()
        again.tick()
        body = p.unseal(KEY, 1, self.radio.send.call_args_list[0].args[0]).body
        self.assertEqual((body[2], body[3] >> p.REASON), (p.HIGH_GROUND, 3))

    def test_which_order_or_disaster_wins(self):
        def after(*steps):
            link = self.link()
            for step in steps:
                link.on_alert(step) if isinstance(step, Alert) else link.order(*step)
            return link.active["kind"], link.active["reason"]
        quake, rain = Alert("eew|1", 2, "地震"), Alert("weather|1|", 2, "大雨")
        self.assertEqual(after((p.GATHER, 7), quake), (p.QUAKE, 0))
        self.assertEqual(after((p.GATHER, 7), rain), (p.GATHER, 7))       # 「責任者に確認」では，避難の指示を消さない
        self.assertEqual(after((p.ASK, 5), rain), (p.ASK, 0))
        self.assertEqual(after(rain, (p.GATHER, 2)), (p.GATHER, 2))       # 責任者が確かめて，避難に替える
        self.assertEqual(after((p.ASK, 5), (p.GATHER, 5)), (p.GATHER, 5))
        for steps in ((quake, (p.GATHER, 2)), (rain, (p.RETURN, 1)), (quake, (p.GATHER, 2, True)), ((p.GATHER, 2), (p.GATHER, 2, True)),
                      ((p.QUAKE, 1),), ((p.GATHER, 0),), ((p.GATHER, 9),), (("7", 1),), ((p.GATHER, True),)):
            with self.subTest(steps), self.assertRaises(ValueError):
                after(*steps)

    def test_return_order_replaces_a_drill(self):
        link = self.link()
        link.on_alert(Alert("training|eew|1", 2, "訓練", training=True))
        link.order()
        self.assertEqual((link.active["kind"], link.active["training"]), (p.RETURN, False))

    def test_old_or_broken_record_is_not_resumed(self):
        self.link().on_alert(Alert("eew|1", 2, "地震です"))
        with mock.patch("base_link.time.time", return_value=time.time() + 8000):
            self.assertFalse(self.link().resume())
        for text in ("", "[]", "{\"elapsed\": \"x\"}"):
            with open(self.path, "w") as f:
                f.write(text)
            self.assertFalse(self.link().resume())

    def test_alert_is_sent_even_if_nothing_can_be_saved(self):
        with tempfile.TemporaryDirectory() as folder:
            counter = Counter(os.path.join(folder, "ない", "radio.json"))
        link = self.link()
        link.counter, link.path = counter, "/ない/alert.json"
        link.on_alert(Alert("eew|1", 2, "地震です"))
        self.assertTrue(self.radio.send.called)
        self.assertFalse(counter.ok)

    def test_new_card_starts_above_what_devices_remember(self):
        with tempfile.TemporaryDirectory() as folder:
            counter = Counter(os.path.join(folder, "radio.json"))
        self.assertGreater(counter.ctr, 10_000_000)
        self.assertGreater(first_number(2_000_000_000), first_number(1_900_000_000))
        self.assertGreater(counter.alert, 0)

    def test_jalert_is_not_hidden_by_a_tsunami(self):
        link = self.link()
        link.on_alert(Alert("tsunami|", 2, "津波"))
        link.on_alert(Alert("eew|9", 2, "余震"))
        self.assertEqual(link.active["kind"], p.HIGH_GROUND)
        link.on_alert(Alert("jalert|x|", 2, "Jアラート"))
        self.assertEqual(link.active["kind"], p.ASK)

    def test_calls_wait_until_all_replies_can_arrive(self):
        spots = {"基地局": (0, 0), **{f"中継{i}": (0, 0) for i in range(8)}}
        hub = Hub({i: str(i) for i in range(1, 51)}, spots, clock=lambda: self.now)
        link = BaseLink(hub, self.radio, mock.Mock(), KEY, 1, Counter(), lambda: self.now)
        link.on_alert(Alert("eew|1", 2, "地震"))
        self.now += 70
        self.assertEqual(hub.call_due(), [])
        self.now += 40
        self.assertEqual(len(hub.call_due()), 50)


class Trouble(unittest.TestCase):
    def test_screen_says_when_the_satellite_is_lost(self):
        now = [0.0]
        hub = Hub({1: "a"}, {"基地局": (0, 0)}, clock=lambda: now[0])
        self.assertTrue(hub.state()["satellite"]["lost"])
        hub.satellite_seen()
        self.assertEqual(hub.state()["satellite"], dict(age=0, lost=False))
        now[0] = 301
        self.assertTrue(hub.state()["satellite"]["lost"])

    def test_receiver_settings_are_sent_again(self):
        now, port = [0.0], mock.MagicMock()

        def read(_):
            now[0] += 1
            if now[0] > 200:
                raise KeyboardInterrupt
            return b"x"
        port.read.side_effect, port.in_waiting = read, 0
        app = alarm.App({}, mock.Mock(), clock=lambda: now[0])
        with mock.patch.object(alarm, "candidate_ports", return_value=["x"]), \
                mock.patch.object(alarm, "open_receiver", return_value=(port, alarm.receiver.StreamFramer(), [])), \
                mock.patch.object(alarm.time, "monotonic", lambda: now[0]), self.assertRaises(KeyboardInterrupt):
            alarm.receive_forever(app, "x", 9600)
        self.assertEqual(port.write.call_count, 6)      # 60秒ごとに，2つの設定を3回

    def test_dead_radio_is_noticed(self):
        now, chip = [0.0], FakeE220()
        radio = E220(None, chip, 5, chip, lambda: now[0], lambda s: now.__setitem__(0, now[0] + s))
        radio.start()
        now[0] += 601
        radio.step()                                     # 答えるので，続ける
        chip.write = lambda data: None
        now[0] += 601
        with self.assertRaises(OSError):
            radio.step()

    def test_hung_program_stops_telling_systemd(self):
        now = [0.0]
        app = alarm.App({}, mock.Mock(), clock=lambda: now[0])
        self.assertTrue(app.alive())
        now[0] = 100
        self.assertFalse(app.alive())
        app.moved_at = None
        self.assertTrue(app.alive())


if __name__ == "__main__":
    unittest.main()
