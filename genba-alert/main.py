"""圏外の現場向け 災危通報アラーム．

みちびきの電波を受信し，ラズパイ1台で回転灯とスピーカーを動かす．
インターネットには接続しない．受信と解読は，qzss-pi-package の
read_legacy_dual.py をそのままコピーして使う(このファイルでは変更しない)．

使い方:
  python3 main.py                     本番(config.toml を読む)
  python3 main.py --test eew          実際に回転灯と音を出して確認する
  python3 main.py --dry-run --test eew  機器を動かさず，動作を文字で確認する
"""
import argparse
import datetime
import getpass
import glob
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import tomllib
from dataclasses import replace

import serial

import read_legacy_dual as receiver
from alert_rules import FIXED_SENTENCES, AlertHistory, Site, classify, is_training, parse_rmc
from outputs import Announcer, Mute, Relay, Speaker, check_environment, voice_pieces
from samples import SAMPLES
from voice_names import name_sentences

HERE = os.path.dirname(os.path.abspath(__file__))
BAUDRATES = (9600, 38400, 115200)
PROBE_SEC = 6
IDLE_TIMEOUT_SEC = 20
RECONNECT_WAIT_SEC = 5
SETTING_RETRY_SEC = 60   # L1Sがこの時間届かなければ，受信機の設定を送り直す
HUNG_SEC = 90
SFRBX_KEY_UART1 = 0x20910232
SFRBX_KEY_USB = 0x20910234
# UBX-RXM-SFRBX / QZSS / 9ワード = L1S信号
L1S_HEADER = b"\xb5\x62\x02\x13\x2c\x00\x05"

# azarashi公開のサンプル電文(qzss-map/test.py と同じもの)
TESTS = {
    "eew": "$QZQSM,57,9AAC89558B0003240000AB160F3A2499B40000000000002000000010C93712C*0F",
    "intensity": "$QZQSM,58,C6AF999C828001C82CB25AE775A8D4CA854AB8000000000000000011E027E5C*76",
    "tsunami": "$QZQSM,58,9AAFA99C828001E8F67C31053960414E621053BE00000000000000132735038*0F",
    "weather": "$QZQSM,58,C6AFD19CB18001113880115F901186A011ADB011D4C011FBD00000135EAA3F8*73",
    "jalert": "$QZQSM,55,9AB0840DE2BF88E9200000000000000000001FFFFFFFFFFFC00000110D0A1B8*71",
}


TEST_NAMES = {"eew": "緊急地震速報", "intensity": "震度5強", "tsunami": "津波警報",
              "weather": "大雨特別警報", "jalert": "Jアラート",
              **{name: sample[0] for name, sample in SAMPLES.items()}}


def sfrbx_enable_command(key):
    """受信機にUBX-RXM-SFRBXを出力させる設定(UBX-CFG-VALSET，RAMのみ)．"""
    payload = bytes((1, 1, 0, 0)) + key.to_bytes(4, "little") + b"\x01"
    body = b"\x06\x8a" + len(payload).to_bytes(2, "little") + payload
    return b"\xb5\x62" + body + bytes(receiver.ubx_checksum(body))


