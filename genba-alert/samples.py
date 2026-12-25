"""--test で流す通報の見本．名前 -> (説明, 分類, 解読結果)．

main.TESTS は実際の電文から試す．ここは，公開サンプル電文のない種類を解読後の形で用意する．
"""


def _weather(sub, name):
    return 10, {"weather_related_disaster_sub_categories_raw": [sub],
                "weather_related_disaster_sub_categories": [name],
                "weather_forecast_regions": ["東京地方"], "weather_forecast_regions_raw": [130010]}


def _flood(level, name):
    return 11, {"flood_warning_levels_raw": [level], "flood_warning_levels": [name],
                "flood_forecast_regions": ["多摩川"]}


SAMPLES = {
    "tsunami-major": ("大津波警報", 5, {
        "notifications_on_disaster_prevention_raw": [121, 141],
        "report_time": "2026-01-01T04:00:00", "tsunami_heights_raw": [5, 4, 3],
        "expected_tsunami_arrival_times": [
            "2026-01-01T04:30:00", "2026-01-01T04:40:00", "2026-01-01T05:00:00"],
        "tsunami_warning_code_raw": 4, "tsunami_forecast_regions": ["岩手県", "宮城県", "福島県"]}),
    "tsunami-clear": ("津波警報の解除", 5, {
        "notifications_on_disaster_prevention_raw": [104],
        "tsunami_warning_code_raw": 2, "tsunami_forecast_regions": ["岩手県", "宮城県", "福島県"]}),
    "intensity4": ("震度4(チャイム)", 3, {
        "seismic_intensities_raw": [2], "prefectures_raw": [13], "prefectures": ["東京都"]}),
    "landslide": ("土砂災害警戒情報", *_weather(23, "土砂災害警戒情報")),
    "snow": ("大雪特別警報", *_weather(4, "大雪特別警報")),
    "storm": ("暴風特別警報", *_weather(3, "暴風特別警報")),
    "rain": ("記録的短時間大雨情報(チャイム)", *_weather(21, "記録的短時間大雨情報")),
    "tornado": ("竜巻注意情報(チャイム)", *_weather(22, "竜巻注意情報")),
    "volcano": ("火山の噴火", 8, {
        "volcano_name": "浅間山", "volcanic_warning_code_raw": 52, "volcanic_warning_code": "噴火"}),
    "flood": ("川の氾濫", *_flood(4, "氾濫発生情報")),
    "nankai": ("南海トラフ地震の情報(チャイム)", 4, {"information_serial_code_raw": 4}),
    "missile": ("ミサイル発射", "jalert", {
        "a4_hazard_type": "Missile attack", "a11_japanese_library_ja":
        "ミサイル発射。ミサイル発射。ミサイルが発射されたものとみられます。"
        "建物の中、又は地下に避難して下さい。"}),
    "local": ("自治体からの情報", "lalert", {
        "a4_hazard_type": "Forest fire", "a5_severity": "Severe", "ex1_target_area_ja": "東京都",
        "ex1_target_area_code_raw": 13000}),
}
