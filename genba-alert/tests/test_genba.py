import datetime
import os
import sys
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

import numpy as np

import main
import orders
import read_legacy_dual as receiver
import sounds
from alert_rules import (CAUTION, DANGER, FIXED_SENTENCES, HAZARD_JA, PREF_CODE, TSUNAMI_AREAS, AlertHistory, Site,
                         _eew_prefs, _name_prefs, age_minutes, classify, is_training, parse_rmc)
from azarashi.qzss_dcr_lib import definition
from outputs import Announcer, Relay, Speaker, split_clauses, split_phrases, split_sentences, voice_file
from readings import to_reading
from voice_names import name_sentences

# 気象のサンプル電文の「訓練」を「通常」に変え，CRCを計算し直したもの
LIVE_WEATHER = "$QZQSM,58,C6ADD19CB18001113880115F901186A011ADB011D4C011FBD00000135DD441C*0B"


def site(*names, **kw):
    return Site(frozenset(PREF_CODE[n] for n in names), **kw)


def sample(name, live=True, **changes):
    params, category = receiver.decode_full(main.TESTS[name])
    if live:
        if "report_classification_no" in params:
            params["report_classification_no"] = 1
        else:
            params["a1_message_type"] = "Alert"
    params.update(changes)
    return params, category


def weather(state, regions, sub=2):
    n = len(regions)
    return {"weather_warning_state_raw": state, "information_type_no": 0,
            "weather_related_disaster_sub_categories_raw": [sub] * n,
            "weather_related_disaster_sub_categories": ["大雨特別警報"] * n,
            "weather_forecast_regions": [r[0] for r in regions],
            "weather_forecast_regions_raw": [r[1] for r in regions]}


class RegionTables(unittest.TestCase):
    def test_eew_codes_match_official_names(self):
        table = definition.qzss_dcr_jma_eew_forecast_region
        for code in range(5, 52):
            if code in (17, 18):
                continue
            pref = next(n for n, c in PREF_CODE.items() if (c,) == _eew_prefs(code))
            self.assertTrue(pref.startswith(table[code]), (code, pref, table[code]))
        for code in range(1, 71):
            self.assertIsNotNone(_eew_prefs(code), code)
        self.assertIsNone(_eew_prefs(80))

    def test_every_tsunami_region_is_mapped(self):
        table = definition.qzss_dcr_jma_tsunami_forecast_region
        names = set()
        for code in range(100, 892):
            name = table[code]
            if "コード番号" not in name:
                names.add(name)
        self.assertEqual([n for n in names if _name_prefs(n) is None], [])
        self.assertEqual(set(TSUNAMI_AREAS) - names, set())


class Rules(unittest.TestCase):
    def test_eew(self):
        p, c = sample("eew")
        self.assertEqual(classify(p, c, site("北海道"))[0].level, DANGER)
        self.assertEqual(classify(p, c, site("東京都")), [])
        self.assertEqual(len(classify(p, c, Site())), 1)

    def test_eew_with_unknown_region_is_not_missed(self):
        p, c = sample("eew", eew_forecast_regions=["その他"], eew_forecast_regions_raw=[80])
        self.assertEqual(len(classify(p, c, site("東京都"))), 1)

    def test_old_quake_is_silent_even_if_pi_clock_is_wrong(self):
        p, c = sample("eew")  # 2月21日 12:22 UTC
        fresh = datetime.datetime(2028, 2, 21, 12, 25)
        self.assertEqual(age_minutes(p, fresh), 3)
        self.assertEqual(len(classify(p, c, site("北海道"), fresh)), 1)
        self.assertEqual(classify(p, c, site("北海道"), fresh + datetime.timedelta(hours=1)), [])

    def test_intensity_levels(self):
        p, c = sample("intensity")
        self.assertEqual(classify(p, c, site("大分県"))[0].level, DANGER)   # 5強
        self.assertEqual(classify(p, c, site("福岡県"))[0].level, CAUTION)  # 4
        self.assertEqual(classify(p, c, site("福岡県", min_intensity=4)), [])
        self.assertEqual(classify(p, c, site("東京都")), [])

    def test_tsunami(self):
        p, c = sample("tsunami")
        self.assertIn("津波警報", classify(p, c, site("高知県"))[0].text)
        self.assertEqual(classify(p, c, site("高知県", tsunami=False)), [])
        self.assertEqual(classify(p, c, site("東京都")), [])

    def test_jalert(self):
        p, c = sample("jalert")
        self.assertEqual(classify(p, c, site("東京都"))[0].level, DANGER)
        self.assertEqual(classify(dict(p, ex9_target_area_list_ja=["沖縄県"]), c, site("東京都")), [])

    def test_flood_only_for_configured_rivers(self):
        p = {"flood_warning_levels_raw": [3], "flood_warning_levels": ["氾濫危険情報"],
             "flood_forecast_regions": ["多摩川"]}
        self.assertEqual(classify(p, 11, Site()), [])
        self.assertEqual(classify(p, 11, Site(rivers=("多摩川",)))[0].level, DANGER)

    def test_lalert_ellipse_uses_receiver_position(self):
        p = {"a4_hazard_type": "Landslide", "a5_severity": "Severe - x", "a1_message_type": "Alert",
             "a12_ellipse_centre_latitude": 35.7, "a13_ellipse_centre_longitude": 139.2,
             "a14_ellipse_semi_major_axis": 10.0}
        self.assertEqual(len(classify(p, "lalert", site("東京都"), None, (35.72, 139.25))), 1)
        self.assertEqual(classify(p, "lalert", site("東京都"), None, (43.0, 141.3)), [])

    def test_training_is_announced_as_training(self):
        p, c = sample("tsunami", live=False)
        a = classify(p, c, Site())[0]
        self.assertTrue(a.training and a.text.startswith("これは訓練です"))

    def test_history(self):
        h = AlertHistory()
        both = classify(weather(1, [("東京地方", 130010), ("伊豆諸島北部", 130020)]), 10, Site())[0]
        clear_one = classify(weather(2, [("東京地方", 130010)]), 10, Site())[0]
        self.assertFalse(h.accept(clear_one, 0))  # 鳴らしていない情報の解除は伝えない
        self.assertTrue(h.accept(both, 0))
        self.assertFalse(h.accept(both, 300))     # 再放送
        self.assertTrue(h.accept(clear_one, 400))
        self.assertFalse(h.accept(clear_one, 401))
        self.assertTrue(h.accept(both, 500))      # 再発表

    def test_cancelled_eew(self):
        h = AlertHistory()
        p, c = sample("eew")
        self.assertTrue(h.accept(classify(p, c, Site())[0], 0))
        a = classify(dict(p, information_type_no=2), c, Site())[0]
        self.assertTrue(a.clear and h.accept(a, 1))


