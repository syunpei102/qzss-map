"""パソコン(MacBookなど)を基地局の代わりにして，端末を1台から試す．ラズパイも，基地局の無線機も使わない．

  python3 try_wifi.py setup     端末をUSBでつなぎ，鍵とWi-Fiを書き込む(1台に1回)
  python3 try_wifi.py           画面を開き，警報と帰還命令をWi-Fiで送る

パソコンと端末は，同じ2.4GHzのWi-Fiにつなぐ．送る警報は，必ず「これは訓練です」が付く．
"""
import argparse
import getpass
import glob
import os
import subprocess
import sys
import time

import protocol as p
import register
from base_link import first_number
from site_radio import SiteSystem, read_key

FOLDER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state", "try_wifi")   # 本番の鍵や記録と混ぜない
KINDS = {"1": (p.QUAKE, "地震(訓練)"), "2": (p.HIGH_GROUND, "津波・高い所へ(訓練)"),
         "3": (p.SLOPE_RIVER, "大雨・斜面や川から離れる(訓練)"), "4": (p.ASK, "事務所の指示を聞く(訓練)")}
MENU = "1=地震 2=津波 3=大雨 4=指示を聞く 5=帰還命令 0=終える q=やめる"


def find_port():
    found = sorted(glob.glob("/dev/cu.usbmodem*") + glob.glob("/dev/ttyACM*"))
    if len(found) != 1:
        raise SystemExit("端末が見つかりません．データ通信用のUSBケーブルでつないでください" if not found else
                         "USBの機器がいくつもあります．--port で選んでください: " + " ".join(found))
    return found[0]


def setup(number, port, lora, folder=FOLDER):
    os.makedirs(folder, exist_ok=True)
    register.make_keys(folder)
    values = dict(site=1, id=number, channel=0, wifi_channel=1, lora=int(lora),
                  key=read_key(os.path.join(folder, "radio.key")).hex(), ctr=first_number(),
                  ssid=input("Wi-Fiの名前: "), password=getpass.getpass("Wi-Fiの合言葉(画面には出ません): "))
    import serial
    with serial.Serial(port or find_port(), 115200, timeout=.2) as line:
        register.write(line, values)
        register.ask(line, "restart")
    print(f"✅ {number}番として書き込みました")


def make_system(terminals=1, screen=8090, lan=None, folder=FOLDER):
    config = dict(terminals=dict(site=1, lora=False, screen_port=screen, map_port=0, base_name="パソコン",
                                 names={str(n): f"試作機{n}" for n in range(1, terminals + 1)}))
    system = SiteSystem(config, lan=lan, folder=folder)
    system.hub.troubles["試験"] = "Wi-Fiでの試験中です．衛星からの通報は受けていません"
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
    except ValueError as e:
        print(e)
    return key != "q"


def main():
    parser = argparse.ArgumentParser(description="パソコンのWi-Fiで端末を試す")
    parser.add_argument("what", nargs="?", choices=("setup", "run"), default="run")
    parser.add_argument("--number", type=int, default=1, help="書き込む端末の番号")
    parser.add_argument("--port", help="端末のUSBの名前(自動で見つからないとき)")
    parser.add_argument("--no-lora", action="store_true", help="LoRaの無線機をつけていない端末を書き込むとき")
    parser.add_argument("--terminals", type=int, default=1, help="試す台数")
    args = parser.parse_args()
    if not 1 <= args.number <= p.MAX_TERMINALS or not 1 <= args.terminals <= p.MAX_TERMINALS:
        parser.error(f"番号と台数は1〜{p.MAX_TERMINALS}です")
    if args.what == "setup":
        return setup(args.number, args.port, not args.no_lora)
    if not os.path.exists(os.path.join(FOLDER, "radio.key")):
        raise SystemExit("先に python3 try_wifi.py setup で，端末に書き込んでください")
    try:
        system = make_system(args.terminals)
    except OSError as e:
        raise SystemExit(f"始められません．もう動いていないか確かめてください: {e}")
    system.start(resume=False)
    if sys.platform == "darwin":
        subprocess.run(["open", f"http://127.0.0.1:{system.server.server_port}/"], check=False)
    try:
        while act(system, input(MENU + " > ").strip()):
            time.sleep(.5)
            for n, person in enumerate(system.hub.state()["people"], 1):
                print(f"  {person['name']}: " + (person.get("status") or ("つながっています" if n in system.hub.terminals else "まだつながっていません")))
    except (EOFError, KeyboardInterrupt):
        pass
    system.link.end()                       # 鳴らしたまま終わらない
    time.sleep(2)


if __name__ == "__main__":
    main()