class App:
    def __init__(self, config, announcer, clock=time.monotonic, terminals=None):
        self.site = Site.from_config(config)
        self.training = bool(config.get("alarm", {}).get("training", False))
        self.lost_seconds = config.get("receiver", {}).get("lost_seconds", 300)
        self.announce_lost = config.get("receiver", {}).get("announce_lost", False)
        self.announcer = announcer
        self.terminals = terminals       # 作業員の端末へ送る(site_radio.SiteSystem)．使わなければNone
        self.clock = clock
        self.history = AlertHistory()
        self._time = None       # (衛星の時刻, その時の単調時計)
        self.use_system_clock = False  # 地図用の受信機と共用するときだけ True
        self.position = None
        self.last_signal = clock()
        self.lost = False
        self.ever_received = False
        self.moved_at = clock()  # 受信の処理が最後に進んだ時刻．地図用のログを読むときはNone

    def now(self):
        """衛星から得た現在時刻(UTC)．まだ得ていなければ None．"""
        if self.use_system_clock:
            return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
        if self._time is None:
            return None
        base, at = self._time
        return base + datetime.timedelta(seconds=self.clock() - at)

    def on_frame(self, kind, frame):
        if kind == "nmea":
            sentence = frame.decode("ascii", "replace").strip()
            if receiver.is_valid_nmea_sentence(sentence):
                fix = parse_rmc(sentence)
                if fix:
                    self._time = (fix[0], self.clock())
                    self.position = fix[1]
            return
        if not frame.startswith(L1S_HEADER):
            return
        self._on_signal()
        sentence = receiver.ubx2qzqsm(frame)
        if sentence:
            self.on_sentence(sentence)

    def on_sentence(self, sentence):
        params, category = receiver.decode_full(sentence)
        if category is None:
            return
        name = params.get("disaster_category") or params.get("dcx_message_type")
        first = not receiver.is_recent_duplicate(params, sentence, self.clock())
        if is_training(params) and not self.training:
            if first:
                print(f"📥 {name}: 訓練・試験のため鳴らしません")
            return
        alerts = classify(params, category, self.site, self.now(), self.position)
        if first and not alerts:
            print(f"📥 {name}: 対象外の地域・種類・時刻のため鳴らしません")
        for alert in alerts:
            if self.history.accept(alert, self.clock()):
                self.announcer.submit(alert)
                if self.terminals:
                    self.terminals.on_alert(alert)
                print(f"🛰️ {name}: {sentence}")

    def _on_signal(self):
        self.last_signal = self.clock()
        if self.terminals:
            self.terminals.hub.satellite_seen()
        if not self.ever_received:
            self.ever_received = True
            self.lost = False
            print("✅ 衛星を受信しました．災害情報の見守りを始めます")
        elif self.lost:
            self.lost = False
            print("✅ 衛星の受信が回復しました")
            if self.announce_lost:
                self.announcer.say("衛星の受信が、回復しました。")

    def check_signal(self):
        """電波が途絶えたことを記録に残す．announce_lost = true なら放送でも知らせる．"""
        if not self.lost and self.clock() - self.last_signal > self.lost_seconds:
            self.lost = True
            print(f"⚠️ {self.lost_seconds}秒間，衛星を受信できていません．この間は通報が来ても鳴りません")
            if self.announce_lost:
                self.announcer.say("衛星を受信できていません。アンテナと、受信機の接続を確認してください。")


    def alive(self):
        """受信と，端末への送信の処理が固まっていないか．"""
        return (self.moved_at is None or self.clock() - self.moved_at < HUNG_SEC) and \
            (not self.terminals or self.terminals.alive())


def tell_systemd(text):
    """systemdに生きていることを知らせる．systemdから起動していなければ何もしない．"""
    path = os.environ.get("NOTIFY_SOCKET")
    if path:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
            s.sendto(text.encode(), "\0" + path[1:] if path.startswith("@") else path)


def candidate_ports(setting):
    if setting != "auto":
        return [setting]
    return sorted(glob.glob("/dev/ttyUSB*") + glob.glob("/dev/ttyACM*"))


def send_settings(ser):
    for key in (SFRBX_KEY_UART1, SFRBX_KEY_USB):
        ser.write(sfrbx_enable_command(key))


def open_receiver(port, baudrate):
    """開いて設定を送り，正しいデータが届けば (serial, framer, 最初のフレーム) を返す．"""
    ser = serial.Serial(port, baudrate, timeout=1)
    try:
        time.sleep(0.2)
        send_settings(ser)
        framer = receiver.StreamFramer()
        deadline = time.monotonic() + PROBE_SEC
        while time.monotonic() < deadline:
            frames = framer.feed(ser.read(max(1, ser.in_waiting)))
            if any(kind == "ubx" or receiver.is_valid_nmea_sentence(f.decode("ascii", "replace"))
                   for kind, f in frames):
                return ser, framer, frames
    except BaseException:
        ser.close()
        raise
    ser.close()
    return None