class Details(unittest.TestCase):
    def info(self, name, **changes):
        return dict(classify(*sample(name, **changes), site())[0].info)

    def test_earthquake_says_when_where_and_how_strong(self):
        self.assertEqual(self.info("eew"), {"発生": "2月21日 21:22", "震源": "胆振地方中東部，深さ30km", "規模": "M5.8", "予想される最大震度": "震度5弱",
                                            "強い揺れに警戒する地域": "北海道道央、北海道道南、北海道道東、北海道"})
        self.assertEqual(self.info("eew", seismic_intensity_upper_limit_raw=11)["予想される最大震度"], "震度5弱程度以上")

    def test_unknown_values_are_not_shown_as_numbers(self):
        guess = self.info("eew", assumptive=True, magnitude="1.0", depth_of_hypocenter="10km", seismic_intensity_lower_limit_raw=15)
        self.assertEqual((guess["震源"], guess["規模"], guess["予想される最大震度"]), ("胆振地方中東部", "情報なし", "情報なし"))

    def test_tsunami_shows_height_and_arrival_of_this_site(self):
        info = self.info("tsunami")
        self.assertEqual((info["予想される高さ"], info["最も早い到達予想"]), ("最大3メートル", "3月7日 13:05"))


class ReceiverHelpers(unittest.TestCase):
    def test_enable_command_matches_original(self):
        self.assertEqual(main.sfrbx_enable_command(main.SFRBX_KEY_UART1),
                         receiver.VAL_SET_RAM_UBX_RXM_SFRBX_UART1_ON)

    def test_rmc(self):
        now, (lat, lon) = parse_rmc("$GNRMC,122530.00,A,3541.1234,N,13945.5000,E,0.0,,210228,,,A*00")
        self.assertEqual(now, datetime.datetime(2028, 2, 21, 12, 25, 30))
        self.assertAlmostEqual(lat, 35.6854, 3)
        self.assertAlmostEqual(lon, 139.7583, 3)
        self.assertIsNone(parse_rmc("$GNRMC,122530.00,V,,,,,,,210228,,,N*00"))


class FakeSpeaker:
    """playは中断されるまで，または0.3秒かかる．"""
    def __init__(self):
        self.log, self.stop = [], threading.Event()

    def reset(self):
        self.stop.clear()

    def interrupt(self):
        self.stop.set()

    def play(self, text, danger, repeat):
        done = not self.stop.wait(0.3)
        self.log.append((text, done))
        return done


class FakeRelay(Relay):
    def __init__(self, name):
        super().__init__(name, -1, True)
        self.log = []

    def set(self, on):
        if on != self._on:
            self.log.append(on)
        super().set(on)


