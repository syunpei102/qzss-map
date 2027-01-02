"""端末の声の言葉．電波では番号だけを送るので，受ける端末ごとに，違う言葉で読める．

0番の日本語は，orders.py と firmware/make_voice.py にある．ここには，ほかの言葉の文を置く．
文を変えたら，firmware/make_speech.py と make_voice.py を動かし，端末のソフトも新しくする．
next は，ボタンを押した直後，基地局に届く前に流れる．「届いた」と言わない．「届いた」と言ってよいのは done だけ．
done は，警報の終わりではない．「終わり」「安全」と取れる言い方をしない．
**どの言葉も，現場で使う前に，その言葉を母語とする人に確かめてもらう．やさしい日本語は，実際に使う人に聞いてもらう．**
"""
import hashlib
import json
import os
import struct
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = "https://genba.shum10.com/voices/"          # 日本語のほかの声を置く場所(cloud/install.sh が置く)
AT, SIZE = 0x380000, 512 * 1024                      # 端末の中の置き場所．firmware/terminal/partitions.csv と同じ
MARK, HEAD = b"GVOICE1\0", 52
CLIPS = (*(f"kind{k}" for k in range(1, 8)), "training", "next", "done", "lead", "out", "ask", "w2", "w3", *(f"r{k}" for k in range(2, 9)))    # sound.c の並び

# 言葉の記号: (画面とシールに出す名前, シールの短い名前, 分け方)．並びは画面に出す順
LANGUAGES = {
    "ja": ("日本語", "日本語", "日本語"),
    "easy": ("やさしい日本語", "やさしい", "日本語"),
    "en": ("英語 (English)", "EN", "外国語"),
    "vi": ("ベトナム語 (Tiếng Việt)", "VI", "外国語"),
    "id": ("インドネシア語 (Bahasa Indonesia)", "ID", "外国語"),
    "fil": ("フィリピン語 (Filipino)", "FIL", "外国語"),
    "zh": ("中国語 (中文)", "ZH", "外国語"),
}

