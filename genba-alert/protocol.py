"""基地局，中継機，端末で共通の電文．firmware/core/frame.h と同じ形にそろえる．

[0x10|種類][現場][送り主][番号4][中身][確認の値4]．数は小さい桁が先．
確認の値は，現場ごとの鍵で作ったHMAC-SHA256の先頭4バイト．鍵の違う電文と，前に受けた番号の電文は捨てる．
"""
import hashlib
import hmac
import struct
from dataclasses import dataclass

ALERT, REPLY, ACK, BEAT, BEATACK, REPORT, STATUS, LANACK, HOP, SURVEY, RANGES, VERSION, UPDATE = range(1, 14)
TRAINING, END, ALL = 1, 2, 4                           # 警報の印．ALL=まだ終わっていない人を全員呼んでいる
R_SAFE, R_MOVING, R_LOWBATT, R_USB, R_LAN, R_ACTIVE, R_MUTE, R_NOLORA = 1, 2, 4, 8, 16, 32, 64, 128
BLIND = 64                                             # BEATACKとLANACKの印．衛星を受信できないか，基地局への道がなく，警報が来ない
QUAKE, HIGH_GROUND, SLOPE_RIVER, ASK, RETURN, SHOOK, GATHER = 1, 2, 3, 4, 5, 6, 7   # 端末が鳴らし分ける種類．RETURNは画面からの帰還命令，SHOOKは揺れたあとの震度の情報，GATHERは集合場所へ
REASON = 3                                             # 印の上の5ビットは，監督者の指示の理由(orders.py)．0は災害の通報
TWO = (QUAKE, SHOOK)                                   # ボタンを2回に分けて押す．1回目は無事，2回目は集合場所に着いた
R_THERE = 16                                           # 端末の返事の印．集合場所に着いた(中継機の知らせではR_LAN)
RELAY, MAX_RELAYS, MAX_TERMINALS, MAX_FRAME = 200, 8, 96, 197
WOR_SLOT, REPLY_SLOT, ACK_SLOT = 1.5, 0.3, 0.35
HEAD, TAG, ENTRY, NONE = 7, 4, 12, 255
ANY, HOP_HEAD, SURVEY_SLOT = 255, 4, 8
ENTRIES, REPORT_SLOT = 15, 1.1           # LoRaの1電文に入る返事の数，中継機が知らせる1回の時間


@dataclass(frozen=True)
class Frame:
    type: int
    sender: int
    ctr: int
    body: bytes


def _tag(key, data):
    return hmac.new(key, data, hashlib.sha256).digest()[:TAG]


def seal(key, kind, site, sender, ctr, body=b""):
    data = struct.pack("<BBBI", 0x10 | kind, site, sender, ctr) + bytes(body)
    if len(data) + TAG > MAX_FRAME:
        raise ValueError("電文が長すぎます")
    return data + _tag(key, data)


def unseal(key, site, data):
    """正しい電文ならFrame，そうでなければNone．"""
    if not HEAD + TAG <= len(data) <= MAX_FRAME or data[0] >> 4 != 1 or data[1] != site:
        return None
    if not hmac.compare_digest(_tag(key, data[:-TAG]), data[-TAG:]):
        return None
    first, _, sender, ctr = struct.unpack_from("<BBBI", data)
    return Frame(first & 15, sender, ctr, data[HEAD:-TAG])


class Window:
    """同じ電文を2度受けない．順番が少し入れ替わったものは受ける．"""

    def __init__(self):
        self.last, self.seen = 0, 0

    def fresh(self, ctr):
        if ctr > self.last:
            self.seen = (self.seen << min(ctr - self.last, 32) | 1) & 0xFFFFFFFF
            self.last = ctr
            return True
        back = self.last - ctr
        if back >= 32 or self.seen >> back & 1:
            return False
        self.seen |= 1 << back
        return True


def bitmap(numbers, highest):
    data = bytearray((max(highest, 1) + 7) // 8)
    for n in numbers:
        data[(n - 1) // 8] |= 1 << (n - 1) % 8
    return bytes(data)


def alert_body(number, kind, flags, round_, elapsed, relays, called, highest):
    return struct.pack("<HBBBHB", number, kind, flags, round_, min(65535, int(elapsed * 100)), relays) \
        + bitmap(called, highest)


def passes(relays):
    return 2 if relays else 3


def send_at(relays, turn, index):
    return (turn * (relays + 1) + index) * WOR_SLOT


def reply_at(relays):
    return send_at(relays, passes(relays), 0) + 0.2


def survey_seconds(relays):
    """中継機どうしの距離を測り始めるまでと，測り終わるまでの秒数．firmware/core/frame.c と同じ．"""
    start = send_at(relays, passes(relays) + 1, 0) + 1
    return start, start + relays * SURVEY_SLOT


def round_seconds(relays, called, hops=0):
    """1回の呼びかけで，LANのない中継機からLoRaで返事が全部届くまでの秒数．hopsは，間に入る中継機の最大の数．firmware/core/frame.c と同じ順番．"""
    each = ((called + ENTRIES - 1) // ENTRIES + 1) * REPORT_SLOT
    return reply_at(relays) + (called + 2) * REPLY_SLOT + relays * (ACK_SLOT + each * (1 + hops)) + 2 + bool(hops) * (relays + 1) * WOR_SLOT


def airtime(length):
    """LoRa(SF9，帯域125kHz)で電波を出す時間(秒)．起こす合図は含まない．"""
    return ((12.25 + 8 + -(-(8 * length + 8) // 36) * 5) * 4.096 + 1) / 1000


def dbm(byte):
    return byte - 256 if byte else 0


def near(data):
    """端末が見つけた中継機のWi-Fi: [(中継機の番号, 強さ, 距離mかNone)]"""
    return [(r, dbm(s), None if d == NONE else d)
            for r, s, d in struct.iter_unpack("BBB", data) if 1 <= r <= MAX_RELAYS]
