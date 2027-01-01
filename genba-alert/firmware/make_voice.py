"""端末に入れる音声を作る．文を変えたら動かし直す: python3 firmware/make_voice.py （open_jtalkとnumpyが要る）"""
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import sounds
from outputs import Speaker

RATE = 16000
SENTENCES = {
    "kind1": "強い揺れです。身を守ってください。",
    "kind2": "ただちに高い所へ避難してください。",
    "kind3": "斜面と川から離れてください。",
    "kind4": "作業を止めて、責任者に確認してください。",
    "kind5": "緊急の連絡です。ただちに作業を中止し、事務所へ戻ってください。戻ったら、ボタンを長く押してください。",
    "training": "これは訓練です。",
}


def pcm(x, rate):
    """16kHz，符号なし8ビットにする．小さい端末のスピーカーに合わせ，音の大きさをそろえる．"""
    at = np.arange(0, len(x), rate / RATE)
    x = np.interp(at, np.arange(len(x)), np.convolve(x, np.ones(3) / 3, "same") if rate > RATE else x)
    x = x / np.abs(x).max()
    return (np.round(np.clip(x, -1, 1) * 127) + 128).astype(np.uint8).tobytes()


def main():
    folder = os.path.join(HERE, "terminal", "main", "voice")
    speaker = Speaker(dry_run=True)
    made = {"siren": speaker.first_siren, "chime": speaker.chime, **{k: speaker.synthesize(v) for k, v in SENTENCES.items()}}
    for name, path in made.items():
        data = pcm(sounds.load(path), sounds.RATE)
        with open(os.path.join(folder, name + ".pcm"), "wb") as f:
            f.write(data)
        print(f"{name}: {len(data) / RATE:.1f}秒")


if __name__ == "__main__":
    main()
