"""パソコン(MacBookなど)を基地局の代わりにして，端末を1台から試す．ラズパイも，基地局の無線機も使わない．

  python3 try_wifi.py setup     端末をUSBでつなぎ，鍵とWi-Fiを書き込む(1台に1回)．無線機とアンテナを付けた端末は --lora も付ける
  python3 try_wifi.py           画面を開き，警報と帰還命令をWi-Fiで送る

パソコンと端末は，同じ2.4GHzのWi-Fiにつなぐ．送る警報は，必ず「これは訓練です」が付く．
"""
import argparse
import getpass
import glob
import os
import signal
import subprocess
import sys
import time

import protocol as p
import register
from base_link import first_number, read_state, write_state
from site_radio import SiteSystem, read_key
from publish import make_key
from update import HERE, public_key

FOLDER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state", "try_wifi")   # 本番の鍵や記録と混ぜない
KINDS = {"1": (p.QUAKE, "地震(訓練)"), "2": (p.HIGH_GROUND, "津波・高い所へ(訓練)"),
         "6": (p.SHOOK, "震度の情報(訓練)"), "3": (p.SLOPE_RIVER, "大雨・斜面や川から離れる(訓練)"), "4": (p.ASK, "事務所の指示を聞く(訓練)")}
MENU = "1=地震 2=津波 3=大雨 4=指示を聞く 5=帰還命令 6=揺れたあと 0=終える u=端末のソフトを更新 q=やめる"


def find_port():
    found = sorted(glob.glob("/dev/cu.usbmodem*") + glob.glob("/dev/ttyACM*"))
    if len(found) != 1:
        raise SystemExit("端末が見つかりません．データ通信用のUSBケーブルでつないでください" if not found else
                         "USBの機器がいくつもあります．--port で選んでください: " + " ".join(found))
    return found[0]


def ask_name():
    while True:
        name = input("Wi-Fiの名前: ").strip()
        if name:
            return name


def setup(number, port, lora, folder=FOLDER):
    os.makedirs(folder, exist_ok=True)
    register.make_keys(folder)
    values = dict(site=1, id=number, channel=0, wifi_channel=1, lora=int(lora),
                  key=read_key(os.path.join(folder, "radio.key")).hex(), ctr=first_number(),
                  update_key=make_key() and public_key(), ssid=ask_name(), password=getpass.getpass("Wi-Fiの合言葉(画面には出ません): "))
    import serial
    with serial.Serial(port or find_port(), 115200, timeout=.2) as line:
        register.write(line, values)
        register.ask(line, "restart")
    count = max(number, highest(folder))
    write_state(os.path.join(folder, "terminals.json"), dict(count=count))
    print(f"✅ {number}番として書き込みました．LoRaは" + ("使います" if lora else "使いません"))


def highest(folder=FOLDER):
    """これまでに書き込んだ，いちばん大きい端末の番号．"""
    return int(read_state(os.path.join(folder, "terminals.json")).get("count", 1))


def make_system(terminals=1, screen=8090, lan=None, folder=FOLDER, home=HERE, office=None, **more):
    config = dict(terminals=dict(site=1, lora=False, screen_port=screen, map_port=0, base_name="パソコン",
                                 names={str(n): f"試作機{n}" for n in range(1, terminals + 1)}, **more))
    if office:                              # 離れた所でも見る(office.py)
        config["office"] = dict(url=office)
    system = SiteSystem(config, lan=lan, folder=folder, home=home)
    system.hub.troubles["試験"] = "Wi-Fiでの試験中です．衛星からの通報は受けていません"
    system.usb.lora = False                 # 試作機は，無線機を付けるまで使わない

    def new(number):                        # 画面から，新しい番号の端末を書き込んだ
        system.hub.names = {**system.hub.names, number: f"試作機{number}"}
        system.hub.troubles.pop("未登録", None)
        with system.link.lock:
            system.link.highest = max(system.hub.names)
        write_state(os.path.join(folder, "terminals.json"), dict(count=max(number, highest(folder))))
    system.usb.new = new
    return system


