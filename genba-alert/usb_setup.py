"""管理画面から，USBでつないだ端末に，番号とWi-Fiを書き込む．まだソフトのない端末には，配信されたソフトも入れる．

現場の鍵はこの機械から端末へ直に書き，サーバーには送らない．
合言葉は端末へ送るだけで，保存も記録もしない．電波では送らない(電文は本物かを確かめられるが，暗号にはしていないため)．
"""
import hashlib
import hmac
import os
import re
import subprocess
import sys
import tempfile
import threading
import time

import languages
import protocol as p
import register
from base_link import first_number
from update import BOARDS

ESPRESSIF = 0x303A           # 端末と中継機のマイコンのUSB．衛星の受信機や無線機とは取り違えない
JOIN_S = 90                  # 書き込んでから，つながるのを待つ時間
IN_USE_S = 1500              # この時間に連絡のあった番号は，ほかの端末が使っているとみなす
SHOW = re.compile(r"site=(\d+) id=(\d+) channel=(\d+) wifi_channel=(\d+) key=(\w{4}) ssid=(.*) lora=(\d) battery=(\d+)% ready=(\d) version=(\d+)(?: voice=([a-z]+(?::\w{4})?))?$")


def find_ports():
    from serial.tools import list_ports
    return [port.device for port in list_ports.comports() if port.vid == ESPRESSIF]


def open_port(name):
    import serial
    return serial.Serial(name, 115200, timeout=.2, write_timeout=3)


