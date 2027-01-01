"""端末のソフトを，Wi-Fiで新しくする．

管理者が publish.py で配信したソフトを，基地局が見つけて updates フォルダーに受け取り，画面に「アップデートがあります」と出す．
画面のボタンで，端末へ1台ずつ送る．失敗したらそこで止める．ネットのない現場では，updates フォルダーにファイルを入れてもよい．
ソフトには管理者の署名が要る．現場の基地局と端末が持つのは公開鍵(release.pub)だけなので，盗まれても偽のソフトは配れない．
"""
import hashlib
import collections
import json
import os
import secrets
import socket
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass

from protocol import RELAY

HERE = os.path.dirname(os.path.abspath(__file__))
FEED = "https://github.com/syunpei102/qzss-map/releases/download/genba-firmware/latest.json"     # 管理者が配信する場所
MAGIC, MARK_AT, APP_AT = 0x414E4547, 288, 0x20000      # firmware/common/device/ota.h と同じ．APP_ATは，まとめたファイルの中のソフトの場所
BOARDS = {1: "本番の端末", 2: "試作の端末"}
IDLE, LOADING, REFUSED, FAILED, PROVING, WRITTEN = range(6)
WHY = {1: "電池が40%より少ないので始めません．充電してから", 2: "もう同じか新しいソフトです", 3: "この基板のソフトではありません",
       4: "署名を確かめられません．setupか登録をやり直してください", 5: "警報が来たので中止しました", 6: "LoRaの無線機が動いていません",
       7: "Wi-Fiが途切れました", 8: "受け取ったファイルが壊れています", 9: "端末に書き込めません", 10: "新しいソフトが動かなかったので，前のソフトに戻りました"}
AGAIN_S, ANSWER_S, STALL_S, REBOOT_S = 3, 45, 60, 720    # 端末は，10分話せなければ前のソフトに戻る
SIZE_MAX = 1700 * 1024
CHECK_S = 3600                          # 配信を確かめる間隔


@dataclass(frozen=True)
class Image:
    board: int
    version: int
    data: bytes

    @property
    def sha(self):
        return hashlib.sha256(self.data).digest()


def read_image(path):
    """端末のソフトなら Image，そうでなければ None．USBで書くためのまとめたファイルでも，ソフトの部分を取り出す．"""
    with open(path, "rb") as f:
        whole = f.read(8 << 20)
    for data in (whole, whole[APP_AT:]):
        if image := parse(data):
            return image
    return None


def parse(data):
    if len(data) > MARK_AT + 16 and data[0] == 0xE9 and len(data) <= SIZE_MAX:
        magic, board, version, _ = struct.unpack_from("<4I", data, MARK_AT)
        if magic == MAGIC and board in BOARDS and 0 < version < 65536:
            return Image(board, version, data)
    return None


def head(image):
    """署名する中身: [基板][版2][大きさ4][SHA-256]．端末への指示は，これに署名64を付けたもの．"""
    return struct.pack("<BHI", image.board, image.version, len(image.data)) + image.sha


def message(image, boot=None):
    return b"genba-update" + head(image) if boot is None else b"genba-first" + head(image) + hashlib.sha256(boot).digest()


def signed(image, sign, public, boot=None):
    """管理者の署名が正しいか．publicは，公開鍵の16進128文字．bootは，はじめての端末に一緒に書く起動の部分．"""
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
    try:
        key = ec.EllipticCurvePublicNumbers(int(public[:64], 16), int(public[64:], 16), ec.SECP256R1()).public_key()
        key.verify(encode_dss_signature(int.from_bytes(sign[:32], "big"), int.from_bytes(sign[32:], "big")), message(image, boot), ec.ECDSA(hashes.SHA256()))
        return len(sign) == 64
    except (InvalidSignature, ValueError):
        return False


def public_key(folder=HERE):
    """端末と基地局に入れる，管理者の公開鍵．"""
    try:
        with open(os.path.join(folder, "release.pub"), encoding="ascii") as f:
            text = f.read().strip()
    except FileNotFoundError:
        raise ValueError("release.pub がありません．管理者が python3 publish.py key で作ったものを置いてください") from None
    if len(bytes.fromhex(text)) != 64:
        raise ValueError("release.pub の中身が違います")
    return text