def receive_forever(app, port_setting, baud_setting):
    bauds = BAUDRATES if baud_setting == "auto" else (int(baud_setting),)
    while True:
        ports = candidate_ports(port_setting)
        if not ports:
            print("⚠️ 受信機が見つかりません．USBの接続を確認してください．")
        for port in ports:
            for baud in bauds:
                app.moved_at = app.clock()
                try:
                    opened = open_receiver(port, baud)
                    if opened is None:
                        continue
                    ser, framer, frames = opened
                    print(f"✅ 受信機: {port} ({baud}bps)")
                    with ser:
                        last = sent = time.monotonic()
                        while time.monotonic() - last < IDLE_TIMEOUT_SEC:
                            for kind, frame in frames:
                                try:
                                    app.on_frame(kind, frame)
                                except Exception as e:  # 1件の異常で受信を止めない
                                    print(f"❌ 電文を処理できませんでした: {e!r}")
                            app.moved_at = app.clock()
                            # 受信機だけが瞬断で再起動すると，設定が消えて災危通報を出さなくなる
                            if min(app.clock() - app.last_signal, time.monotonic() - sent) > SETTING_RETRY_SEC:
                                sent = time.monotonic()
                                send_settings(ser)
                            chunk = ser.read(max(1, ser.in_waiting))
                            if chunk:
                                last = time.monotonic()
                            frames = framer.feed(chunk)
                    print(f"⚠️ {IDLE_TIMEOUT_SEC}秒間データが届きません．つなぎ直します．")
                except (serial.SerialException, OSError) as e:
                    print(f"⚠️ 受信機との通信が切れました: {e}")
        app.moved_at = app.clock()
        time.sleep(RECONNECT_WAIT_SEC)


def decoder_unit():
    """同じラズパイで地図用の受信プログラムを使っていれば，そのユニット名を返す．"""
    unit = f"qzss-decoder@{getpass.getuser()}.service"
    for check in ("is-active", "is-enabled"):
        try:
            if subprocess.run(["systemctl", check, "--quiet", unit], timeout=10).returncode == 0:
                return unit
        except (OSError, subprocess.SubprocessError):
            return None
    return None


def follow_decoder_forever(app, unit):
    """地図用の受信プログラムのログから電文を読む．

    受信機は1つのプログラムしか使えないため，受信機は開かず，地図の受信に影響を与えない．"""
    app.use_system_clock = True
    app.moved_at = None      # 電文がない間は，待つのが正しい
    print(f"🔗 地図用の受信プログラム({unit})の電文を読みます．受信機は開きません．")
    while True:
        process = subprocess.Popen(
            ["journalctl", "-u", unit, "-f", "-n", "0", "-o", "cat", "--no-pager"],
            stdout=subprocess.PIPE, text=True, errors="replace")
        try:
            for line in process.stdout:
                line = line.strip()
                if line.startswith("$QZQSM,") and receiver.is_valid_nmea_sentence(line):
                    try:
                        app._on_signal()
                        app.on_sentence(line)
                    except Exception as e:  # 1件の異常で受信を止めない
                        print(f"❌ 電文を処理できませんでした: {e!r}")
        finally:
            process.terminate()
            process.stdout.close()
            process.wait()
        print("⚠️ 電文の読み取りが切れました．やり直します．")
        time.sleep(RECONNECT_WAIT_SEC)


def test_alerts(name, real_voice=False):
    """real_voice: 本番と同じ文面にする(「これは訓練です。」を付けない)．"""
    if name in TESTS:
        params, category = receiver.decode_full(TESTS[name])
    else:
        _, category, params = SAMPLES[name]
    alerts = classify({**params, "is_test_data": True}, category, Site(rivers=("多摩川",), volcano=True))
    if real_voice:
        alerts = [replace(a, text=a.text.replace("これは訓練です。", "")) for a in alerts]
    return alerts


def load_config(path):
    with open(path, "rb") as f:
        return tomllib.load(f)


