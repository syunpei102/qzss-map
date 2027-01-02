"""解読済みの災危通報を「この現場で鳴らすか，何と読み上げるか」に変換する．

入出力を持たない判定だけのモジュール．機器の操作は outputs.py が行う．
都道府県の番号はJISコード(北海道=1 … 沖縄県=47)．
"""
import datetime
import json
import math
import os
import re
import unicodedata
from dataclasses import dataclass, replace

import orders

CAUTION = 1  # チャイム＋音声
DANGER = 2   # 回転灯＋サイレン＋音声

PREFECTURES = (
    "北海道 青森県 岩手県 宮城県 秋田県 山形県 福島県 茨城県 栃木県 群馬県 埼玉県 千葉県 "
    "東京都 神奈川県 新潟県 富山県 石川県 福井県 山梨県 長野県 岐阜県 静岡県 愛知県 三重県 "
    "滋賀県 京都府 大阪府 兵庫県 奈良県 和歌山県 鳥取県 島根県 岡山県 広島県 山口県 徳島県 "
    "香川県 愛媛県 高知県 福岡県 佐賀県 長崎県 熊本県 大分県 宮崎県 鹿児島県 沖縄県"
).split()
PREF_CODE = {name: i for i, name in enumerate(PREFECTURES, 1)}

TOHOKU, KANTO = range(2, 8), range(8, 15)
SEA_OF_JAPAN_KINKI_CHUGOKU = (26, 28, 31, 32, 35)

# 緊急地震速報の予報区(1〜51は規則的なので _eew_prefs で計算する)
EEW_AREAS = {
    52: (46,), 53: (47,), 54: (47,), 55: (47,), 56: (47,),
    57: (1,), 58: TOHOKU, 59: KANTO, 60: (13,), 61: (13,), 62: range(15, 19),
    63: (19, 20), 64: range(21, 25), 65: range(25, 31), 66: range(31, 36),
    67: range(36, 40), 68: range(40, 47), 69: (46,), 70: (47,),
}

# 都道府県名で始まらない津波予報区
TSUNAMI_AREAS = {
    "オホーツク海沿岸": (1,), "陸奥湾": (2,),
    "東北地方太平洋沿岸": (2, 3, 4, 7), "東北地方日本海沿岸": (2, 5, 6),
    "東京湾内湾": (12, 13, 14), "伊豆諸島": (13,), "小笠原諸島": (13,),
    "相模湾・三浦半島": (14,), "佐渡": (15,), "伊勢・三河湾": (23, 24),
    "関東地方": KANTO, "伊豆・小笠原諸島": (13,), "北陸地方": range(15, 19),
    "東海地方": range(21, 25), "淡路島南部": (28,), "隠岐": (32,),
    "近畿四国太平洋沿岸": (24, 30, 36, 38, 39),
    "近畿中国日本海沿岸": SEA_OF_JAPAN_KINKI_CHUGOKU,
    "瀬戸内海沿岸": (27, 28, 30, 33, 34, 35, 36, 37, 38, 40, 44),
    "有明・八代海": (40, 41, 42, 43), "壱岐・対馬": (42,),
    "種子島・屋久島地方": (46,), "奄美群島・トカラ列島": (46,),
    "九州地方東部": (40, 44, 45, 46), "九州地方西部": (40, 41, 42, 43, 46),
    "薩南諸島": (46,), "沖縄本島地方": (47,), "大東島地方": (47,),
    "宮古島・八重山地方": (47,),
}

INTENSITY_CODES = {"4": 2, "5弱": 3, "5強": 4, "6弱": 5, "6強": 6, "7": 7}

# 発表からこの分数を過ぎた地震の情報では鳴らさない(衛星は同じ通報を繰り返し放送する)
QUAKE_MAX_AGE_MIN = 10

