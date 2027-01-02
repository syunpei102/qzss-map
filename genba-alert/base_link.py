"""基地局から端末へ警報を送り，返事を集める．無線機やLANの扱いは外から渡す．

radio.send(電文, wor)  worは，眠っている相手を起こす合図つきで送ること
lan.send(電文, 中継機の番号)  届け先が分からなければ何もしない
"""
import json
import os
import random
import struct
import sys
import threading
import time
from dataclasses import asdict

import orders
import protocol as p
from alert_rules import Alert
from safety_check import Heard

ACK_WAIT_S, LAN_RETRY_S, LAN_TRIES = 0.5, 0.5, 4
END_ALL_SAFE_S, END_S = 600, 7200
PEOPLE_AGAIN_S = (0.4, 1.2)
END_AGAIN_S = 10


def terminal_kind(alert):
    """放送の内容を，端末が鳴らし分ける種類に分ける．"""
    key = alert.key.removeprefix("training|")
    if key.startswith("tsunami"):
        return p.HIGH_GROUND
    if key.startswith("eew"):
        return p.QUAKE
    if key.startswith("intensity"):
        return p.SHOOK
    if key.startswith("flood") or key.startswith("weather") and "斜面" in alert.text:
        return p.SLOPE_RIVER
    return p.ASK


def first_number(now=None):
    """記録がないときに始める電文の番号．前に使った番号より必ず大きくなるよう，時刻から作る(1秒に1つ)．"""
    return max(0, int((time.time() if now is None else now) - 1735689600))      # 2025年1月1日から


