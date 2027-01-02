"""回転灯(リレー)とスピーカー(音声)の操作．

回転灯と音声は別々に動かし，片方が壊れてももう片方は動くようにする．
"""
import collections
import hashlib
import itertools
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import zlib
from concurrent.futures import Future, ThreadPoolExecutor

import sounds
from alert_rules import DANGER
from readings import to_reading

VOICE = "/usr/share/hts-voice/nitech-jp-atr503-m001/nitech_jp_atr503_m001.htsvoice"
DICTIONARY = "/var/lib/mecab/dic/open-jtalk/naist-jdic"
HERE = os.path.dirname(os.path.abspath(__file__))
OFFICE_VOICE = os.path.join(HERE, "office_voice")    # 端末と同じ声で，先に作ってある放送の言葉(make_office_voice.py)


# 反響する場所では，防災無線のように短く区切って読む
_PHRASE = re.compile(r"(を|へ|から|に|で)(?=警戒|注意|発表|避難|離れ|中止|確保|確認|観測|守る|とって)")


def split_phrases(text):
    return _PHRASE.sub(r"\1、", text)


def split_sentences(text):
    return re.findall(r"[^。]+。?", text)


def split_clauses(sentence, echo):
    """文を読点で区切る．地名ごとに保存でき，長い文も最初の部分から読み始められる．"""
    return re.findall(r"[^、]+、?", split_phrases(sentence) if echo else sentence)


def split_time(clause):
    """「13時30分ごろです。」を「13時」と「30分ごろです。」に分ける．時刻は，2つをつないで読む．"""
    return re.fullmatch(r"(\d+時)(\d+分ごろです。)", clause).groups() if re.fullmatch(r"\d+時\d+分ごろです。", clause) else [clause]


def voice_pieces(text, whole=()):
    """端末と同じ声で読むときの区切り．wholeにある文は，区切らずに読む．"""
    return [p for s in split_sentences(text) for p in ([s] if s in whole else [q for c in split_clauses(s, False) for q in split_time(c)])]


TIMES = [*(f"{h}時" for h in range(24)), *(f"{m}分ごろです。" for m in range(60))]


def voice_file(piece, folder=OFFICE_VOICE):
    """その言葉を，端末と同じ声で読んだ音声の置き場所．"""
    return os.path.join(folder, f"{zlib.crc32(piece.encode()):08x}.opus")


class Relay:
    """リレー1チャンネル．gpio<0 または dry_run なら表示だけ．"""

    def __init__(self, name, gpio, active_low, dry_run=False):
        self.name = name
        self._device = None
        self._on = False
        if gpio >= 0 and not dry_run:
            try:
                from gpiozero import OutputDevice  # Raspberry Pi OSに標準で入っている
                self._device = OutputDevice(gpio, active_high=not active_low, initial_value=False)
            except Exception as e:  # 回転灯が使えなくても，音声は動かす
                print(f"❌ {name}(GPIO{gpio})を使えません．ほかの処理は続けます: {e!r}")
                if "busy" in str(e):
                    print("   ほかのソフトが使っています．試すときは，先に sudo systemctl stop genba-alert で止めてください")

    def set(self, on):
        if on == self._on:
            return
        self._on = on
        print(f"{'🔴' if on else '⚪'} {self.name}: {'ON' if on else 'OFF'}")
        if self._device:
            (self._device.on if on else self._device.off)()


