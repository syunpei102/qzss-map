#!/usr/bin/env python3
"""音声アナウンスの部品(public/voice/<版>/*.mp3とmanifest.json)を作る．

VOICEVOX Nemoエンジンを手元で起動してから実行する．手順はtools/voice/README.md．
  venv/bin/python tools/voice/build_clips.py --engine http://127.0.0.1:50121
語句はすべてこのファイルで決め，ブラウザはmanifestのキーで部品を選ぶ．
"""
import argparse
import concurrent.futures
import importlib
import io
import json
import math
import pathlib
import re
import struct
import subprocess
import tempfile
import urllib.parse
import urllib.request
import wave

ROOT = pathlib.Path(__file__).resolve().parents[2]
SET_NAME = 'nemo-4'
SPEAKER = 10005  # VOICEVOX Nemo 女声1(ノーマル)
SPEED = 1.1
CREDIT = 'VOICEVOX Nemo'

# 「強」は「きょう」，「弱」は「じゃく」と読む．
INTENSITY = {'0': 'ゼロ', '1': 'いち', '2': 'に', '3': 'さん', '4未満': 'よん未満', '4': 'よん', '5弱': 'ごじゃく', '5強': 'ごきょう',
             '6弱': 'ろくじゃく', '6強': 'ろくきょう', '7': 'なな'}

# 早く伝えるため，項目は「です」を付けずに言い切る．
FIXED = {
    'updated': '情報が更新されました。',
    'training': '訓練です。',
    'test': 'テストです。',
    'eew': '緊急地震速報です。',
    'caution-others': 'などでは、強い揺れに警戒してください。',
    'and-others': 'など。',
    'quake': '地震情報。',
    'quake-cancelled': '先ほどの地震情報は、取り消されました。',
    'eew-cancelled': '先ほどの緊急地震速報は、取り消されました。',
    'tsunami-major': 'オオツナミ警報が発表されました。',
    'tsunami-warning': '津波警報が発表されました。',
    'tsunami-advisory': '津波注意報が発表されました。',
    'tsunami-other': '津波の情報が発表されました。',
    'tsunami-cancelled': '津波の警報や注意報が解除されました。',
    'target': '対象は、',
    'tsunami-evacuate': '海岸や川の近くにいる人は、直ちに、高台や避難ビルへ避難してください。',
    'tsunami-leave-sea': '海から上がり、海岸から離れてください。',
    'jalert': 'ジェイアラート。',
    'jalert-cancelled': 'ジェイアラートは、解除されました。',
    'magnitude-huge': 'マグニチュード、8を超える巨大地震。',
    'depth-shallow': '深さ、ごく浅い。',
    'depth-over-500': '深さ、500キロより深い。',
}
TSUNAMI_HEIGHT = {'0.2m未満': '0.2メートル未満', '1m': '1メートル', '3m': '3メートル', '5m': '5メートル',
                  '10m': '10メートル', '10m超': '10メートル超'}
HAZARD = {
    'Missile attack': 'ミサイル発射情報。', 'Air strike': '航空攻撃情報。',
    'Guerrilla attack': 'ゲリラや特殊部隊による攻撃情報。', 'Special forces attack': 'ゲリラや特殊部隊による攻撃情報。',
    'Terrorism': 'テロ情報。', 'Chemical attack': '化学攻撃情報。',
    'Attack with nuclear weapons': '核攻撃情報。', 'Earthquake': '地震情報。',
    'Tsunami': '津波情報。', 'Volcano eruption': '火山の噴火情報。',
}
# かっこや見出しを含み，そのままでは読みにくいお知らせ．
NOTICE = {211: '大津波警報、津波警報、あるいは津波注意報を、発表中です。'}
# エンジンが読み違える語．語だけを置き換え，ほかの部分の抑揚を保つ．長い語から順に当てる．
READING = {'上中下越': 'ジョウチュウカエツ', '上中越': 'ジョウチュウエツ', '三八上北': 'サンパチカミキタ', '宮古島': 'ミヤコジマ',
           '苫小牧': 'トマコマイ', '淡路島': 'アワジシマ', '平野部': 'ヘイヤブ', '山沿い': 'ヤマゾイ', '後志': 'シリベシ', '渡島': 'オシマ',
           '下越': 'カエツ', '中越': 'チュウエツ', '内房': 'ウチボウ', '外海': 'ソトウミ', '西方': 'セイホウ', '佐渡': 'サド', '道北': 'ドウホク', '道南': 'ドウナン', '北西沖': 'ホクセイ沖'}