def act(system, key):
    """1文字の操作．続けるならTrue．"""
    try:
        if key in KINDS:
            kind, title = KINDS[key]
            system.link.start(kind, title, training=True)
        elif key == "5":
            system.order(True)
        elif key == "0":
            system.link.end()
        elif key == "u":
            system.updates.start()
            print("  更新を始めました．端末のライト: 途中=白のゆっくり点滅，成功=緑の速い点滅，失敗=紫のゆっくり点滅")
    except ValueError as e:
        print(e)
    return key != "q"


def status(system, n, person):
    if person.get("status"):
        return person["status"]
    seen = system.hub.terminals.get(n)
    if not seen:
        return "まだつながっていません"
    ago = int(time.monotonic() - seen[0])
    return f"つながっています({ago}秒前)" if ago < 300 else f"{ago // 60}分前から答えがありません"


def main():
    parser = argparse.ArgumentParser(description="パソコンのWi-Fiで端末を試す")
    parser.add_argument("what", nargs="?", choices=("setup", "run"), default="run")
    parser.add_argument("--number", type=int, default=1, help="書き込む端末の番号")
    parser.add_argument("--port", help="端末のUSBの名前(自動で見つからないとき)")
    parser.add_argument("--lora", action="store_true", help="LoRaの無線機とアンテナを付けた端末を書き込むとき")
    parser.add_argument("--terminals", type=int, default=highest(), help="試す台数(指定がなければ，書き込んだ番号まで)")
    parser.add_argument("--office", metavar="URL", help="クラウドの画面にも送る．例: https://genba.example.com/api/report")
    args = parser.parse_args()
    if not 1 <= args.number <= p.MAX_TERMINALS or not 1 <= args.terminals <= p.MAX_TERMINALS:
        parser.error(f"番号と台数は1〜{p.MAX_TERMINALS}です")
    if args.what == "setup":
        return setup(args.number, args.port, args.lora)
    os.makedirs(FOLDER, exist_ok=True)
    if not os.path.exists(os.path.join(FOLDER, "radio.key")):
        register.make_keys(FOLDER)          # はじめて．端末への書き込みは，画面の「端末のWi-Fi」から行う
    make_key()
    try:
        system = make_system(args.terminals, office=args.office)
    except ValueError as e:
        raise SystemExit(str(e))
    except OSError as e:
        raise SystemExit(f"始められません．もう動いていないか確かめてください: {e}")
    if system.link.resume():                # 前の警報を終わらせずに止まっていた
        system.link.end()
    system.start(resume=False)

    def stop(*_):
        raise KeyboardInterrupt
    for name in ("SIGTERM", "SIGHUP"):      # 窓を閉じても，鳴らしたまま終わらない
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), stop)
    if sys.platform == "darwin":
        subprocess.Popen(["caffeinate", "-i", "-w", str(os.getpid())])      # 試す間は，眠らせない
        subprocess.run(["open", f"http://127.0.0.1:{system.server.server_port}/"], check=False)
    try:
        while True:
            key = input(MENU + " > ").strip()
            if not act(system, key):
                break
            if key and key in "12345":
                print("  端末の返事を待っています(約6秒)")
            time.sleep(6 if key and key in "12345" else .5)
            for n, person in enumerate(system.hub.state()["people"], 1):
                print(f"  {person['name']}: {status(system, n, person)}")
            for row in system.updates.state()["rows"]:
                print(f"  {row['name']}のソフト: {row['text']}")
            for text in list(system.hub.troubles.values())[1:]:
                print(f"  ⚠️ {text}")
    except (EOFError, KeyboardInterrupt):
        pass
    finally:
        system.link.end()                   # 鳴らしたまま終わらない
        time.sleep(2)


if __name__ == "__main__":
    main()
