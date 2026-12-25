import importlib.util
import ipaddress
import pathlib
import tempfile
import unittest

PATH = pathlib.Path(__file__).resolve().parents[1] / "ops" / "render-jp-caddy.py"
spec = importlib.util.spec_from_file_location("render_jp_caddy", PATH)
jp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(jp)
net = ipaddress.ip_network
# 約2.01億のIPv4と約6.7億の/48．実データと同じ規模
V4 = [net((0x01000000 + i * 0x1000000, 8)) for i in range(0, 24, 2)]
V6 = [net((0x2400 << 112 | i << 97, 32)) for i in range(10240)]
FULL = V4 + V6


class JpAccessTest(unittest.TestCase):
    def test_same_coverage_in_fewer_rows_is_accepted(self):
        split = V4 + [half for n in V6 for half in n.subnets()]
        jp.check_coverage(FULL, split)
        jp.check_coverage(split, FULL)

    def test_truncated_or_inflated_data_is_rejected(self):
        for broken in ([], V4, V6, V4[:9] + V6, V4 + V6[:5000], V4 + [net("128.0.0.0/3")] + V6):
            with self.assertRaisesRegex(ValueError, "coverage"):
                jp.check_coverage(broken)
        with self.assertRaisesRegex(ValueError, "too large"):
            jp.check_coverage([net((i << 8, 24)) for i in range(jp.MAX_CIDRS + 1)])

    def test_same_size_but_different_addresses_is_rejected(self):
        moved = [net((int(n[0]) + 0x1000000, 8)) for n in V4[:2]] + V4[2:] + V6
        jp.check_coverage(moved)
        with self.assertRaisesRegex(ValueError, "is in the other list"):
            jp.check_coverage(moved, FULL)

    def test_current_list_must_be_unambiguous(self):
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder) / "Caddyfile"
            path.write_text("@a not remote_ip 1.0.0.0/8 2400::/32\n@b not remote_ip 1.0.0.0/8 2400::/32\n")
            self.assertEqual(jp.current_networks(path), [net("1.0.0.0/8"), net("2400::/32")])
            for text in ("", "@a not remote_ip 1.0.0.0/8\n@b not remote_ip 2.0.0.0/8\n"):
                path.write_text(text)
                with self.assertRaises(ValueError):
                    jp.current_networks(path)


if __name__ == "__main__":
    unittest.main()
