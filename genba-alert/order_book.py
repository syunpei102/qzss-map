"""登録した緊急の連絡．よく使う理由と行動の組み合わせに名前を付けて残し，すぐ流せるようにする．"""
import threading

import orders
from base_link import read_state, write_state

LIMIT = 20


class OrderBook:
    def __init__(self, path=None):
        self.path, self.lock = path, threading.Lock()
        saved = read_state(path).get("list") if path else None
        self.items = [dict(x) for x in orders.FIRST] if not isinstance(saved, list) else [x for x in saved if self._fits(x)]

    @staticmethod
    def _fits(x):
        """保存した中身が，今のソフトでも流せるか．"""
        try:
            orders.check(x["kind"], x["reason"])
            return type(x["id"]) is int and type(x["name"]) is str
        except (ValueError, KeyError, TypeError):
            return False

    def add(self, name, kind, reason):
        orders.check(kind, reason)
        if type(name) is not str or not 1 <= len(name := " ".join(name.split())) <= 20 or not name.isprintable():
            raise ValueError("名前は1〜20字で入れてください")
        with self.lock:
            if any(x["name"] == name for x in self.items):
                raise ValueError("同じ名前の連絡があります")
            if len(self.items) >= LIMIT:
                raise ValueError(f"登録できるのは{LIMIT}個までです")
            self._keep([*self.items, dict(id=max((x["id"] for x in self.items), default=0) + 1, name=name, kind=kind, reason=reason)])

    def drop(self, number):
        with self.lock:
            self._keep([x for x in self.items if x["id"] != number])

    def _keep(self, items):
        if self.path and not write_state(self.path, dict(list=items)):
            raise OSError("保存できません")
        self.items = items
