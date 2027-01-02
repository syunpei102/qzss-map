import math
import os
import random
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..")]

import orders
import protocol as p
import site_model
from alert_rules import Alert
from base_link import Counter, terminal_kind
from site_model import KEY, SITE, Node, Site


class ProtocolTest(unittest.TestCase):
    def test_changed_or_foreign_frames_are_refused(self):
        data = p.seal(KEY, p.BEAT, SITE, 3, 9, b"\x50\x00")
        self.assertEqual(p.unseal(KEY, SITE, data), p.Frame(p.BEAT, 3, 9, b"\x50\x00"))
        self.assertIsNone(p.unseal(KEY[::-1], SITE, data))
        self.assertIsNone(p.unseal(KEY, SITE + 1, data))
        for i in range(len(data)):
            self.assertIsNone(p.unseal(KEY, SITE, data[:i] + bytes((data[i] ^ 1,)) + data[i + 1:]))

    def test_window_drops_repeats_but_accepts_small_disorder(self):
        window = p.Window()
        self.assertEqual([window.fresh(n) for n in (5, 7, 6, 6, 7, 5, 100, 60, 99)],
                         [True, True, True, False, False, False, True, False, True])

    def test_counter_never_goes_back_after_power_loss(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "state.json")
            first = Counter(path)
            last, alert = [first.next() for _ in range(300)][-1], first.next_alert()
            again = Counter(path)
            self.assertGreater(again.next(), last)
            self.assertEqual(again.next_alert(), alert + 1)

    def test_terminal_kinds(self):
        for key, text, kind in (("eew|1", "", p.QUAKE), ("training|tsunami|", "", p.HIGH_GROUND),
                                ("flood|川|", "", p.SLOPE_RIVER), ("weather|1|", "斜面や沢から離れてください。", p.SLOPE_RIVER),
                                ("volcano|x|", "", p.ASK)):
            self.assertEqual(terminal_kind(Alert(key, 2, text)), kind)


