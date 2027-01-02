"""騒音の大きい現場でも気づきやすく，聞き取りやすい音を作る．

人間工学の警報音の考え方(ISO 7731，DIN 33404-3)を参考にした設計．規格への適合を
確認したものではない．現場の騒音との差は，設置後に騒音計で確認すること(README参照)．
"""
import wave

import numpy as np

RATE = 48000
PEAK = 0.95


def _tone(start, end, seconds, second=0.6, third=0.25):
    """高さが start→end Hz に変わる音．倍音を重ね，一部が騒音に埋もれても残るようにする．"""
    n = int(RATE * seconds)
    freq = np.linspace(start, end, n)
    phase = 2 * np.pi * np.cumsum(freq) / RATE
    x = np.sin(phase) + second * np.sin(2 * phase) + third * np.sin(3 * phase)
    edge = int(RATE * 0.01)  # 立ち上がりの雑音(プツッ)を防ぐ
    ramp = np.linspace(0, 1, edge)
    x[:edge] *= ramp
    x[-edge:] *= ramp[::-1]
    return x


def _silence(seconds):
    return np.zeros(int(RATE * seconds))


def _bell(seconds=0.24, freq=880):
    """鐘を1回たたく音．いろいろな高さを重ね，一部が騒音に埋もれても残りが聞こえるようにする．"""
    t = np.arange(int(RATE * seconds)) / RATE
    x = np.tanh(2.2 * sum(a * np.sin(2 * np.pi * freq * m * t) * np.exp(-t * m ** 0.5 / 0.45)
                          for m, a in ((1, 1), (1.5, 0.6), (2, 0.7), (2.5, 0.4), (3, 0.5), (4.2, 0.35))))
    edge = int(RATE * 0.02)
    ramp = 0.5 - 0.5 * np.cos(np.linspace(0, np.pi, edge))
    x[:edge] *= ramp
    x[-edge:] *= ramp[::-1]
    return x


def siren(echo=False, short=False):
    """緊急: 鐘を速く続けて鳴らす．約4秒．short: 約2.3秒(緊急地震速報．早く読み始めるため)．

    いきなり大きな音で驚かせないよう，小さく始めて，1秒で最大にする．
    基本の高さは，耳栓・イヤーマフや加齢による難聴でも届きやすい1500Hz以下に置く．
    echo: 反響する場所向け．間を空け，山びこと次の音を重ねない．
    """
    gap, count = (0.5, 3 if short else 6) if echo else (0, 9 if short else 16)
    x = np.concatenate([np.concatenate([_bell(), _silence(gap)]) for _ in range(count)] + [_silence(0.15)])
    return x * 10 ** (np.interp(np.arange(len(x)) / RATE, [0, 1], [-16, 0]) / 20)


def chime(echo=False):
    """注意: 高→低の2音をゆっくり2回．高さが動かず間があるので，緊急と区別できる．"""
    pair = [_tone(988, 988, 0.4), _silence(0.05), _tone(740, 740, 0.6), _silence(0.25)]
    return np.concatenate(pair * 2 + [_silence(0.8 if echo else 0)])


def _block_levels(x, block):
    count = -(-len(x) // block)
    padded = np.pad(x, (0, count * block - len(x))).reshape(count, block)
    return np.sqrt((padded ** 2).mean(axis=1))


def widen_pauses(x, seconds=1.0, shortest=0.3):
    """読み上げの句読点の間を seconds 秒まで広げる．

    語の途中の短い無音(0.1秒以下)は対象にしないので，言葉そのものは切れない．"""
    x = np.asarray(x, dtype=float)
    if not np.any(x):
        return x
    block = int(RATE * 0.01)
    level = _block_levels(x, block)
    quiet = level < level.max() * 0.01
    parts, position, i = [], 0, 0
    while i < len(quiet):
        end = i
        while end < len(quiet) and quiet[end]:
            end += 1
        # 文の途中にある無音だけを広げる(先頭と末尾は除く)
        if 0 < i and end < len(quiet) and end - i >= shortest * 100:
            middle = (i + end) // 2 * block
            parts += [x[position:middle], _silence(max(0, seconds - (end - i) / 100))]
            position = middle
        i = max(end, i + 1)
    return np.concatenate(parts + [x[position:]])


def enhance_speech(x):
    """読み上げの子音を強め，小さい音を持ち上げる．音割れさせずに声を前へ出す．"""
    x = np.asarray(x, dtype=float)
    if not len(x) or not np.any(x):
        return x
    # 1. 騒音に埋もれる低い音を下げ，言葉の聞き分けに効く1〜4kHzを上げる
    freq = np.fft.rfftfreq(len(x), 1 / RATE)
    gain_db = np.interp(freq, [0, 100, 250, 500, 1000, 4000, 6000, 10000, 24000],
                        [-60, -28, -14, -8, 2, 12, 9, 0, -12])
    x = np.fft.irfft(np.fft.rfft(x) * 10 ** (gain_db / 20), len(x))
    # 2. 大きい音と小さい音の差を縮める
    block = int(RATE * 0.01)
    level = _block_levels(x, block)
    count = len(level)
    level = np.convolve(np.pad(level, 2, mode="edge"), np.ones(5) / 5, mode="valid")
    loud = np.percentile(level, 95)
    gain = (np.maximum(level, loud * 0.03) / loud) ** -0.5  # 無音部は持ち上げすぎない
    x *= np.interp(np.arange(len(x)), np.arange(count) * block + block / 2, gain)
    # 3. 瞬間的な山だけをなめらかに抑え，全体を大きくする
    return np.tanh(x / np.percentile(np.abs(x), 98))


def save(path, x):
    peak = np.abs(x).max() if len(x) else 0
    data = (x / peak * PEAK * 32767 if peak else x).astype("<i2")
    with wave.open(path, "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(RATE)
        f.writeframes(data.tobytes())


def load(path):
    with wave.open(path) as f:
        if (f.getframerate(), f.getnchannels(), f.getsampwidth()) != (RATE, 1, 2):
            raise ValueError("想定外の音声形式です")
        return np.frombuffer(f.readframes(f.getnframes()), "<i2") / 32768


def trim(x, tail):
    """前後の無音を削り，次の文までの間を tail 秒にそろえる．"""
    x = np.asarray(x, dtype=float)
    loud = np.flatnonzero(np.abs(x) > np.abs(x).max() * 0.01) if np.any(x) else []
    if not len(loud):
        return x
    lead = int(RATE * 0.05)
    body = np.concatenate([_silence(0.05), x])[loud[0]:loud[-1] + 2 * lead]
    return np.concatenate([body, _silence(tail - 0.05)])


def enhance_file(path, echo=False, clause=False):
    """clause: 文の途中(読点)で終わる音声．"""
    x = trim(load(path), 1.0 if echo else 0.3 if clause else 0.5)
    save(path, enhance_speech(widen_pauses(x) if echo else x))
