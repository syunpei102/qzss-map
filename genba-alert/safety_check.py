"""警報のあと，誰が受け取り，誰が退避を確認できていないかを基地局でまとめる．

無線の送受信は含まない．受け取った返事を入れると，状態，次の呼びかけ相手，探し始める場所の目安を返す．
場所は「どの中継機の近くか」までで，点では示さない．返事を受けた時刻の場所であり，今いる場所ではない．
決めごとは hardware/README.md の「受信の自動返事と場所の目安」を見る．
"""
from dataclasses import dataclass, field

SLOT_S = 0.3         # 端末1台に割り当てる返事の時間
CALL_EVERY_S = 60    # 退避を確認できない人への呼びかけ
CALL_FAST_S = 1800   # この時間を過ぎたら，電池のために間隔を広げる
CALL_SLOW_S = 300
CLEAR_DB = 10        # 1番目と2番目の強さの差がこれ以上なら，1か所に絞って示す
NEAR_KEEP_S = 90      # LoRaの返事のほうがこれより新しければ，Wi-Fiの手がかりは使わない
STALE_S = 180        # これより古い場所は「古い」と示す

SAFE, GOING, NO_BUTTON, NO_REPLY = "避難完了", "安全を確認", "応答待ち", "連絡なし"   # 応答待ち=警報は届いたが，ボタンがまだ．連絡なし=届いたかも分からない


@dataclass(frozen=True)
class Heard:
    """1台の受信機(基地局か中継機)が，端末の返事を聞いた記録．"""
    alert: int
    terminal: int
    at: float            # 端末が返事を送った回の時刻．同じ返事なら，どの受信機でも同じ値にする
    receiver: str
    rssi: float
    safe: bool = False   # 退避ボタンによる返事．地震では「無事」
    there: bool = False  # 地震のときの2回目のボタン．集合場所に着いた
    moving: bool = None  # 端末の動きセンサー．分からなければNone
    via: int = None      # 別の端末が代わりに届けたとき，その端末の番号
    near: tuple = ()     # 端末が見つけた中継機のWi-Fi: ((中継機, 強さ, 距離mかNone), …)


@dataclass(frozen=True)
class Place:
    receivers: tuple     # 強く聞こえた順．1つか2つ
    at: float
    clear: bool          # 1か所に絞れたか
    metres: int = None   # Wi-Fiで測った，1つ目の受信機からの距離の目安
    by: str = "LoRa"     # 何から推定したか


@dataclass
class _Person:
    safe_at: float = None
    there_at: float = None
    first_at: float = None    # 初めて返事が来た時刻．警報が届いたことが分かった時刻
    last_at: float = None
    moving: bool = None
    heard: dict = field(default_factory=dict)  # 直接聞こえた最新の返事だけ {受信機: 強さ}
    heard_at: float = None
    near: tuple = ()
    near_at: float = None


