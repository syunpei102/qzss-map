"""事務所の放送の言葉を，端末と同じ声で作ったWAVから，軽い形(Opus)にして office_voice/ に置く(opusencが要る)．

  python3 make_office_voice.py <WAVのフォルダー>     WAVの名前は，voice_file() と同じ番号．聞き取りと高さを確かめたものだけを入れておく
"""
import os
import subprocess
import sys

from alert_rules import FIXED_SENTENCES
from outputs import OFFICE_VOICE, TIMES, split_clauses, voice_file
from voice_names import name_sentences


def pieces():
    return list(dict.fromkeys((*FIXED_SENTENCES, *TIMES, *(c for n in name_sentences() for c in split_clauses(n, False)))))


def main():
    os.makedirs(OFFICE_VOICE, exist_ok=True)
    made = 0
    for piece in pieces():
        target = voice_file(piece)
        source = os.path.join(sys.argv[1], os.path.basename(target)[:-5] + ".wav")
        if os.path.exists(source):
            # 番号を決めておくと，同じ音はいつも同じファイルになり，ラズパイが用意し直さずに済む
            subprocess.run(["opusenc", "--quiet", "--serial", "1", "--bitrate", "32", source, target], check=True)
            made += 1
        elif os.path.exists(target):
            os.remove(target)                                  # 確かめていない声は置かない
    print(f"{len(pieces())}個のうち，{made}個を置きました")


if __name__ == "__main__":
    main()