class Updater:
    def __init__(self, link, home=HERE, port=47101, feed=FEED, host="0.0.0.0", clock=time.monotonic):
        self.link, self.home, self.feed, self.clock = link, home, feed, clock
        self.images_at = os.path.join(home, "updates")
        self.note, self.checked, self.wake = "", "まだ確かめていません" if feed else "自動の確認は切ってあります", threading.Event()
        self.asked = {}                         # 端末 -> 版を聞いた時刻
        self.signs = {}                         # ファイル名 -> (更新時刻, Image, 署名)
        self.lock = threading.RLock()
        self.seen = {}                          # 端末 -> (基板, 版, ようす, くわしく, 時刻)
        self.result = {}                        # 端末 -> 終わったあとに出す文
        self.queue, self.now = [], None         # これから更新する端末と，今の1台 dict(id, step, at, sent, image, body)
        self.images, self.looked = {}, None
        self.sock, self.trouble = None, None
        self.looking, self.kit = threading.Lock(), ()          # kit=一式に入っている，まとめたソフトの場所
        try:
            self.sock = socket.create_server((host, port))
        except OSError as e:                    # 警報には関係ないので，止めない
            self.trouble = f"更新の受け渡しを始められません: {e}"
        # 警報の処理(link)は，知らせを置いていくだけで，こちらを待たない．待つと，互いに待ち合って警報が止まる
        self.inbox = collections.deque(maxlen=1000)
        link.on_version = lambda *news: self.inbox.append(news)

    def jobs(self):
        return [self._serve_forever, self._tick_forever, *([self._look_forever] if self.feed else [])] if self.sock else []

    # ---- 配信されたソフトを見つけて，受け取る
    def find(self):
        """基板ごとに，署名の正しい，いちばん新しいもの: {基板: (Image, 署名)}"""
        best, self.note = {}, ""
        try:
            public, names = public_key(self.home), sorted(n for n in os.listdir(self.images_at) if n.endswith(".bin"))
        except (OSError, ValueError):
            return best
        for name in names:
            path = os.path.join(self.images_at, name)
            try:
                stamp = os.stat(path).st_mtime_ns, os.stat(path[:-4] + ".json").st_mtime_ns
                if self.signs.get(name, (None,))[0] != stamp:       # 大きいので，変わったときだけ読む
                    image = read_image(path)
                    with open(path[:-4] + ".json", encoding="utf-8") as f:
                        about = json.load(f)
                    sign = bytes.fromhex(about["sign"])
                    self.signs[name] = (stamp, image if image and signed(image, sign, public) else None, sign, str(about.get("note", ""))[:200])
            except (OSError, ValueError, KeyError, TypeError):
                continue
            _, image, sign, note = self.signs[name]
            if image and (image.board not in best or image.version > best[image.board][0].version):
                best[image.board] = (image, sign)
                self.note = note
        return best

    def _get(self, url, most):
        if not url.startswith(("https://", "http://127.0.0.1:")):
            raise ValueError("配信の場所は https:// にしてください")
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "firmware-check"}), timeout=30) as r:
            data = r.read(most + 1)
        if len(data) > most:
            raise ValueError("配信のファイルが大きすぎます")
        return data

    def look(self):
        """配信を確かめ，新しいものを updates フォルダーに受け取る．受け取るだけで，端末には送らない．"""
        with self.looking:
            self._look()

    def _save(self, name, data):
        path = os.path.join(self.images_at, name)
        with open(path + ".new", "wb") as out:
            out.write(data)
        os.replace(path + ".new", path)

    def _look(self):
        try:
            public, got = public_key(self.home), 0
            latest = json.loads(self._get(self.feed, 20000))
            os.makedirs(self.images_at, exist_ok=True)
            with self.lock:
                have = {b: i.version for b, (i, _) in self.find().items()}
            for f in latest["files"]:
                board, version, name = int(f["board"]), int(f["version"]), f"terminal-{int(f['board'])}-v{int(f['version'])}"
                first = f.get("first")                            # 古い配信には，はじめての端末用の部分がない
                lacks = first and not os.path.exists(os.path.join(self.images_at, name + ".boot"))
                if board not in BOARDS or version < have.get(board, 0) or version == have.get(board, 0) and not lacks:
                    continue
                image, sign = parse(self._get(self.feed.rsplit("/", 1)[0] + f"/{name}.bin", SIZE_MAX)), bytes.fromhex(f["sign"])
                if not image or (image.board, image.version) != (board, version) or not signed(image, sign, public):
                    raise ValueError("配信されたソフトの署名が正しくないので，使いません")
                about = dict(sign=f["sign"], note=str(latest.get("note", ""))[:200])
                if first:
                    boot = self._get(self.feed.rsplit("/", 1)[0] + f"/{name}.boot", APP_AT)
                    if len(boot) != APP_AT or not signed(image, bytes.fromhex(first), public, boot):
                        raise ValueError("配信されたソフトの署名が正しくないので，使いません")
                    self._save(name + ".boot", boot)
                    about["first"] = first
                self._save(name + ".bin", image.data)
                self._save(name + ".json", json.dumps(about, ensure_ascii=False).encode())
                got += 1
            self.checked = "最新の配信を受け取りました" if got else "新しい配信はありません"
        except urllib.error.HTTPError as e:
            self.checked = "配信はまだありません" if e.code == 404 else f"配信の場所が答えません({e.code})"
        except ValueError as e:
            self.checked = str(e) if str(e).endswith(("ください", "使いません", "すぎます", "違います")) else "配信の中身を読めません"
        except (OSError, KeyError, TypeError):
            self.checked = "ネットにつながらないので，配信を確かめられません"
        with self.lock:
            self.looked = None

    def first(self, board):
        """まだソフトのない端末に，USBで書く中身: (版, 先頭から書くデータ)．配信と，一式に入っているもののうち，新しい方．"""
        if self.feed:
            self.look()
        found = []
        for path in self.kit:                                  # この機械に自分で置いたもの
            try:
                with open(path, "rb") as f:
                    whole = f.read(8 << 20)
            except OSError:
                continue
            image = parse(whole[APP_AT:])
            if image and image.board == board and whole[0] == 0xE9:
                found.append((image.version, 0, whole))
        with self.lock:
            best = self.find()
        if board in best:
            image = best[board][0]
            base = os.path.join(self.images_at, f"terminal-{board}-v{image.version}")
            try:
                with open(base + ".boot", "rb") as f:
                    boot = f.read(APP_AT + 1)
                with open(base + ".json", encoding="utf-8") as f:
                    sign = bytes.fromhex(json.load(f)["first"])
                if len(boot) == APP_AT and signed(image, sign, public_key(self.home), boot):
                    found.append((image.version, 1, boot + image.data))
            except (OSError, ValueError, KeyError, TypeError):
                pass
        if not found:
            raise ValueError("はじめての端末に入れるソフトがありません．ネットにつなぐか，管理者にソフトの配信を頼んでください")
        version, _, whole = max(found, key=lambda x: x[:2])
        return version, whole

    def _look_forever(self):
        while True:
            if not self.link.active:
                self.look()
            self.wake.wait(CHECK_S)
            self.wake.clear()

    # ---- 画面から
    def ask(self):
        """今すぐ配信を確かめる．"""
        self.checked = "確かめています"
        self.wake.set()

    def start(self, terminals=None):
        with self.lock:
            if not self.sock:
                raise ValueError("更新の受け渡しの準備ができていません")
            if self.link.active:
                raise ValueError("警報や帰還命令が出ている間は，更新できません")
            self._drain()
            names = self.link.hub.names
            if self.now or self.queue:
                # ほかの端末を更新している間に押された端末は，順番を待たせる
                more = [n for n in terminals or () if n in names and n not in self.queue and not (self.now and self.now["id"] == n)]
                if not more:
                    raise ValueError("もう更新しています")
                for n in more:
                    self.result.pop(n, None)
                self.queue += more
                return
            self.images = self.find()
            if not self.images:
                raise ValueError("配信されたソフトがまだありません")
            self.queue = [n for n in (names if terminals is None else terminals) if n in names]
            if not self.queue:
                raise ValueError("その番号の端末はありません")
            self.result = {}

    def state(self):
        with self.lock:
            self._drain()
            if self.looked is None or self.clock() - self.looked > 10:
                self.looked, self.newest = self.clock(), {b: i.version for b, (i, _) in self.find().items()}
            rows = []
            for n, name in self.link.hub.names.items():
                seen = self.seen.get(n)
                if self.now and self.now["id"] == n:
                    text = {"ask": "端末を呼んでいます", "offer": "端末へ指示しています", "load": f"送っています {self.now.get('percent', 0)}%",
                            "boot": "新しいソフトを確かめています"}[self.now["step"]]
                elif n in self.queue:
                    text = "順番を待っています"
                else:
                    text = self.result.get(n)
                if text or seen:
                    rows.append(dict(id=n, name=name, version=seen and seen[1], text=text or f"版{seen[1]}", ok=n not in self.result or self.result[n].startswith("✅"),
                                     newer=bool(seen) and self.newest.get(seen[0], 0) > seen[1]))
            return dict(busy=bool(self.now or self.queue), ready=bool(self.newest and self.sock), newest=max(self.newest.values(), default=None),
                        available=any(r["newer"] for r in rows), note=self.note, checked=self.checked, rows=rows)

    # ---- 1台ずつ進める
    def _drain(self):
        while self.inbox:
            self._on_version(*self.inbox.popleft())

    def _on_version(self, terminal, board, version, state, detail):
        with self.lock:
            self.seen[terminal] = (board, version, state, detail, self.clock())
            w = self.now
            if not w or w["id"] != terminal:
                return
            image = w.get("image")
            if w["step"] == "ask":
                image, sign = self.images.get(board, (None, b""))
                if not image:
                    return self._finish("この基板用のソフトは配信されていません", False)
                if state == PROVING:
                    return None
                if version >= image.version:
                    return self._finish(f"もう新しいソフトです(版{version})", True)
                w.update(image=image, body=head(image) + sign, step="offer", at=self.clock(), sent=-99)
            elif version == image.version:
                if state != PROVING:
                    return self._finish(f"更新できました(版{version})", True)
            elif state == LOADING:
                if w["step"] != "load" or detail != w.get("percent"):
                    w.update(step="load", at=self.clock(), percent=detail)
            elif state == WRITTEN:
                w.update(step="boot", at=self.clock())
            elif state in (REFUSED, FAILED) and w["sent"] > 0:
                # 前の更新の失敗が残っていることがある．指示を送ってからの答えだけを見る
                return self._finish(WHY.get(detail, "更新できませんでした"), False)

    def _finish(self, text, good):
        terminal, self.now = self.now["id"], None
        self.result[terminal] = ("✅ " if good else "⚠️ ") + text
        if not good:                            # 同じ失敗を，ほかの端末に広げない
            for n in self.queue:
                self.result[n] = "⚠️ 前の端末で失敗したので，まだ更新していません"
            self.queue = []

    def tick(self):
        with self.lock:
            self._drain()
            if not self.now:
                if not self.queue:
                    return self._ask_versions()
                self.now = dict(id=self.queue.pop(0), step="ask", at=self.clock(), sent=-99)
            w, now = self.now, self.clock()
            if self.link.active and w["step"] in ("ask", "offer"):
                return self._finish(WHY[5], False)
            limit = dict(ask=ANSWER_S, offer=ANSWER_S, load=STALL_S, boot=REBOOT_S)[w["step"]]
            if now - w["at"] > limit:
                return self._finish("端末から答えがありません．Wi-Fiと電池を確かめてください", False)
            if now - w["sent"] >= AGAIN_S:
                w["sent"] = now
                self.link.tell_update(w["id"], w["body"] if w["step"] == "offer" else b"")

    def _ask_versions(self):
        """Wi-Fiでつながっているのに版が分からない端末へ，1分に1回聞く(基地局だけが再起動したとき)．"""
        if self.link.active:
            return
        for n in list(getattr(self.link.lan, "known", ())):
            n += RELAY
            if 1 <= n and n in self.link.hub.names and n not in self.seen and self.clock() - self.asked.get(n, -60) >= 60:
                self.asked[n] = self.clock()
                self.link.tell_update(n)

    def _tick_forever(self):
        while True:
            try:
                self.tick()
            except Exception as e:              # 更新の異常で，警報を止めない
                print(f"❌ 更新の処理で異常: {e!r}", file=sys.stderr)
            time.sleep(.1)

    # ---- 本体を渡す．欲しいファイルのSHA-256を受け取り，合うものを返す
    def _serve_forever(self):
        slots = threading.Semaphore(4)
        while True:
            try:
                line, _ = self.sock.accept()
            except OSError:
                if self.sock.fileno() < 0:
                    return
                time.sleep(1)
                continue
            if not slots.acquire(blocking=False):
                line.close()
                continue
            threading.Thread(target=self._serve, args=(line, slots), daemon=True).start()

    def _serve(self, line, slots):
        try:
            with line:
                line.settimeout(15)
                want = b""
                while len(want) < 32:
                    got = line.recv(32 - len(want))
                    if not got:
                        return
                    want += got
                for image, _ in list(self.images.values()):
                    if secrets.compare_digest(image.sha, want):
                        line.sendall(image.data)
        except OSError:
            pass
        finally:
            slots.release()