def main():
    parser = argparse.ArgumentParser(description="圏外の現場向け 災危通報アラーム")
    parser.add_argument("--config", default=os.path.join(HERE, "config.toml"))
    parser.add_argument("--test", choices=[*TEST_NAMES, "all"], metavar="名前",
                        help="訓練として鳴らして終了する(all は全種類を1回ずつ)")
    parser.add_argument("--list", action="store_true", help="--test に使える名前を表示する")
    parser.add_argument("--real-voice", action="store_true",
                        help="--test で「これは訓練です」を付けず，本番と同じ音声を流す(周りの人に必ず伝えてから使う)")
    parser.add_argument("--dry-run", action="store_true", help="回転灯と音を出さず，文字で表示する")
    parser.add_argument("--prepare", action="store_true", help="決まった文の音声を作って終了する")
    args = parser.parse_args()
    if args.list:
        for name, label in TEST_NAMES.items():
            print(f"{name:14}{label}")
        return
    if args.real_voice and not args.test:
        parser.error("--real-voice は --test と一緒に使います")

    try:
        config = load_config(args.config)
        Site.from_config(config)
    except (OSError, ValueError) as e:
        sys.exit(f"❌ 設定を読めません({args.config}): {e}")
    missing = [] if args.dry_run else check_environment()
    if missing:
        # 音が出せなくても回転灯は動かす
        print(f"❌ 音声に必要なものがありません(install.shを実行してください): {missing}")

    output, alarm = config.get("output", {}), config.get("alarm", {})
    active_low = output.get("relay_active_low", True)
    try:
        speaker = Speaker(output.get("audio_device", "default"), args.dry_run, alarm.get("echo", True))
    except Exception as e:  # ディスクがいっぱいなどで音を用意できなくても，回転灯と端末は動かす
        print(f"❌ 放送の音を用意できません．回転灯と端末だけ動かします: {e!r}")
        speaker = Mute()

    def prepare(names=False, extra=()):
        try:
            speaker.prepare((*FIXED_SENTENCES, *extra), name_sentences(), names)
            print("✅ 地名などの音声も用意しました" if names else "✅ 決まった文の音声を用意しました")
        except (OSError, subprocess.SubprocessError) as e:  # 用意できなくても，その場で合成する
            print(f"⚠️ 音声を事前に用意できませんでした: {e}")
    if args.prepare:
        prepare()
        return
    terminals = None
    if config.get("terminals", {}).get("enabled") and not args.dry_run:
        try:
            from site_radio import SiteSystem
            terminals = SiteSystem(config)
            terminals.start(resume=not args.test)
            if isinstance(speaker, Mute):
                terminals.hub.troubles["放送"] = "放送の音を出せません"
        except Exception as e:  # 端末が使えなくても，放送は動かす
            print(f"❌ 端末への送信を始められません．放送だけ動かします: {e}")
    announcer = Announcer(
        speaker,
        Relay("回転灯", output.get("light_gpio", 26), active_low, args.dry_run),
        Relay("放送設備の起動接点", output.get("broadcast_gpio", 20), active_low, args.dry_run),
        light_seconds=min(20, alarm.get("light_seconds", 180)) if args.test
        else alarm.get("light_seconds", 180),
        repeat=1 if args.test == "all" else alarm.get("repeat", 2))

    if terminals:
        terminals.announcer = announcer

    trials = [] if not args.test else [(n, test_alerts(n, args.real_voice)) for n in (TEST_NAMES if args.test == "all" else [args.test])]
    if trials and not args.dry_run and not missing:
        print("🔈 声を用意しています．初めてのときは少しかかります")
        # 先に済ませないと，前の声で鳴ってしまう．地名や時刻は，試す放送に出るものだけでよい
        prepare(extra=dict.fromkeys(p for _, alerts in trials for a in alerts for p in voice_pieces(a.text) if p not in FIXED_SENTENCES))
    elif not args.dry_run and not missing:
        # 受信を待たせないよう裏で行う
        def prepare_quietly():
            os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 19)  # 受信を優先する
            prepare()
            prepare(names=True)
        threading.Thread(target=prepare_quietly, daemon=True).start()

    def stop(*_):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, stop)
    try:
        if args.test:
            try:
                for name, alerts in trials:
                    print(f"▶️ {TEST_NAMES[name]}({name})")
                    for alert in alerts:
                        announcer.submit(alert)
                        if terminals:
                            terminals.on_alert(alert)       # 端末でも「これは訓練です」と鳴る
                    announcer.wait_idle()
                if terminals:
                    input("端末の返事を画面で確かめ，終わったらEnterを押してください: ")
            finally:
                if terminals and terminals.link.active:       # 途中でやめても，鳴らしたまま終わらない
                    terminals.link.end()
                    time.sleep(3 * (terminals.link.relays + 1) + 2)   # 終わりの合図が届くまで待つ
            return
        app = App(config, announcer, terminals=terminals)
        if terminals:
            terminals.watch_satellite()
        names = config.get("site", {}).get("prefectures") or ["全国"]
        print(f"📍 対象: {'、'.join(names)}")

        def watch():
            while True:
                app.check_signal()
                if app.alive():
                    tell_systemd("WATCHDOG=1")
                time.sleep(5)
        threading.Thread(target=watch, daemon=True).start()
        settings = config.get("receiver", {})
        unit = decoder_unit() if settings.get("port", "auto") == "auto" else None
        if unit:
            follow_decoder_forever(app, unit)
        receive_forever(app, settings.get("port", "auto"), settings.get("baudrate", "auto"))
    except KeyboardInterrupt:
        pass
    finally:
        announcer.close()


if __name__ == "__main__":
    main()
