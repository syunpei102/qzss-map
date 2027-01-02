# 端末の声

- `reference.wav` は，声色をそろえるための手本．[Irodori-TTS](https://huggingface.co/Aratako/Irodori-TTS-600M-v3-VoiceDesign)(MIT)で作った**合成の声**で，実在の人の録音ではない．
- 端末の声は，この手本をもとに `../make_speech.py` で作ったもの．AIが作った声だと分かる，聞こえない印を入れて作っている．端末にはOpus(24kbps)に縮めて入れるので，印が残っているかは確かめていない．
- 発表や配布で使うときは「AIで作った声」と書き添える．
- 事務所の放送も，同じ声で先に作った言葉(`../../office_voice/`)で読む．1つでも足りない言葉がある放送は，全部を Open JTalk の声で読み，1回の放送の中で声を混ぜない．
