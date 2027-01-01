"""パソコンのWi-Fiで試す道具を，本物のUDPで，実機に入れるCのソフトとつないで確かめる．"""
import ctypes
import os
import socket
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..")]
import register  # noqa: E402
import try_wifi  # noqa: E402
from site_model import CALLBACK, LAN, SHOW, core  # noqa: E402
from site_radio import Lan, read_key  # noqa: E402


@unittest.skipUnless(core(), "Cのコンパイラがない")
class TryWifiTest(unittest.TestCase):
    def test_alert_reply_button_and_return_over_udp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        register.make_keys(folder.name)
        lan = Lan(port=0, host="127.0.0.1", everyone="127.0.0.1")     # 全員あては届かない．アドレスを覚えて送れるか
        self.addCleanup(lan.sock.close)
        system = try_wifi.make_system(screen=0, lan=lan, folder=folder.name)
        self.addCleanup(system.server.server_close)
        for job in (system._tick_forever, system._radio_forever, lambda: lan.receive_forever(system.link)):
            threading.Thread(target=job, daemon=True).start()
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.addCleanup(sock.close)
        sock.bind(("127.0.0.1", 0))
        sock.settimeout(.005)
        shown = []

        def event(who, what, data, size):
            if what == LAN:
                sock.sendto(bytes(data[:size]), lan.sock.getsockname())
            elif what == SHOW:
                shown.append((data[0], data[1], data[2]))
        call, lib = CALLBACK(event), core()
        key, began = read_key(os.path.join(folder.name, "radio.key")), time.monotonic()
        now = lambda: int((time.monotonic() - began) * 1000) + 1  # noqa: E731
        device = ctypes.c_void_p(lib.make(1, 0, key, 1, 1, 0, 0, now(), call))
        self.addCleanup(lib.drop, device)

        def run(until, seconds=12):
            end = time.monotonic() + seconds
            while time.monotonic() < end and not until():
                try:
                    data = sock.recv(512)
                    lib.receive(device, data, len(data), 0, 1, now())
                except TimeoutError:
                    pass
                lib.tick(device, now())
            self.assertTrue(until())
        status = lambda: system.hub.state()["people"][0].get("code")  # noqa: E731
        lib.on_lan(device, 1, now())
        run(lambda: 1 in system.hub.terminals)
        try_wifi.act(system, "1")
        run(lambda: (1, 1, 1) in shown and status() == "waiting")     # 地震の訓練として鳴り，返事が届く
        lib.hold(device, now())
        run(lambda: status() == "going" and shown[-1][0] == 3)
        lib.hold(device, now())                                       # すぐあとの長押しは，集合と受け取らない
        self.assertEqual((status(), shown[-1][0]), ("going", 3))
        lib.hold(device, now() + 10001)
        run(lambda: status() == "safe" and shown[-1][0] == 5)
        try_wifi.act(system, "0")
        run(lambda: shown[-1][0] == 0)
        try_wifi.act(system, "5")
        run(lambda: shown[-1][:2] == (1, 5))
        self.assertFalse(try_wifi.act(system, "q"))


if __name__ == "__main__":
    unittest.main()
