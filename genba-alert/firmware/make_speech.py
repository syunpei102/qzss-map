"""端末の声(48kHzのWAV)を，日本語専用の音声合成 Irodori-TTS (MIT)で作る．文を変えたときだけ，パソコンで動かす．

  python3 firmware/make_speech.py 重みのフォルダー 出力フォルダー [名前:番号,名前:番号...]
  python3 firmware/make_voice.py 出力フォルダー

- 重み: Hugging Face の cstr/irodori-tts-voicedesign-GGUF の irodori-tts-600m-v3-voicedesign-f16.gguf と，
  cstr/irodori-tts-GGUF の dacvae-ja-32dim-f16.gguf．動かすのに crispasr と soundfile が要る．
- 声色は voice_src/reference.wav にそろえる．これも同じソフトで作った合成の声で，実在の人の録音ではない．
- 番号を変えると，抑揚や高さが少し変わる．何通りか作り，聞いて選び，SEEDS に書く．
- AIが作った声だと分かる，聞こえない印が入る．外さない．
"""
import os
import sys

import crispasr
import soundfile as sf

from make_voice import HERE, SENTENCES

SEEDS = {}
SAY = {"kind2": "すぐに作業を止めて、たかいところへ避難してください。", "done": "あんぴ登録が、完了しました。"}      # 読み違えを防ぐ書き方


def main(weights, out, jobs=""):
    os.makedirs(out, exist_ok=True)
    s = crispasr.Session(os.path.join(weights, "irodori-tts-600m-v3-voicedesign-f16.gguf"), backend="irodori-tts", n_threads=4, verbosity=0)
    s.set_codec_path(os.path.join(weights, "dacvae-ja-32dim-f16.gguf"))
    s.set_tts_steps(20)
    s.set_voice(os.path.join(HERE, "voice_src", "reference.wav"))
    for name, seed in [j.split(":") for j in jobs.split(",")] if jobs else [(n, SEEDS.get(n, 1)) for n in SENTENCES]:
        s.set_tts_seed(int(seed))
        sf.write(os.path.join(out, name + ".wav"), s.synthesize(SAY.get(name, SENTENCES[name])), 48000)
        print(name, flush=True)


if __name__ == "__main__":
    main(*sys.argv[1:])