PRESS_EASY = "ボタンを長く押してください。"
PRESS_EN = "press and hold the button."
TEXTS = {
    "easy": {
        "kind1": "地震です。大きく揺れます。頭を守ってください。落ちてくる物から、離れてください。揺れが止まったあと、あなたが大丈夫なら、" + PRESS_EASY,
        "kind2": "仕事を止めてください。すぐに、高い所へ逃げてください。",
        "kind3": "仕事を止めてください。すぐに、崖や、急な坂から離れてください。川からも、離れてください。",
        "kind4": "仕事を止めてください。リーダーに、どうしたらいいか、聞いてください。",
        "kind5": "仕事を止めてください。事務所に、戻ってください。戻ったら、" + PRESS_EASY,
        "kind6": "地震で、大きく揺れました。仕事を止めてください。落ちてくる物から、離れてください。あなたが大丈夫なら、" + PRESS_EASY,
        "kind7": "仕事を止めてください。すぐに、みんなが集まる場所へ逃げてください。",
        "lead": "急ぎの連絡です。",
        "out": "逃げたあとで、" + PRESS_EASY,
        "ask": "リーダーに聞いたあとで、" + PRESS_EASY,
        "w2": "津波が、来るかもしれません。",
        "w3": "崖や山の土が、崩れるかもしれません。川の水が、あふれるかもしれません。",
        "r2": "雨が、たくさん降るかもしれません。",
        "r3": "川の水が、増えています。",
        "r4": "崖や山の土が、崩れるかもしれません。",
        "r5": "雷が、近くに来ています。",
        "r6": "風が、強くなっています。",
        "r7": "火事です。",
        "r8": "とても暑いです。熱中症で、体の具合が、悪くなるかもしれません。",
        "next": "ボタンを押しました。みんなが集まる場所へ、行ってください。着いたら、もう一度、" + PRESS_EASY,
        "done": "あなたの返事が、届きました。",
        "training": "これは、訓練です。練習です。",
    },
    "en": {
        "kind1": "Earthquake warning. Strong shaking is expected. Protect your head. Move away from anything that could fall. When the shaking stops and you are safe, " + PRESS_EN,
        "kind2": "Stop work now. Evacuate to high ground.",
        "kind3": "Stop work now. Move away from cliffs and slopes. Stay away from rivers.",
        "kind4": "Stop work. Ask your supervisor what to do.",
        "kind5": "Stop work. Return to the site office. When you arrive, " + PRESS_EN,
        "kind6": "There was strong shaking. Stop work. Move away from anything that could fall. When you are safe, " + PRESS_EN,
        "kind7": "Stop work now. Evacuate to the assembly point.",
        "lead": "Emergency message.",
        "out": "After you evacuate, " + PRESS_EN,
        "ask": "After you talk to your supervisor, " + PRESS_EN,
        "w2": "A tsunami may be coming.",
        "w3": "There is a risk of landslides and river flooding.",
        "r2": "Heavy rain may be coming.",
        "r3": "The river is rising.",
        "r4": "There is a risk of landslides.",
        "r5": "Lightning is getting closer.",
        "r6": "The wind is getting stronger.",
        "r7": "There is a fire.",
        "r8": "There is a risk of heatstroke.",
        "next": "Button pressed. Now go to the assembly point. When you arrive, press and hold the button again.",
        "done": "Your response was received.",
        "training": "This is a training drill.",
    },
    "vi": {
        "kind1": "Cảnh báo động đất. Sắp có rung lắc mạnh. Hãy bảo vệ đầu. Tránh xa những vật có thể rơi. Khi hết rung lắc và bạn an toàn, hãy nhấn và giữ nút.",
        "kind2": "Ngừng làm việc ngay. Sơ tán lên chỗ cao.",
        "kind3": "Ngừng làm việc ngay. Tránh xa vách núi và sườn dốc. Không được đến gần sông.",
        "kind4": "Ngừng làm việc. Hãy hỏi người phụ trách xem phải làm gì.",
        "kind5": "Ngừng làm việc. Hãy quay về văn phòng công trường. Khi về đến nơi, hãy nhấn và giữ nút.",
        "kind6": "Vừa có rung lắc mạnh. Ngừng làm việc. Tránh xa những vật có thể rơi. Khi bạn an toàn, hãy nhấn và giữ nút.",
        "kind7": "Ngừng làm việc ngay. Sơ tán đến điểm tập trung.",
        "lead": "Thông báo khẩn cấp.",
        "out": "Sau khi sơ tán xong, hãy nhấn và giữ nút.",
        "ask": "Hỏi người phụ trách xong, hãy nhấn và giữ nút.",
        "w2": "Có nguy cơ xảy ra sóng thần.",
        "w3": "Có nguy cơ sạt lở đất và nước sông tràn bờ.",
        "r2": "Có thể có mưa lớn.",
        "r3": "Nước sông đang dâng.",
        "r4": "Có nguy cơ sạt lở đất.",
        "r5": "Sấm sét đang đến gần.",
        "r6": "Gió đang mạnh lên.",
        "r7": "Đang có cháy.",
        "r8": "Có nguy cơ bị sốc nhiệt.",
        "next": "Bạn đã nhấn nút. Bây giờ hãy đến điểm tập trung. Khi đến nơi, hãy nhấn và giữ nút một lần nữa.",
        "done": "Đã nhận được phản hồi của bạn.",
        "training": "Đây là diễn tập.",
    },
    "id": {
        "kind1": "Peringatan gempa bumi. Guncangan kuat akan datang. Lindungi kepala. Jauhi benda yang bisa jatuh. Setelah guncangan berhenti dan Anda aman, tekan dan tahan tombolnya.",
        "kind2": "Hentikan pekerjaan sekarang. Segera evakuasi ke tempat tinggi.",
        "kind3": "Hentikan pekerjaan sekarang. Jauhi tebing dan lereng. Jangan dekati sungai.",
        "kind4": "Hentikan pekerjaan. Tanyakan kepada penanggung jawab apa yang harus dilakukan.",
        "kind5": "Hentikan pekerjaan. Kembali ke kantor proyek. Setelah tiba, tekan dan tahan tombolnya.",
        "kind6": "Baru saja terjadi guncangan kuat. Hentikan pekerjaan. Jauhi benda yang bisa jatuh. Setelah Anda aman, tekan dan tahan tombolnya.",
        "kind7": "Hentikan pekerjaan sekarang. Segera evakuasi ke titik kumpul.",
        "lead": "Pesan darurat.",
        "out": "Setelah selesai evakuasi, tekan dan tahan tombolnya.",
        "ask": "Setelah bertanya kepada penanggung jawab, tekan dan tahan tombolnya.",
        "w2": "Ada bahaya tsunami.",
        "w3": "Ada bahaya tanah longsor dan banjir sungai.",
        "r2": "Mungkin akan turun hujan deras.",
        "r3": "Air sungai sedang naik.",
        "r4": "Ada bahaya tanah longsor.",
        "r5": "Petir semakin dekat.",
        "r6": "Angin semakin kencang.",
        "r7": "Ada kebakaran.",
        "r8": "Ada bahaya sengatan panas.",
        "next": "Tombol sudah ditekan. Sekarang pergi ke titik kumpul. Setelah tiba, tekan dan tahan tombolnya sekali lagi.",
        "done": "Jawaban Anda sudah diterima.",
        "training": "Ini adalah latihan.",
    },
    "fil": {
        "kind1": "Babala ng lindol. May parating na malakas na pagyanig. Protektahan ang ulo. Lumayo sa mga bagay na puwedeng mahulog. Kapag tumigil na ang pagyanig at ligtas ka, pindutin nang matagal ang button.",
        "kind2": "Itigil agad ang trabaho. Lumikas papunta sa mataas na lugar.",
        "kind3": "Itigil agad ang trabaho. Lumayo sa mga bangin at matatarik na lugar. Huwag lumapit sa ilog.",
        "kind4": "Itigil ang trabaho. Itanong sa supervisor kung ano ang gagawin.",
        "kind5": "Itigil ang trabaho. Bumalik sa site office. Pagdating doon, pindutin nang matagal ang button.",
        "kind6": "Nagkaroon ng malakas na pagyanig. Itigil ang trabaho. Lumayo sa mga bagay na puwedeng mahulog. Kapag ligtas ka, pindutin nang matagal ang button.",
        "kind7": "Itigil agad ang trabaho. Lumikas papunta sa assembly point.",
        "lead": "Emergency na mensahe.",
        "out": "Kapag nakalikas ka na, pindutin nang matagal ang button.",
        "ask": "Kapag nakausap mo na ang supervisor, pindutin nang matagal ang button.",
        "w2": "Posibleng may paparating na tsunami.",
        "w3": "May panganib ng landslide at pag-apaw ng ilog.",
        "r2": "Maaaring bumuhos ang malakas na ulan.",
        "r3": "Tumataas ang tubig sa ilog.",
        "r4": "May panganib ng landslide.",
        "r5": "Papalapit ang kidlat.",
        "r6": "Lumalakas ang hangin.",
        "r7": "May sunog.",
        "r8": "May panganib ng heatstroke.",
        "next": "Napindot mo na ang button. Pumunta na sa assembly point. Pagdating doon, pindutin ulit nang matagal ang button.",
        "done": "Natanggap na ang sagot mo.",
        "training": "Pagsasanay lang ito.",
    },
    "zh": {
        "kind1": "地震警报。即将发生强烈摇晃。请保护头部，远离可能掉落的物体。摇晃停止，确认自己没事后，请长按按钮。",
        "kind2": "请立即停止作业，撤离到高处。",
        "kind3": "请立即停止作业，远离悬崖和斜坡。不要靠近河边。",
        "kind4": "请停止作业，问负责人该怎么做。",
        "kind5": "请停止作业，返回工地办公室。到达后，请长按按钮。",
        "kind6": "刚才发生了强烈摇晃。请停止作业，远离可能掉落的物体。确认自己没事后，请长按按钮。",
        "kind7": "请立即停止作业，撤离到集合地点。",
        "lead": "紧急通知。",
        "out": "撤离完成后，请长按按钮。",
        "ask": "问过负责人后，请长按按钮。",
        "w2": "可能发生海啸。",
        "w3": "可能发生山体滑坡和河水泛滥。",
        "r2": "可能会下大雨。",
        "r3": "河水正在上涨。",
        "r4": "可能发生山体滑坡。",
        "r5": "雷电正在接近。",
        "r6": "风正在变大。",
        "r7": "发生火灾。",
        "r8": "有中暑的危险。",
        "next": "按钮已按下。请前往集合地点。到达后，请再次长按按钮。",
        "done": "已收到您的回复。",
        "training": "这是演习。",
    },
}


