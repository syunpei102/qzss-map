"""監督者が画面から出す指示．理由と行動を選び，短い声をつないで流す．

端末には声を入れてあり，電波では番号だけを送る．文を変えたら firmware/make_voice.py を動かし，端末のソフトも新しくする．
"""
import protocol as p

LEAD = "緊急の連絡です。"
REASONS = {1: ("理由を付けない", ""), 2: ("大雨", "大雨のおそれがあります。"), 3: ("川の増水", "川の水が増えています。"),
           4: ("土砂崩れ", "土砂崩れのおそれがあります。"), 5: ("雷", "雷が近づいています。"), 6: ("強風", "風が強くなっています。"),
           7: ("火災", "火事です。"), 8: ("熱中症", "熱中症のおそれがあります。")}
WARN = {p.HIGH_GROUND: "津波のおそれがあります。", p.SLOPE_RIVER: "土砂崩れや川の氾濫のおそれがあります。"}      # 災害の警報のとき，行動の前に付ける
PRESS = {"out": "避難したら、ボタンを長く押してください。", "ask": "確認したら、ボタンを長く押してください。"}
# 種類: (画面の名前, 端末の声, 最後に続ける声, 見出し, 確認の言い方)
ACTIONS = {
    p.GATHER: ("集合場所へ避難", "すぐに作業を止めて、集合場所へ避難してください。", "out", "避難を指示しています", "避難"),
    p.HIGH_GROUND: ("高い所へ避難", "すぐに作業を止めて、高い所へ避難してください。", "out", "避難を指示しています", "避難"),
    p.SLOPE_RIVER: ("斜面と川から離れる", "すぐに作業を止めて、崖や斜面から離れ、川にも近づかないでください。", "out", "避難を指示しています", "避難"),
    p.ASK: ("作業を止めて確認", "作業を止めて、責任者に確認してください。", "ask", "作業の中止を指示しています", "確認"),
    p.RETURN: ("事務所へ戻る", "作業を止めて、事務所へ戻ってください。戻ったら、ボタンを長く押してください。", None, "帰還を命令しています", "帰還"),
}
ESCAPE = (p.GATHER, p.HIGH_GROUND, p.SLOPE_RIVER)        # 避難の指示．サイレンと赤いライトで知らせる

# 高い所へ逃げると，かえって危ない理由(火災の煙，雷，強風)と，逃げる意味のない理由(熱中症)．選べないようにし，責任者に確認を勧める
NOT_UP = (5, 6, 7, 8)

# 初めから登録してある連絡(order_book.py)．現場で消したり足したりできる
FIRST = [dict(id=1, name="川の水が増えた", kind=p.GATHER, reason=3), dict(id=2, name="火事", kind=p.ASK, reason=7), dict(id=3, name="雷が近い", kind=p.ASK, reason=5)]


def check(kind, reason):
    if type(kind) is not int or kind not in ACTIONS:
        raise ValueError("指示を選んでください")
    if type(reason) is not int or reason not in REASONS:
        raise ValueError("理由を選んでください")
    if kind == p.HIGH_GROUND and reason in NOT_UP:
        raise ValueError(f"「{REASONS[reason][0]}」のときは，高い所へ避難させられません")


def terminal_text(kind, reason):
    """端末から流れる文．"""
    _, text, press, *_ = ACTIONS[kind]
    return LEAD + REASONS[reason][1] + text + (PRESS[press] if press else "")


def office_text(kind, reason):
    """事務所の放送で流す文．ボタンの説明は付けない．"""
    return LEAD + REASONS[reason][1] + ACTIONS[kind][1].split("戻ったら")[0]


def info(kind, reason):
    return (*((("理由", REASONS[reason][0]),) if reason > 1 else ()), ("指示", ACTIONS[kind][0]))


def choices(saved=()):
    """画面に並べるもの．saved: 登録した連絡．"""
    return dict(saved=list(saved), lead=LEAD, reasons=[dict(id=n, name=name, text=text, bars=[p.HIGH_GROUND] if n in NOT_UP else [], suggest=p.ASK if n in NOT_UP else None) for n, (name, text) in REASONS.items()],
                actions=[dict(id=k, name=a[0], text=a[1] + (PRESS[a[2]] if a[2] else ""), title=a[3], word=a[4], escape=k in ESCAPE) for k, a in ACTIONS.items()])
