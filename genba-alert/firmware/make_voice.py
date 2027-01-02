"""端末に入れる音を作る(numpyが要る)．

  python3 firmware/make_voice.py 声のフォルダー   make_speech.py で作った声(48kHzのWAV)を縮めて入れる
  python3 firmware/make_voice.py                  サイレンとチャイムだけを作り直す
"""
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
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
    with open(os.path.join(folder, ("siren" if name == "quick" else name) + ".adpcm"), "rb") as f:
        data = f.read()
    x = unpack(data[:QUICK_BYTES] if name == "quick" else data)
    return x + [0] * {"siren": 0, "chime": 0, "quick": QUICK_REST}.get(name, VOICE_REST)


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


def main():
    folder = os.path.join(HERE, "terminal", "main", "voice")
    made = {"siren": sounds.siren(), "chime": sounds.chime()}
    if len(sys.argv) > 1:
        missing = [n for n in SENTENCES if not os.path.exists(os.path.join(sys.argv[1], n + ".wav"))]
        if missing:
            sys.exit(f"声がありません: {' '.join(missing)}")
        made |= {n: sounds.enhance_speech(sounds.trim(sounds.load(os.path.join(sys.argv[1], n + ".wav")), 0.05)) for n in SENTENCES}
    for name, wave in made.items():
        x = level(wave, sounds.RATE)
        data = pack(x)
        noise = np.array(unpack(data)[:len(x)]) - x
        with open(os.path.join(folder, name + ".adpcm"), "wb") as f:
            f.write(data)
        print(f"{name}: {len(x) / RATE:.1f}秒，縮めた雑音 {20 * np.log10(np.std(noise) / np.std(x)):.0f}dB")


if __name__ == "__main__":
    main()
