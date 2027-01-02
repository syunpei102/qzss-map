"""端末に入れる音を作る(numpyと，Opusの入ったffmpegが要る)．

  python3 firmware/make_voice.py 声のフォルダー   make_speech.py で作った声(48kHzのWAV)を縮めて入れる
  python3 firmware/make_voice.py                  サイレンとチャイムだけを作り直す
  python3 firmware/make_voice.py --lang vi 声のフォルダー   ほかの言葉の声(voices/vi.voice)を作り，voices.json に登録する
"""
import ctypes
import functools
import hashlib
import glob
import os
import json
import shutil
import struct
import subprocess
import sys
import tempfile

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import languages
import orders
import protocol as p
import sounds

RATE = 16000
SENTENCES = {
    "kind1": "緊急地震速報です。頭を守り、落ちてくる物から離れてください。揺れがおさまり、無事を確認したら、ボタンを長く押してください。",
    **{f"kind{k}": orders.ACTIONS[k][1] for k in (p.HIGH_GROUND, p.SLOPE_RIVER, p.ASK, p.RETURN, p.GATHER)},
    "lead": orders.LEAD, **orders.PRESS, **{f"w{k}": t for k, t in orders.WARN.items()}, **{f"r{n}": text for n, (_, text) in orders.REASONS.items() if text},      # 監督者の指示
    "kind6": "強い揺れがありました。作業を止めて、落ちてくる物から離れてください。無事を確認したら、ボタンを長く押してください。",
    "next": "確認しました。集合場所へ向かってください。着いたら、もう一度、ボタンを長く押してください。",
    "done": "安否登録が完了しました。",
    "training": "これは訓練です。",
}


STEPS = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173,
         190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
         2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818,
         18500, 20350, 22385, 24623, 27086, 29794, 32767]
MOVE = [-1, -1, -1, -1, 2, 4, 6, 8]


QUICK_BYTES, QUICK_REST, VOICE_REST = 17280, 9 * 256, 28 * 256      # sound.c と同じ値．短いサイレンは，サイレンの初めの鐘9回


def clip(folder, name):
    """端末で鳴る波．短いサイレンと，声のあとの無音は，端末が作る．"""
    if name not in ("siren", "quick", "chime"):
        with open(os.path.join(folder, name + ".opus"), "rb") as f:
            return speech(f.read()) + [0] * VOICE_REST
    with open(os.path.join(folder, ("siren" if name == "quick" else name) + ".adpcm"), "rb") as f:
        data = f.read()
    return unpack(data[:QUICK_BYTES]) + [0] * QUICK_REST if name == "quick" else unpack(data)


def encode(x, rate="24k"):
    """声をOpusにする．端末が読みやすいよう，20ミリ秒ごとの中身だけを，長さ(1バイト)を付けて並べる．"""
    ogg = subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "s16le", "-ar", str(RATE), "-ac", "1", "-i", "-", "-c:a", "libopus", "-b:a", rate,
                          "-application", "voip", "-frame_duration", "20", "-f", "opus", "-"], input=np.array(x, "<i2").tobytes(), capture_output=True, check=True).stdout
    packets, part, at = [], b"", 0
    while at < len(ogg):
        count = ogg[at + 26]
        sizes, at = ogg[at + 27:at + 27 + count], at + 27 + count
        for size in sizes:
            part, at = part + ogg[at:at + size], at + size
            if size < 255:
                packets, part = packets + [part], b""
    sound = packets[2:]                                    # 初めの2つは見出し
    if max(map(len, sound)) > 255:
        raise ValueError("1つが255バイトを超えました")
    return b"".join(struct.pack("B", len(q)) + q for q in sound)


@functools.cache
def decoder():
    """端末と同じOpusのプログラムを，このパソコンで組み立てる．小数を使わないので，端末と同じ値になる．"""
    with tempfile.TemporaryDirectory() as folder:
        src = shutil.copytree(os.path.join(HERE, "opus"), os.path.join(folder, "opus"))
        path = os.path.join(src, "celt", "arch.h")             # 64ビットの機械では端数の丸めが変わるので，端末と同じ32ビットの計算にそろえる
        with open(path, encoding="utf-8") as h:
            text = h.read()
        if text.count("#define OPUS_FAST_INT64 1") != 1:
            raise ValueError("arch.h の中身が思っていたものと違います")
        with open(path, "w", encoding="utf-8") as h:
            h.write(text.replace("#define OPUS_FAST_INT64 1", "#define OPUS_FAST_INT64 0"))
        out = os.path.join(folder, "opus.so")
        subprocess.run(["cc", "-O1", "-w", "-shared", "-fPIC", "-o", out, *(f"-D{d}" for d in ("OPUS_BUILD", "FIXED_POINT=1", "DISABLE_FLOAT_API", "VAR_ARRAYS", "HAVE_LRINT", "HAVE_LRINTF", 'PACKAGE_VERSION="1.4"')),
                        *(f"-I{os.path.join(src, d)}" for d in ("", "include", "celt", "silk",)), *glob.glob(os.path.join(src, "*", "*.c")), "-lm"], check=True)
        lib = ctypes.CDLL(out)
    lib.opus_decoder_create.restype = ctypes.c_void_p
    lib.opus_decode.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int32, ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
    lib.opus_decoder_destroy.argtypes = [ctypes.c_void_p]
    return lib