# 毎回同じ文．起動時に音声を作って保存し，すぐ読み始められるようにする．
# 文面を変えたらここも変える(tests の FixedSentences が食い違いを見つける)．
ORDER_SENTENCES = tuple(dict.fromkeys(s + "。" for k in orders.ACTIONS for r in orders.REASONS for s in orders.office_text(k, r).split("。") if s))
FIXED_SENTENCES = (
    "緊急地震速報です。", "強い揺れに警戒してください。", "作業を中止し、安全を確保してください。",
    "地震の情報です。", "作業を中止し、足場や重機、斜面から離れてください。", "周囲の安全を確認してください。",
    "大津波警報です。", "津波警報です。", "津波に関する警報です。", "津波警報は、解除されました。",
    "ただちに作業を中止し、高い所へ避難してください。",
    "気象の情報です。", "ただちに作業を中止し、命を守る行動をとってください。",
    "斜面や沢から離れてください。", "天気の急変に注意してください。",
    "火山の情報です。", "作業を中止し、火口や谷筋から離れてください。", "今後の情報に注意してください。",
    "洪水の情報です。", "ただちに川から離れてください。", "川の増水に注意してください。",
    "南海トラフ地震に関連する情報が発表されました。", "詳しい内容を確認してください。",
    "Jアラートです。", "直ちに避難。", "ただちに安全を確保してください。", "自治体からの情報です。",
    "先ほどの緊急地震速報は、取り消されました。", "先ほどの情報は、取り消されました。",
    "これは訓練です。", *ORDER_SENTENCES,
    "衛星の受信が、回復しました。",
    "衛星を受信できていません。", "アンテナと、受信機の接続を確認してください。",
)

# 電文に入っている気象庁のメッセージ(番号)のうち，避難の判断に役立つもの．急ぐ順．
# 「被害の心配はありません」のような，ほかの地域向けの文が一緒に届くため，選んで読む．
_KEEP_AWAY = "津波は繰り返し襲ってきます。警報が解除されるまで安全な場所から離れないでください。"
TSUNAMI_MESSAGES = {
    141: "東日本大震災クラスの津波が来襲します。",
    113: "早いところでは、既に津波が到達していると推定されます。",
    **{n: "沖合で高い津波を観測したため、警報を切り替えました。" for n in range(142, 148)},
    148: "沖合で高い津波を観測したため、予想される津波の高さを切り替えました。",
    111: "場所によっては、観測した津波の高さよりさらに大きな津波が到達しているおそれがあります。",
    112: "今後、津波の高さは更に高くなることも考えられます。",
    115: "沖合での観測値であり、沿岸では津波はさらに高くなります。",
    109: "津波と満潮が重なると、津波はより高くなりますので一層厳重な警戒が必要です。",
    121: _KEEP_AWAY, 122: _KEEP_AWAY,
}
TSUNAMI_HEIGHTS = {  # 電文の番号 -> 読み上げる文．不明(14)などは読まない
    n: f"予想される高さは、{text}。" for n, text in {
        1: "0.2メートル未満です", 2: "最大1メートルです", 3: "最大3メートルです",
        4: "最大5メートルです", 5: "最大10メートルです", 6: "10メートルを超えます"}.items()}
TSUNAMI_ARRIVED = "早い所では、津波の到達予想時刻を過ぎています。"
TSUNAMI_MESSAGE_MAX = 3  # 読み上げが長くなりすぎないようにする
TSUNAMI_CLEAR_MESSAGES = dict.fromkeys((103, 104, 105, 213, 214), "今後もしばらく海面変動が続くと思われます。")
NANKAI_LABELS = {1: "調査中", 2: "調査中", 3: "調査中", 4: "巨大地震警戒", 5: "巨大地震注意", 6: "調査終了"}

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "hazard_names.json"),
          encoding="utf-8") as _f:
    HAZARD_JA = json.load(_f)
VOLCANO_HAZARDS = ("Volcano eruption", "Ash fall", "Lava flow", "Pyroclastic flow", "Volcanic mud flow")


@dataclass(frozen=True)
class Alert:
    key: str       # 同じ情報かどうかを見分ける
    level: int
    text: str      # 読み上げる文
    clear: bool = False
    training: bool = False
    regions: tuple = ()  # 地域ごとに発表・解除される情報の対象地域
    state: str = ""      # 段階(津波警報と大津波警報など)．変わったら鳴らし直す
    issued: str = ""     # 発表時刻
    title: str = ""      # 画面の見出し．空なら text を出す
    info: tuple = ()     # 画面に出す詳しい内容 ((項目, 値), …)

    @property
    def keys(self):
        return tuple(self.key + r for r in self.regions) or (self.key,)

    def cleared_by(self, clear):
        return all(k.startswith(clear.keys) for k in self.keys)

    def updates(self, old):
        """old と同じ地域の，別の段階の情報か．"""
        return self.state != old.state and not set(self.keys).isdisjoint(old.keys)


