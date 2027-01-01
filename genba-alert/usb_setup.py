"""管理画面から，USBでつないだ端末に，番号とWi-Fiを書き込む．

合言葉は端末へ送るだけで，保存も記録もしない．電波では送らない(電文は本物かを確かめられるが，暗号にはしていないため)．
"""
import hashlib
import hmac
import re
import threading
import time

import protocol as p
import register
from base_link import first_number

ESPRESSIF = 0x303A           # 端末と中継機のマイコンのUSB．衛星の受信機や無線機とは取り違えない
JOIN_S = 90                  # 書き込んでから，つながるのを待つ時間
IN_USE_S = 1500              # この時間に連絡のあった番号は，ほかの端末が使っているとみなす
SHOW = re.compile(r"site=(\d+) id=(\d+) channel=(\d+) wifi_channel=(\d+) key=(\w{4}) ssid=(.*) lora=(\d) battery=(\d+)% ready=(\d) version=(\d+)$")


def find_ports():
    from serial.tools import list_ports
    return [port.device for port in list_ports.comports() if port.vid == ESPRESSIF]


def open_port(name):
    import serial
    return serial.Serial(name, 115200, timeout=.2, write_timeout=3)


def check_wifi(ssid, password):
    if not isinstance(ssid, str) or not isinstance(password, str):
        raise ValueError("Wi-Fiの名前と合言葉を入れてください")
    if not 1 <= len(ssid.encode()) <= 32 or not ssid.isprintable():
        raise ValueError("Wi-Fiの名前は，英数字なら32文字，日本語なら10文字までにしてください")
    if not (8 <= len(password) <= 63 and password.isascii() and password.isprintable()):
        raise ValueError("Wi-Fiの合言葉は，8〜63文字の英数字と記号で入れてください")


def clean_name(name, others):
    """画面に出す名前．記録の「名前: 動作」と混ざらないよう，:は使わせない．"""
    if not isinstance(name, str) or not 1 <= len(name := " ".join(name.split())) <= 20 or not name.isprintable() or set(name) & set(":："):
        raise ValueError("名前は，20文字までで入れてください")
    if name in others:
        raise ValueError("同じ名前の端末があります")
    return name


class UsbSetup:
    def __init__(self, hub, link, common, update_key, lora=True, new=None, ports=find_ports, opener=open_port, clock=time.monotonic):
        """common=どの端末にも入れる値(site，channel，wifi_channel)．update_key=管理者の公開鍵を返す関数．
        new=番号に名前を付けるときに new(番号, 名前) と呼ぶ．名前がNoneなら登録を外す．newがなければ，登録した番号だけを使える．"""
        self.hub, self.link, self.common, self.update_key, self.lora, self.new = hub, link, common, update_key, lora, new
        self.ports, self.opener, self.clock = ports, opener, clock
        self.lock, self.wrote = threading.Lock(), None          # wrote=(番号, 書き込んだ時刻)
        self.mark = hmac.new(link.key, b"mark", hashlib.sha256).hexdigest()[:4]

    def state(self):
        """書き込んだ端末が，つながったか．"""
        if not self.wrote:
            return dict(wrote=None, free=bool(self.new))
        number, at = self.wrote
        joined = self.link.lan_heard.get(number, -1) > at
        return dict(wrote=number, free=bool(self.new), joined=joined, late=not joined and self.clock() - at > JOIN_S)

    def _use(self, job):
        if self.link.active:
            raise ValueError("警報や帰還命令が出ている間は，設定できません")
        if not self.lock.acquire(blocking=False):
            raise ValueError("ほかの画面で設定しています．少し待ってください")
        try:
            try:
                found = self.ports()
            except ImportError:
                raise ValueError("USBの道具が入っていません．pip install pyserial を行ってください") from None
            if len(found) != 1:
                raise ValueError("端末を1台だけUSBでつないでください" if found else
                                 "端末が見つかりません．データ通信用のUSBケーブルで，この画面を動かしている機械につないでください")
            try:
                with self.opener(found[0]) as port:
                    return job(port)
            except OSError:                                     # serial.SerialExceptionも含む
                raise ValueError("端末と通信できません．ケーブルを挿し直して，もう一度試してください") from None
        finally:
            self.lock.release()

    def _look(self, port):
        m = SHOW.match(register.ask(port, "show"))
        if not m:
            raise ValueError("この端末のソフトが古いか違います．先に端末のソフトを書き込んでください")
        site, number, channel, wifi_channel, mark, ssid, lora, battery, ready, version = m.groups()
        same = ready == "1" and mark == self.mark and int(site) == self.common["site"]
        return dict(number=int(number) if same else None, ssid=ssid, lora=lora == "1" if same else self.lora,
                    battery=int(battery), version=int(version), same=same)

    def look(self):
        return self._use(self._look)

    def remove(self, number):
        """使わなくなった端末を，安否の一覧から外す．端末の中身は変えない．"""
        if self.link.active:
            raise ValueError("警報や帰還命令が出ている間は，設定できません")
        if not self.new or type(number) is not int or number not in self.hub.names:
            raise ValueError("その番号の端末はありません")
        self.new(number, None)

    def save(self, number, ssid, password, lora, name=None):
        check_wifi(ssid, password)
        if type(number) is not int or not 1 <= number <= p.MAX_TERMINALS or type(lora) is not bool:
            raise ValueError("端末の番号を選んでください")
        if not self.new and number not in self.hub.names:
            raise ValueError("その番号は登録されていません．config.toml に名前を足してください")
        if name is not None:
            name = clean_name(name, [v for n, v in self.hub.names.items() if n != number])
        update_key = self.update_key()

        def job(port):
            now = self._look(port)
            heard = self.hub.terminals.get(number)
            if now["number"] != number and heard and self.clock() - heard[0] < IN_USE_S:
                raise ValueError("その番号は，ほかの端末が使っています．別の番号を選んでください")
            values = dict(channel=self.common["channel"], wifi_channel=self.common["wifi_channel"], update_key=update_key, ssid=ssid, password=password, lora=int(lora))
            if now["number"] != number:                         # はじめて，別の現場から来た，または番号を変える
                values = dict(values, site=self.common["site"], id=number, key=self.link.key.hex(), ctr=first_number())
            register.write(port, values)
            label = name or self.hub.names.get(number) or f"端末{number}"
            if self.new and label != self.hub.names.get(number):
                self.new(number, label)
            register.ask(port, "restart")
            self.wrote = (number, self.clock() + 1)             # 再起動する前の電文を，つながったと取り違えない
        self._use(job)
