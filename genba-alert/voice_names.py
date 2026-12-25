"""読み上げに出てくる地名などの一覧．平常時に音声を作っておき，緊急時の合成をなくす．

文面は alert_rules.py と同じ形で並べる(tests の PreparedNames が食い違いを見つける)．
"""
import re
import unicodedata

from azarashi.qzss_dcr_lib import definition as d

from alert_rules import (HAZARD_JA, INTENSITY_CODES, NANKAI_LABELS, PREFECTURES,
                         TSUNAMI_ARRIVED, TSUNAMI_CLEAR_MESSAGES, TSUNAMI_HEIGHTS,
                         TSUNAMI_MESSAGES)


def _names(table):
    return [n for n in dict.fromkeys(map(str, table.values())) if "未設定" not in n]


def name_sentences():
    """急ぐ順に並べる．"""
    weather = "、".join(_names(d.qzss_dcr_jma_weather_forecast_region))
    tsunami = _names(d.qzss_dcr_jma_tsunami_forecast_region)
    messages = [*TSUNAMI_MESSAGES.values(), *TSUNAMI_CLEAR_MESSAGES.values(),
                *TSUNAMI_HEIGHTS.values(), TSUNAMI_ARRIVED]
    library = d.qzss_dcx_camf_a11_japanese_library_ja  # Jアラートなどの定型文
    messages += [unicodedata.normalize("NFC", m).replace("\n", "") for code, m in library.items() if m and code not in (126, 136)]
    return (
        [f"震源は、{n}です。" for n in _names(d.qzss_dcr_jma_epicenter_and_hypocenter)]
        + [f"震度{n}を観測しました。" for n in INTENSITY_CODES]
        + re.findall(r"[^。]+。", "".join(messages)) + ["最も早い到達予想は、"]
        + [s for h in dict.fromkeys(HAZARD_JA.values()) for s in (f"{h}に関する情報が出ています。", f"{h}。")]
        + [f"南海トラフ地震臨時情報、{n}が、発表されました。" for n in NANKAI_LABELS.values()]
        + ["、".join(PREFECTURES) + "、"]
        + [f"{n}で、" for n in PREFECTURES]
        + [f"対象は、{n}、" for n in tsunami] + [f"{n}です。" for n in tsunami]
        + [f"{n}が発表されました。"
           for n in _names(d.qzss_dcr_jma_weather_related_disaster_sub_category)]
        + [weather + "、"] + [f"{n}に、" for n in weather.split("、")]
        + [f"{n}、" for n in _names(d.qzss_dcr_jma_volcano_name)]
        + [f"{n}。" for n in _names(d.qzss_dcr_jma_volcanic_warning_code)]
        + [f"{n}が発表されました。" for n in _names(d.qzss_dcr_jma_flood_warning_level)]
    )
