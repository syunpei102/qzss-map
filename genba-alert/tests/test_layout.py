import http.client
import json
import math
import os
import random
import sys
import tempfile
import threading
import time
import types
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

import relay_map
from dashboard import Hub, make_server
from layout import Layout

PNG = b"\x89PNG\r\n\x1a\n" + bytes(40)


def distances(spots, noise=0, seed=1, reach=999):
    rng = random.Random(seed)
    return {(a, b): math.dist(spots[a], spots[b]) + rng.gauss(0, noise)
            for a in spots for b in spots if a != b and math.dist(spots[a], spots[b]) < reach}


class ShapeTest(unittest.TestCase):
    SPOTS = {1: (0, 0), 2: (180, 10), 3: (150, 130), 4: (20, 160), 5: (90, 60)}

    def test_shape_keeps_distances(self):
        found = relay_map.shape(distances(self.SPOTS, 3))
        self.assertEqual((found["loose"], found["odd"], found["alone"]), ([], [], []))
        for (a, b), metres in distances(self.SPOTS).items():
            self.assertAlmostEqual(math.dist(found["spots"][a], found["spots"][b]), metres, delta=10)

    def test_undecided_and_unreachable_relays_are_named(self):
        ranges = {(1, 2): 100, (2, 3): 100, (1, 3): 100, (3, 4): 80, (5, 6): 50}   # 4は1台からしか測れていない
        found = relay_map.shape(ranges)
        self.assertEqual((found["loose"], found["alone"]), ([4], [5, 6]))

    def test_wrong_distance_is_pointed_out(self):
        ranges = distances(self.SPOTS)
        ranges[1, 5] = ranges[5, 1] = 230                                          # 本当は約108m
        self.assertIn((1, 5), relay_map.shape(ranges)["odd"])

    def test_no_measurement(self):
        self.assertEqual(relay_map.shape({}), dict(spots={}, loose=[], odd=[], alone=[]))


class LayoutTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.hub = Hub({1: "作業員1"}, {"事務所": (10, 10), "A": (20, 20), "B": (80, 20), "C": (50, 50)})
        self.link = types.SimpleNamespace(on_survey=None, survey=None, clock=lambda: 0.0, start_survey=lambda: 60)
        self.layout = Layout(self.hub, self.link, self.folder.name)
        server = make_server(self.hub, port=0, pin="123456", layout=self.layout)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.port = server.server_port

    def ask(self, method, path, body=None, pin="123456", **headers):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        if isinstance(body, dict):
            body = json.dumps(body)
        c.request(method, path, body, {**({"X-Pin": pin} if pin is not None else {}), **headers})
        answer = c.getresponse()
        data = answer.read()
        c.close()
        return answer.status, data

    def test_everything_needs_the_pin(self):
        for method, path in (("GET", "/api/layout"), ("GET", "/api/plan"), ("POST", "/api/layout"), ("POST", "/api/plan")):
            self.assertEqual(self.ask(method, path, "{}" if method == "POST" else None, pin="000000")[0], 401)
        self.assertEqual(self.ask("POST", "/api/layout", {"do": "measure"}, pin=None)[0], 403)

    def test_saved_places_survive_a_restart(self):
        spots = {"事務所": [11, 12], "A": [21, 22], "B": [81, 22], "C": [51.5, 90]}
        self.assertEqual(self.ask("POST", "/api/layout", dict(do="save", spots=spots, pinned=["A", "B"], flip=True))[0], 200)
        hub = Hub({}, {n: (0, 0) for n in spots})
        again = Layout(hub, types.SimpleNamespace(on_survey=None, survey=None), self.folder.name).state()
        self.assertEqual((again["spots"], again["pinned"], again["flip"]), (spots, ["A", "B"], True))
        self.assertEqual([(r["x"], r["y"]) for r in hub.state()["receivers"]], [tuple(v) for v in spots.values()])
        renamed = Hub({}, {"事務所": (1, 2), "別": (3, 4)})                          # 並びが変わったら使わない
        self.assertEqual(Layout(renamed, types.SimpleNamespace(on_survey=None, survey=None), self.folder.name).state()["spots"], {})

    def test_bad_input_changes_nothing(self):
        good = {n: [1, 2] for n in ("事務所", "A", "B", "C")}
        for body in (dict(do="save", spots={**good, "A": [1, 101]}), dict(do="save", spots={**good, "A": ["1", 2]}),
                     dict(do="save", spots={"A": [1, 2]}), dict(do="save", spots={**good, "X": [1, 2]}), dict(do="save"), dict(do="消す"), {}):
            self.assertEqual(self.ask("POST", "/api/layout", body)[0], 400, body)
        self.assertEqual(self.ask("POST", "/api/layout", '{"do":"save","spots":{"A":[NaN,1]}}')[0], 400)
        self.assertEqual(self.ask("POST", "/api/layout", "[1]")[0], 400)
        self.assertEqual(self.ask("POST", "/api/plan", b"<svg onload=1>", **{"X-Aspect": "1"})[0], 400)
        self.assertEqual(self.ask("POST", "/api/plan", PNG, **{"X-Aspect": "nan"})[0], 400)
        self.assertEqual(self.layout.state()["spots"], {})
        self.assertIsNone(self.hub.state()["plan"])

    def test_plan_is_kept_and_removed(self):
        self.assertEqual(self.ask("GET", "/api/plan")[0], 404)
        self.assertEqual(self.ask("POST", "/api/plan", PNG, **{"X-Aspect": "1.25"})[0], 200)
        self.assertEqual(self.ask("GET", "/api/plan"), (200, PNG))
        self.assertEqual(self.hub.state()["plan"], dict(id=1, aspect=1.25))
        self.assertEqual(os.stat(os.path.join(self.folder.name, "layout.img")).st_mode & 0o77, 0)
        self.ask("POST", "/api/layout", dict(do="noplan"))
        self.assertEqual((self.ask("GET", "/api/plan")[0], self.hub.state()["plan"]), (404, None))

    def test_measurement_reaches_the_screen(self):
        self.link.survey = dict(id=1)
        self.assertEqual(json.loads(self.ask("POST", "/api/layout", dict(do="measure"))[1])["busy"], 60)
        self.link.survey = None
        self.link.on_survey({(1, 2): 120.0, (2, 1): 118.0, (2, 3): 90.0, (1, 3): 70.0})
        state = json.loads(self.ask("GET", "/api/layout")[1])
        self.assertEqual((state["busy"], set(state["shape"]), state["loose"]), (None, {"A", "B", "C"}, []))
        self.link.on_survey({})                                                     # 測れなくても，前の結果は残す
        self.assertEqual(len(self.layout.state()["shape"]), 3)
        self.link.start_survey = lambda: 0
        self.assertEqual(self.ask("POST", "/api/layout", dict(do="measure"))[0], 400)



class LockTest(unittest.TestCase):
    def test_measuring_never_blocks_an_alert(self):
        """測り始めるときと，測り終わった知らせが重なっても，互いに待ち合わない．"""
        hub = Hub({1: "甲"}, {"基地局": (0, 0)})
        link = types.SimpleNamespace(survey=None, clock=time.monotonic, on_survey=None)
        with tempfile.TemporaryDirectory() as folder:
            layout = Layout(hub, link, folder)
            free = []

            def start():
                def other():                                  # 測り終わった知らせの側
                    free.append(layout.lock.acquire(timeout=1))
                    if free[-1]:
                        layout.lock.release()
                t = threading.Thread(target=other)
                t.start()
                t.join()
                return 10
            link.start_survey = start
            layout.measure()
            self.assertEqual(free, [True])


if __name__ == "__main__":
    unittest.main()