def pack(lang, clips):
    """端末に書く1つのファイルにする．clips={声の名前: 中身}．"""
    body = struct.pack(f"<{len(CLIPS)}I", *(len(clips[n]) for n in CLIPS)) + b"".join(clips[n] for n in CLIPS)
    data = MARK + lang.encode().ljust(8, b"\0") + struct.pack("<I", len(body)) + hashlib.sha256(body).digest() + body
    if len(data) > SIZE:
        raise ValueError(f"{lang}の声が大きすぎます")
    return data


def unpack(data):
    """pack()の逆．壊れていれば ValueError．端末の sound.c と同じ確かめ方をする．"""
    size, = struct.unpack_from("<I", data, 16)
    sizes, at, out = struct.unpack_from(f"<{len(CLIPS)}I", data, HEAD), HEAD + 4 * len(CLIPS), {}
    if data[:8] != MARK or size != len(data) - HEAD or sum(sizes) + 4 * len(CLIPS) != size or not all(sizes) or hashlib.sha256(data[HEAD:]).digest() != data[20:52]:
        raise ValueError("声のファイルが壊れています")
    for name, n in zip(CLIPS, sizes):
        out[name], at = data[at:at + n], at + n
    return out


def spoken(data):
    """そのファイルを書いた端末が，showで答える言葉．"""
    return f"{data[8:16].rstrip(bytes(1)).decode()}:{data[20:22].hex()}"


