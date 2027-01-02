"""画面の「ダミーの端末」で鳴らす音を，端末に入れる音から作る(numpyとffmpegが要る)．端末の声を変えたら動かす．"""
import glob
import os
import subprocess
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "firmware"))
import languages  # noqa: E402
import make_voice  # noqa: E402

folder, out = os.path.join(HERE, "firmware", "terminal", "main", "voice"), os.path.join(HERE, "app", "voice")
os.makedirs(out, exist_ok=True)


def save(path, wave):
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "s16le", "-ar", str(make_voice.RATE), "-ac", "1", "-i", "-", "-b:a", "32k", path],
                   input=np.array(wave, "<i2").tobytes(), check=True)


for name in ["quick", *(os.path.basename(f).split(".")[0] for f in sorted(glob.glob(folder + "/*.*")))]:
    save(os.path.join(out, name + ".mp3"), make_voice.clip(folder, name))
for lang in languages.listed():
    os.makedirs(os.path.join(out, lang), exist_ok=True)
    with open(os.path.join(HERE, "voices", lang + ".voice"), "rb") as f:
        for name, sound in languages.unpack(f.read()).items():
            save(os.path.join(out, lang, name + ".mp3"), make_voice.speech(sound) + [0] * make_voice.VOICE_REST)
