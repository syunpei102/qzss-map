"""管理者が，端末の新しいソフトに署名して配信する．現場の基地局は1時間ごとに見つけ，画面に「アップデートがあります」と出す．

  python3 publish.py key                                     はじめに1回だけ．release.key(秘密)と release.pub(現場に配る)を作る
  python3 publish.py 新しいソフト.bin [もう1つ.bin] --note 変えた所    署名して release フォルダーに作る
  同じ命令に --upload を付けると，GitHubへ配信する(gh の用意とログインが要る)

release.key は人に見せず，控えを取る．なくすと，端末を1台ずつUSBで登録し直すまで更新できない．
"""
import argparse
import json
import os
import subprocess
import sys

from update import APP_AT, BOARDS, HERE, message, parse, public_key, read_image, signed

REPO, TAG = "syunpei102/qzss-map", "genba-firmware"


def make_key(folder=HERE):
    """鍵がなければ作る．公開鍵だけがあるときは，別の人が管理者なので作らない．"""
    from cryptography.hazmat.primitives.asymmetric import ec
    if os.path.exists(os.path.join(folder, "release.pub")):
        return True
    numbers = ec.generate_private_key(ec.SECP256R1()).private_numbers()
    with open(os.open(os.path.join(folder, "release.key"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="ascii") as f:
        f.write(f"{numbers.private_value:064x}\n")
    with open(os.path.join(folder, "release.pub"), "w", encoding="ascii") as f:
        f.write(f"{numbers.public_numbers.x:064x}{numbers.public_numbers.y:064x}\n")
    print("✅ 配信の鍵を作りました．release.key は人に見せず，控えを取ってください")
    return True


def sign(image, folder=HERE, boot=None):
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
    with open(os.path.join(folder, "release.key"), encoding="ascii") as f:
        key = ec.derive_private_key(int(f.read().strip(), 16), ec.SECP256R1())
    r, s = decode_dss_signature(key.sign(message(image, boot), ec.ECDSA(hashes.SHA256())))
    return r.to_bytes(32, "big") + s.to_bytes(32, "big")


def make(paths, note="", folder=HERE, out=None):
    """配信するファイルを作り，その場所の一覧を返す．latest.json が最後．"""
    out, files, made = out or os.path.join(folder, "release"), [], []
    os.makedirs(out, exist_ok=True)
    public = public_key(folder)
    for path in paths:
        image = read_image(path)
        if not image:
            raise ValueError(f"{path} は，端末のソフトではありません")
        if any(f["board"] == image.board for f in files):
            raise ValueError(f"{BOARDS[image.board]}のソフトが2つあります")
        s = sign(image, folder)
        if not signed(image, s, public):
            raise ValueError("release.key と release.pub が合いません")
        about, name = dict(sign=s.hex()), os.path.join(out, f"terminal-{image.board}-v{image.version}")
        with open(path, "rb") as f:
            whole = f.read(8 << 20)
        if whole[0] == 0xE9 and parse(whole[APP_AT:]):           # まとめたファイルなら，はじめての端末にもUSBで入れられる
            about["first"] = sign(image, folder, whole[:APP_AT]).hex()
            made.append(name + ".boot")
            with open(made[-1], "wb") as f:
                f.write(whole[:APP_AT])
        else:
            print("⚠️ まとめたファイルではないので，はじめての端末には使えません．更新だけに使います")
        files.append(dict(board=image.board, version=image.version, **about))
        made.append(name + ".bin")
        with open(made[-1], "wb") as f:
            f.write(image.data)
        with open(made[-1][:-4] + ".json", "w", encoding="utf-8") as f:      # ネットのない現場へ，.binと一緒に手で運ぶとき
            json.dump(dict(about, note=note[:200]), f, ensure_ascii=False)
        print(f"✅ {BOARDS[image.board]} 版{image.version} {len(image.data) // 1024}KB")
    made.append(os.path.join(out, "latest.json"))
    with open(made[-1], "w", encoding="utf-8") as f:
        json.dump(dict(note=note[:200], files=files), f, ensure_ascii=False, indent=1)
    return made


def upload(made):
    def gh(*args, **more):
        return subprocess.run(["gh", "release", *args, "--repo", REPO], check=False, **more).returncode == 0
    if not gh("view", TAG, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) and \
            not gh("create", TAG, "--prerelease", "--title", "端末のソフト", "--notes", "基地局が自動で確かめる場所です．"):
        raise ValueError("配信の場所を作れません．gh auth login を済ませてください")
    for path in made:                            # 本体を先に，一覧を最後に置く．途中の状態を現場に見せない
        if not gh("upload", TAG, path, "--clobber"):
            raise ValueError(f"{os.path.basename(path)} を送れませんでした．もう一度動かしてください")
    print("✅ 配信しました．ネットのある現場の画面には，1時間以内に「アップデートがあります」と出ます")


def main():
    parser = argparse.ArgumentParser(description="端末のソフトの配信")
    parser.add_argument("files", nargs="+", help="key か，ソフトのファイル")
    parser.add_argument("--note", default="", help="画面に出す，変えた所の説明")
    parser.add_argument("--upload", action="store_true")
    args = parser.parse_args()
    try:
        if args.files == ["key"]:
            make_key()
            return print(f"公開鍵: {os.path.join(HERE, 'release.pub')}")
        made = make(args.files, args.note)
        if args.upload:
            upload(made)
        else:
            print(f"{os.path.dirname(made[0])} に作りました．--upload を付けると配信します")
    except FileNotFoundError as e:
        sys.exit(f"ファイルがありません: {e.filename}")
    except ValueError as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()
