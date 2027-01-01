"""離れた本社でも，退避の状況を見られるようにする．本社の画面は見るだけで，現場は操作できない．

現場の基地局は，ネット(スターリンクや携帯回線など)がつながっている間だけ，今の状態を本社のサーバーへ送る．
切れても，警報と返事は現場の中だけで動き続ける．

本社のサーバーで:  python3 office.py --key office.key --pin 123456
  この画面は暗号化しない．HTTPSの中継(Caddyやnginxなど)の後ろに置き，外から直接つながせないこと．
現場の config.toml:  [office] url = "https://…/api/report"，key_file = "office.key"
"""
import argparse
import hashlib
import hmac
import json
import os
import threading
import time
import urllib.parse
import urllib.request

import map_view
from dashboard import Handler, make_server

HERE = os.path.dirname(os.path.abspath(__file__))
ALERT_EVERY_S, IDLE_EVERY_S = 3, 30
MAX_BYTES = 200_000
KEEP_S = 86400          # この時間届かなければ，本社に残った名前と場所を捨てる


def read_key(path):
    with open(path, "rb") as f:
        key = f.read().strip()
    if len(key) < 32:
        raise ValueError("本社用の鍵は32文字以上にしてください")
    return key


def sign(key, body):
    return hmac.new(key, body, hashlib.sha256).hexdigest()


class Uploader:
    def __init__(self, hub, config, folder=HERE, clock=time.time, updates=None):
        self.url, self.hub, self.clock, self.updates = config["url"], hub, clock, updates
        parts = urllib.parse.urlsplit(self.url)
        if parts.scheme != "https" and parts.hostname not in ("127.0.0.1", "localhost"):
            raise ValueError("本社の url は https:// で始めてください")
        self.key = read_key(os.path.join(folder, config.get("key_file", "office.key")))
        self.names, self.ok = config.get("names", True), None

    def body(self):
        state = dict(self.hub.state(), updates=self.updates.state() if self.updates else None)
        if not self.names:                    # 名前を現場の外へ出さない
            for person in state["people"] + (state["updates"] or dict(rows=[]))["rows"]:
                person["name"] = f"端末{person['id']}"
            state["log"] = []
        return json.dumps(dict(sent=self.clock(), state=state), ensure_ascii=False).encode()

    def send(self):
        body = self.body()
        request = urllib.request.Request(self.url, body, {"Content-Type": "application/json", "X-Sign": sign(self.key, body)})
        with urllib.request.urlopen(request, timeout=10) as answer:
            answer.read()

    def run_forever(self):
        while True:
            try:
                self.send()
                ok = True
            except Exception as e:            # ネットが切れても，現場の動作は変えない
                ok, why = False, e
            if ok != self.ok:
                self.ok = ok
                print("✅ 本社へ状況を送っています" if ok else f"⚠️ 本社へ送れません．現場の警報と返事には影響ありません: {why}")
            for _ in range(IDLE_EVERY_S // ALERT_EVERY_S):     # 警報が始まったら，待たずに送る
                time.sleep(ALERT_EVERY_S)
                if self.hub.check:
                    break


class Mirror:
    """最後に届いた現場の状態．"""

    def __init__(self, key, clock=time.time):
        self.key, self.clock, self.lock = key, clock, threading.Lock()
        self.last, self.sent, self.at = None, 0, None

    def accept(self, body, signature):
        if not hmac.compare_digest(sign(self.key, body).encode(), signature.encode("utf-8", "replace")):
            return False
        data = json.loads(body)
        with self.lock:
            if data["sent"] <= self.sent or abs(data["sent"] - self.clock()) > 600:   # 録音したものの送り直しを受けない
                return False
            self.sent, self.last, self.at = data["sent"], data["state"], self.clock()
        return True

    def state(self):
        with self.lock:
            age = None if self.at is None else self.clock() - self.at
            if age is None or age > KEEP_S:
                self.last = None
                return dict(demo=False, people=[], receivers=[], log=[], alert=None, office=dict(age=None))
            state = json.loads(json.dumps(self.last))
            # 届いてからの時間を足し，古いものを新しく見せない
            for entry in state["log"]:
                entry["ago"] += int(age)
            if state["alert"]:
                state["alert"]["elapsed"] += int(age)
            if (state.get("satellite") or {}).get("age") is not None:
                state["satellite"]["age"] += int(age)
            for person in state["people"]:
                if person.get("place"):
                    person["place"]["age"] += int(age)
                    person["place"]["old"] = person["place"]["age"] > 180
            return dict(state, office=dict(age=int(age)))


class OfficeHandler(Handler):
    def _source(self):
        """HTTPSの中継が付けた，本当の送り元．全員が中継と同じ扱いだと，1人の間違いで全員が入れなくなる．"""
        return self.headers.get("X-Forwarded-For", "").rsplit(",", 1)[-1].strip() or self.client_address[0]

    def end_headers(self):
        if self.headers and self.headers.get("X-Forwarded-Proto") == "https":      # 一度開いた人は，次から必ずHTTPSでつなぐ
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        super().end_headers()

    def do_POST(self):
        size = self.headers.get("Content-Length", "")
        if self.path != "/api/report" or not size.isdigit() or int(size) > MAX_BYTES:
            self.close_connection = True
            return self._send(404, dict(error="ありません"))
        try:
            ok = self.hub.accept(self.rfile.read(int(size)), self.headers.get("X-Sign", ""))
        except (ValueError, KeyError, TypeError):
            ok = False
        self._send(200 if ok else 403, dict(ok=ok))


def main():
    parser = argparse.ArgumentParser(description="本社で，現場の退避の状況を見る(見るだけ)")
    parser.add_argument("--key", required=True, help="現場と同じ office.key")
    parser.add_argument("--pin", help="6桁以上の暗証番号")
    parser.add_argument("--pin-file", help="暗証番号を書いたファイル．ほかの利用者に見えないよう，--pin の代わりに使う")
    parser.add_argument("--port", type=int, default=8091)
    parser.add_argument("--map-url", default=map_view.PUBLIC, help="「地図」に出すページ．空なら出さない")
    args = parser.parse_args()
    if args.pin_file:
        with open(args.pin_file, encoding="ascii") as f:
            args.pin = f.read().strip()
    if not ((args.pin or "").isdigit() and len(args.pin) >= 6):
        parser.error("--pin は6桁以上の数字にしてください")
    server = make_server(Mirror(read_key(args.key)), "127.0.0.1", args.port, args.pin, OfficeHandler, map_url=args.map_url or None)
    print(f"http://127.0.0.1:{args.port}/ で待っています．HTTPSの中継から，ここへつないでください")
    server.serve_forever()


if __name__ == "__main__":
    main()