class Output(unittest.TestCase):
    def setUp(self):
        self.speaker, self.light, self.contact = FakeSpeaker(), FakeRelay("light"), FakeRelay("contact")
        self.a = Announcer(self.speaker, self.light, self.contact, light_seconds=0.4)

    def test_danger_interrupts_caution_and_caution_is_repeated(self):
        self.a.submit(classify(*sample("intensity"), site("福岡県"))[0])
        time.sleep(0.1)
        self.assertEqual(self.light.log, [])
        self.a.submit(classify(*sample("eew"), Site())[0])
        self.a.wait_idle()
        self.assertEqual([("緊急" in t, d) for t, d in self.speaker.log],
                         [(False, False), (True, True), (False, True)])
        time.sleep(0.8)
        self.assertEqual(self.light.log, [True, False])   # 時間が来れば消える
        self.assertEqual(self.contact.log, [True, False])

    def test_return_order_is_never_read_after_a_disaster(self):
        self.a.order("戻ってください。")
        time.sleep(0.1)
        self.a.submit(classify(*sample("eew"), Site())[0])
        self.a.wait_idle()
        self.assertEqual([("緊急" in t, d) for t, d in self.speaker.log], [(False, False), (True, True)])
        self.a.order("戻ってください。")
        self.a.wait_idle()
        self.assertEqual(self.speaker.log[-1], ("戻ってください。", True))

    def test_evacuation_order_uses_the_siren_and_the_light(self):
        self.a.order("避難してください。", True)
        time.sleep(0.1)
        self.assertEqual(self.light.log, [True])
        self.a.order(None)                                 # 終えたら，回転灯も消す
        self.a.wait_idle()
        time.sleep(0.1)
        self.assertEqual((self.light.log, self.speaker.log[0]), ([True, False], ("避難してください。", False)))

    def test_light_works_when_speaker_is_broken(self):
        def broken(*_):
            raise OSError("no speaker")
        self.speaker.play = broken
        self.a.submit(classify(*sample("eew"), Site())[0])
        time.sleep(0.1)
        self.assertEqual(self.light.log, [True])