def flash(port, whole, at=0):
    """まだソフトのない端末の先頭から書く．中にあったものは消える．atは，声だけを書くときの場所．"""
    with tempfile.TemporaryDirectory() as folder:
        path = os.path.join(folder, "first.bin")
        with open(path, "wb") as f:
            f.write(whole)
        try:
            done = subprocess.run([sys.executable, "-m", "esptool", "--chip", "esp32c6", "--port", port, "write_flash", hex(at), path],
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=240, check=False)
        except subprocess.TimeoutExpired:
            raise ValueError("ソフトの書き込みが終わりません．USBを挿し直して，もう一度試してください") from None
    if done.returncode:
        if b"No module named esptool" in done.stdout:
            raise ValueError("書き込みの道具が入っていません．pip install esptool を行ってください")
        raise ValueError("ソフトを書き込めませんでした．マイコンのBOOTボタンを押したままUSBを挿し直して，もう一度試してください")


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
    def __init__(self, hub, link, common, update_key, lora=True, new=None, ports=find_ports, opener=open_port, clock=time.monotonic, first=None, boards=tuple(BOARDS), voices=None):
        """common=どの端末にも入れる値(site，channel，wifi_channel)．update_key=管理者の公開鍵を返す関数．
        new=番号に名前を付けるときに new(番号, 名前) と呼ぶ．名前がNoneなら登録を外す．newがなければ，登録した番号だけを使える．
        first=基板の番号から，まだソフトのない端末に書く (版, 中身) を返す関数．boards=選べる基板．
        voices=端末の声(languages.Voices)．"""
        self.hub, self.link, self.common, self.update_key, self.lora, self.new = hub, link, common, update_key, lora, new
        self.ports, self.opener, self.clock, self.first, self.boards, self.flash = ports, opener, clock, first, boards, flash
        self.voiced = None                                      # 声を変えたら voiced(番号, 言葉) と呼ぶ
        self.voices = voices or languages.Voices()
        self.step, self.seen = "", (-9.0, 0)                    # seen=(調べた時刻, USBにつながっている台数)
        self.lock, self.wrote = threading.Lock(), None          # wrote=(番号, 書き込んだ時刻)
        self.mark = hmac.new(link.key, b"mark", hashlib.sha256).hexdigest()[:4]

    def plugged(self):
        """USBにつながっている端末の数．画面が，挿したことに気づくため．"""
        if self.clock() - self.seen[0] >= 2 and not self.lock.locked():
            try:
                self.seen = self.clock(), len(self.ports())
            except (ImportError, OSError):
                self.seen = self.clock(), 0
        return self.seen[1]

    def state(self):
        """USBの様子と，書き込んだ端末がつながったか．"""
        now = dict(voices=self.voices.choices(), free=bool(self.new), plugged=self.plugged(), step=self.step)
        if not self.wrote:
            return dict(now, wrote=None)
        number, at = self.wrote
        joined = self.link.lan_heard.get(number, -1) > at
        return dict(now, wrote=number, joined=joined, late=not joined and self.clock() - at > JOIN_S)

    def _wait(self):
        """書いたあと，起動してUSBに戻るのを待つ．"""
        until = time.monotonic() + 20
        while time.monotonic() < until:
            time.sleep(.5)
            try:
                found = self.ports()
                if len(found) == 1:
                    with self.opener(found[0]) as port:
                        if SHOW.match(register.ask(port, "show")):
                            return found[0]
            except OSError:
                pass
        raise ValueError("ソフトは書き込みましたが，端末が起動しません．USBを挿し直して，もう一度「端末を追加」を押してください")

    def _use(self, job, board=None, after=None):
        """jobに，つながった端末を渡す．afterは，そのあと線を閉じてから行うこと．boardがあれば，ソフトのない端末には先にソフトを入れる．"""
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
                try:
                    with self.opener(found[0]) as port:
                        got = job(port)
                    if after:
                        after()
                    return got
                except register.NoAnswer:
                    if board is None:
                        raise
                self.step = "サーバーからソフトを取ってきています"
                _, whole = self.first(board)
                if self.link.active:
                    raise ValueError("警報や帰還命令が出ている間は，設定できません")
                self.step = "端末にソフトを入れています(1〜2分)"
                self.flash(found[0], whole)
                self.step = "端末の起動を待っています"
                with self.opener(self._wait()) as port:
                    self.step = "番号とWi-Fiを書き込んでいます"
                    got = job(port)
                if after:
                    after()
                return got
            except OSError:                                     # serial.SerialExceptionも含む
                raise ValueError("端末と通信できません．ケーブルを挿し直して，もう一度試してください") from None
        finally:
            self.step = ""
            self.lock.release()

    def _look(self, port):
        m = SHOW.match(register.ask(port, "show"))
        if not m:
            raise ValueError("この端末のソフトが古いか違います．先に端末のソフトを書き込んでください")
        site, number, channel, wifi_channel, mark, ssid, lora, battery, ready, version, voice = m.groups()
        same = ready == "1" and mark == self.mark and int(site) == self.common["site"]
        return dict(number=int(number) if same else None, ssid=ssid, lora=lora == "1" if same else self.lora,
                    battery=int(battery), version=int(version), same=same, voice=voice)

    def look(self):
        try:
            return self._use(self._look_or_blank)
        finally:
            self.seen = -9.0, self.seen[1]

    def _look_or_blank(self, port):
        for last in (False, True):                              # 挿した直後は，まだ起動の途中のことがある
            try:
                return dict(self._look(port), blank=False)
            except register.NoAnswer:
                if last and not self.first:
                    raise
        return dict(blank=True, same=False, number=None, ssid="", lora=self.lora, boards=[[b, BOARDS[b]] for b in self.boards])

    def remove(self, number):
        """使わなくなった端末を，安否の一覧から外す．端末の中身は変えない．"""
        if self.link.active:
            raise ValueError("警報や帰還命令が出ている間は，設定できません")
        if not self.new or type(number) is not int or number not in self.hub.names:
            raise ValueError("その番号の端末はありません")
        self.new(number, None)

    def _speak(self, number, lang, data):
        """端末の声を，この言葉にする．データは，書き始める前にサーバーから取っておく．"""
        want = "ja" if lang == "ja" else languages.spoken(data)
        place = self._wait()
        with self.opener(place) as port:
            now = self._look(port)["voice"]
        if now != want:
            if now is None:
                raise ValueError("この端末のソフトは古く，声の言葉を変えられません．先に端末のソフトを新しくしてください")
            if self.link.active:
                raise ValueError("警報や指示が出ている間は，声を変えられません．終わってから，もう一度試してください")
            self.step = "端末に声を入れています"
            self.flash(place, data, languages.AT)
            self.step = "端末の起動を待っています"
            with self.opener(self._wait()) as port:
                if self._look(port)["voice"] != want:
                    raise ValueError("声を書き込みましたが，端末が読めません．端末は日本語で鳴ります．もう一度試してください")
        if self.voiced:
            self.voiced(number, lang)

    def voice(self, lang):
        """USBでつないだ端末の，声の言葉だけを変える．"""
        self.step = "サーバーから声を取ってきています"
        try:
            data, got = self.voices.get(lang), {}
        finally:
            self.step = ""

        def job(port):
            got.update(self._look(port))
            if got["number"] is None or got["number"] not in self.hub.names:
                raise ValueError("この現場に登録されていない端末です．先に，名前とWi-Fiを書き込んでください")
        self._use(job, after=lambda: self._speak(got["number"], lang, data))

    def save(self, number, ssid, password, lora, name=None, board=None, voice=None):
        """board=まだソフトのない端末に，この基板のソフトを入れてから書き込む．voice=声の言葉．Noneなら変えない．"""
        check_wifi(ssid, password)
        if type(number) is not int or not 1 <= number <= p.MAX_TERMINALS or type(lora) is not bool:
            raise ValueError("端末の番号を選んでください")
        if not self.new and number not in self.hub.names:
            raise ValueError("その番号は登録されていません．config.toml に名前を足してください")
        if name is not None:
            name = clean_name(name, [v for n, v in self.hub.names.items() if n != number])
        if board is not None and (not self.first or type(board) is not int or board not in self.boards):
            raise ValueError("端末の種類を選んでください")
        update_key = self.update_key()
        data = self.voices.get(voice) if voice else None       # 取れなければ，端末には何も書かない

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
        self._use(job, board, after=voice and (lambda: self._speak(number, voice, data)))