def definition(module, name=None):
    base = 'azarashi.qzss_dcr_lib.definition.'
    return dict(getattr(importlib.import_module(base + module), name or module))


def hira(text):
    return ''.join(chr(ord(c) - 0x60) if 'ァ' <= c <= 'ヶ' else c for c in text)


def vocabulary():
    """manifestのキー → (読み上げる文, 期待する読み)"""
    clips = {key: (text, None) for key, text in FIXED.items()}
    kana = {}
    for name in ('epicenter_regions', 'tsunami_regions'):
        for feature in json.loads((ROOT / f'public/data/{name}.geojson').read_text())['features']:
            kana[feature['properties']['name']] = hira(feature['properties']['name_kana'])
    for code, name in definition('qzss_dcr_jma_epicenter_and_hypocenter').items():
        if code not in (0, 999, 1000):
            clips['epicenter:' + name] = (f'震源は、{name}。', kana.get(name))
    for n in range(10, 100):
        clips[f'magnitude:{n / 10:.1f}'] = (f'マグニチュード、{n // 10}.{n % 10}。', None)
    for km in [*range(1, 100), *range(100, 501, 10)]:
        clips[f'depth:{km}'] = (f'深さ、{km}キロ。', None)
    for key, reading in INTENSITY.items():
        clips['intensity:' + key] = (f'最大震度、{reading}。', None)
        clips['at:' + key] = (f'震度{reading}は、', None)
        clips['predicted:' + key] = (f'予想される最大震度、{reading}。', None)
        clips['predicted-over:' + key] = (f'予想される最大震度、{reading}程度以上。', None)
    areas = {re.sub(r'\(.*\)', '', name) for code, name in definition('qzss_dcr_jma_eew_forecast_region').items() if code != 80}
    for name in areas:
        clips['caution:' + name] = (f'{name}では、強い揺れに警戒してください。', None)
    areas |= set(definition('qzss_dcr_jma_prefecture').values()) | {'全国'}
    areas |= {name for code, name in definition('qzss_dcr_jma_tsunami_forecast_region').items() if code != 1000}
    for name in areas:
        clips['area:' + name] = (name.replace('・', '、') + '、', kana.get(name))
    for key, text in TSUNAMI_HEIGHT.items():
        clips['height:' + key] = (f'予想される津波の高さ、{text}。', None)
    for key, text in HAZARD.items():
        clips['hazard:' + key] = (text, None)
    # 地図の「お知らせ」に出る文．津波警報の長い呼びかけは，津波の読み上げで別に伝えている．
    for code, text in definition('qzss_dcr_jma_notification_on_disaster_prevention').items():
        if code not in (0, 121, 122, 123, 124, 131, 500):
            spoken = NOTICE.get(code, text).replace('大津波', 'オオツナミ').replace('・', '、').replace('日本', 'ニホン').replace('等を', 'などを')
            clips['notice:' + text] = (spoken, None)
    library = definition('qzss_dcx_camf_a11_japanese_library', 'qzss_dcx_camf_a11_japanese_library_ja')
    for text in set(library.values()):
        if text:
            spoken = text.replace('Jアラート', 'ジェイアラート').replace('DCX', 'ディーシーエックス').replace('下/中', '下、または中').replace('留まれ', 'とどまれ').replace('等', 'など')
            if 'DCX' in text:
                spoken = 'ディーシーエックスの、テストです。'
            clips['message:' + text] = (spoken, None)
    return clips