class Sounds(unittest.TestCase):
    @staticmethod
    def share(x, low, high):
        power = np.abs(np.fft.rfft(x)) ** 2
        freq = np.fft.rfftfreq(len(x), 1 / sounds.RATE)
        return power[(freq >= low) & (freq < high)].sum() / power.sum()

    def test_signals_are_in_the_audible_range_for_noisy_sites(self):
        for x in (sounds.siren(), sounds.siren(short=True), sounds.siren(True, True), sounds.chime()):
            self.assertGreater(self.share(x, 480, 1500), 0.6)   # 難聴・耳栓でも届く帯域
            self.assertGreater(self.share(x, 1500, 4000), 0.05)  # 倍音
            self.assertGreater(len(x) / sounds.RATE, 2)

    def test_echo_mode_splits_phrases(self):
        self.assertEqual(split_phrases("強い揺れに警戒してください。作業を中止し、安全を確保してください。"),
                         "強い揺れに、警戒してください。作業を、中止し、安全を、確保してください。")
        self.assertEqual(split_phrases("命を守る行動をとってください。"), "命を、守る行動を、とってください。")

    def test_echo_mode_leaves_gaps(self):
        level = sounds._block_levels(sounds.siren(echo=True), 480)
        self.assertGreater((level == 0).mean(), 0.5)
        tone = np.sin(2 * np.pi * 1000 * np.arange(sounds.RATE) / sounds.RATE)
        x = np.concatenate([tone, np.zeros(sounds.RATE // 2), tone])
        y = sounds.widen_pauses(x)
        self.assertAlmostEqual(len(y) / sounds.RATE, 3.0, 1)       # 0.5秒の間が1秒になる
        self.assertAlmostEqual((y ** 2).sum(), (x ** 2).sum(), 3)  # 音は欠けない
        self.assertEqual(len(sounds.widen_pauses(tone)), len(tone))

    def test_quiet_parts_of_speech_are_lifted(self):
        t = np.arange(sounds.RATE) / sounds.RATE
        half = len(t) // 2
        x = np.sin(2 * np.pi * 1500 * t)
        x[half:] *= 0.1  # 後半は20dB小さい
        y = sounds.enhance_speech(x)

        def difference_db(z):
            rms = [np.sqrt((part ** 2).mean()) for part in (z[1000:half - 1000], z[half + 1000:-1000])]
            return 20 * np.log10(rms[0] / rms[1])
        self.assertAlmostEqual(difference_db(x), 20, 0)
        self.assertLess(difference_db(y), 12)
        self.assertEqual(len(x), len(y))
        self.assertLessEqual(np.abs(y).max(), 1)
        self.assertFalse(np.any(sounds.enhance_speech(np.zeros(100))))


class SharedReceiver(unittest.TestCase):
    def test_reads_decoder_log_without_opening_receiver(self):
        got = []
        announcer = type("A", (), {"say": lambda *_: None, "submit": lambda _, a: got.append(a)})()
        app = main.App({}, announcer)
        with tempfile.TemporaryDirectory() as d:
            fake = os.path.join(d, "journalctl")
            line = main.TESTS["jalert"].replace("*71", "*00")
            with open(fake, "w") as f:
                f.write("#!/bin/sh\nprintf '%s\\n' '初期化中' '" + line + "' '" + main.TESTS["weather"] + "' '"
                        + LIVE_WEATHER + "' '" + LIVE_WEATHER + "'\n")
            os.chmod(fake, 0o755)
            path, sleep = os.environ["PATH"], main.time.sleep

            def stop(_):
                raise KeyboardInterrupt
            os.environ["PATH"] = d + ":" + path
            main.time.sleep = stop
            try:
                with self.assertRaises(KeyboardInterrupt):
                    main.follow_decoder_forever(app, "x")
            finally:
                os.environ["PATH"], main.time.sleep = path, sleep
        self.assertTrue(app.use_system_clock and app.ever_received)
        self.assertEqual([a.key for a in got], ["weather|2|"])  # 訓練・破損・再放送は鳴らさない

    def test_relay_failure_does_not_stop_the_program(self):
        relay = Relay("回転灯", 26, True)  # この環境にはGPIOがない
        relay.set(True)
        relay.set(False)


class FixedSentences(unittest.TestCase):
    def test_first_sentence_of_every_urgent_alert_is_prepared(self):
        cases = [sample(name) for name in main.TESTS]
        cases.append(({"flood_warning_levels_raw": [3], "flood_warning_levels": ["氾濫危険情報"],
                       "flood_forecast_regions": ["多摩川"]}, 11))
        cases.append(({"volcano_name": "浅間山", "volcanic_warning_code_raw": 13,
                       "volcanic_warning_code": "レベル3"}, 8))
        cases.append(({"a4_hazard_type": "Landslide", "a5_severity": "Severe",
                       "ex1_target_area_code_raw": 13101}, "lalert"))
        for sub in (2, 23, 22):
            cases.append((weather(1, [("東京地方", 130010)], sub), 10))
        for params, category in cases:
            alert = classify(params, category, Site(rivers=("多摩川",), volcano=True))[0]
            sentences = split_sentences(alert.text)
            self.assertEqual("".join(sentences), alert.text)
            self.assertIn(sentences[0], FIXED_SENTENCES)
            if category != "jalert" and category != "lalert":  # 行動の指示も用意済み
                self.assertTrue(sum(s in FIXED_SENTENCES for s in sentences) >= 2, alert.text)

    def test_status_messages_are_prepared(self):
        said = []
        app = main.App({"receiver": {"announce_lost": True}},
                       type("A", (), {"say": lambda _, t: said.append(t)})(), clock=lambda: 0)
        app._on_signal()
        app.clock = lambda: 999
        app.check_signal()
        app._on_signal()
        for text in said:
            self.assertTrue(set(split_sentences(text)) <= set(FIXED_SENTENCES), text)


class VoiceCache(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.made, self.played = [], []

    def speaker(self, delay=0):
        s = Speaker(cache_dir=self.dir.name)

        def synthesize(text, path=None):
            time.sleep(delay)
            self.made.append(text)
            path = os.path.join(s._dir.name, f"{len(self.made)}.wav")
            sounds.save(path, np.ones(10))
            return path
        s.synthesize = synthesize
        s._start = lambda path: self.played.append((path, time.monotonic()))
        s._finish = lambda process: None
        return s

    def test_saved_voice_is_reused_after_restart(self):
        self.speaker().prepare(["あ。", "い。"])
        self.speaker().prepare(["あ。", "い。"])
        self.assertEqual(self.made, ["あ。", "い。"])
        last = self.speaker()
        last.office_voice = os.path.join(self.dir.name, "none")      # 一緒に配る声は数えない
        last.prepare(["あ。"])
        self.assertEqual(len(os.listdir(self.dir.name)), 1)  # 使わない音声は残さない

    def test_prepared_sentence_plays_without_waiting(self):
        s = self.speaker()
        s.prepare(["緊急。"])
        self.made.clear()
        slow = s.synthesize
        s.synthesize = lambda text: (time.sleep(0.3), slow(text))[1]
        begin = time.monotonic()
        self.assertTrue(s.play("緊急。震源は東京。", True, 2))
        times = [t - begin for _, t in self.played]
        self.assertEqual(len(times), 6)          # (サイレン＋2文)×2回
        self.assertLess(times[1], 0.1)           # 「緊急。」は待たない
        self.assertGreaterEqual(times[2], 0.3)   # 変わる文だけ合成を待つ
        self.assertEqual(self.made, ["震源は東京。"])  # 2回目は作り直さない
        self.assertEqual(sorted(os.listdir(s._dir.name)), ["chime.wav", "first_siren.wav", "siren.wav"])
        self.assertEqual([p for p, _ in self.played][::3], [s.siren, s.siren])

    def test_alarm_sounds_even_if_voice_fails(self):
        s = self.speaker()

        def broken(text):
            raise OSError("no voice")
        s.synthesize = broken
        s.play("緊急地震速報です。", True, 1)
        s.play("津波警報です。", True, 1)
        self.assertEqual([p for p, _ in self.played], [s.first_siren, s.siren, s.siren, s.siren])


    def same(self, *pieces):
        """端末と同じ声で作ってある言葉を，置いたことにする．"""
        s, folder = self.speaker(), os.path.join(self.dir.name, "voice")
        os.makedirs(folder, exist_ok=True)
        s.office_voice = folder
        for piece in pieces:
            with open(voice_file(piece, folder), "w") as f:
                f.write(piece)

        def unpack(source, piece):
            path = os.path.join(s._dir.name, "u.wav")
            sounds.save(path, np.ones(10))
            return path
        s._unpack = unpack
        return s

    def voice_of(self, s, text):
        """その放送で使う声．same=端末と同じ，old=これまでの声．"""
        return {"same" if v.result() in s._same.values() else "old" for v, _ in s._voices(text)}

    def test_same_voice_is_used_only_when_every_word_has_it(self):
        s = self.same("津波。", "逃げて。", "東京都、", "大阪府、")
        s.prepare(["津波。", "逃げて。", "地震。"], ["東京都、大阪府、"])
        self.assertEqual(self.voice_of(s, "津波。逃げて。"), {"same"})
        self.assertEqual(self.voice_of(s, "津波。大阪府、東京都、逃げて。"), {"same"})
        self.assertEqual(self.voice_of(s, "津波。地震。"), {"old"})          # 1回の放送で，声を混ぜない
        self.assertEqual(self.voice_of(s, "津波。震源は東京。"), {"old"})

    def test_old_voice_reads_when_the_same_voice_cannot_be_unpacked(self):
        for error in (OSError("opusdecがない"), ValueError("形式が違う"), subprocess.CalledProcessError(1, "opusdec")):
            s = self.same("津波。")
            s._unpack = mock.Mock(side_effect=error)
            s.prepare(["津波。"])
            self.assertEqual(self.voice_of(s, "津波。"), {"old"})

    def test_same_voice_survives_a_restart(self):
        self.same("津波。").prepare(["津波。"])
        s = self.same("津波。")
        s._unpack = mock.Mock(side_effect=AssertionError("作り直さない"))
        s.prepare(["津波。"])
        self.assertEqual(self.voice_of(s, "津波。"), {"same"})

    def test_every_order_has_the_same_voice(self):
        for kind in orders.ACTIONS:
            for reason in range(1, 9):
                for piece in split_sentences("これは訓練です。" + orders.office_text(kind, reason)):
                    self.assertTrue(os.path.exists(voice_file(piece)), piece)

    def test_names_are_not_made_while_sounding(self):
        s = self.speaker()
        s.office_voice = os.path.join(self.dir.name, "none")         # 一緒に配る声の数で，かかる時間が変わらないように
        s._idle.clear()
        t = threading.Thread(target=s.prepare, args=(["緊急。"], ["東京都、大阪府、"]), daemon=True)
        t.start()
        time.sleep(0.1)
        self.assertEqual(self.made, ["緊急。"])
        s._idle.set()
        t.join(2)
        self.assertEqual(self.made, ["緊急。", "東京都、", "大阪府、"])

    def test_long_sentence_starts_before_all_of_it_is_made(self):
        s = self.speaker(delay=0.1)
        begin = time.monotonic()
        s.play("東京都、大阪府、京都府、奈良県、兵庫県、滋賀県です。", True, 1)
        times = [t - begin for _, t in self.played]
        self.assertEqual(len(times), 7)
        self.assertLess(times[1], 0.2)


class SoundOutput(unittest.TestCase):
    """HDMIが初めの出力先で，そこから音を出せないラズパイをまねる．"""
    LIST = ("card 0: vc4hdmi [vc4-hdmi], device 0: MAI PCM i2s-hifi-0 [MAI PCM i2s-hifi-0]\n"
            "card 1: Headphones [bcm2835 Headphones], device 0: bcm2835 Headphones [bcm2835 Headphones]\n")

    def speaker(self, listing, works, device="default"):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        log = os.path.join(folder.name, "log")
        with open(os.path.join(folder.name, "list"), "w") as f:
            f.write(listing)
        fake = os.path.join(folder.name, "aplay")
        with open(fake, "w") as f:
            f.write(f'#!/bin/sh\n[ "$1" = -l ] && exec cat {folder.name}/list\necho "$3" >> {log}\n'
                    f'case "$3" in {works}) exit 0;; esac\necho "audio open error 524" >&2; exit 1\n')
        os.chmod(fake, 0o755)
        patch = mock.patch.dict(os.environ, {"PATH": folder.name + os.pathsep + os.environ["PATH"]})
        patch.start()
        self.addCleanup(patch.stop)
        speaker = Speaker(device, cache_dir=folder.name)

        def used():
            with open(log) as f:
                return f.read().split()
        return speaker, used

    def test_moves_to_the_jack_and_stays_there(self):
        speaker, used = self.speaker(self.LIST, "*Headphones*")
        speaker._sound("a.wav")
        speaker._sound("b.wav")
        self.assertEqual(used(), ["default"] + ["plughw:CARD=Headphones,DEV=0"] * 2)

    def test_usb_is_tried_before_the_jack(self):
        speaker, used = self.speaker(self.LIST + "card 2: Device [USB Audio Device], device 0: USB Audio [USB Audio]\n", "plughw*")
        speaker._sound("a.wav")
        self.assertEqual(used()[1], "plughw:CARD=Device,DEV=0")

    def test_all_failing_goes_back_to_default(self):
        speaker, used = self.speaker(self.LIST, "nothing")
        speaker._sound("a.wav")
        self.assertEqual((speaker.device, len(used())), ("default", 3))

    def test_chosen_output_is_never_changed(self):
        speaker, used = self.speaker(self.LIST, "*Headphones*", device="plughw:CARD=X,DEV=0")
        speaker._sound("a.wav")
        self.assertEqual(used(), ["plughw:CARD=X,DEV=0"])


class TestVoice(unittest.TestCase):
    def test_real_voice_only_when_asked(self):
        for name in main.TEST_NAMES:
            self.assertEqual(len(main.test_alerts(name)), 1, name)
            for training, real in zip(main.test_alerts(name), main.test_alerts(name, True)):
                self.assertTrue(training.text.startswith("これは訓練です。"))
                self.assertNotIn("訓練", real.text)
                self.assertEqual(training.text, f"これは訓練です。{real.text}これは訓練です。")


class TrialRun(unittest.TestCase):
    def test_voice_is_ready_before_the_first_sound(self):
        steps = []
        speaker = mock.Mock(prepare=lambda sentences, names, make_names: steps.append(set(sentences)))
        announcer = mock.Mock(submit=lambda alert: steps.append(alert.text))
        config = os.path.join(os.path.dirname(main.__file__), "config.example.toml")
        with mock.patch("main.Speaker", return_value=speaker), mock.patch("main.Announcer", return_value=announcer), \
                mock.patch("main.Relay"), mock.patch("main.check_environment", return_value=[]), mock.patch("main.signal"), \
                mock.patch.object(sys, "argv", ["main.py", "--config", config, "--test", "tsunami-major"]):
            main.main()
        self.assertLessEqual({"岩手県、", "13時", "30分ごろです。"}, steps[0])
        self.assertIsInstance(steps[1], str)


class IntensityOrder(unittest.TestCase):
    def test_intensity_is_read_before_action(self):
        self.assertEqual(main.test_alerts("intensity", True)[0].text,
                         "地震の情報です。大分県、宮崎県で、震度5強を観測しました。"
                         "作業を中止し、足場や重機、斜面から離れてください。")


class Updates(unittest.TestCase):
    def tsunami(self, code, minute, names=("岩手県",)):
        return classify({"tsunami_warning_code_raw": code, "tsunami_forecast_regions": list(names),
                         "report_time": f"2026-12-25T10:{minute:02}:00"}, 5, Site())[0]

    def test_tsunami_reads_region_before_action(self):
        self.assertEqual(self.tsunami(4, 0).text, "大津波警報です。対象は、岩手県です。"
                         "ただちに作業を中止し、高い所へ避難してください。")

    def test_tsunami_level_changes_both_ways(self):
        h = AlertHistory()
        steps = [(3, 0, True), (3, 0, False), (4, 5, True), (3, 0, False), (4, 5, False),
                 (3, 30, True), (4, 5, False), (3, 40, False), (2, 50, True), (2, 50, False),
                 (3, 40, False), (3, 55, True)]
        for i, (code, minute, sounds_now) in enumerate(steps):
            self.assertEqual(h.accept(self.tsunami(code, minute), i), sounds_now, steps[i])

    def test_added_region_and_partial_clear(self):
        h = AlertHistory()
        self.assertTrue(h.accept(self.tsunami(3, 0), 0))
        self.assertTrue(h.accept(self.tsunami(3, 5, ("岩手県", "宮城県")), 1))
        self.assertTrue(h.accept(self.tsunami(2, 9, ("岩手県",)), 2))
        self.assertFalse(h.accept(self.tsunami(3, 9, ("宮城県",)), 3))
        self.assertTrue(h.accept(self.tsunami(2, 20, ("宮城県",)), 4))

    def test_added_prefecture_of_same_intensity(self):
        h = AlertHistory()
        for prefs, expected in ((["大分県"], True), (["大分県"], False), (["大分県", "宮崎県"], True)):
            a = classify({"seismic_intensities_raw": [4] * len(prefs), "prefectures": prefs,
                          "prefectures_raw": [44, 45][:len(prefs)]}, 3, Site())[0]
            self.assertEqual(h.accept(a, 0), expected)

    def test_upgrade_replaces_what_is_being_read(self):
        for names, expected in ((("岩手県",), ["津波", "大津波"]),
                                (("岩手県", "宮城県"), ["津波", "大津波", "津波"])):
            read, stop = [], threading.Event()

            class FakeSpeaker:
                def play(self, text, danger, repeat):
                    read.append(text.split("警報")[0])
                    return not (len(read) == 1 and stop.wait(2))

                def interrupt(self):
                    stop.set()

                def reset(self):
                    pass
            off = type("R", (), {"set": lambda *_: None})()
            announcer = Announcer(FakeSpeaker(), off, off)
            announcer.submit(self.tsunami(3, 0, names))
            while not read:
                time.sleep(0.01)
            announcer.submit(self.tsunami(4, 5))
            announcer.wait_idle()
            self.assertEqual(read, expected)


class Readings(unittest.TestCase):
    def test_words_are_replaced_only_for_voice(self):
        self.assertEqual(to_reading("大津波警報です。"), "おおつなみ警報です。")
        self.assertEqual(to_reading("津波警報です。鳥海山、日向灘"), "津波警報です。鳥海山、日向灘")
        self.assertEqual(to_reading("0時5分、10時5分、20時"), "れいじ5分、10時5分、20時")
        self.assertEqual(to_reading("渡島大島、渡島地方"), "おしまおおしま、おしま地方")
        self.assertIn("大津波", main.test_alerts("tsunami-major")[0].text)


class TsunamiDetails(unittest.TestCase):
    def alert(self, heights, times, site=Site(), now=None, names=("岩手県", "宮城県"), minute=0):
        return classify({"tsunami_warning_code_raw": 3, "tsunami_forecast_regions": list(names),
                         "tsunami_heights_raw": heights, "expected_tsunami_arrival_times": times,
                         "report_time": f"2026-12-25T14:{minute:02}:00"}, 5, site, now)[0]

    def test_highest_and_earliest_in_japan_time(self):
        text = self.alert([2, 3], ["2026-12-25T15:10:00", "2026-12-25T14:30:00"]).text
        self.assertIn("避難してください。予想される高さは、最大3メートルです。"
                      "最も早い到達予想は、23時30分ごろです。", text)
        self.assertIn("0時10分ごろ", self.alert([2], ["2026-12-25T15:10:00"], names=["岩手県"]).text)
        self.assertIn("は、0時ごろです", self.alert([2], ["2026-12-25T15:00:00"], names=["岩手県"]).text)

    def test_only_this_site(self):
        text = self.alert([5, 2], ["2026-12-25T14:10:00", "2026-12-25T15:30:00"],
                          Site(frozenset({4}))).text
        self.assertIn("最大1メートル", text)
        self.assertIn("0時30分", text)

    def test_unknown_values_are_not_read(self):
        text = self.alert([14, 15], [None, None]).text
        self.assertNotIn("高さ", text)
        self.assertNotIn("到達", text)

    def test_passed_time(self):
        times = ["2026-12-25T14:10:00", None]
        passed = self.alert([2, 2], times, now=datetime.datetime(2026, 12, 25, 14, 20)).text
        self.assertIn("到達予想時刻を過ぎています", passed)
        self.assertIn("23時10分", self.alert([2, 2], times, now=datetime.datetime(2026, 12, 25, 14, 5)).text)

    def test_height_change_sounds_again(self):
        h = AlertHistory()
        self.assertTrue(h.accept(self.alert([2, 2], []), 0))
        self.assertFalse(h.accept(self.alert([2, 2], []), 1))
        self.assertTrue(h.accept(self.alert([3, 2], [], minute=5), 2))
        self.assertFalse(h.accept(self.alert([2, 2], []), 3))


class LibraryTests(unittest.TestCase):
    def test_test_messages_are_training(self):
        from azarashi.qzss_dcr_lib import definition as d
        library = d.qzss_dcx_camf_a11_japanese_library_ja
        self.assertEqual([n for n, m in library.items()
                          if is_training({"a11_japanese_library_ja": m})], [126, 136])


class Messages(unittest.TestCase):
    def text(self, code, *numbers):
        return classify({"tsunami_warning_code_raw": code, "tsunami_forecast_regions": ["岩手県"],
                         "notifications_on_disaster_prevention_raw": list(numbers)}, 5, Site())[0].text

    def test_useful_messages_are_read_after_the_action(self):
        text = self.text(4, 121, 123, 124, 141)
        self.assertTrue(text.endswith("高い所へ避難してください。東日本大震災クラスの津波が来襲します。"
                                      "津波は繰り返し襲ってきます。警報が解除されるまで安全な場所から離れないでください。"))

    def test_reassuring_messages_for_other_areas_are_not_read(self):
        self.assertTrue(self.text(3, 102, 123, 124, 212, 215).endswith("高い所へ避難してください。"))
        self.assertTrue(self.text(2, 104).endswith("今後もしばらく海面変動が続くと思われます。"))

    def test_number_of_messages_is_limited(self):
        self.assertNotIn("満潮", self.text(4, 109, 111, 112, 113, 141))


class EewText(unittest.TestCase):
    def test_short_and_fully_prepared(self):
        text = main.test_alerts("eew", True)[0].text
        self.assertEqual(text, "緊急地震速報です。強い揺れに警戒してください。作業を中止し、安全を確保してください。")
        self.assertTrue(set(split_sentences(text)) <= set(FIXED_SENTENCES))


class NotForConstructionSites(unittest.TestCase):
    def test_marine_typhoon_and_ash_never_make_voice(self):
        got = []
        app = main.App({}, type("A", (), {"submit": lambda _, a: got.append(a)})())
        original = main.receiver.decode_full
        self.addCleanup(setattr, main.receiver, "decode_full", original)
        for number, name in ((9, "降灰"), (12, "台風"), (14, "海上")):
            params = {"disaster_category": name, "disaster_category_no": number, "raw": name,
                      "volcano_name": "桜島", "local_governments_raw": [4620100],
                      "marine_forecast_regions": ["網走沖"]}
            main.receiver.decode_full = lambda _: (dict(params), number)
            app.on_sentence("x")
        self.assertEqual(got, [])
        self.assertFalse([n for n in (*name_sentences(), *FIXED_SENTENCES) if "海上" in n])

    def test_volcano_is_silent_unless_the_site_asks_for_it(self):
        cases = [({"volcano_name": "浅間山", "volcanic_warning_code_raw": n, "volcanic_warning_code": "噴火"}, 8) for n in (13, 52, 62)]
        for hazard in ("Volcano eruption", "Ash fall", "Lava flow", "Pyroclastic flow", "Volcanic mud flow"):
            self.assertIn(hazard, HAZARD_JA)
            cases += [({"a4_hazard_type": hazard}, "jalert"),
                      ({"a4_hazard_type": hazard, "a5_severity": "Extreme", "ex1_target_area_code_raw": 13101}, "lalert")]
        for params, category in cases:
            self.assertEqual(classify(params, category, Site.from_config({})), [])
            self.assertEqual(len(classify(params, category, Site.from_config({"site": {"volcano": True}}))), 1)
        self.assertEqual(len(classify({"a4_hazard_type": "Missile attack"}, "jalert", Site.from_config({}))), 1)


class PreparedNames(unittest.TestCase):
    """緊急の通報に出てくる区切りが，すべて先に用意されること．"""

    def test_no_synthesis_is_needed_for_disaster_alerts(self):
        from azarashi.qzss_dcr_lib import definition as d
        weather = d.qzss_dcr_jma_weather_forecast_region
        cases = [sample(n) for n in main.TESTS if n != "jalert"]
        cases += [({"tsunami_warning_code_raw": 3, "tsunami_forecast_regions":
                    list(d.qzss_dcr_jma_tsunami_forecast_region.values())[i:]}, 5) for i in range(99)]
        cases += [(weather_all, 10) for sub in (1, 2, 3, 4, 5, 6, 7, 23) for weather_all in (
            {"weather_related_disaster_sub_categories_raw": [sub] * 2,
             "weather_related_disaster_sub_categories":
                 [d.qzss_dcr_jma_weather_related_disaster_sub_category[sub]] * 2,
             "weather_forecast_regions": [a, b], "weather_forecast_regions_raw": [130010, 130010]}
            for a, b in zip(weather.values(), reversed(list(weather.values()))))]
        cases += [({"volcano_name": v, "volcanic_warning_code_raw": 13, "volcanic_warning_code":
                    d.qzss_dcr_jma_volcanic_warning_code[13]}, 8)
                  for v in d.qzss_dcr_jma_volcano_name.values()]
        cases += [({"a4_hazard_type": h, "a5_severity": "Severe", "ex1_target_area_ja": "東京都",
                    "ex1_target_area_code_raw": 13000, "a11_japanese_library_ja": m}, "lalert")
                  for h, m in zip(HAZARD_JA, d.qzss_dcx_camf_a11_japanese_library_ja.values())
                  if not is_training({"a11_japanese_library_ja": m})]
        cases += [({"information_serial_code_raw": n}, 4) for n in range(7)]
        cases += [(main.SAMPLES[n][2], main.SAMPLES[n][1]) for n in main.SAMPLES if n != "flood"]
        for echo in (True, False):
            ready = set(FIXED_SENTENCES) | {c for n in name_sentences() for c in split_clauses(n, echo)}
            for params, category in cases:
                for alert in classify(params, category, Site(volcano=True)):
                    for s in split_sentences(alert.text):
                        missing = [] if s in ready else set(split_clauses(s, echo)) - ready
                        # 到達予想時刻だけは，前の文を流している間に合成する
                        missing = [m for m in missing if not m.endswith("ごろです。")]
                        self.assertFalse(missing, alert.text)


class SignalWatch(unittest.TestCase):
    def test_lost_and_recovered(self):
        said, now = [], [0]
        announcer = type("A", (), {"say": lambda _, t: said.append(t)})()
        def lose_and_recover(config):
            said.clear()
            now[0] = 0
            app = main.App(config, announcer, clock=lambda: now[0])
            app._on_signal()
            now[0] = 301
            app.check_signal()
            app.check_signal()
            self.assertTrue(app.lost)
            app._on_signal()
            self.assertFalse(app.lost)
        lose_and_recover({})
        self.assertEqual(said, [])  # 初期設定では，何も放送しない
        lose_and_recover({"receiver": {"announce_lost": True}})
        self.assertEqual(len(said), 2)
        self.assertIn("受信できていません", said[0])
        self.assertIn("回復", said[1])


if __name__ == "__main__":
    unittest.main()
