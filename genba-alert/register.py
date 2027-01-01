"""鍵を作り，端末と中継機に番号と鍵を書き込む．

  python3 register.py keys                                  この現場の鍵を作る(radio.key と office.key)
  python3 register.py terminal 3 --port /dev/ttyACM0        端末をUSBでつなぎ，3番にする
  python3 register.py relay 1 --port /dev/ttyACM0 --ssid 現場のWi-Fi    合言葉は，あとから聞く
  端末も --ssid を付けると，LoRaとWi-Fiの両方で受ける．--no-lora は，LoRaの無線機をつけない試作機
"""
import argparse
import getpass
import os
import secrets
import time

from base_link import first_number
from protocol import MAX_RELAYS, MAX_TERMINALS
from update import public_key

HERE = os.path.dirname(os.path.abspath(__file__))


def make_keys(folder=HERE):
    for name, size in (("radio.key", 16), ("office.key", 32)):
        path = os.path.join(folder, name)
        try:
            with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="ascii") as f:
                f.write(secrets.token_hex(size) + "\n")
            print(f"✅ {name} を作りました．人に見せないでください")
        except FileExistsError:
            print(f"{name} はもうあるので，変えません")


class NoAnswer(OSError):
    """端末のソフトが動いていない．まだ書き込んでいないか，別の機械．"""


def ask(port, line, seconds=3):
    """1行送り，答えの1行を返す．"""
    port.write(line.encode() + b"\n")
    until, got = time.monotonic() + seconds, b""
    while time.monotonic() < until:
        got += port.read(max(1, port.in_waiting))
        for text in got.decode("utf-8", "replace").splitlines()[:None if got.endswith(b"\n") else -1]:
            if text.strip() in ("ok", "error") or text.startswith("site="):
                return text.strip()
    raise NoAnswer("答えがありません．ケーブルが充電専用でないか確かめてください")


def write(port, values):
    for name, value in values.items():
        if ask(port, f"set {name} {value}") != "ok":
            raise ValueError(f"{name} を書き込めませんでした")


def main():
    parser = argparse.ArgumentParser(description="端末と中継機の登録")
    parser.add_argument("what", choices=("keys", "terminal", "relay"))
    parser.add_argument("number", nargs="?", type=int)
    parser.add_argument("--port", default="/dev/ttyACM0")
    parser.add_argument("--ssid", default="")
    parser.add_argument("--no-lora", action="store_true")
    parser.add_argument("--config", default=os.path.join(HERE, "config.toml"))
    args = parser.parse_args()
    if args.what == "keys":
        return make_keys()
    highest = MAX_TERMINALS if args.what == "terminal" else MAX_RELAYS
    if args.number is None or not 1 <= args.number <= highest:
        parser.error(f"番号は1〜{highest}です")
    import main as alarm
    from site_radio import read_key
    c = alarm.load_config(args.config)["terminals"]
    values = dict(site=c.get("site", 1), id=args.number, channel=c.get("channel", 0), wifi_channel=c.get("wifi_channel", 1),
                  key=read_key(os.path.join(HERE, c.get("key_file", "radio.key"))).hex(), ctr=first_number())
    if args.no_lora and not (args.ssid and args.what == "terminal"):
        parser.error("--no-lora は，端末に --ssid を付けたときだけ使えます")
    if args.what == "terminal":
        values["lora"] = int(not args.no_lora)
        values["update_key"] = public_key()
    if args.ssid:
        values.update(ssid=args.ssid, password=getpass.getpass("Wi-Fiの合言葉: "))
    import serial
    with serial.Serial(args.port, 115200, timeout=.2) as port:
        write(port, values)
        ask(port, "restart")
    print(f"✅ {args.what} {args.number}番として書き込みました．番号のシールを貼ってください")


if __name__ == "__main__":
    main()