BLANK = b"\xff" * 4096                                # これを書くと，端末に入っている日本語に戻る


def listed(folder=HERE):
    """このソフトで使ってよい声: {言葉: {size, sha256}}．サーバーから受け取ったものは，必ずこの値と比べる．"""
    try:
        with open(os.path.join(folder, "voices.json"), encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


class Voices:
    """言葉を切り替えるときに，声をサーバーから取ってくる．一度取った声は残し，次からはネットがなくても使う．"""

    def __init__(self, home=HERE, server=SERVER, folder=HERE):
        self.keep, self.server, self.list = os.path.join(home, "updates", "voices"), server, listed(folder)

    def choices(self):
        return [[k, name, group] for k, (name, _, group) in LANGUAGES.items() if k == "ja" or k in self.list]

    def _right(self, lang, data):
        return len(data) == self.list[lang]["size"] and hashlib.sha256(data).hexdigest() == self.list[lang]["sha256"]

    def get(self, lang):
        """端末に書く中身．"""
        if lang == "ja":
            return BLANK
        if lang not in self.list:
            raise ValueError("その言葉の声はまだありません")
        path = os.path.join(self.keep, lang + ".voice")
        try:
            with open(path, "rb") as f:
                data = f.read(SIZE + 1)
            if self._right(lang, data):
                return data
        except OSError:
            pass
        if not self.server.startswith(("https://", "http://127.0.0.1:")):
            raise ValueError("声の置き場所は https:// にしてください")
        try:
            with urllib.request.urlopen(urllib.request.Request(f"{self.server.rstrip('/')}/{lang}.voice", headers={"User-Agent": "voice-download"}), timeout=30) as r:
                data = r.read(SIZE + 1)
        except urllib.error.HTTPError as e:
            raise ValueError(f"サーバーに，その言葉の声が見つかりません({e.code})．サーバーのソフトを新しくしてください") from None
        except OSError:
            raise ValueError("声をサーバーから取れません．インターネットにつながっているか確かめてください") from None
        if not self._right(lang, data):
            raise ValueError("サーバーの声が，このソフトのものと合わないので，使いません．サーバーと基地局のソフトを，どちらも新しくしてください")
        os.makedirs(self.keep, exist_ok=True)
        with open(path + ".new", "wb") as f:
            f.write(data)
        os.replace(path + ".new", path)
        return data