@dataclass(frozen=True)
class Site:
    prefectures: frozenset = frozenset()  # 空なら全国
    tsunami: bool = True
    volcano: bool = False
    rivers: tuple = ()
    min_intensity: int = 3

    @classmethod
    def from_config(cls, config):
        site = config.get("site", {})
        names = site.get("prefectures", [])
        unknown = [n for n in names if n not in PREF_CODE]
        if unknown:
            raise ValueError(f"都道府県名が正しくありません: {unknown}(例: 東京都)")
        intensity = str(config.get("alarm", {}).get("min_intensity", "5弱"))
        if intensity not in INTENSITY_CODES:
            raise ValueError(f"min_intensity が正しくありません: {intensity}")
        return cls(frozenset(PREF_CODE[n] for n in names), bool(site.get("tsunami", True)), bool(site.get("volcano", False)),
                   tuple(site.get("rivers", [])), INTENSITY_CODES[intensity])

    def covers(self, prefs):
        """prefs=None は「場所を判別できない」．聞き逃しを避けて対象とみなす．"""
        return not self.prefectures or prefs is None or bool(self.prefectures & set(prefs))


def _eew_prefs(code):
    if 1 <= code <= 4:
        return (1,)
    if 5 <= code <= 16:
        return (code - 3,)
    if code in (17, 18):
        return (13,)
    if 19 <= code <= 51:
        return (code - 5,)
    return EEW_AREAS.get(code)


def _name_prefs(name):
    for pref, code in PREF_CODE.items():
        if name.startswith(pref):
            return (code,)
    return TSUNAMI_AREAS.get(name)


def _join(names):
    return "、".join(dict.fromkeys(names))


def _order(title, detail, action, danger):
    """緊急のときは，長くなりうる地域名より先に，とるべき行動を読む．"""
    return title + (action + detail if danger else detail + action)


def _library_message(p):
    """定型文．濁点が別の文字になっている電文があるため，1文字にそろえる．"""
    return unicodedata.normalize("NFC", p.get("a11_japanese_library_ja") or "").replace("\n", "")


def is_training(p):
    return bool(p.get("is_test_data") or p.get("report_classification_no") == 7
                or p.get("a1_message_type") == "Test"
                or p.get("a4_hazard_type") == "Test alert"
                or "テストです" in _library_message(p))


def age_minutes(p, now):
    """発表からの経過分．電文には年がないので，今に最も近い年とみなす．"""
    if now is None or not p.get("report_time"):
        return None
    t = datetime.datetime.fromisoformat(p["report_time"]).replace(tzinfo=None)
    ages = []
    for year in (now.year - 1, now.year, now.year + 1):
        try:
            ages.append((now - t.replace(year=year)).total_seconds() / 60)
        except ValueError:  # 2月29日
            pass
    return min(ages, key=abs) if ages else None


def _distance_km(a, b):
    lat1, lon1, lat2, lon2 = map(math.radians, (*a, *b))
    h = (math.sin((lat2 - lat1) / 2) ** 2
         + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2)
    return 2 * 6371 * math.asin(math.sqrt(min(1, h)))


def _eew(p, site):
    regions = [(n, _eew_prefs(c)) for n, c in
               zip(p.get("eew_forecast_regions") or [], p.get("eew_forecast_regions_raw") or [])]
    if regions and not any(site.covers(prefs) for _, prefs in regions):
        return []
    key = f"eew|{p.get('occurrence_time_of_earthquake')}"
    # 衛星経由では揺れの後に届くこともあるため，「これから揺れる」とは言い切らない．
    return [Alert(key, DANGER, "緊急地震速報です。強い揺れに警戒してください。"
                  "作業を中止し、安全を確保してください。", title="緊急地震速報 強い揺れに警戒")]