@unittest.skipUnless(site_model.core(), "Cコンパイラーがない")
class SiteTest(unittest.TestCase):
    """端末と中継機に入れるCのソフトを，作り物の電波で動かす．"""

    def crowd(self, n, spread=250, seed=2):
        rng = random.Random(seed)
        return [(rng.uniform(-spread, spread), rng.uniform(-spread, spread)) for _ in range(n)]

    def test_everyone_rings_once_and_replies_without_a_relay(self):
        site = Site(self.crowd(50))
        site.run(30)
        site.link.start(p.QUAKE, "地震")
        at = site.now
        site.run(4)
        self.assertTrue(all(len(site.rang(i)) == 1 and site.rang(i)[0] - at < 2 for i in range(1, 51)))
        site.run(20)
        self.assertEqual({site.status(i) for i in range(1, 51)}, {"waiting"})
        site.run(60)
        self.assertTrue(all(len(site.rang(i)) == 1 for i in range(1, 51)))

    def test_button_reaches_base_and_terminal_learns_it(self):
        site = Site([(100, 0), (150, 0), (-90, 20)])
        site.run(20)
        site.link.start(p.HIGH_GROUND, "津波")
        site.run(12)
        site.hold(2)
        self.assertEqual(site.status(2), "waiting")
        site.run(6)
        self.assertEqual([site.status(i) for i in (1, 2, 3)], ["waiting", "safe", "waiting"])
        self.assertEqual(site.nodes[2].shown[-1][1:3], (3, p.HIGH_GROUND))   # TM_SAFE_OK

    def test_quake_needs_two_presses(self):
        for lan in (True, False):
            with self.subTest(lan=lan):
                site = self.far(lan=lan)
                site.run(70)
                site.link.start(p.QUAKE, "地震")
                site.run(15)
                site.hold(4)
                site.run(15)
                self.assertEqual((site.status(4), site.nodes[4].shown[-1][1]), ("going", 3))    # TM_SAFE_OK
                site.hold(1)
                site.run(5)
                site.hold(1)                                     # 続けて押しても，集合にはならない
                site.run(330)                                    # 集合がまだの人も呼ぶ回(5分ごと)をはさんでも，変わらない
                self.assertEqual([site.status(i) for i in (1, 4)], ["going", "going"])
                self.assertEqual([site.nodes[i].shown[-1][1] for i in (1, 4)], [3, 3])
                self.assertEqual(len(site.rang(4)), 1)
                site.hold(4)
                site.run(15)
                self.assertEqual((site.status(4), site.nodes[4].shown[-1][1]), ("safe", 5))     # TM_THERE_OK
                site.run(330)
                self.assertEqual((site.status(4), site.nodes[4].shown[-1][1]), ("safe", 5))

    def test_terminal_restarted_on_the_way_still_has_to_press_at_the_meeting_place(self):
        site = Site([(100, 0), (150, 0)])
        site.run(20)
        site.link.start(p.QUAKE, "地震")
        site.run(12)
        site.hold(1)
        site.run(6)
        site.boot(1)
        site.run(70)
        self.assertEqual((site.status(1), site.nodes[1].shown[-1][1]), ("going", 3))
        site.hold(1)
        site.run(20)
        self.assertEqual((site.status(1), site.nodes[1].shown[-1][1]), ("safe", 5))

    def test_those_at_the_meeting_place_are_never_called_again(self):
        site = Site([(100, 0), (150, 0), (200, 0)])
        site.run(20)
        site.link.start(p.QUAKE, "地震")
        site.run(12)
        site.hold(1)
        site.hold(2)
        site.run(15)
        site.hold(1)
        site.run(20)
        self.assertEqual([site.status(i) for i in (1, 2, 3)], ["safe", "going", "waiting"])
        with mock.patch.object(p, "alert_body", wraps=p.alert_body) as sent:
            site.run(900)
        called = [set(c.args[6]) for c in sent.call_args_list]
        self.assertTrue(any(2 in c for c in called) and any(3 in c for c in called))     # まだの人は呼ぶ
        self.assertFalse(any(1 in c for c in called))
        self.assertEqual((site.status(1), site.nodes[1].shown[-1][1]), ("safe", 5))

    def test_lost_answer_at_the_meeting_place_is_recovered(self):
        site = Site([(100, 0), (150, 0)])
        site.run(20)
        site.link.start(p.QUAKE, "地震")
        site.run(12)
        site.hold(1)
        site.run(15)
        site.lora_up = False
        site.hold(1)
        site.run(40)
        self.assertEqual((site.status(1), site.nodes[1].shown[-1][1]), ("going", 4))            # 送れていない．TM_THERE_WAIT
        site.lora_up = True
        site.run(320)
        self.assertEqual((site.status(1), site.nodes[1].shown[-1][1]), ("safe", 5))

    def test_relay_passes_both_lists_for_96_people(self):
        site = self.far(lan=False)
        site.run(70)
        site.link.highest = p.MAX_TERMINALS
        site.link.start(p.QUAKE, "地震")
        site.run(15)
        site.hold(4)
        site.run(15)
        self.assertEqual(site.nodes[4].shown[-1][1], 3)
        site.hold(4)
        site.run(15)
        self.assertEqual(site.nodes[4].shown[-1][1], 5)

    def test_return_order_rings_replies_and_ends(self):
        for lan in (True, False):
            with self.subTest(lan=lan):
                site = self.far(lan=lan)
                site.run(70)
                self.assertTrue(site.link.order())
                self.assertFalse(site.link.order())       # 二度押しでは出し直さない
                site.run(20)
                self.assertEqual({site.nodes[i].shown[-1][1:3] for i in (1, 2, 3, 4)}, {(1, p.RETURN)})
                self.assertEqual({site.status(i) for i in (1, 2, 3, 4)}, {"waiting"})
                site.hold(4)
                site.run(12)
                self.assertEqual(site.status(4), "safe")
                site.link.end_order()
                site.run(15)
                self.assertEqual({site.nodes[i].shown[-1][1] for i in (1, 2, 3, 4)}, {0})

    def test_every_order_reaches_the_terminals_with_its_reason(self):
        for lan in (True, False):
            site = self.far(lan=lan)
            site.run(70)
            for kind in orders.ACTIONS:
                for reason in (1, 8):
                    if kind == p.HIGH_GROUND and reason == 8:
                        continue
                    with self.subTest(lan=lan, kind=kind, reason=reason):
                        self.assertTrue(site.link.order(kind, reason))
                        site.run(20)
                        self.assertEqual({(site.nodes[i].shown[-1][1:3], site.lib.reason(site.nodes[i].device)) for i in (1, 2, 3, 4)}, {((1, kind), reason)})
            site.link.end_order()
            site.run(15)
            self.assertEqual({site.nodes[i].shown[-1][1] for i in (1, 2, 3, 4)}, {0})

    def test_high_ground_is_refused_when_it_is_dangerous(self):
        for reason in orders.REASONS:
            if reason in (1, 2, 3, 4):
                orders.check(p.HIGH_GROUND, reason)
            else:                                         # 火災，雷，強風，熱中症
                self.assertRaises(ValueError, orders.check, p.HIGH_GROUND, reason)
                orders.check(p.ASK, reason)
                orders.check(p.GATHER, reason)

    def test_missed_order_is_learned_with_its_reason(self):
        site = Site([(20, 0)])
        site.lora_up = False
        site.link.order(p.GATHER, 7)
        site.run(20)
        site.join(1)
        site.run(10)
        self.assertEqual((site.nodes[1].shown[-1][2], site.lib.reason(site.nodes[1].device)), (p.GATHER, 7))

    def test_disaster_replaces_a_return_order_even_for_those_back(self):
        site = self.far()
        site.run(70)
        site.link.order()
        site.run(15)
        site.hold(1)
        site.run(10)
        site.link.on_alert(Alert("eew|1", 2, "地震です"))
        site.run(10)
        self.assertEqual({site.nodes[i].shown[-1][1:3] for i in (1, 2, 3, 4)}, {(1, p.QUAKE)})
        self.assertEqual(site.status(1), "waiting")
        for job in (site.link.order, site.link.end_order):
            with self.assertRaises(ValueError):
                job()
        self.assertEqual(site.link.active["kind"], p.QUAKE)

    def test_button_before_the_reply_turn_is_carried_by_it(self):
        site = Site(self.crowd(40))
        site.run(20)
        site.link.start(p.HIGH_GROUND, "地震")
        site.run(3)
        for i in range(1, 41):
            site.hold(i)
        site.run(30)
        self.assertEqual({site.status(i) for i in range(1, 41)}, {"safe"})
        self.assertTrue(all(site.nodes[i].shown[-1][1] == 3 for i in range(1, 41)))

    def far(self, **more):
        """基地局の電波が直接は届かない2人(3，4)と，間に中継機がある現場．"""
        return Site([(60, 0), (80, 30), (620, 0), (640, 30)], relays=[(330, 0)],
                    wall={("base", 3): 40, ("base", 4): 40}, **more)

    def test_relay_carries_alert_and_safe_with_lan_and_without(self):
        for lan in (True, False):
            with self.subTest(lan=lan):
                site = self.far(lan=lan)
                site.run(70)
                site.link.start(p.HIGH_GROUND, "地震")
                at = site.now
                site.run(20)
                self.assertTrue(all(0 < site.rang(i)[0] - at < 4 for i in (1, 2, 3, 4)))
                self.assertEqual({site.status(i) for i in (1, 2, 3, 4)}, {"waiting"})
                self.assertEqual(site.hub.check.place(4).receivers, ("中継1",))
                site.hold(4)
                site.run(12)
                self.assertEqual(site.status(4), "safe")
                self.assertEqual(site.nodes[4].shown[-1][1], 3)

    def test_lan_cut_during_alert_falls_back_to_radio(self):
        site = self.far()
        site.run(130)
        self.assertEqual(site.hub.state()["receivers"][1]["link"], "LAN")
        site.link.start(p.QUAKE, "地震")
        site.lan_up = False
        site.run(25)
        self.assertEqual(site.status(3), "waiting")
        self.assertEqual(site.hub.state()["receivers"][1]["link"], "LoRa")

    def test_relay_is_reached_only_by_lan(self):
        site = self.far()
        site.wall["base", 201] = 60
        site.run(70)
        site.link.start(p.QUAKE, "地震")
        site.run(20)
        self.assertEqual({site.status(i) for i in (1, 2, 3, 4)}, {"waiting"})

    def test_four_relays_and_fifty_people_by_radio_only(self):
        spots = [(250, 0), (-250, 0), (0, 250), (0, -250)]
        site = Site(self.crowd(50, 350), relays=spots, lan=False)
        site.run(60)
        site.link.start(p.QUAKE, "地震")
        site.run(59)
        self.assertGreaterEqual(sum(site.status(i) == "waiting" for i in range(1, 51)), 48)
        site.run(60)
        self.assertEqual({site.status(i) for i in range(1, 51)}, {"waiting"})

    def test_missed_alert_rings_at_the_next_call(self):
        site = Site([(100, 0), (120, 0)])
        site.run(20)
        site.wall["base", 2] = 90
        site.link.start(p.QUAKE, "地震")
        site.run(30)
        self.assertEqual((site.rang(2), site.status(2)), ([], "silent"))
        del site.wall["base", 2]
        site.run(50)
        self.assertEqual((len(site.rang(2)), site.status(2)), (1, "waiting"))

    def test_wifi_hint_narrows_the_place(self):
        site = Site([(330, 20), (560, 10)], relays=[(300, 0), (600, 0)], wifi=True)
        site.run(70)
        site.link.start(p.QUAKE, "地震")
        site.run(25)
        place = site.hub.check.place(1)
        self.assertEqual((place.receivers, place.by, place.metres), (("中継1",), "Wi-Fi", 36))
        site.link.end()
        site.run(12)
        self.assertFalse(site.nodes[201].wifi)

    def sense(self, site, name, moving=False, usb=False):
        site.lib.sense(site.nodes[name].device, 90, moving, usb)

    def test_wifi_meets_every_terminal_in_a_short_window(self):
        site = Site(self.crowd(50, 55), relays=[(30, 0), (-30, 0)], wifi=True)
        site.run(70)
        for i in range(1, 51):
            self.sense(site, i, moving=True)
        site.link.start(p.QUAKE, "地震")
        site.run(58)
        near = sum(site.hub.check.place(i).by == "Wi-Fi" for i in range(1, 51))
        self.assertGreaterEqual(near, 48)                      # LoRaの返事が届かない人は除く
        self.assertTrue(all(site.nodes[i].looks == site.nodes[i].found == 1 for i in range(1, 51)))
        for relay in (201, 202):                               # 50人分の順番と余裕だけ
            self.assertLess(site.nodes[relay].air_s, 17)
        for i in range(1, 51):
            if i != 7:
                site.hold(i)
        site.run(20)
        before = site.nodes[201].air_s
        site.run(120)                                          # 残りが少なければ，出す時間も短い
        self.assertLess(site.nodes[201].air_s - before, 12)

    def test_wifi_stays_on_with_usb_power(self):
        site = Site([(100, 0)], relays=[(50, 0)], wifi=True)
        site.run(20)
        self.sense(site, 201, usb=True)
        site.link.start(p.QUAKE, "地震")
        site.run(30)
        self.assertGreater(site.nodes[201].air_s, 25)

    def test_still_terminal_does_not_search_again(self):
        for moving, looks in ((False, 1), (True, 5)):
            site = Site([(60, 0)], relays=[(50, 0)], wifi=True)
            site.run(20)
            self.sense(site, 1, moving=moving)
            site.link.start(p.QUAKE, "地震")
            site.run(260)
            self.assertEqual((site.nodes[1].looks, site.hub.check.place(1).by), (looks, "Wi-Fi"))

    def test_late_terminal_still_meets_the_relay(self):
        site = Site([(60, 0)], relays=[(50, 0)], wifi=True)
        site.run(20)
        site.wall["base", 1] = site.wall[201, 1] = 90
        site.link.start(p.QUAKE, "地震")
        site.run(20)
        self.assertEqual(site.rang(1), [])
        site.wall.clear()
        site.boot(1)                                           # 電池を入れ直すと，つながり確認から始まる
        site.run(14)
        self.assertEqual((len(site.rang(1)), site.nodes[1].found), (1, 1))

    def test_end_stops_everyone_and_old_alert_cannot_ring_again(self):
        site = Site([(100, 0), (120, 0)])
        site.run(20)
        sent = []
        real = site._queue
        site._queue = lambda who, frame, wor: (sent.append(frame) if who == "base" else None, real(who, frame, wor))
        site.link.start(p.QUAKE, "地震")
        site.run(10)
        site.link.end()
        site.run(10)
        self.assertEqual(site.nodes[1].shown[-1][1], 0)
        for name in (1, 2):
            site.boot(name)                                # 電池を入れ直した後に，録音した電文を流す
            for frame in sent:
                site.lib.receive(site.nodes[name].device, frame, len(frame), -60, 0, int(site.now * 1000))
            self.assertEqual(len(site.rang(name)), 1)

    def test_new_alert_replaces_the_old_one(self):
        site = Site([(100, 0)])
        site.run(20)
        site.link.on_alert(Alert("eew|1", 2, "緊急地震速報です。"))
        site.run(10)
        site.hold(1)
        site.run(8)
        site.link.on_alert(Alert("tsunami|", 2, "津波警報です。", regions=("a",)))
        site.run(8)
        self.assertEqual((len(site.rang(1)), site.status(1)), (2, "waiting"))
        site.link.on_alert(Alert("eew|1", 2, "取り消し", clear=True))
        self.assertIsNotNone(site.link.active)
        site.link.on_alert(Alert("tsunami|", 2, "解除", clear=True))
        self.assertIsNone(site.link.active)

    def test_heartbeat_reaches_base_through_a_sleeping_relay(self):
        site = self.far(lan=False)
        site.run(700)
        people = site.hub.state()["people"]
        self.assertTrue(all("battery" in row for row in people), people)

    def chain(self, order=(0, 1, 2), offline=(202, 203)):
        """中継機を一列に並べ，隣にしか電波が届かない現場．端末2と3は，いちばん奥にいる．"""
        away = [330 * (n + 1) for n in order]
        site = Site([(60, 0), (1230, 0), (1250, 30)], relays=[(x, 0) for x in away])
        site.offline = set(offline)
        at = {"base": 0, **{201 + i: x for i, x in enumerate(away)}}
        site.wall = {(a, b): 70 for a in at for b in at if a != b and abs(at[a] - at[b]) > 400}
        site.wall |= {(a, t): 70 for a, x in at.items() for t in (2, 3) if x < 900}
        return site

    def test_lora_extends_beyond_the_lan(self):
        for order, offline in (((0, 1, 2), (202, 203)), ((0, 1, 2), (201, 202, 203)), ((2, 1, 0), (201, 202, 203))):
            with self.subTest(order=order, offline=offline):
                site = self.chain(order, offline)
                site.run(600)
                state = site.hub.state()
                self.assertNotIn("切断", [r["link"] for r in state["receivers"][1:]])
                by_place = {n: state["receivers"][i + 1]["via"] for i, n in enumerate(order)}
                self.assertEqual(by_place, {0: None, 1: f"中継{order.index(0) + 1}", 2: f"中継{order.index(1) + 1}"})
                self.assertTrue(all("battery" in row for row in state["people"]))
                site.link.start(p.HIGH_GROUND, "地震")
                at = site.now
                site.run(58)
                self.assertEqual([site.status(i) for i in (1, 2, 3)], ["waiting"] * 3)
                self.assertTrue(all(len(site.rang(i)) == 1 and site.rang(i)[0] - at < 16 for i in (1, 2, 3)))
                site.hold(3)
                site.run(40)
                self.assertEqual((site.status(2), site.status(3), site.nodes[3].shown[-1][1]), ("waiting", "safe", 3))
                site.link.end()
                site.run(40)
                self.assertEqual([site.nodes[i].shown[-1][1] for i in (1, 2, 3)], [0, 0, 0])

    def test_another_way_is_used_when_a_relay_dies(self):
        # 中継1か中継2のどちらを通っても，奥の中継3に届く
        site = Site([(660, 0)], relays=[(330, 60), (330, -60), (640, 0)])
        site.offline = {203}
        site.wall = {("base", 203): 70, ("base", 1): 70}
        site.run(200)
        via = site.hub.state()["receivers"][3]["via"]
        self.assertIn(via, ("中継1", "中継2"))
        dead = 200 + int(via[-1])
        for name in site.nodes:
            if name != dead:
                site.wall[dead, name] = 200
        site.offline.add(dead)
        site.link.start(p.QUAKE, "地震")
        site.run(58)
        self.assertEqual((site.status(1), len(site.rang(1))), ("waiting", 1))
        self.assertNotEqual(site.hub.state()["receivers"][3]["via"], via)

    def test_relays_measure_each_other_and_an_alert_comes_first(self):
        spots = [(0, 0), (150, 0), (150, 120), (0, 140)]
        for offline in ((), (203,)):
            site = Site([(10, 10)], relays=spots)
            site.offline, got = set(offline), []
            site.wall = {("base", 203): 90, (201, 203): 90}
            site.link.on_survey = got.append
            site.run(130)
            self.assertGreater(site.link.start_survey(), 30)
            self.assertEqual(site.link.start_survey(), 0)
            site.run(90)
            self.assertEqual(len(got[0]), 12)
            for (a, b), metres in got[0].items():
                self.assertAlmostEqual(metres, math.dist(spots[a - 1], spots[b - 1]), delta=15)
            site.run(60)
            self.assertFalse(any(site.nodes[201 + i].wifi for i in range(4)))
        site.link.start_survey()
        site.run(30)
        site.link.start(p.QUAKE, "地震")
        site.run(30)
        self.assertEqual((len(got), site.status(1)), (1, "waiting"))

    def test_wifi_alone_carries_everything(self):
        for silent in (False, True):                       # 全員あての電文を通さないWi-Fiでも動く
            site = Site([(20, 0), (30, 0)])
            site.lora_up, site.no_broadcast = False, silent
            for name in (1, 2):
                site.join(name)
            site.run(5)
            site.link.start(p.HIGH_GROUND, "地震", True)
            site.run(20)
            self.assertEqual([len(site.rang(n)) for n in (1, 2)], [1, 1])
            self.assertEqual([site.status(n) for n in (1, 2)], ["waiting", "waiting"])
            self.assertIsNone(site.hub.check.place(1))     # Wi-Fiの返事からは，場所を決めない
            site.hold(1)
            site.run(20)
            self.assertEqual((site.status(1), site.nodes[1].shown[-1][1]), ("safe", 3))
            site.link.end()
            site.run(5)
            site.link.order()
            site.run(10)
            self.assertEqual([len(site.rang(n)) for n in (1, 2)], [2, 2])

    def test_wifi_and_lora_together_ring_once_and_keep_the_place(self):
        site = Site([(20, 0), (400, 0)], relays=[(380, 0)])
        for name in (1, 2):
            site.join(name)
        site.run(40)
        began = site.now
        site.link.start(p.HIGH_GROUND, "地震")
        site.run(30)
        for n in (1, 2):
            self.assertEqual(len(site.rang(n)), 1)
            self.assertLess(site.rang(n)[0] - began, .1)   # LoRaの起こす合図を待たずに鳴る
        self.assertEqual(site.hub.check.place(2).receivers, ("中継1",))
        site.join(1, False)                                # 途中でWi-Fiが切れても，LoRaで続く
        site.hold(1)
        site.run(30)
        self.assertEqual(site.status(1), "safe")

    def test_joining_wifi_finds_a_missed_alert(self):
        site = Site([(20, 0)])
        site.lora_up = False
        site.link.start(p.RETURN, "帰還")
        site.run(20)
        self.assertEqual(site.rang(1), [])
        site.join(1)
        site.run(10)
        self.assertEqual(len(site.rang(1)), 1)
        self.assertEqual(site.status(1), "waiting")

    def idle(self, site, n=1):
        return site.nodes[n].shown[-1][1] == 0

    def test_lost_link_stays_lost_until_an_answer(self):
        site = Site([(50, 0)])
        device = site.nodes[1].device
        site.run(30)
        self.assertFalse(site.lib.lost(device))
        site.lora_up = False
        site.run(2000)                                     # つながり確認に，3回続けて答えがない
        for _ in range(20):
            site.run(37)
            self.assertTrue(site.lib.lost(device))         # 次の確認までの間も，正常とは見せない
        site.lora_up = True
        site.run(400)
        self.assertFalse(site.lib.lost(device))

    def test_terminal_learns_that_nobody_is_watching(self):
        """衛星を受信できないとき，中継機を通していても，端末は正常と見せない．戻れば消える．"""
        for name, place, relays, lan, wait in (("直接", (50, 0), [], True, 660), ("中継機(LAN)", (400, 0), [(200, 0)], True, 800),
                                               ("中継機(LoRa)", (400, 0), [(200, 0)], False, 1500)):
            with self.subTest(name):
                site = Site([place], relays, lan=lan)
                device = site.nodes[1].device
                site.run(700)
                self.assertEqual((site.lib.lost(device), site.lib.blind(device)), (0, 0))
                site.link.blind = lambda: True
                site.run(wait)
                self.assertTrue(site.lib.blind(device))
                site.link.blind = lambda: False
                site.run(wait)
                self.assertFalse(site.lib.blind(device))

    def test_relay_does_not_answer_for_a_dead_base(self):
        for lan in (True, False):
            with self.subTest(lan=lan):
                site = Site([(400, 0)], [(200, 0)], lan=lan)
                device = site.nodes[1].device
                site.run(700)
                self.assertFalse(site.lib.blind(device))
                site.link.receive = lambda *a, **k: False             # 基地局が止まった
                site.link.tick = lambda: None
                site.run(1600)
                self.assertTrue(site.lib.blind(device) or site.lib.lost(device))

    def test_resting_terminal_notices_a_dead_base_within_eleven_minutes(self):
        site = Site([(50, 0)])
        device = site.nodes[1].device
        site.lib.sense(device, 80, 0, 0)                              # 動いていない
        site.run(60)
        site.lora_up = False
        site.run(660)
        self.assertTrue(site.lib.lost(device))

    def test_fault_reaches_the_screen(self):
        site = Site([(50, 0), (60, 0)])
        site.run(30)
        device = site.nodes[1].device
        site.lib.fault(device, p.R_MUTE, int(site.now * 1000))
        site.run(15)
        state = site.hub.state()
        self.assertIn("音が出ません", state["people"][0]["fault"])
        self.assertIsNone(state["people"][1]["fault"])
        self.assertIn("作業員1", state["trouble"])
        site.lib.fault(device, 0, int(site.now * 1000))
        site.run(15)
        self.assertIsNone(site.hub.state()["trouble"])
        site.link.start(p.QUAKE, "試験")                                 # 警報の間に壊れても届く
        site.run(20)
        site.lib.fault(device, p.R_NOLORA, int(site.now * 1000))
        site.run(20)
        self.assertIn("LoRa", site.hub.state()["people"][0]["fault"])

    def test_missed_end_is_told_again(self):
        for name, place, relays, wait in (("LoRa", (50, 0), [], 700), ("Wi-Fi", (5000, 0), [], 160), ("中継機", (400, 0), [(200, 0)], 2600)):
            with self.subTest(name):
                site = Site([place], relays, wall={("base", 1): 60})if relays else Site([place])
                wifi = name == "Wi-Fi"
                if wifi:
                    site.lib.lan_only(site.nodes[1].device, 1)
                    site.join(1)
                site.run(5)
                site.link.start(p.QUAKE, "試験", training=True)
                site.run(40)
                self.assertEqual(len(site.rang(1)), 1)
                device, site.nodes[1].device = site.nodes[1].device, None     # 端末だけ，終わりの合図を聞き逃す
                site.link.end()
                site.run(30)
                site.nodes[1].device = device
                self.assertFalse(self.idle(site))
                site.run(wait)
                self.assertTrue(self.idle(site))
                self.assertEqual(len(site.rang(1)), 1)

    def test_old_end_never_stops_a_newer_alert(self):
        site = Site([(50, 0)])
        site.link.start(p.QUAKE, "1回目", training=True)
        site.run(20)
        site.link.end()
        site.run(20)
        old = site.link.counter.ended
        site.link.start(p.QUAKE, "2回目")
        site.run(20)
        site.radio.send(site.link._seal(p.ALERT, p.alert_body(old, p.QUAKE, p.END, 255, 0, 0, [], 1)), True)
        site.run(10)
        self.assertFalse(self.idle(site))

    def test_unregistered_terminal_is_shown_as_trouble_and_not_told_it_arrived(self):
        site = Site([(50, 0)])
        frame = p.seal(KEY, p.BEAT, SITE, 9, 5, bytes((90, 0, 0, 0)))
        self.assertFalse(site.link.receive(frame, rssi=-60))
        self.assertIn("9番", site.hub.troubles["未登録"])
        site.nodes[9] = Node((50, 10))
        site.boot(9)
        site.link.start(p.QUAKE, "試験", training=True)
        site.run(20)
        site.hold(9)
        site.run(90)
        self.assertNotIn(3, [s[1] for s in site.nodes[9].shown])   # 「届いた」の緑にしない

    def test_base_that_lost_its_records_catches_up_with_the_terminal(self):
        site = Site([(50, 0)])
        site.link.counter.ctr = 50000
        site.run(30)
        with tempfile.TemporaryDirectory() as folder:
            with mock.patch("base_link.first_number", return_value=7):      # 記録がなく，時計も戻っている
                site.link.counter = Counter(os.path.join(folder, "radio.json"))
            site.run(1900)
            self.assertGreater(site.link.counter.ctr, 50000)
            site.link.start(p.QUAKE, "試験", training=True)
            site.run(20)
            self.assertEqual(len(site.rang(1)), 1)

    def test_garbage_does_not_break_anything(self):
        site = Site([(100, 0)], relays=[(50, 0)])
        rng = random.Random(3)
        site.link.start(p.QUAKE, "地震")
        site.run(3)
        for _ in range(3000):
            kind, sender = rng.randrange(1, 10), rng.choice((0, 1, 201))
            data = p.seal(KEY, kind, SITE, sender, rng.randrange(1 << 32), rng.randbytes(rng.randrange(0, 180)))
            if rng.random() < .3:
                data = data[:rng.randrange(len(data))]
            for name in (1, 201):
                site.lib.receive(site.nodes[name].device, data, len(data), -90, rng.randrange(2), int(site.now * 1000))
            site.link.receive(data, -90, rng.choice((None, 1)))
        site.run(2)


if __name__ == "__main__":
    unittest.main()
