import json
import os
import socket
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

import dashboard
import map_view
from order_book import OrderBook
from safety_check import Heard


class DashboardTest(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.hub = dashboard.Hub({1: "一郎", 2: "二郎"}, {"基地局": (10, 10), "坑口": (50, 50)}, clock=lambda: self.now)
        self.hub.start_alert(5, "試験")

    def serve(self, pin=None, map_port=None, order=None, **more):
        server = dashboard.make_server(self.hub, port=0, pin=pin, map_port=map_port, order=order, **more)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_address[1]}"

    def test_another_name_cannot_order_without_a_pin(self):
        orders = []
        self.serve(order=orders.append)
        code, _ = self.ask("/api/return", dict(do="start"), X_Pin="", Host="evil.example:8090")
        self.assertEqual((code, orders), (403, []))
        self.ask("/api/return", dict(do="start"), X_Pin="")
        self.assertEqual(orders, [True])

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
        self.now += dashboard.LINK_LOST_S["LAN"] + 1
        self.assertEqual(self.hub.state()["receivers"][1]["link"], "切断")

    def test_screen_cannot_mark_anyone_safe(self):
        self.serve()
        self.assertEqual(self.ask("/api/confirm", {"id": 1, "on": True})[0], 404)
        self.assertEqual(json.loads(self.ask("/api/state")[1])["people"][0]["code"], "silent")

    def test_return_order_needs_the_pin_and_our_page(self):
        got = []
        self.serve(pin="123456", order=got.append)
        self.assertEqual(self.ask("/api/return", {"do": "start"})[0], 403)
        self.assertEqual(self.ask("/api/return", {"do": "start"}, X_Pin="000000")[0], 401)
        for body in ({"do": "stop"}, {}, [], {"do": []}, b"x"):
            self.assertEqual(self.ask("/api/return", body, X_Pin="123456")[0], 400)
        self.assertEqual(got, [])
        self.assertEqual(self.ask("/api/return", {"do": "start"}, X_Pin="123456")[0], 200)
        self.assertEqual(self.ask("/api/return", {"do": "end"}, X_Pin="123456")[0], 200)
        self.assertEqual(got, [True, False])
        self.assertTrue(json.loads(self.ask("/api/state", X_Pin="123456")[1])["order"])

    def test_order_carries_the_choice_and_bad_ones_are_refused(self):
        got = []
        self.serve(pin="123456", order=lambda *a: got.append(a))
        good = {"do": "start", "kind": 7, "reason": 3, "training": False}
        self.assertEqual(self.ask("/api/return", good, X_Pin="123456")[0], 200)
        self.assertEqual(got, [(True, 7, 3, False)])
        for bad in ({"training": 1}, {"training": None}):
            self.assertEqual(self.ask("/api/return", {**good, **bad}, X_Pin="123456")[0], 400)
        for missing in ("reason", "training"):
            self.assertEqual(self.ask("/api/return", {k: v for k, v in good.items() if k != missing}, X_Pin="123456")[0], 400)
        self.assertEqual(len(got), 1)

    def test_return_order_is_absent_where_it_cannot_be_given(self):
        self.serve()
        self.assertEqual(self.ask("/api/return", {"do": "start"}, X_Pin="")[0], 404)
        self.assertFalse(json.loads(self.ask("/api/state")[1])["order"])

    def test_saved_orders_need_the_pin_and_never_sound(self):
        got, book = [], OrderBook()
        self.serve(pin="123456", order=lambda *a: got.append(a), book=book)
        add = {"do": "add", "name": "斜面が動いた", "kind": 7, "reason": 4}
        self.assertEqual(self.ask("/api/orders", add)[0], 403)
        self.assertEqual(self.ask("/api/orders", add, X_Pin="000000")[0], 401)
        self.assertEqual(self.ask("/api/orders", add, X_Pin="123456")[0], 200)
        self.assertEqual(self.ask("/api/orders", add, X_Pin="123456")[0], 400)
        for bad in ({"do": "send"}, {"do": "add"}, {**add, "name": "火", "kind": 2, "reason": 7}, {"do": "drop"}, []):
            self.assertEqual(self.ask("/api/orders", bad, X_Pin="123456")[0], 400)
        saved = json.loads(self.ask("/api/state", X_Pin="123456")[1])["order"]["saved"]
        self.assertEqual(saved[-1]["name"], "斜面が動いた")
        self.assertEqual(self.ask("/api/orders", {"do": "drop", "id": saved[-1]["id"]}, X_Pin="123456")[0], 200)
        self.assertEqual((len(book.items), got), (3, []))

    def test_saved_orders_are_absent_where_orders_cannot_be_given(self):
        self.serve(pin="123456", book=OrderBook())
        self.assertEqual(self.ask("/api/orders", {"do": "drop", "id": 1}, X_Pin="123456")[0], 404)

    def test_app_parts_are_served_without_the_pin(self):
        self.serve(pin="123456")
        sheet = json.loads(self.ask("/manifest.webmanifest")[1])
        for path in ["/app/icon-180.png", *(x["src"] for x in sheet["icons"])]:
            with urllib.request.urlopen(self.url + path) as r:
                self.assertEqual(r.read(4), b"\x89PNG")
        shell = self.ask("/sw.js")[1].split("SHELL=", 1)[1].split(";", 1)[0]
        self.assertNotIn("/api", shell)                      # 古い警報や安否を，ためて見せない

    def test_words_change_for_a_return_order(self):
        self.hub.start_alert(6, "帰還", True)
        self.hub.heard(Heard(6, 1, 100, "坑口", -70))
        state = self.hub.state()
        self.assertEqual((state["alert"]["returning"], state["people"][0]["status"]), (True, "応答待ち"))
        self.hub.start_alert(7, "地震")
        self.assertFalse(self.hub.state()["alert"]["returning"])

    def test_only_listed_fonts_are_served(self):
        self.serve()
        for path in ("/fonts/../dashboard.py", "/fonts/OFL.txt", "/dashboard.py"):
            self.assertEqual(self.ask(path)[0], 404)
        for path in dashboard.FONTS:
            self.assertTrue(os.path.getsize(os.path.dirname(dashboard.PAGE) + path) > 1000)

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

    def map_server(self):
        """地図のソフトの代わり．頼まれたものを記録し，WebSocketには一言返して切る．"""
        asked = []

        class Map(BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append(self.path)
                if self.headers.get("Upgrade"):
                    self.wfile.write(b"HTTP/1.1 101 Switching Protocols\r\n\r\nHELLO")
                    self.close_connection = True
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.end_headers()
                self.wfile.write(b"map")

            def log_message(self, *_):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Map)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server.server_address[1], asked

    def test_map_shows_only_what_the_screen_needs(self):
        port, asked = self.map_server()
        self.serve(pin="123456", map_port=port)
        for path in ("/map/?renderer=native", "/map/main.js", "/map/data/prefectures.geojson", "/config",
                     "/map/fonts/roboto-5.3.1/roboto.css"):
            self.assertEqual(self.ask(path), (200, "map"))
        self.assertEqual(asked[0], "/index.html")
        asked.clear()
        for path in ("/map/device-admin", "/map/admin/api/devices", "/map/local-sync/reset-reports", "/device-admin",
                     "/map/../server.js", "/map/data/../../server.js", "/map/%2e%2e/server.js", "/map/device-region/a.json",
                     "/map//admin/x.js", "/map/sw.js", "/map/info.html", "/receiver-health"):
            self.assertEqual(self.ask(path)[0], 404, path)
        self.assertEqual(self.ask("/map/local-sync/reset-reports", {})[0], 404)
        self.assertEqual(asked, [])
        self.assertEqual(self.ask("/api/state")[0], 401)      # 名前には暗証番号が要るまま

    def test_map_news_reach_our_page_but_not_other_sites(self):
        port, asked = self.map_server()
        self.serve(map_port=port)
        host = self.url.removeprefix("http://")

        def join(origin, path="/"):
            with socket.create_connection(host.split(":"), 5) as s:
                s.sendall((f"GET {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
                data = b""
                while part := s.recv(999):
                    data += part
                return data
        self.assertTrue(join(self.url).endswith(b"HELLO"))
        self.assertIn(b" 403 ", join("http://evil.example").split(b"\r\n")[0])
        self.assertIn(b" 403 ", join(self.url, "/admin").split(b"\r\n")[0])
        self.assertEqual(asked, ["/"])

    def test_map_that_is_off_or_unused_does_not_stop_the_screen(self):
        self.serve()
        self.assertEqual(json.loads(self.ask("/api/map")[1]), dict(on=False, up=False, url=None))
        self.assertEqual(self.ask("/map/")[0], 404)
        with socket.create_server(("127.0.0.1", 0)) as empty:
            port = empty.getsockname()[1]
        self.serve(map_port=port)
        self.assertEqual(json.loads(self.ask("/api/map")[1]), dict(on=True, up=False, url=None))
        self.assertEqual(self.ask("/map/")[0], 502)
        self.assertEqual(self.ask("/api/state")[0], 200)

    def test_public_map_is_used_only_while_ours_is_not_running(self):
        port, _ = self.map_server()
        self.serve(map_port=port, map_url=map_view.PUBLIC)
        self.assertEqual(json.loads(self.ask("/api/map")[1]), dict(on=True, up=True, url=None))
        self.serve(map_url=map_view.PUBLIC)
        self.assertEqual(json.loads(self.ask("/api/map")[1]), dict(on=True, up=False, url=map_view.PUBLIC))
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(self.url, timeout=5) as page:
            policy = page.headers["Content-Security-Policy"]
        self.assertIn(f"frame-src 'self' {map_view.PUBLIC};", policy)     # ほかのサイトは画面の中に出せない
        self.assertIn("connect-src 'self';", policy)

    def test_dummy_terminal_has_every_sound(self):
        self.serve(pin="123456")
        for path, (name, _) in dashboard.APP.items():
            with self.subTest(path), urllib.request.urlopen(self.url + path) as r:
                self.assertEqual(r.status, 200)
        for reason in range(2, 9):
            self.assertIn(f"/app/voice/r{reason}.mp3", dashboard.APP)
        for kind in dashboard.orders.ACTIONS:
            self.assertIn(f"/app/voice/kind{kind}.mp3", dashboard.APP)

    def test_sample_is_marked_and_has_no_controls(self):
        self.serve(pin="123456")
        code, body = self.ask("/api/sample")
        self.assertEqual(code, 200)
        data = json.loads(body)
        self.assertEqual(data.pop("order"), json.loads(json.dumps(dashboard.orders.choices(dashboard.orders.FIRST))))   # ダミーの端末で選ぶ言葉．流す先は，画面の中だけ
        self.assertEqual(set(data.pop("voices")), set(dashboard.languages.listed()))                                     # ダミーの端末が話す，ほかの言葉の文
        for state in data.values():
            self.assertTrue(state["demo"])
            self.assertFalse({"order", "layout", "wifi"} & set(state))
        self.assertNotIn("一郎", body)

    def test_demo_ends_with_the_expected_people_left(self):
        last = dashboard.demo_frames()[-1]
        self.assertTrue(last["demo"])
        self.assertEqual({p["id"]: p["code"] for p in last["people"] if p["code"] != "safe"},
                         {8: "waiting", 10: "waiting", 11: "silent"})


if __name__ == "__main__":
    unittest.main()