def write_state(path, data):
    """書けなくてもTrue/Falseを返すだけにし，警報を送る処理を止めない．"""
    try:
        with open(path + ".new", "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(path + ".new", path)
        return True
    except OSError as e:
        print(f"⚠️ 記録を保存できません．警報は送り続けます: {e}", file=sys.stderr)
        return False


def read_state(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


class Counter:
    """電源を切っても戻らない番号．端末は，前より小さい番号の電文を受けない．"""

    def __init__(self, path=None):
        self.path, self.ok = path, True
        saved = read_state(path) if path else {}
        start = first_number() if path else 0
        # SDカードを替えたり，前に保存できなかったりしても，端末が覚えている番号より大きくする
        self.ctr = self.reserved = max(int(saved.get("ctr", 0)), start)
        self.alert = int(saved.get("alert", start // 10800 % 65535))        # 1日に8つ進む数
        self.ended = int(saved.get("ended", 0))      # 最後に終わらせた警報

    def _save(self):
        if self.path:
            self.ok = write_state(self.path, dict(ctr=self.reserved, alert=self.alert, ended=self.ended))

    def ahead(self, alert):
        """端末のほうが先の番号を覚えていたら，それに合わせる．合わせたらTrue．"""
        if not 0 < (alert - self.alert) % 65536 < 32768:
            return False
        self.alert = alert
        self._save()
        return True

    def past(self, ctr):
        """端末が，もっと先の電文の番号を覚えていた．記録と時計が失われているので，それより先から送る．"""
        if self.path and ctr > self.ctr:
            self.ctr, self.reserved = ctr, ctr + 256
            self._save()

    def finish(self, number):
        self.ended = number
        self._save()

    def next(self):
        self.ctr += 1
        if self.ctr >= self.reserved:
            self.reserved = self.ctr + 256
            self._save()
        return self.ctr

    def next_alert(self):
        self.alert = self.alert % 65535 + 1
        self._save()
        return self.alert


class BaseLink:
    def __init__(self, hub, radio, lan, key, site, counter, clock, rng=None, path=None):
        self.hub, self.radio, self.lan, self.clock = hub, radio, lan, clock
        self.key, self.site, self.counter = key, site, counter
        self.names = list(hub.receivers)              # [基地局, 中継機1, 中継機2, …]
        self.relays = len(self.names) - 1
        if self.relays > p.MAX_RELAYS or any(not 1 <= n <= p.MAX_TERMINALS for n in hub.names):
            raise ValueError("中継機は8台まで，端末の番号は1〜96です")
        self.highest = max(hub.names, default=1)
        self.rng = rng or random.Random()
        self.lock = threading.RLock()
        self.windows, self.jobs = {}, []              # jobs: (時刻, 関数)
        self.lan_wait = {}                            # (中継機, 番号) -> [電文, 次に送る時刻, 残り回数]
        self.active = None                            # 今の警報: dict
        self.hops = {}                                # 中継機 -> 間に入る中継機の数(LoRaで延ばした分)
        self.survey, self.on_survey = None, None      # 中継機どうしの距離: dict(id, ends, ranges)．終わったら on_survey(ranges)
        self.path = path                              # 今の警報を残すファイル
        self.ended_at, self.end_told = None, {}       # 警報を終えた時刻と，端末ごとに終わりを伝え直した時刻
        self.lan_heard = {}                           # 端末 -> Wi-Fiで最後に聞いた時刻
        self.said = {}                                # (端末, 番号) -> 初めて聞いた時刻
        self.blind = lambda: False                    # 衛星を受信できていないか．main.pyが入れる
        self.on_version = None                        # 端末のソフトの版と，更新のようす．update.pyが入れる

    # ---- 送る
    def _seal(self, kind, body):
        return p.seal(self.key, kind, self.site, 0, self.counter.next(), body)

    def _lan_all(self, frame):
        ctr = struct.unpack_from("<I", frame, 3)[0]
        for i in range(1, self.relays + 1):
            self.lan.send(frame, i)
            self.lan_wait[i, ctr] = [frame, self.clock() + LAN_RETRY_S, LAN_TRIES - 1]

    def _lan_people(self, frame):
        """現場のWi-Fiにいる端末へ．聞き逃しに備えて同じ電文を3回送る．端末は番号で見分け，鳴るのは1回だけ．"""
        self.lan.people(frame)
        for later in PEOPLE_AGAIN_S:
            self._at(self.clock() + later, lambda: self.lan.people(frame))

    def _at(self, when, job):
        self.jobs.append((when, job))

    def _broadcast(self, called, flags=0):
        a, zero = self.active, self.clock()
        a["zero"], a["called"], number, round_ = zero, len(called), a["number"], a["round"]
        flags |= (p.TRAINING if a["training"] else 0) | a["reason"] << p.REASON
        flags |= p.ALL if set(called) >= set(self.hub.check.unconfirmed()) else 0

        def body(elapsed):
            return p.alert_body(number, a["kind"], flags, round_, elapsed, self.relays, called, self.highest)
        size = len(body(0)) + p.HEAD + p.TAG

        def on_air():
            if self.active is a or flags & p.END:
                self.radio.send(self._seal(p.ALERT, body(self.clock() - zero + 1.0 + p.airtime(size))), True)
        first = self._seal(p.ALERT, body(0))
        self._lan_all(first)
        self._lan_people(first)
        for turn in range(p.passes(self.relays)):
            self._at(zero + p.send_at(self.relays, turn, 0), on_air)
        self._run()
        lan = all(self.hub.receivers[name]["link"] == "LAN" for name in self.names[1:])
        self.hub.check.at_least = 0 if lan else p.round_seconds(self.relays, len(called), max(self.hops.values(), default=0))
        self._keep()

    # ---- 途中で電源が切れても，警報と確認の結果を失わない
    def _keep(self):
        a = self.active
        if self.path and a and not a.get("ending"):
            check = self.hub.check
            write_state(self.path, dict(
                number=a["number"], kind=a["kind"], reason=a["reason"], training=a["training"], round=a["round"], title=self.hub.title,
                at=time.time(), elapsed=self.clock() - a["started"], alert=a["alert"] and asdict(a["alert"]),
                safe=check.pressed(), there=[n for n in self.hub.names if n not in check.unconfirmed()] if check.two else []))

    def _forget(self):
        if self.path:
            try:
                os.remove(self.path)
            except FileNotFoundError:
                pass
            except OSError as e:
                print(f"⚠️ 終わった警報の記録を消せません: {e}", file=sys.stderr)

    def resume(self):
        """警報の途中で再起動したとき，続きから始める．続けたらTrue．"""
        s = read_state(self.path) if self.path else {}
        with self.lock:
            try:
                elapsed = s["elapsed"] + max(0, time.time() - s["at"])      # 時計が戻っていても，続ける側に倒す
                if elapsed > END_S:
                    self._forget()
                    return False
                alert = s["alert"] and Alert(**{**s["alert"], "regions": tuple(s["alert"]["regions"]), "info": tuple(map(tuple, s["alert"].get("info", ())))})
                reason = int(s.get("reason", 0))
                active = dict(number=int(s["number"]), kind=int(s["kind"]), reason=reason, training=bool(s["training"]),
                              round=int(s["round"]), started=self.clock() - elapsed, all_safe=None, ack_due=False,
                              alert=alert, zero=self.clock(), called=0)
                self.hub.resume_alert(active["number"], str(s["title"]), active["started"], s["safe"], active["kind"] == p.RETURN,
                                      active["kind"] in p.TWO, s.get("there", []), *self._told(active["kind"], reason, active["training"], alert))
            except (KeyError, TypeError, ValueError):
                return False
            self.active = active
            self.counter.ahead(active["number"])
            print("🔁 警報の途中で再起動したので，続きから始めます")
            return True

    def _told(self, kind, reason, training, alert):
        """画面に出す(詳しい内容, 監督者の指示なら確認の言い方)．今から指示を出せるかも画面に伝える．"""
        self.hub.drill, self.hub.swap = training, None if reason else "all" if training else "escape" if kind == p.ASK else None
        if reason:
            orders.check(kind, reason)
            return orders.info(kind, reason), orders.ACTIONS[kind][4]
        return alert.info if alert else (), None

    def start(self, kind, title, training=False, alert=None, reason=0):
        with self.lock:
            now = self.clock()
            self.jobs.clear()
            self.survey = None                        # 警報が先．距離はあとで測り直す
            self.said.clear()
            self.active = dict(number=self.counter.next_alert(), kind=kind, reason=reason, training=training, round=0,
                               started=now, all_safe=None, ack_due=False, alert=alert)
            self.hub.start_alert(self.active["number"], title, kind == p.RETURN, kind in p.TWO, *self._told(kind, reason, training, alert))
            self._broadcast(list(self.hub.names))

    def end(self):
        with self.lock:
            if self.active:
                self.jobs.clear()
                self.active["round"] = 255
                self.active["ending"] = True
                self._forget()
                self._broadcast([], p.END)
                self.counter.finish(self.active["number"])
                self.ended_at = self.clock()
                self.active = None
                self.said.clear()
                self.hub.finish_alert()

    # ---- 画面からの，監督者の指示
    def order(self, kind=p.RETURN, reason=1, training=False):
        """全員へ指示を出す．同じ指示を出していれば何もしない．新しく始めたらTrue．"""
        orders.check(kind, reason)
        with self.lock:
            a = self.active
            if a and a["reason"]:
                if (a["kind"], a["reason"], a["training"]) == (kind, reason, training):
                    return False
                if training and not a["training"]:
                    raise ValueError("本当の指示が出ている間は，訓練を始められません")
            elif a and (training or not a["training"] and not (a["kind"] == p.ASK and kind in orders.ESCAPE)):
                # 端末は1つの指示しか出せない．災害の指示を必ず残す．「責任者に確認」の警報だけは，避難の指示に替えられる
                raise ValueError("災害の警報が出ている間は，この指示を出せません")
            self.start(kind, orders.ACTIONS[kind][3] + ("（訓練）" if training else ""), training, reason=reason)
            return True

    def end_order(self):
        """監督者の指示だけを終える．災害の警報は，画面から止められない．"""
        with self.lock:
            if self.active and not self.active["reason"]:
                raise ValueError("災害の警報は，画面から終わらせられません")
            self.end()

    def on_alert(self, alert):
        """放送する通報を受け取る．急を要するものだけを端末へ送る．"""
        if alert.clear:
            if self.active and self.active["alert"] and self.active["alert"].cleared_by(alert):
                self.end()
        elif alert.level >= 2 and not self._same(alert) and self._worth_ringing(alert):
            self.start(terminal_kind(alert), alert.title or alert.text, alert.training, alert)

    def _same(self, alert):
        """再起動のあとに，今の警報と同じ通報をもう一度受けた．退避の確認をやり直させない．"""
        old = self.active and self.active["alert"]
        return bool(old) and alert.state == old.state and set(alert.keys) <= set(old.keys)

    def _worth_ringing(self, alert):
        """端末は1つの指示しか出せない．今の指示より大事なときだけ鳴らし直す(放送は全部流れる)．"""
        a = self.active
        if not a or a["training"] and not alert.training:
            return True
        if a["reason"]:                                   # 災害は監督者の指示より先．訓練と「責任者に確認」では，避難の指示を消さない
            return not alert.training and not (a["kind"] in orders.ESCAPE and terminal_kind(alert) == p.ASK)
        if a["kind"] == p.HIGH_GROUND:                    # 津波の避難中は，Jアラートのほかは上書きしない
            return terminal_kind(alert) == p.HIGH_GROUND or alert.key.removeprefix("training|").startswith("jalert")
        # 緊急地震速報のすぐ後に来る震度の情報で，退避の確認をやり直させない
        follow_up = alert.key.removeprefix("training|").startswith("intensity")
        return not (follow_up and a["kind"] in p.TWO and self.clock() - a["started"] < 600)

    def _ack(self):
        a = self.active
        if a:
            a["ack_due"] = False
            check = self.hub.check
            body = struct.pack("<H", a["number"]) + p.bitmap(check.pressed(), self.highest)
            if check.two:                                 # 後ろに，集合場所に着いた人の表を続ける
                body += p.bitmap([n for n in self.hub.names if n not in check.unconfirmed()], self.highest)
            frame = self._seal(p.ACK, body)
            self.radio.send(frame, False)
            self._lan_all(frame)
            self._lan_people(frame)

    # ---- 中継機どうしの距離を測る
    def start_survey(self):
        """始めたら，終わるまでの秒数を返す．警報の間や，測っている途中は0．"""
        with self.lock:
            if self.active or self.survey or self.relays < 2:
                return 0
            zero, number = self.clock(), self.counter.next() % 255 + 1

            def frame():
                e = int((self.clock() - zero + 1.0 + p.airtime(p.HEAD + p.TAG + 4)) * 100)
                return self._seal(p.SURVEY, struct.pack("<BHB", number, e, self.relays))
            self._lan_all(self._seal(p.SURVEY, struct.pack("<BHB", number, 0, self.relays)))
            self.survey = mine = dict(id=number, ranges={}, started=zero,
                                      ends=zero + p.survey_seconds(self.relays)[1] + 3 * self.relays + 15)
            for turn in range(p.passes(self.relays)):
                self._at(zero + p.send_at(self.relays, turn, 0),
                         lambda: self.survey is mine and self.radio.send(frame(), True))
            self._run()
            return self.survey["ends"] - zero

    def tell_update(self, terminal, body=b""):
        """ソフトの更新の指示．中身がなければ，今の版を聞くだけ．Wi-Fiだけで送る．"""
        with self.lock:
            self.lan.send(self._seal(p.UPDATE, bytes((terminal,)) + body), terminal - p.RELAY)

    # ---- 受ける
    def receive(self, data, rssi=None, relay=None):
        """relayは，LANで届いたときの中継機の番号(端末なら，番号からp.RELAYを引いた負の数)．電波で届いたときはNone．正しい電文ならTrue．"""
        frame = p.unseal(self.key, self.site, data)
        if frame is None:
            return False
        with self.lock:
            index = frame.sender - p.RELAY
            from_relay = 1 <= index <= self.relays
            if relay is not None:
                if index != relay:
                    return False
            if relay is not None and from_relay:
                if frame.type == p.LANACK:
                    self.lan_wait.pop((index, *struct.unpack("<I", frame.body)), None) if len(frame.body) == 4 else None
                    return True
                self.lan.send(self._lanack(frame.ctr), index)
            if not (from_relay or frame.sender in self.hub.names):
                if 1 <= frame.sender <= p.MAX_TERMINALS:  # 鍵は合っている．画面に出ないまま「届いた」と思わせない
                    self.hub.troubles["未登録"] = f"登録していない端末({frame.sender}番)が動いています．この端末の確認は画面に出ません"
                return False
            # 端末は同じ電文をWi-FiとLoRaの両方で送る．場所はLoRaの強さで決めるので，両方とも受ける
            lan = relay is not None and not from_relay
            if not self.windows.setdefault((frame.sender, lan), p.Window()).fresh(frame.ctr):
                return not lan
            if lan:
                self.lan_heard[frame.sender] = self.clock()
            if from_relay:
                self._from_relay(frame, index, "LoRa" if relay is None else "LAN")
                if relay is None and not self.active and (frame.type == p.STATUS or frame.type == p.HOP and frame.body[:1] == b"\xff"):
                    # LANのない中継機に，ここへ直接届くと知らせる
                    self._at(self.clock() + 0.2, lambda: self.radio.send(self._lanack(frame.ctr), False))
            elif frame.type == p.REPLY and len(frame.body) >= 11:
                number, round_, flags, battery = struct.unpack_from("<HBBB", frame.body)
                self._reply(number, frame.sender, frame.ctr & 255, flags, battery, rssi, frame.body[5:11], self.names[0], lan)
                self._end_again(frame.sender, lan)
            elif frame.type == p.VERSION and len(frame.body) >= 5 and lan:
                if self.on_version:
                    self.on_version(frame.sender, *struct.unpack_from("<BHBB", frame.body))
            elif frame.type == p.BEAT and len(frame.body) >= 2:
                self.hub.terminal_seen(frame.sender, frame.body[0], frame.body[1])
                self._at(self.clock() + 0.2, lambda: self._beatack(frame.sender, relay is not None))
                if len(frame.body) >= 8:
                    self.counter.past(struct.unpack_from("<I", frame.body, 4)[0])
                if frame.body[1] & p.R_ACTIVE:
                    self._end_again(frame.sender, lan)
                if len(frame.body) >= 4:
                    self._number_seen(struct.unpack_from("<H", frame.body, 2)[0])
            return True

    def _end_again(self, terminal, lan):
        """警報は終わったのに，端末がまだ鳴っている．終わりの合図をもう一度送る．

        自分が終わらせた番号だけを送る．端末は，それより新しい警報を止めない．"""
        now = self.clock()
        if self.active or not self.counter.ended or self.ended_at is not None and now - self.ended_at < END_AGAIN_S \
                or now - self.end_told.get(terminal, -END_AGAIN_S) < END_AGAIN_S:
            return
        self.end_told[terminal] = now

        def tell():
            if not self.active:
                frame = self._seal(p.ALERT, p.alert_body(self.counter.ended, p.QUAKE, p.END, 255, 0, self.relays, [], self.highest))
                if lan:
                    self.lan.send(frame, terminal - p.RELAY)
                else:
                    self.radio.send(frame, True)
                    self._lan_all(frame)
        self._at(now + 0.5, tell)

    def _number_seen(self, number):
        """端末のほうが先の番号を覚えていると，警報を古いとみなして鳴らない．番号を合わせ，警報中なら出し直す．"""
        if self.counter.ahead(number):
            print(f"⚠️ 警報の番号が端末より古かったので，{number}に合わせました", file=sys.stderr)
            a = self.active
            if a:
                self.start(a["kind"], self.hub.title, a["training"], a["alert"], a["reason"])

    def _lanack(self, ctr):
        return self._seal(p.LANACK, struct.pack("<IBB", ctr, p.BLIND if self.blind() else 0, 0))

    def _beatack(self, terminal, lan):
        a = self.active
        flags = (p.TRAINING if a["training"] else 0) | a["reason"] << p.REASON if a else 0
        frame = self._seal(p.BEATACK, struct.pack("<BHBBB", terminal, a["number"] if a else 0, a["kind"] if a else 0, flags,
                                                     p.BLIND if self.blind() else 0))
        if lan:
            self.lan.send(frame, terminal - p.RELAY)
        else:
            self.radio.send(frame, False)

    def _from_relay(self, frame, index, link):
        kind, body, via = frame.type, frame.body, None
        if kind == p.HOP:                                 # 先の中継機から預かったもの
            if len(body) <= p.HOP_HEAD or not 1 <= body[2] <= self.relays:
                return
            if body[2] != index:                          # 渡してきた中継機も，動いていると分かる
                self.hub.receiver_seen(self.names[index], link, None, *self._route(index, link))
                link, via = "LoRa", body[3] if 1 <= body[3] <= self.relays and body[3] != body[2] else index
            kind, index, hops, body = body[1] & 15, body[2], body[1] >> 4, body[p.HOP_HEAD:]
        else:
            hops = 0
        name = self.names[index]
        if kind in (p.STATUS, p.REPORT, p.RANGES):
            if via or hops == 0 and (link == "LAN" or frame.type != p.HOP):
                self.hops[index] = hops if via else 0
            route = self.names[via] if via else None
        if kind == p.STATUS and len(body) >= 2:
            self.hub.receiver_seen(name, link, body[0], route)
            for terminal, battery, flags, _ in struct.iter_unpack("4B", body[2:2 + (len(body) - 2) // 4 * 4]):
                if terminal in self.hub.names:
                    self.hub.terminal_seen(terminal, battery, flags)
                    if flags & p.R_ACTIVE:
                        self._end_again(terminal, False)
        elif kind == p.RANGES and len(body) >= 1:
            self.hub.receiver_seen(name, link, None, route)
            if self.survey and body[0] == self.survey["id"]:
                for other, _, dm in struct.iter_unpack("<BBH", body[1:1 + (len(body) - 1) // 4 * 4]):
                    if 1 <= other <= self.relays and other != index and dm != 65535:
                        self.survey["ranges"][index, other] = max(dm / 10, 1)
                self.survey.setdefault("told", set()).add(index)
        elif kind == p.REPORT and len(body) >= 2:
            self.hub.receiver_seen(name, link, None, route)
            number = struct.unpack_from("<H", body)[0]
            for at in range(2, len(body) - p.ENTRY + 1, p.ENTRY):
                terminal, seq, _, flags, battery, rssi = body[at:at + 6]
                self._reply(number, terminal, seq, flags, battery, p.dbm(rssi), body[at + 6:at + 12], name)

    def _route(self, index, link):
        """今の経路を変えない．LANなら，間に入る中継機はない．"""
        return (None if link == "LAN" else self.hub.receivers[self.names[index]].get("via"),)

    def _reply(self, number, terminal, seq, flags, battery, rssi, wifi, receiver, lan=False):
        a = self.active
        if not a or number != a["number"] or terminal not in self.hub.names:
            return
        now = self.clock()
        at = self.said.setdefault((terminal, seq), now)   # 同じ返事は，どの受信機から来ても同じ時刻にする
        if now - at > 120:                                # 番号が一回りした
            at = self.said[terminal, seq] = now
        near = tuple((self.names[r], s, d) for r, s, d in p.near(wifi) if r <= self.relays)
        self.hub.heard(Heard(number, terminal, at, receiver, -130 if rssi is None else rssi,
                             safe=bool(flags & p.R_SAFE), there=bool(flags & p.R_THERE), moving=bool(flags & p.R_MOVING), near=near,
                             via=terminal if lan else None))     # Wi-Fiで届いた返事からは，場所は分からない
        self.hub.terminal_seen(terminal, battery, flags)
        if flags & p.R_SAFE and not a["ack_due"]:         # 返事の順番が終わってから，まとめて受け取りの合図を出す
            a["ack_due"] = True
            quiet = a["zero"] + p.reply_at(self.relays) + a["called"] * p.REPLY_SLOT + 0.05
            self._at(max(now + ACK_WAIT_S, quiet), self._ack)
            self._keep()

    # ---- 時間を進める
    def _run(self):
        now = self.clock()
        due = [job for job in self.jobs if job[0] <= now]
        self.jobs = [job for job in self.jobs if job[0] > now]
        for _, job in sorted(due, key=lambda job: job[0]):
            job()

    def tick(self):
        """0.05秒ごとに呼ぶ．"""
        with self.lock:
            self._run()
            now, a = self.clock(), self.active
            for name, wait in list(self.lan_wait.items()):
                if now >= wait[1]:
                    if wait[2] <= 0:
                        del self.lan_wait[name]
                    else:
                        self.lan.send(wait[0], name[0])
                        wait[1:] = [now + LAN_RETRY_S, wait[2] - 1]
            s = self.survey
            if s and (now >= s["ends"] or len(s.get("told", ())) == self.relays):
                self.survey = None
                if self.on_survey:
                    self.on_survey(s["ranges"])
            if not a:
                return
            called = self.hub.call_due()
            if called:
                a["round"] = a["round"] % 254 + 1
                self._broadcast(called)
            if self.hub.check.unconfirmed():
                a["all_safe"] = None
            elif a["all_safe"] is None:
                a["all_safe"] = now
            if now - a["started"] > END_S or a["all_safe"] is not None and now - a["all_safe"] > END_ALL_SAFE_S:
                self.end()