class Speaker:
    """サイレンと音声合成．ネット接続は使わない．"""

    def __init__(self, device="default", dry_run=False, echo=False,
                 cache_dir=os.path.join(HERE, "voice_cache"), office_voice=OFFICE_VOICE):
        self.device = device
        self.echo = echo  # 山間部など，音が反響する場所
        self.dry_run = dry_run
        self._dir = tempfile.TemporaryDirectory(prefix="genba-alert-")
        self.cache_dir = cache_dir
        self._ready = {}  # 文 -> 保存済みの音声
        self.office_voice = office_voice
        self._same = {}   # 文 -> 端末と同じ声の音声．言葉が全部そろう放送だけに使い，声を混ぜない
        self._serial = itertools.count()
        self._synthesizer = ThreadPoolExecutor(max_workers=2)
        self._idle = threading.Event()  # 鳴らしていない間だけ，地名の音声を作る
        self._idle.set()
        with open(sounds.__file__, "rb") as f:
            self._voice_version = f.read() + " ".join(self._voice_options()).encode()
        self._process = None
        self._lock = threading.Lock()
        self._stop = threading.Event()
        # 放送局やJアラートの音に似せない，独自の音にする
        self.siren = os.path.join(self._dir.name, "siren.wav")
        self.chime = os.path.join(self._dir.name, "chime.wav")
        sounds.save(self.siren, sounds.siren(echo))
        # 緊急地震速報の1回目は短くして，早く読み始める．聞き逃した人には2回目の長いサイレンで気づかせる
        self.first_siren = os.path.join(self._dir.name, "first_siren.wav")
        sounds.save(self.first_siren, sounds.siren(echo, short=True))
        sounds.save(self.chime, sounds.chime(echo))

    def _voice_options(self):
        # -b: 声の輪郭をはっきりさせる(上げすぎると騒音に弱くなる)  -fm: 高さを少し上げる
        return ["-x", DICTIONARY, "-m", VOICE, "-b", "0.4", "-fm", "1.5",
                "-r", "0.85" if self.echo else "0.9"]

    def synthesize(self, text):
        """1文(または読点までの1区切り)を音声ファイルにする．"""
        path = os.path.join(self._dir.name, f"{next(self._serial)}.wav")
        if self.echo:
            text = split_phrases(text)
        text = to_reading(text)
        subprocess.run(["open_jtalk", *self._voice_options(), "-ow", path],
                       input=text.encode("utf-8"), check=True, timeout=30,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            sounds.enhance_file(path, self.echo, clause=text.endswith("、"))
        except Exception as e:  # 加工できなくても，元の音声で読み上げる
            print(f"⚠️ 音声を強調できませんでした．そのまま読み上げます: {e}")
        return path

    def _cache_path(self, sentence):
        """保存先．声や加工の設定を変えたら別の名前になり，自動で作り直される．"""
        digest = hashlib.sha256(self._voice_version + f"|{self.echo}|{to_reading(sentence)}".encode())
        return os.path.join(self.cache_dir, digest.hexdigest()[:20] + ".wav")

    def prepare(self, sentences, names=(), make_names=True):
        """毎回同じ文と，地名などの区切りを先に音声にして保存する．

        2回目以降の起動では保存済みを使う．names は数が多いので，鳴らしていない間に作る．"""
        os.makedirs(self.cache_dir, exist_ok=True)
        clauses = dict.fromkeys(c for n in names for c in split_clauses(n, self.echo))
        wanted = {s: self._cache_path(s) for s in (*sentences, *clauses)}
        same = {}
        for s in dict.fromkeys((*sentences, *TIMES, *(c for n in names for c in split_clauses(n, False)))):
            source = voice_file(s, self.office_voice)
            if os.path.exists(source):
                with open(source, "rb") as f:
                    digest = hashlib.sha256(self._voice_version + f"|{self.echo}|same|".encode() + f.read())
                same[s] = source, os.path.join(self.cache_dir, digest.hexdigest()[:20] + ".wav")
        paths = {*wanted.values(), *(p for _, p in same.values())}
        for name in os.listdir(self.cache_dir):  # 使わなくなった古い音声を消す
            path = os.path.join(self.cache_dir, name)
            if name.endswith(".wav") and path not in paths:
                os.remove(path)
        self._ready.update({s: p for s, p in wanted.items() if os.path.exists(p)})
        self._same.update({s: p for s, (_, p) in same.items() if os.path.exists(p)})
        usable = True
        for named in (False, True) if make_names else (False,):       # 決まった文を先に全部そろえる．地名などは，鳴らしていない間に作る
            for sentence, (source, path) in same.items():
                if not usable or sentence in self._same or (sentence not in sentences) != named:
                    continue
                if named:
                    self._idle.wait()
                try:
                    self._keep(self._unpack(source, sentence), path)
                except (OSError, ValueError, subprocess.SubprocessError) as e:   # 戻せなければ，これまでの声で読む
                    print(f"⚠️ 端末と同じ声を用意できません．これまでの声で放送します: {e}")
                    usable = False
                    continue
                self._same[sentence] = path
            for sentence, path in wanted.items():
                if sentence in self._ready or (sentence not in sentences) != named:
                    continue
                if named:
                    self._idle.wait()
                try:
                    self._keep(self.synthesize(sentence), path)
                except subprocess.SubprocessError as e:  # 1つ失敗しても残りは作る
                    print(f"⚠️ 「{sentence}」の音声を用意できませんでした: {e}")
                    continue
                self._ready[sentence] = path

    @staticmethod
    def _keep(made, path):
        """途中で電源が切れても壊れたファイルを残さないよう，書き終えてから名前を変える．"""
        part = f"{path}.{os.getpid()}.part"
        shutil.move(made, part)
        with open(part, "rb") as f:
            os.fsync(f.fileno())
        os.replace(part, path)

    def _unpack(self, source, piece):
        path = os.path.join(self._dir.name, f"{next(self._serial)}.wav")
        subprocess.run(["opusdec", "--quiet", "--rate", str(sounds.RATE), "--force-wav", source, path], check=True, timeout=30,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        sounds.enhance_file(path, self.echo, clause=piece.endswith("、"))
        return path

    def _same_voice(self, text):
        """端末と同じ声だけで全部読めるなら，その音声を順に返す．1つでも足りなければNone．"""
        pieces = voice_pieces(text, self._same)
        paths = [self._same.get(p) for p in pieces]
        return paths if paths and all(p and os.path.exists(p) for p in paths) else None

    def _voices(self, text):
        """読む順に (音声のFuture, 使い終わったら消すか) を返す．

        保存済みはすぐ使え，残りは順に裏で作る．"""
        same = self._same_voice(text)
        if same:
            voices = [(Future(), False) for _ in same]
            for (future, _), path in zip(voices, same):
                future.set_result(path)
            return voices
        pieces = [p for s in split_sentences(text)
                  for p in ([s] if s in self._ready else split_clauses(s, self.echo))]
        voices = []
        for piece in pieces:
            path = self._ready.get(piece)
            saved = bool(path) and os.path.exists(path)
            if saved:
                future = Future()
                future.set_result(path)
            else:
                future = self._synthesizer.submit(self.synthesize, piece)
            voices.append((future, not saved))
        return voices

    def _start(self, path):
        with self._lock:
            if self._stop.is_set():
                return None
            self._process = subprocess.Popen(["aplay", "-q", "-D", self.device, path],
                                             stderr=subprocess.PIPE)
            return self._process

    def _sound(self, path):
        """1つの音を最後まで鳴らす．おまかせ("default")で出せないときは，ほかの出力先を順に試し，出せた所を使い続ける．"""
        error, tried = self._finish(self._start(path)), self.device
        if error and tried == "default":
            for device in other_outputs():
                self.device = device
                failed = self._finish(self._start(path))
                if self._stop.is_set():
                    break
                if not failed:
                    print(f"🔈 音の出力先を {device} に切り替えました")
                    return
            self.device = tried
        if error and not self._stop.is_set():
            print(f"❌ 音を出せませんでした({tried}): {error}")

    @staticmethod
    def _finish(process):
        """鳴り終わるのを待ち，出せなかったときだけ理由を返す．"""
        if process is None:
            return None
        _, error = process.communicate(timeout=120)
        return (error.decode(errors="replace").strip() or "理由は不明") if process.returncode > 0 else None

    def play(self, text, danger, repeat):
        """サイレンと保存済みの文を鳴らしている間に，残りの文を作って続けて読む．

        interrupt()で中断できる．最後まで鳴らしたらTrueを返す．"""
        print(f"🔊 {'サイレン' if danger else 'チャイム'}＋音声×{repeat}: {text}")
        if self.dry_run:
            return True
        self._idle.clear()
        try:
            return self._play(text, danger, repeat)
        finally:
            self._idle.set()

    def _play(self, text, danger, repeat):
        signal = self.siren if danger else self.chime
        voices = self._voices(text)
        quick = danger and "緊急地震速報です。" in text
        for i in range(repeat):
            self._sound(self.first_siren if quick and i == 0 else signal)
            spoken = False
            for voice, _ in voices:
                if self._stop.is_set():
                    break
                try:
                    path = voice.result()
                except (OSError, subprocess.SubprocessError) as e:
                    print(f"❌ 音声を作れませんでした: {e}")
                    continue
                self._sound(path)
                spoken = True
            if not spoken:  # 1文も読めないときも，気づけるように警報音は鳴らす
                self._sound(signal)
        for voice, temporary in voices:
            # その場で作った音声は消す(長く動かしても一時領域を埋めない)
            if temporary and not voice.cancel():
                voice.add_done_callback(self._discard)
        return not self._stop.is_set()

    @staticmethod
    def _discard(future):
        if not future.exception():
            try:
                os.remove(future.result())
            except OSError:
                pass

    def reset(self):
        self._stop.clear()

    def interrupt(self):
        self._stop.set()
        with self._lock:
            if self._process and self._process.poll() is None:
                self._process.terminate()


class Mute:
    """音の準備ができないときの代わり．回転灯と端末への警報は動かし続ける．"""

    def prepare(self, *_):
        pass

    def play(self, text, danger, repeat):
        print(f"🔇 音を出せません: {text}")
        return True

    def reset(self):
        pass

    def interrupt(self):
        pass


def other_outputs():
    """今つながっている音の出力先．USBなど，3.5mmジャック，HDMIの順．"""
    try:
        text = subprocess.run(["aplay", "-l"], capture_output=True, text=True, timeout=10, env={**os.environ, "LC_ALL": "C"}).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    found = re.findall(r"^card \d+: (\S+) .*?, device (\d+):", text, re.M)
    found.sort(key=lambda f: 2 if "hdmi" in f[0].lower() else 1 if f[0] == "Headphones" else 0)
    return [f"plughw:CARD={card},DEV={number}" for card, number in found]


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
        self._drop_playing = False  # 読み上げ中の情報が古くなり，読み直さない
        self._order = None          # 監督者の指示の文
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
                self._drop_order()          # 災害の指示のあとに「戻ってください」と流さない
                self._light_until = self.clock() + self.light_seconds
                self._light_kind = kind
            elif alert.clear and kind == self._light_kind:
                self._light_until = 0.0
            if alert.clear:
                # 解除された情報を，あとから読み上げない
                self._queue = collections.deque(
                    i for i in self._queue if not (i[2] and i[2].cleared_by(alert)))
            else:
                # 段階が変わったら，古い段階は読まない(ほかの地域も含むものは残す)
                self._queue = collections.deque(
                    i for i in self._queue if not self._replaced(i, alert))
            item = (danger, alert.text, alert)
            playing = self._playing
            updated = bool(playing and playing[2] and alert.updates(playing[2]))
            if danger:
                position = 0 if updated else sum(1 for i in self._queue if i[0])
                self._queue.insert(position, item)
                if playing and (updated or not playing[0]):
                    self._drop_playing = self._drop_playing or self._replaced(playing, alert)
                    self.speaker.interrupt()
            else:
                self._queue.append(item)
            self._cond.notify_all()

    @staticmethod
    def _replaced(item, alert):
        old = item[2]
        return bool(old and alert.updates(old) and set(old.keys) <= set(alert.keys))

    def _drop_order(self):
        if self._order:
            self._queue = collections.deque(i for i in self._queue if i[1] != self._order)
            if self._playing and self._playing[1] == self._order:
                self._drop_playing = True
                self.speaker.interrupt()
            self._order = None
            if self._light_kind == "order":
                self._light_until = 0.0

    def order(self, text, danger=False):
        """監督者の指示を，くり返して放送する．Noneならやめる．災害の放送が始まったときもやめる．dangerは避難の指示で，サイレンと回転灯も使う．"""
        with self._cond:
            self._drop_order()
            if text:
                self._order = text
                if danger:
                    self._light_until, self._light_kind = self.clock() + self.light_seconds, "order"
                    self._queue.insert(sum(1 for i in self._queue if i[0]), (True, text, None))
                    if self._playing and not self._playing[0]:
                        self.speaker.interrupt()
                else:
                    self._queue.append((False, text, None))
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
                self._drop_playing = False
                self.speaker.reset()  # ロック中に行い，直後の割り込みを取りこぼさない
            danger, text, alert = item
            finished = True
            try:
                self.broadcast.set(True)
                finished = self.speaker.play(text, danger, self.repeat if alert or text == self._order else 1)
            except Exception as e:
                print(f"❌ 音声の処理に失敗しました: {e}")
            finally:
                with self._cond:
                    self._playing = None
                    if not finished and not self._closed and not self._drop_playing:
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