def post(engine, path, params, body=None):
    url = f'{engine}{path}?{urllib.parse.urlencode(params)}'
    request = urllib.request.Request(url, method='POST', data=json.dumps(body).encode() if body is not None else b'',
                                     headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def spoken_kana(query):
    return hira(''.join(m['text'] for phrase in query['accent_phrases'] for m in phrase['moras']))


def comparable(kana):
    """長音・助詞・ぢづの表記差を除いて読みを比べる．"""
    kana = kana.replace('ぢ', 'じ').replace('づ', 'ず').replace('を', 'お')
    out = []
    vowels = {v: set(row) for v, row in {
        'あ': 'あかさたなはまやらわがざだばぱゃぁ', 'い': 'いきしちにひみりぎじびぴぃ', 'う': 'うくすつぬふむゆるぐずぶぷゅぅ',
        'え': 'えけせてねへめれげぜでべぺぇ', 'お': 'おこそとのほもよろごぞどぼぽょぉ'}.items()}
    for c in kana:
        if out:
            previous = next((v for v, row in vowels.items() if out[-1] in row), None)
            if c == 'ー' or (previous == 'お' and c in 'うお') or (previous == 'え' and c in 'いえ') or (previous and c == previous):
                out.append('ー')
                continue
        out.append(c)
    return ''.join(c for c in out if c != 'ー')


def chime():
    """自作の注意音．NHKのチャイムや緊急地震速報の報知音とは別の音にする．"""
    rate, samples = 24000, []
    for frequency, seconds in [(660, .18), (880, .32), (0, .12), (660, .18), (880, .45), (0, .3)]:
        n = int(rate * seconds)
        for i in range(n):
            envelope = min(1, i / 200) * math.exp(-3.2 * i / n) if frequency else 0
            samples.append(.4 * envelope * (math.sin(2 * math.pi * frequency * i / rate) + .25 * math.sin(4 * math.pi * frequency * i / rate)))
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as out:
        out.setnchannels(1); out.setsampwidth(2); out.setframerate(rate)
        out.writeframes(b''.join(struct.pack('<h', int(max(-1, min(1, x)) * 32767)) for x in samples))
    return buffer.getvalue()


def encode(data, target, trim=True):
    # 前後の無音を切り，つないだときの間をブラウザ側だけで決める．
    silence = 'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.03'
    filters = f'{silence},areverse,{silence},areverse,volume=1.6,alimiter=limit=0.9' if trim else 'anull'
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', 'pipe:0', '-af', filters, '-ar', '24000', '-ac', '1',
                    '-map_metadata', '-1', '-b:a', '48k', str(target)], input=data, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--engine', default='http://127.0.0.1:50121')
    parser.add_argument('--all', action='store_true', help='作成済みの部品も作り直す(声や注意音を変えたとき)')
    parser.add_argument('--check', action='store_true', help='読みだけを確かめ，音声は作らない')
    args = parser.parse_args()
    clips = vocabulary()
    target = ROOT / 'public/voice' / SET_NAME
    target.mkdir(parents=True, exist_ok=True)
    report = []
    # 作成済みの部品は番号ごと残し，増えた語句だけを作る．文を変えた語句は--allで作り直す．
    manifest = target / 'manifest.json'
    done = json.loads(manifest.read_text())['clips'] if manifest.exists() and not args.all else {}
    done = {key: name for key, name in done.items() if key in clips and (target / name).exists()}
    start = max((int(name[:4]) for name in done.values()), default=0) + 1

    def build(item):
        index, (key, (text, expected)) = item
        name = key.split(':', 1)[-1]
        if key.startswith(('area:', 'caution:', 'epicenter:')):
            for word, reading in READING.items():
                text = text.replace(word, reading)
        query = json.loads(post(args.engine, '/audio_query', {'speaker': SPEAKER, 'text': text}))
        reading = spoken_kana(query)
        lead = 'わ' if key.startswith('epicenter:') else ''  # 直前の助詞「は」
        if expected and comparable(lead + expected) not in comparable(reading):
            report.append(f'{name}: 自動の読み {spoken_kana(query)} → {expected}')
            text = f'震源は、{expected}。' if lead else f'{expected}、'
            query = json.loads(post(args.engine, '/audio_query', {'speaker': SPEAKER, 'text': text}))
        elif not expected:
            report.append(f'(確認) {key}: {spoken_kana(query)}')
        query.update(speedScale=SPEED, prePhonemeLength=.05, postPhonemeLength=.05)
        filename = f'{index:04d}.mp3'
        if not args.check:
            encode(post(args.engine, '/synthesis', {'speaker': SPEAKER}, query), target / filename)
        return key, filename

    ordered = sorted((key, value) for key, value in clips.items() if args.check or key not in done)
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        files = {**done, **dict(pool.map(build, enumerate(ordered, start)))}
    print('\n'.join(sorted(report)))
    if args.check:
        return
    encode(chime(), target / '0000.mp3', trim=False)
    files['chime'] = '0000.mp3'
    keep = set(files.values())
    for stale in target.glob('*.mp3'):
        if stale.name not in keep:
            stale.unlink()
    manifest.write_text(json.dumps({'credit': CREDIT, 'clips': dict(sorted(files.items()))}, ensure_ascii=False, separators=(',', ':')) + '\n')
    print(len(files), 'clips', sum(p.stat().st_size for p in target.iterdir()) // 1024, 'KB')


if __name__ == '__main__':
    main()
