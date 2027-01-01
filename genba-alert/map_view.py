"""同じラズパイで動くQ-STARの地図を，ダッシュボードの別画面に出すための中継．

地図のソフト(server.js)には，同じ機械からの操作だけを受け付ける入口がある．ここを通すと，LANからの
要求も「同じ機械から」に見えてしまう．そのため，見るのに要るファイルと，受信を知らせる通信だけを通す．
"""
import http.client
import re
import select
import socket
import threading

PUBLIC = "https://eq.shum10.com/"             # ラズパイで地図が動いていないときに出す，公開中の地図
FILE = re.compile(r"/map/((?:(?:data|fonts|icons|vendor)/(?:[\w-][\w.-]*/)?)?[\w-][\w.-]*\.(?:js|css|json|geojson|bin|pmtiles|woff2|png|svg|ico))")
SETTINGS = ("/config", "/region-groups")      # 地図が最初に読む表示の設定．読むだけ
ASK = ("Accept-Encoding", "If-None-Match", "If-Modified-Since", "Range")
KEEP = ("Content-Type", "Content-Encoding", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified", "Vary")
WATCHERS = threading.BoundedSemaphore(30)     # 同時に地図を開ける数


def target(path):
    """通してよければ，地図のソフトに頼むパスを返す．それ以外はNone．"""
    path = path.split("?", 1)[0]
    if path in ("/map/", "/map/index.html"):
        return "/index.html"
    if path in SETTINGS:
        return path
    found = FILE.fullmatch(path)
    return "/" + found[1] if found and found[1] != "sw.js" else None


def running(port):
    try:
        socket.create_connection(("127.0.0.1", port), 1).close()
        return True
    except OSError:
        return False


def fetch(port, path, headers):
    """(番号, 見出し, 中身)を返す．地図のソフトが動いていなければOSError．"""
    link = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        link.request("GET", path, headers={k: headers[k] for k in ASK if k in headers})
        reply = link.getresponse()
        return reply.status, {k: reply.headers[k] for k in KEEP if k in reply.headers}, reply.read()
    except http.client.HTTPException as e:
        raise OSError(str(e)) from e
    finally:
        link.close()


def wants_socket(headers):
    return headers.get("Upgrade", "").lower() == "websocket"


def tunnel(port, client, headers):
    """受信を知らせる通信(WebSocket)をつなぐ．どちらかが切れたら終わる．つなげなければFalse．"""
    key = headers.get("Sec-WebSocket-Key", "")
    if headers.get("Origin", "").split("://")[-1] != headers.get("Host") or not re.fullmatch(r"[A-Za-z0-9+/=]{24}", key):
        return False                          # よそのサイトのページからはつながせない
    if not WATCHERS.acquire(blocking=False):
        return False
    try:
        with socket.create_connection(("127.0.0.1", port), 5) as server:
            server.sendall((f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                            f"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\n\r\n").encode())
            client.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
            client.settimeout(20)
            server.settimeout(20)
            other = {client: server, server: client}
            while True:
                for side in select.select(list(other), [], [])[0]:
                    data = side.recv(65536)
                    if not data:
                        return True
                    other[side].sendall(data)
    except OSError:
        return True
    finally:
        WATCHERS.release()
