"""回転灯(リレー)とスピーカー(音声)の操作．

回転灯と音声は別々に動かし，片方が壊れてももう片方は動くようにする．
"""
import collections
import math
import os
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import wave

from alert_rules import DANGER

VOICE = "/usr/share/hts-voice/nitech-jp-atr503-m001/nitech_jp_atr503_m001.htsvoice"
DICTIONARY = "/var/lib/mecab/dic/open-jtalk/naist-jdic"
RATE = 48000


class Relay:
    """リレー1チャンネル．gpio<0 または dry_run なら表示だけ．"""

    def __init__(self, name, gpio, active_low, dry_run=False):
        self.name = name
        self._device = None
        self._on = False
        if gpio >= 0 and not dry_run:
            from gpiozero import OutputDevice  # Raspberry Pi OSに標準で入っている
            self._device = OutputDevice(gpio, active_high=not active_low, initial_value=False)

    def set(self, on):
        if on == self._on:
            return
        self._on = on
        print(f"{'🔴' if on else '⚪'} {self.name}: {'ON' if on else 'OFF'}")
        if self._device:
            (self._device.on if on else self._device.off)()


def _write_tone(path, segments, volume=0.8):
    """segments: (開始Hz, 終了Hz, 秒) のリスト．周波数0は無音．"""
    phase, samples = 0.0, bytearray()
    for start, end, seconds in segments:
        count = int(RATE * seconds)
        for i in range(count):
            freq = start + (end - start) * i / count
            phase += 2 * math.pi * freq / RATE
            samples += struct.pack("<h", int(32767 * volume * math.sin(phase)) if freq else 0)
    with wave.open(path, "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(RATE)
        f.writeframes(bytes(samples))


class Speaker:
    """サイレンと音声合成．ネット接続は使わない．"""

    def __init__(self, device="default", dry_run=False):
        self.device = device
        self.dry_run = dry_run
        self._dir = tempfile.TemporaryDirectory(prefix="genba-alert-")
        self._process = None
        self._lock = threading.Lock()
        self._stop = threading.Event()
        # 放送局やJアラートの音に似せない，独自の音にする
        self.siren = os.path.join(self._dir.name, "siren.wav")
        self.chime = os.path.join(self._dir.name, "chime.wav")
        _write_tone(self.siren, [(600, 1200, 0.5), (1200, 600, 0.5)] * 3)
        _write_tone(self.chime, [(784, 784, 0.3), (0, 0, 0.05), (523, 523, 0.5), (0, 0, 0.2)])

    def synthesize(self, text):
        path = os.path.join(self._dir.name, "voice.wav")
        subprocess.run(["open_jtalk", "-x", DICTIONARY, "-m", VOICE, "-r", "0.9", "-ow", path],
                       input=text.encode("utf-8"), check=True, timeout=30,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        return path

    def _start(self, path):
        with self._lock:
            if self._stop.is_set():
                return None
            self._process = subprocess.Popen(["aplay", "-q", "-D", self.device, path],
                                             stderr=subprocess.PIPE)
            return self._process

    @staticmethod
    def _finish(process):
        if process is None:
            return
        _, error = process.communicate(timeout=120)
        if process.returncode > 0:
            print(f"❌ 音を出せませんでした: {error.decode(errors='replace').strip()}")

    def play(self, text, danger, repeat):
        """サイレンを鳴らしながら音声を作り，続けて読み上げる．

        interrupt()で中断できる．最後まで鳴らしたらTrueを返す．"""
        print(f"🔊 {'サイレン' if danger else 'チャイム'}＋音声×{repeat}: {text}")
        if self.dry_run:
            return True
        signal = self.siren if danger else self.chime
        first = self._start(signal)
        try:
            voice = self.synthesize(text)
        except (OSError, subprocess.SubprocessError) as e:
            # 読み上げが作れなくても，気づけるように警報音だけは鳴らす
            print(f"❌ 音声を作れませんでした．警報音だけ鳴らします: {e}")
            voice = signal
        self._finish(first)
        for i in range(repeat):
            if i:
                self._finish(self._start(signal))
            self._finish(self._start(voice))
        return not self._stop.is_set()

    def reset(self):
        self._stop.clear()

    def interrupt(self):
        self._stop.set()
        with self._lock:
            if self._process and self._process.poll() is None:
                self._process.terminate()


def check_environment():
    """足りないものの一覧を返す．"""
    missing = [name for name in ("aplay", "open_jtalk") if not shutil.which(name)]
    missing += [path for path in (VOICE, DICTIONARY) if not os.path.exists(path)]
    return missing


class Announcer:
    """通報を順に知らせる．緊急の通報は，注意の読み上げに割り込む．"""

    def __init__(self, speaker, light, broadcast, light_seconds=180, repeat=2,
                 clock=time.monotonic):
        self.speaker = speaker
        self.light = light
        self.broadcast = broadcast
        self.light_seconds = light_seconds
        self.repeat = repeat
        self.clock = clock
        self._queue = collections.deque()
        self._cond = threading.Condition()
        self._playing = None  # (danger, text, alert)．alertは災害以外のお知らせならNone
        self._light_until = 0.0
        self._light_kind = None
        self._closed = False
        threading.Thread(target=self._light_loop, daemon=True).start()
        threading.Thread(target=self._sound_loop, daemon=True).start()

    def submit(self, alert):
        kind = alert.key.removeprefix("training|").split("|")[0]
        danger = alert.level == DANGER and not alert.clear
        with self._cond:
            if danger:
                self._light_until = self.clock() + self.light_seconds
                self._light_kind = kind
            elif alert.clear and kind == self._light_kind:
                self._light_until = 0.0
            if alert.clear:
                # 解除された情報を，あとから読み上げない
                self._queue = collections.deque(
                    i for i in self._queue if not (i[2] and i[2].cleared_by(alert)))
            item = (danger, alert.text, alert)
            if danger:
                position = sum(1 for i in self._queue if i[0])
                self._queue.insert(position, item)
                if self._playing and not self._playing[0]:
                    self.speaker.interrupt()
            else:
                self._queue.append(item)
            self._cond.notify_all()

    def say(self, text):
        """受信状態など，災害以外のお知らせ．"""
        with self._cond:
            self._queue.append((False, text, None))
            self._cond.notify_all()

    def wait_idle(self):
        with self._cond:
            self._cond.wait_for(lambda: not self._queue and not self._playing)

    def _light_loop(self):
        while True:
            with self._cond:
                on = self.clock() < self._light_until
            try:
                self.light.set(on)
            except Exception as e:
                print(f"❌ 回転灯を操作できませんでした: {e}")
            with self._cond:
                if on == (self.clock() < self._light_until):
                    self._cond.wait(0.5)

    def _sound_loop(self):
        while True:
            with self._cond:
                self._cond.wait_for(lambda: self._queue)
                item = self._queue.popleft()
                self._playing = item
                self.speaker.reset()  # ロック中に行い，直後の割り込みを取りこぼさない
            danger, text, alert = item
            finished = True
            try:
                self.broadcast.set(True)
                finished = self.speaker.play(text, danger, self.repeat if alert else 1)
            except Exception as e:
                print(f"❌ 音声の処理に失敗しました: {e}")
            finally:
                with self._cond:
                    self._playing = None
                    if not finished and not self._closed:
                        self._queue.append(item)  # 割り込まれた情報は，緊急の後で読み直す
                    more = bool(self._queue)
                    self._cond.notify_all()
                try:
                    if not more:
                        self.broadcast.set(False)
                except Exception as e:
                    print(f"❌ 放送設備の接点を操作できませんでした: {e}")

    def close(self):
        self._closed = True
        self.speaker.interrupt()
        self.light.set(False)
        self.broadcast.set(False)