class SafetyCheck:
    """1回の警報につき1つ作る．終わったら捨て，場所の記録を残さない．"""

    def __init__(self, alert, terminals, started_at, two=False):
        self.alert, self.started_at, self.two = alert, started_at, two     # two=無事と集合の2回に分けて確かめる
        self.people = {number: _Person() for number in terminals}
        self._called_at = self._all_at = started_at
        self.at_least = 0        # 返事が全部届くのにかかる秒数．これより短い間隔では呼ばない

    def reply_delay(self, terminal, asked=None):
        """返事がぶつからないよう，端末ごとに送る時刻をずらす(秒)．"""
        return list(self.people if asked is None else asked).index(terminal) * SLOT_S

    def add(self, heard):
        """返事を1件入れる．別の警報や，登録のない端末のものは無視してFalseを返す．"""
        person = self.people.get(heard.terminal)
        if person is None or heard.alert != self.alert:
            return False
        if heard.safe and person.safe_at is None:
            person.safe_at = heard.at
        if heard.there and person.there_at is None:
            person.there_at = heard.at
        person.first_at = heard.at if person.first_at is None else min(person.first_at, heard.at)
        if person.last_at is None or heard.at >= person.last_at:
            person.last_at = heard.at
            if heard.moving is not None:
                person.moving = heard.moving
        if heard.near and (person.near_at is None or heard.at >= person.near_at):
            person.near, person.near_at = heard.near, heard.at
        # 別の端末が届けた返事の強さは，届けた端末の場所を表すので，場所には使わない
        if heard.via is None and (person.heard_at is None or heard.at >= person.heard_at):
            if heard.at != person.heard_at:
                person.heard, person.heard_at = {}, heard.at
            person.heard[heard.receiver] = max(heard.rssi, person.heard.get(heard.receiver, -999))
        return True

    def status(self, terminal):
        person = self.people[terminal]
        if person.safe_at is not None:
            return GOING if self.two and person.there_at is None else SAFE
        return NO_REPLY if person.last_at is None else NO_BUTTON

    def times(self, terminal):
        """警報から，(届いたと分かるまで，確認が終わるまで)の秒数．まだならNone．"""
        person = self.people[terminal]
        return tuple(None if at is None else max(0, int(at - self.started_at)) for at in (person.first_at, person.there_at if self.two else person.safe_at))

    def pressed(self):
        """1回目のボタンが届いた人．"""
        return [number for number, person in self.people.items() if person.safe_at is not None]

    def unconfirmed(self):
        return [number for number in self.people if self.status(number) != SAFE]

    def call_now(self):
        """次の due_call で，すぐ呼びかける．"""
        self._called_at = self._all_at = float("-inf")

    def due_call(self, now):
        """呼びかける時刻なら，相手の番号を返す．まだなら空．"""
        every = CALL_EVERY_S if now - self.started_at < CALL_FAST_S else CALL_SLOW_S
        every = max(every, self.at_least)
        if now - self._called_at < every:
            return []
        self._called_at = now
        if self.two and now - self._all_at < CALL_SLOW_S:     # 集合を待つ人は，電池のために間隔を広げる
            return [n for n in self.people if n not in self.pressed()]
        self._all_at = now
        return self.unconfirmed()

    def place(self, terminal):
        """最後に直接聞こえた返事から，場所の目安を出す．手がかりがなければNone．"""
        person = self.people[terminal]
        if person.near and (person.heard_at is None or person.near_at >= person.heard_at - NEAR_KEEP_S):
            return self._place_by_wifi(person)
        order = sorted(person.heard, key=lambda name: (-person.heard[name], name))
        if not order:
            return None
        clear = len(order) == 1 or person.heard[order[0]] - person.heard[order[1]] >= CLEAR_DB
        return Place(tuple(order[:1] if clear else order[:2]), person.heard_at, clear)

    @staticmethod
    def _place_by_wifi(person):
        """Wi-Fiは届く範囲が狭いので，見つかればLoRaより絞れる．距離は，2つとも測れたときだけ順番に使う．"""
        found = list(person.near)
        if all(d is not None for _, _, d in found):
            found.sort(key=lambda n: n[2])
            clear = len(found) == 1 or found[1][2] >= 2 * max(found[0][2], 5)
        else:
            found.sort(key=lambda n: -n[1])
            clear = len(found) == 1 or found[0][1] - found[1][1] >= CLEAR_DB
        return Place(tuple(n[0] for n in found[:1 if clear else 2]), person.near_at, clear, found[0][2], "Wi-Fi")

    def report(self, now, names=None):
        """退避を確認できていない人の一覧(1人1行)．"""
        lines = []
        for number in self.unconfirmed():
            person, place = self.people[number], self.place(number)
            line = f"{(names or {}).get(number, f'端末{number}')}: {self.status(number)}"
            if place:
                age = max(0, int(now - place.at))
                line += f"／{'と'.join(place.receivers)}の近く(推定，{age // 60}分{age % 60}秒前"
                line += "，古い)" if age > STALE_S else ")"
            else:
                line += "／場所の手がかりなし"
            if person.moving is not None:
                line += "／" + ("動きあり" if person.moving else "動きなし")
            lines.append(line)
        return lines