def _intensity(p, site):
    hits = [(raw, pref, name) for raw, pref, name in
            zip(p.get("seismic_intensities_raw") or [], p.get("prefectures_raw") or [],
                p.get("prefectures") or []) if site.covers((pref,))]
    if not hits:
        return []
    top = max(raw for raw, _, _ in hits)
    if top < site.min_intensity - 1 or top < INTENSITY_CODES["4"]:
        return []
    label = next((n for n, c in INTENSITY_CODES.items() if c == top), "不明")
    names = tuple(dict.fromkeys(name for raw, _, name in hits if raw == top))
    danger = top >= site.min_intensity
    action = "作業を中止し、足場や重機、斜面から離れてください。" if danger else "周囲の安全を確認してください。"
    return [Alert(f"intensity|{p.get('occurrence_time_of_earthquake')}|{top}|",
                  DANGER if danger else CAUTION,
                  f"地震の情報です。{'、'.join(names)}で、震度{label}を観測しました。{action}",
                  regions=names, title=f"地震の情報 震度{label}を観測")]


def _messages(p, table, limit):
    codes = p.get("notifications_on_disaster_prevention_raw") or []
    return "".join(list(dict.fromkeys(text for code, text in table.items() if code in codes))[:limit])


def _tsunami_arrival(times, p, now):
    """最も早い到達予想時刻(電文はUTC)を日本時間で読む文にする．"""
    if not times or not p.get("report_time"):
        return ""
    first = min(datetime.datetime.fromisoformat(str(t)).replace(tzinfo=None) for t in times)
    issued = datetime.datetime.fromisoformat(str(p["report_time"])).replace(tzinfo=None)
    age = age_minutes(p, now) or 0
    if (first - issued).total_seconds() / 60 <= age:
        return TSUNAMI_ARRIVED
    local = first + datetime.timedelta(hours=9)
    minute = f"{local.minute}分" if local.minute else ""
    return f"最も早い到達予想は、{local.hour}時{minute}ごろです。"


def _tsunami(p, site, now=None):
    if not site.tsunami:
        return []
    names = [n for n in p.get("tsunami_forecast_regions") or [] if site.covers(_name_prefs(n))]
    if not names:
        return []
    code = p.get("tsunami_warning_code_raw")
    if code in (1, 2):
        return [Alert("tsunami|", DANGER, f"津波警報は、解除されました。対象は、{_join(names)}です。"
                      + _messages(p, TSUNAMI_CLEAR_MESSAGES, 1), clear=True,
                      regions=tuple(names))]
    label = "大津波警報" if code in (4, 5) else "津波警報" if code == 3 else "津波に関する警報"
    # 現場の対象地域のうち，最大の高さと最も早い時刻だけを読む
    mine = [i for i, n in enumerate(p["tsunami_forecast_regions"]) if n in names]
    heights = p.get("tsunami_heights_raw") or []
    height = max((heights[i] for i in mine if i < len(heights) and heights[i] in TSUNAMI_HEIGHTS),
                 default=None)
    times = p.get("expected_tsunami_arrival_times") or []
    arrival = _tsunami_arrival([times[i] for i in mine if i < len(times) and times[i]], p, now)
    return [Alert("tsunami|", DANGER, f"{label}です。対象は、{_join(names)}です。"
                  "ただちに作業を中止し、高い所へ避難してください。"
                  + TSUNAMI_HEIGHTS.get(height, "") + arrival
                  + _messages(p, TSUNAMI_MESSAGES, TSUNAMI_MESSAGE_MAX),
                  regions=tuple(names), state=f"{label}|{height}", title=f"{label} 高い所へ避難")]