def speech(data):
    lib, out, at, pcm = decoder(), [], 0, (ctypes.c_int16 * 320)()
    d = lib.opus_decoder_create(RATE, 1, None)
    while at < len(data):
        size = data[at]
        if lib.opus_decode(d, data[at + 1:at + 1 + size], size, pcm, 320, 0) != 320:
            raise ValueError("声のデータが壊れています")
        out += pcm
        at += 1 + size
    lib.opus_decoder_destroy(d)
    return out


def step(state, code):
    """IMA ADPCMの1つ分．firmware/terminal/main/sound.c と同じ計算．"""
    value, at = state
    size = STEPS[at]
    move = (size >> 3) + (code & 1 and size >> 2) + (code & 2 and size >> 1) + (code & 4 and size)
    return max(-32768, min(32767, value - move if code & 8 else value + move)), max(0, min(88, at + MOVE[code & 7]))


def level(x, rate):
    """16kHz，16ビットにする．小さい端末のスピーカーに合わせ，音の大きさをそろえる．"""
    at = np.arange(0, len(x), rate / RATE)
    x = np.interp(at, np.arange(len(x)), np.convolve(x, np.ones(3) / 3, "same") if rate > RATE else x)
    return np.round(np.clip(x / np.abs(x).max(), -1, 1) * 127 * 256).astype(int).tolist()


def pack(x):
    """1つの音を4ビットに縮める．前の音との差だけを残す．"""
    state, codes = (0, 0), []
    for v in x + [0] * (len(x) % 2):
        d, size = v - state[0], STEPS[state[1]]
        code = min(7, abs(d) * 4 // size) | (8 if d < 0 else 0)
        state = step(state, code)
        codes.append(code)
    return bytes(a | b << 4 for a, b in zip(codes[::2], codes[1::2]))


def unpack(data):
    state, out = (0, 0), []
    for byte in data:
        for code in (byte & 15, byte >> 4):
            state = step(state, code)
            out.append(state[0])
    return out


def spoken(path):
    """WAVの声を，前後の無音を切り，小さいスピーカーで聞き取りやすくして，端末の音にそろえる．"""
    return level(sounds.enhance_speech(sounds.trim(sounds.load(path), 0.05)), sounds.RATE)


def main_lang(lang, folder):
    """端末に書く声を作る．日本語は変えない．"""
    clips = {n: encode(spoken(os.path.join(folder, n + ".wav"))) for n in languages.CLIPS}
    data, root = languages.pack(lang, clips), os.path.dirname(HERE)
    os.makedirs(os.path.join(root, "voices"), exist_ok=True)
    with open(os.path.join(root, "voices", lang + ".voice"), "wb") as f:
        f.write(data)
    have = dict(languages.listed(), **{lang: dict(size=len(data), sha256=hashlib.sha256(data).hexdigest())})
    with open(os.path.join(root, "voices.json"), "w", encoding="utf-8") as f:
        json.dump({k: have[k] for k in languages.LANGUAGES if k in have}, f, indent=1)
        f.write("\n")
    print(f"{lang}: {len(data) / 1024:.0f}KB")


def main():
    if sys.argv[1:2] == ["--lang"]:
        return main_lang(sys.argv[2], sys.argv[3])
    folder = os.path.join(HERE, "terminal", "main", "voice")
    made = {"siren": sounds.siren(), "chime": sounds.chime()}
    if len(sys.argv) > 1:
        missing = [n for n in SENTENCES if not os.path.exists(os.path.join(sys.argv[1], n + ".wav"))]
        if missing:
            sys.exit(f"声がありません: {' '.join(missing)}")
        made |= {n: None for n in SENTENCES}
    for name, wave in made.items():
        x = level(wave, sounds.RATE) if wave is not None else spoken(os.path.join(sys.argv[1], name + ".wav"))
        voice = name in SENTENCES
        data = encode(x) if voice else pack(x)
        with open(os.path.join(folder, name + (".opus" if voice else ".adpcm")), "wb") as f:
            f.write(data)
        print(f"{name}: {len(x) / RATE:.1f}秒，{len(data) / 1024:.0f}KB")


if __name__ == "__main__":
    main()
