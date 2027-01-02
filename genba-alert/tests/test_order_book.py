import json
import os
import tempfile
import unittest

import orders
import protocol as p
from order_book import LIMIT, OrderBook


class OrderBookTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = os.path.join(folder.name, "orders.json")

    def test_starts_with_examples_that_can_be_sent(self):
        for x in OrderBook(self.path).items:
            orders.check(x["kind"], x["reason"])

    def test_keeps_over_a_restart_and_does_not_bring_back_the_examples(self):
        book = OrderBook(self.path)
        book.add("  斜面が  動いた ", p.SLOPE_RIVER, 4)
        for x in list(book.items)[:3]:
            book.drop(x["id"])
        self.assertEqual([x["name"] for x in OrderBook(self.path).items], ["斜面が 動いた"])
        book.drop(book.items[0]["id"])
        self.assertEqual(OrderBook(self.path).items, [])

    def test_refuses_what_cannot_be_sent(self):
        book = OrderBook(self.path)
        for name, kind, reason in (("火事で高い所", p.HIGH_GROUND, 7), ("種類", 99, 1), ("理由", p.GATHER, 99), ("", p.GATHER, 1), ("あ" * 21, p.GATHER, 1), ("火事", p.ASK, 7), (5, p.ASK, 7), ("a\x00b", p.ASK, 7)):
            with self.assertRaises(ValueError, msg=name):
                book.add(name, kind, reason)
        self.assertEqual(len(book.items), 3)

    def test_has_a_limit(self):
        book = OrderBook(self.path)
        for i in range(LIMIT - 3):
            book.add(f"連絡{i}", p.GATHER, 1)
        with self.assertRaises(ValueError):
            book.add("多い", p.GATHER, 1)

    def test_broken_file_does_not_stop_the_base(self):
        for text in ('{"list": [{"id": 1}, 5, {"id": 2, "name": "火", "kind": 2, "reason": 7}]}', "x", '{"list": 5}', '{"list": null}'):
            with open(self.path, "w") as f:
                f.write(text)
            for x in OrderBook(self.path).items:
                orders.check(x["kind"], x["reason"])

    def test_says_so_when_it_cannot_save(self):
        book = OrderBook(os.path.join(self.path, "ない", "x.json"))
        with self.assertRaises(OSError):
            book.add("斜面", p.GATHER, 1)
        self.assertEqual(len(book.items), 3)