def _weather(p, site):
    cleared = p.get("weather_warning_state_raw") == 2 or p.get("weather_warning_state") == "解除"
    groups = {}
    for sub, name, region, code in zip(
            p.get("weather_related_disaster_sub_categories_raw") or [],
            p.get("weather_related_disaster_sub_categories") or [],
            p.get("weather_forecast_regions") or [], p.get("weather_forecast_regions_raw") or []):
        if site.covers((code // 10000,)):
            groups.setdefault((sub, name), []).append(region)
    alerts = []
    for (sub, name), regions in groups.items():
        where = _join(regions)
        special = 1 <= sub <= 7
        name = "気象に関する警報" if sub == 31 or "コード番号" in name else name
        # 土砂災害警戒情報は警戒レベル4に相当し，工事現場では特別警報と同じく扱う．
        level = DANGER if special or sub == 23 else CAUTION
        action = ("ただちに作業を中止し、命を守る行動をとってください。" if special
                  else "斜面や沢から離れてください。" if sub == 23 else "天気の急変に注意してください。")
        text = (f"{where}の{name}は、解除されました。" if cleared else
                _order("気象の情報です。", f"{where}に、{name}が発表されました。", action, level == DANGER))
        alerts.append(Alert(f"weather|{sub}|", level, text, clear=cleared, regions=tuple(regions), title="" if cleared else name))
    return alerts


def _volcano(p, site):
    if not site.volcano:
        return []
    prefs = [c // 100000 for c in p.get("local_governments_raw") or []]
    if prefs and not site.covers(prefs):
        return []
    code = p.get("volcanic_warning_code_raw")
    names = p.get("volcanic_warning_code") or "火山の情報"
    volcano = p.get("volcano_name", "")
    danger = code in (13, 14, 15, 23, 24, 25, 52, 62)
    action = "作業を中止し、火口や谷筋から離れてください。" if danger else "今後の情報に注意してください。"
    return [Alert(f"volcano|{volcano}|", DANGER if danger else CAUTION,
                  _order("火山の情報です。", f"{volcano}、{names}。", action, danger),
                  state=str(code))]


def _flood(p, site):
    alerts = []
    for level, label, river in zip(p.get("flood_warning_levels_raw") or [],
                                   p.get("flood_warning_levels") or [],
                                   p.get("flood_forecast_regions") or []):
        if not any(name in river for name in site.rivers):
            continue
        if level == 1:
            alerts.append(Alert(f"flood|{river}|", DANGER,
                                f"{river}の洪水の警報は、解除されました。", clear=True))
        else:
            danger = level in (3, 4)
            action = "ただちに川から離れてください。" if danger else "川の増水に注意してください。"
            alerts.append(Alert(f"flood|{river}|", DANGER if danger else CAUTION,
                                _order("洪水の情報です。", f"{river}に、{label}が発表されました。",
                                       action, danger), state=str(level), title=f"{river} {label}"))
    return alerts


def _nankai(p, site):
    # 本文は複数の電文に分かれて届く．発表があったことだけを1回知らせる．
    label = NANKAI_LABELS.get(p.get("information_serial_code_raw"))
    title = f"南海トラフ地震臨時情報、{label}が、" if label else "南海トラフ地震に関連する情報が"
    return [Alert(f"nankai|{p.get('report_time')}", CAUTION,
                  f"{title}発表されました。詳しい内容を確認してください。")]


def _jalert(p, site):
    areas = p.get("ex9_target_area_list_ja") or []
    prefs = [_name_prefs(a) for a in areas]
    if areas and not any(site.covers(x) for x in prefs):
        return []
    hazard = HAZARD_JA.get(p.get("a4_hazard_type"), "国民保護に関する情報")
    message = _library_message(p)
    if not message or "コード番号" in message or message == "指示なし":
        message = f"{hazard}。ただちに安全を確保してください。"
    clear = p.get("a1_message_type") == "All Clear"
    if clear:
        message = f"{hazard}は、解除されました。"
    key = f"jalert|{p.get('a4_hazard_type')}|"
    return [Alert(key if clear else key + message, DANGER, f"Jアラートです。{message}", clear=clear)]


def _lalert(p, site, position):
    hazard_en = p.get("a4_hazard_type") or ""
    if not hazard_en or hazard_en == "Not used" or hazard_en.startswith("Undefined"):
        return []  # 災害の種類が未設定の電文は地図側でも表示しない
    area = p.get("ex1_target_area_ja") or ""
    lat, lon = p.get("a12_ellipse_centre_latitude"), p.get("a13_ellipse_centre_longitude")
    if p.get("ex1_target_area_code_raw"):
        if not site.covers((p["ex1_target_area_code_raw"] // 1000,)):
            return []
    elif lat is not None and lon is not None and position and site.prefectures:
        # 楕円だけで範囲が示された通報は，受信機の現在地が長半径の円に入るかで判定する．
        if _distance_km(position, (lat, lon)) > (p.get("a14_ellipse_semi_major_axis") or 0):
            return []
        area = "この付近"
    hazard = HAZARD_JA.get(hazard_en, "災害")
    clear = p.get("a1_message_type") == "All Clear"
    severity = p.get("a5_severity") or ""
    danger = severity.startswith(("Extreme", "Severe", "Urgent"))
    key = f"lalert|{hazard_en}|{p.get('ex1_target_area_code_raw') or area}|"
    where = f"{area}に、" if area else ""
    if clear:
        return [Alert(key, CAUTION, f"{area}の{hazard}に関する情報は、解除されました。", clear=True)]
    message = _library_message(p)
    if "コード番号" in message or message == "指示なし":
        message = ""
    return [Alert(key + ("2" if danger else "1"), DANGER if danger else CAUTION,
                  f"自治体からの情報です。{where}{hazard}に関する情報が出ています。{message}")]


NO_INFO = "情報なし"      # 通報に入っていないか，気象庁が不明としている項目
SHOWN_AREAS = 6


def _when(value):
    """電文の時刻(UTC)を，日本時間の「2月21日 21:22ごろ」にする．"""
    if not value:
        return NO_INFO
    t = datetime.datetime.fromisoformat(str(value)).replace(tzinfo=None) + datetime.timedelta(hours=9)
    return f"{t.month}月{t.day}日 {t.hour}:{t.minute:02}"


def _areas(names):
    names = list(dict.fromkeys(names))
    return "、".join(names[:SHOWN_AREAS]) + (f" ほか{len(names) - SHOWN_AREAS}か所" if len(names) > SHOWN_AREAS else "") or NO_INFO


def _expected_intensity(p):
    """緊急地震速報の予想最大震度．対象地域の中の最大で，この現場の震度ではない．"""
    low, high = (p.get(f"seismic_intensity_{k}_limit_raw") for k in ("lower", "upper"))
    name = p.get("seismic_intensity_lower_limit")
    if low not in range(1, 11):
        return NO_INFO
    if high == 11:
        return f"{name}程度以上"
    return f"{name}から{p['seismic_intensity_upper_limit'].removeprefix('震度')}" if high in range(low + 1, 11) else name


def details(p, category, alert, site):
    """いつ，どこで，どのくらいか．通報に入っている項目だけを使い，推測で補わない．"""
    issued = ("発表", _when(p.get("report_time")))
    if category == 1:
        guess = p.get("assumptive")                # 仮の震源要素(深さ10km，M1.0)は，本当の値ではない
        depth, magnitude = p.get("depth_of_hypocenter"), p.get("magnitude")
        place = p.get("seismic_epicenter") or NO_INFO
        return (("発生", _when(p.get("occurrence_time_of_earthquake"))),
                ("震源", place + (f"，深さ{depth}" if depth and not guess and depth != "不明" else "")),
                ("規模", f"M{magnitude}" if magnitude and not guess and not magnitude.startswith("不明") else NO_INFO),
                ("予想される最大震度", _expected_intensity(p)), ("強い揺れに警戒する地域", _areas(p.get("eew_forecast_regions") or [])))
    if category == 3:
        by = {}
        for raw, label, pref, name in zip(*(p.get(k) or [] for k in ("seismic_intensities_raw", "seismic_intensities", "prefectures_raw", "prefectures"))):
            if site.covers((pref,)):
                by.setdefault(raw, (label, []))[1].append(name)
        seen = [f"震度{label} {_areas(names)}" for _, (label, names) in sorted(by.items(), reverse=True)[:3]]
        return ("発生", _when(p.get("occurrence_time_of_earthquake"))), ("観測した震度", "／".join(seen) or NO_INFO), ("震源と規模", NO_INFO)
    if category == 5:
        mine = [i for i, n in enumerate(p.get("tsunami_forecast_regions") or []) if n in alert.regions]
        heights, times = p.get("tsunami_heights_raw") or [], p.get("expected_tsunami_arrival_times") or []
        height = max((heights[i] for i in mine if i < len(heights) and heights[i] in TSUNAMI_HEIGHTS), default=None)
        first = min((str(times[i]) for i in mine if i < len(times) and times[i]), default=None)
        return (issued, ("対象", _areas(alert.regions)),
                ("予想される高さ", TSUNAMI_HEIGHTS[height].removeprefix("予想される高さは、").removesuffix("。").removesuffix("です") if height else NO_INFO),
                ("最も早い到達予想", _when(first)))
    if category == "jalert":
        return ("対象", _areas(p.get("ex9_target_area_list_ja") or [])),
    if category == "lalert":
        return ("対象", p.get("ex1_target_area_ja") or NO_INFO),
    return (issued, *((("対象", _areas(alert.regions)),) if alert.regions else ()))


_BY_CATEGORY = {1: _eew, 3: _intensity, 4: _nankai, 5: _tsunami, 8: _volcano,
                10: _weather, 11: _flood}
_CLEAR_NAME = {1: ("eew|", "緊急地震速報"), 3: ("intensity|", "震度の情報"),
               5: ("tsunami|", "津波警報"), 8: ("volcano|", "火山の情報")}


def classify(p, category, site, now=None, position=None):
    """解読結果(params)から Alert のリストを返す．対象外なら空．

    category: read_legacy_dual.decode_full() が返す分類キー
    now     : 衛星から得た現在時刻(UTC，tzなし)．不明なら None
    position: 受信機の(緯度, 経度)．不明なら None
    """
    if not site.volcano and p.get("a4_hazard_type") in VOLCANO_HAZARDS:
        return []  # Jアラートや自治体の情報で届く噴火も同じ扱いにする
    if category == "jalert":
        alerts = _jalert(p, site)
    elif category == "lalert":
        alerts = _lalert(p, site, position)
    elif category in _BY_CATEGORY:
        if category in (1, 3):
            age = age_minutes(p, now)
            if age is not None and age > QUAKE_MAX_AGE_MIN:
                return []
        alerts = _tsunami(p, site, now) if category == 5 else _BY_CATEGORY[category](p, site)
        if p.get("information_type_no") == 2 and alerts:  # 取消
            if category in _CLEAR_NAME:
                prefix, name = _CLEAR_NAME[category]
                alerts = [Alert(prefix, alerts[0].level, f"先ほどの{name}は、取り消されました。", clear=True)]
            else:
                alerts = [replace(a, text="先ほどの情報は、取り消されました。", clear=True) for a in alerts]
    else:
        return []
    alerts = [replace(a, issued=str(p.get("report_time") or ""), info=() if a.clear else details(p, category, a, site)) for a in alerts]
    if is_training(p):
        alerts = [replace(a, key="training|" + a.key, training=True, title=a.title and a.title + "（訓練）",
                          text=f"これは訓練です。{a.text}これは訓練です。") for a in alerts]
    return alerts


class AlertHistory:
    """同じ情報が何度放送されても1回だけ鳴らす．解除は，鳴らした情報にだけ通す．"""
    KEEP_SEC = 6 * 3600  # 最後に受信してからこの時間で忘れる

    def __init__(self):
        self._now = {}  # キー -> (段階．解除後はNone, 発表時刻, 最後に受信した時刻)

    def accept(self, alert, now):
        """鳴らすべき新しい情報なら True．段階が変わったときと，地域が増えたときも True．

        切り替わりの前後は新旧の電文が混ざって届くため，前に受け取ったものより
        発表が新しくない限り，段階の変化とはみなさない．"""
        self._now = {k: v for k, v in self._now.items() if now - v[2] < self.KEEP_SEC}
        if alert.clear:
            active = [k for k, (state, issued, _) in self._now.items()
                      if state is not None and k.startswith(alert.keys)
                      and not (alert.issued and issued and alert.issued < issued)]
            self._now.update({k: (None, alert.issued, now) for k in active})
            return bool(active)
        is_new = False
        for key in alert.keys:
            if key in self._now:
                state, issued, _ = self._now[key]
                if state != alert.state and alert.issued and issued and alert.issued <= issued:
                    continue  # 遅れて届いた古い情報
                is_new |= state != alert.state
                issued = max(issued, alert.issued)
            else:
                is_new, issued = True, alert.issued
            self._now[key] = (alert.state, issued, now)
        return is_new


_RMC = re.compile(r"^\$..RMC,(\d{6})(?:\.\d+)?,A,(\d+\.\d+),([NS]),(\d+\.\d+),([EW]),[^,]*,[^,]*,(\d{6}),")


def parse_rmc(sentence):
    """NMEAのRMC文から (UTC時刻, (緯度, 経度)) を得る．測位できていなければ None．

    圏外のラズパイは電源を切ると時計が狂うため，衛星の時刻を基準にする．"""
    m = _RMC.match(sentence)
    if not m:
        return None
    try:
        now = datetime.datetime.strptime(m[6] + m[1], "%d%m%y%H%M%S")
    except ValueError:
        return None

    def degrees(value, negative):
        whole, minutes = divmod(float(value), 100)
        return (-1 if negative else 1) * (whole + minutes / 60)

    return now, (degrees(m[2], m[3] == "S"), degrees(m[4], m[5] == "W"))
