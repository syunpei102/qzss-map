"""画面の「ダミーの端末」で鳴らす音を，端末に入れた音から作る(numpyとffmpegが要る)．端末の声を変えたら動かす．"""
import glob
import os
import subprocess
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "firmware"))
import make_voice  # noqa: E402

folder, out = os.path.join(HERE, "firmware", "terminal", "main", "voice"), os.path.join(HERE, "app", "voice")
os.makedirs(out, exist_ok=True)
for name in ["quick", *(os.path.basename(f).split(".")[0] for f in sorted(glob.glob(folder + "/*")))]:
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "s16le", "-ar", str(make_voice.RATE), "-ac", "1", "-i", "-", "-b:a", "32k", os.path.join(out, name + ".mp3")],
                   input=np.array(make_voice.clip(folder, name), "<i2").tobytes(), check=True)
