import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

import dashboard
from safety_check import Heard


class DashboardTest(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.hub = dashboard.Hub({1: "一郎", 2: "二郎"}, {"基地局": (10, 10), "坑口": (50, 50)}, clock=lambda: self.now)
        self.hub.start_alert(5, "試験")

    def serve(self, pin=None):
        server = dashboard.make_server(self.hub, port=0, pin=pin)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_address[1]}"

    def ask(self, path, body=None, **headers):
        data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        request = urllib.request.Request(self.url + path, data, {k.replace("_", "-"): v for k, v in headers.items()})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=5) as reply:
                return reply.status, reply.read().decode()
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode()

    def test_place_is_shown_only_while_unconfirmed(self):
        self.hub.heard(Heard(5, 1, 100, "坑口", -70))
        self.assertEqual(self.hub.state()["people"][0]["place"]["receivers"], ("坑口",))
        self.hub.heard(Heard(5, 1, 110, "坑口", -70, safe=True))
        self.assertNotIn("place", self.hub.state()["people"][0])

    def test_finishing_discards_places_and_log(self):
        self.hub.heard(Heard(5, 1, 100, "坑口", -70))
        self.hub.finish_alert()
        state = self.hub.state()
        self.assertIsNone(state["alert"])
        self.assertEqual(state["log"], [])
        self.assertNotIn("坑口", json.dumps(state["people"], ensure_ascii=False))

    def test_silent_relay_is_shown_as_cut_off(self):
        self.hub.receiver_seen("坑口", "LAN")
        self.assertEqual(self.hub.state()["receivers"][1]["link"], "LAN")
        self.now += dashboard.LINK_LOST_S + 1
        self.assertEqual(self.hub.state()["receivers"][1]["link"], "切断")

    def test_voice_confirmation_and_undo_over_http(self):
        self.serve()
        code, text = self.ask("/api/confirm", {"id": 1, "on": True}, X_Genba="1")
        self.assertEqual((code, json.loads(text)["people"][0]["code"]), (200, "voice"))
        code, text = self.ask("/api/confirm", {"id": 1, "on": False}, X_Genba="1")
        self.assertEqual(json.loads(text)["people"][0]["code"], "silent")

    def test_bad_writes_are_refused(self):
        self.serve()
        self.assertEqual(self.ask("/api/confirm", {"id": 1, "on": True})[0], 404)
        for body in (b"x", b"[]", {"id": "1", "on": True}, {"id": 1}, {"id": True, "on": True}, b"9" * 300):
            self.assertEqual(self.ask("/api/confirm", body, X_Genba="1")[0], 400, body)
        self.assertEqual(self.ask("/api/confirm", {"id": 9, "on": True}, X_Genba="1")[0], 409)

    def test_pin_guards_names_and_blocks_guessing(self):
        self.serve(pin="123456")
        code, text = self.ask("/api/state")
        self.assertEqual(code, 401)
        self.assertNotIn("一郎", text)
        self.assertEqual(self.ask("/api/state", X_Pin="123456")[0], 200)
        for _ in range(5):
            self.assertEqual(self.ask("/api/state", X_Pin="000000")[0], 401)
        self.assertEqual(self.ask("/api/state", X_Pin="123456")[0], 429)

    def test_live_page_has_no_demo_data_or_outside_links(self):
        self.serve()
        page = self.ask("/")[1]
        self.assertIn("FRAMES=/*DEMO*/null;", page)
        self.assertNotIn("https://", page)

    def test_demo_ends_with_the_expected_people_left(self):
        last = dashboard.demo_frames()[-1]
        self.assertTrue(last["demo"])
        self.assertEqual({p["id"]: p["code"] for p in last["people"] if p["code"] != "safe"},
                         {8: "waiting", 10: "waiting", 11: "silent"})


if __name__ == "__main__":
    unittest.main()
