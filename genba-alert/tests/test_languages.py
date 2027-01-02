"""端末の声の，ほかの言葉の原稿とデータ．"""
import csv
import hashlib
import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path[:0] = [ROOT, os.path.join(ROOT, "firmware")]
import languages as L  # noqa: E402
import orders  # noqa: E402


def read(*path):
    with open(os.path.join(ROOT, *path), encoding="utf-8") as f:
        return f.read()


class Languages(unittest.TestCase):
    def test_every_language_has_every_sentence(self):
        self.assertEqual(set(L.TEXTS) | {"ja"}, set(L.LANGUAGES))
        for lang, texts in L.TEXTS.items():
            self.assertEqual(set(texts), set(L.CLIPS), lang)
            self.assertTrue(all(t.strip() and "@" not in t for t in texts.values()), lang)
        self.assertEqual({f"r{n}" for n, (_, t) in orders.REASONS.items() if t}, {c for c in L.CLIPS if c[0] == "r"})

    def test_same_order_and_place_as_the_terminal(self):
        sound = read("firmware", "terminal", "main", "sound.c")
        table = re.findall(r"\{(\w+)_a, ", re.search(r"clips\[\]\[2\] = (.*);", sound)[1])
        self.assertEqual(tuple(n for n in table if n not in ("siren", "chime")), L.CLIPS)
        rows = {r[0].strip(): [c.strip() for c in r] for r in csv.reader(x for x in read("firmware", "terminal", "partitions.csv").splitlines() if x[0] != "#")}
        self.assertEqual((int(rows["voice"][3], 16), rows["voice"][4]), (L.AT, f"{L.SIZE // 1024}K"))
        self.assertGreaterEqual(L.AT, int(rows["ota_1"][3], 16) + 1700 * 1024)

    def test_screen_uses_the_same_names(self):
        table = re.search(r"const LANG=\{(.*?)\};", read("dashboard.html"))[1]
        shown = {k: (name, short, group) for k, name, short, group in re.findall(r"(\w+):\['([^']*)','([^']*)','([^']*)'", table)}
        self.assertEqual(shown, {k: (name.split(" (")[0], short, group) for k, (name, short, group) in L.LANGUAGES.items()})

    def test_broken_pack_is_found(self):
        clips = {n: bytes([i]) * (i + 1) for i, n in enumerate(L.CLIPS)}
        data = L.pack("fil", clips)
        self.assertEqual(L.unpack(data), clips)
        self.assertRegex(L.spoken(data), r"^fil:[0-9a-f]{4}$")
        for bad in (data[:-1], data[:60] + b"\xff" + data[61:], b"X" + data[1:], data + b"x"):
            self.assertRaises(ValueError, L.unpack, bad)
        self.assertRaises(ValueError, L.pack, "vi", dict(clips, kind1=bytes(L.SIZE)))

    def test_files_match_the_list(self):
        for lang, about in L.listed().items():
            with open(os.path.join(ROOT, "voices", lang + ".voice"), "rb") as f:
                data = f.read()
            self.assertEqual((len(data), hashlib.sha256(data).hexdigest()), (about["size"], about["sha256"]), lang)
            L.unpack(data)
            self.assertTrue(L.spoken(data).startswith(lang + ":"))
            for name in L.CLIPS:
                self.assertTrue(os.path.exists(os.path.join(ROOT, "app", "voice", lang, name + ".mp3")), (lang, name))


if __name__ == "__main__":
    unittest.main()
