"""Song requests from phones: a second, tiny web server on the Wi-Fi address that can only list titles and take wishes.

The window's own server (server.py) never leaves this computer. This one is off until the DJ opens it, shares no code
with the one that drives the decks, and a wish only waits in a list until the DJ says yes.
"""
import json
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from ytmusic import Problem  # something the user can read and act on

APP, NET = Path(__file__).parent / "app", Path("/sys/class/net")
PAGES = {"/": ("ask.html", "text/html"), "/ask.js": ("ask.js", "text/javascript"), "/style.css": ("style.css", "text/css")}
PORT = 8008  # the same every time, so a page still open on a phone works again after a restart
MOST = 3  # songs one phone can have waiting
STATES = ("waiting", "yes", "no")


def output(*cmd):
    try:
        return subprocess.run(cmd, capture_output=True, timeout=5).stdout
    except (OSError, subprocess.TimeoutExpired):
        return b""


def network():
    """(address, Wi-Fi name) that phones can reach: a real Wi-Fi or cable port, never a VPN's or Docker's address."""
    # ponytail: Linux only (ip, /sys), and looked up once per opening: after changing networks, stop requests and open them again
    ports = json.loads(output("ip", "-json", "-4", "addr", "show", "up") or b"[]")
    real = [(p["ifname"], a["local"]) for p in ports for a in p.get("addr_info", []) if (NET / p["ifname"] / "device").exists()]
    if not real:
        raise Problem("This computer isn't on a Wi-Fi network, so phones can't reach it. Connect it and try again.")
    name, address = min(real, key=lambda r: not (NET / r[0] / "wireless").exists())
    return address, output("iwgetid", "-r", name).decode(errors="replace").strip()


class Guests:
    """`songs()` lists what can be asked for, as (id, title). Phones are told apart by their address on the Wi-Fi."""

    def __init__(self, songs):
        self.songs, self.lock, self.web = songs, threading.Lock(), None
        self.clear()

    def clear(self):
        self.url, self.wifi, self.code, self.now = "", "", b"", ""
        self.wishes, self.played = {}, set()

    def open(self):
        if self.web:
            return
        address, self.wifi = network()
        try:
            self.web = ThreadingHTTPServer((address, PORT), None)
        except OSError:  # taken: any free one
            self.web = ThreadingHTTPServer((address, 0), None)
        self.web.daemon_threads = True
        host = f"{address}:{self.web.server_port}"
        self.web.RequestHandlerClass = handler(self, host)
        self.url = f"http://{host}"
        # without qrencode the address is shown as text; crisp edges, or hairlines between the squares can stop a phone reading it
        self.code = output("qrencode", "-t", "SVG", "-m", "4", "-o", "-", self.url).replace(b"<svg ", b'<svg shape-rendering="crispEdges" ', 1)
        threading.Thread(target=self.web.serve_forever, daemon=True).start()

    def close(self):
        if self.web:
            self.web.shutdown()
            self.web.server_close()
            self.web = None
        self.clear()

    def tell(self, want):
        """What the window sends every few seconds: what is playing, and the DJ's answers. Returns what it shows."""
        if "open" in want:
            self.open() if want["open"] else self.close()
        with self.lock:
            if self.web:
                self.now = str(want.get("now", self.now))
                self.played.update(map(str, want.get("played", [])))
            if want.get("answer") in self.wishes and want.get("state") in STATES:
                self.wishes[want["answer"]]["state"] = want["state"]
            return {"url": self.url, "wifi": self.wifi, "wishes": [
                {"id": i, "title": w["title"], "state": w["state"], "names": list(w["names"].values())}
                for i, w in self.wishes.items() if i not in self.played]}

    def ask(self, i, name, phone):
        title = dict(self.songs()).get(i)
        name = "".join(c for c in " ".join(str(name).split()) if c.isprintable())[:24].strip()
        with self.lock:
            w = self.wishes.get(i)
            if not title:
                raise Problem("That song isn't in the list any more.")
            if i in self.played:
                raise Problem("That song has already played.")
            if w and w["state"] == "no":
                raise Problem("The DJ can't fit that one in.")
            if not (w and phone in w["names"]) and sum(phone in x["names"] and x["state"] == "waiting" and k not in self.played for k, x in self.wishes.items()) >= MOST:
                raise Problem(f"You already have {MOST} songs waiting. Ask again when the DJ has answered one.")
            self.wishes.setdefault(i, {"title": title, "state": "waiting", "names": {}})["names"][phone] = name

    def listing(self, phone):
        songs = self.songs()
        with self.lock:
            none = {"state": "", "names": {}}
            return {"now": self.now, "songs": [
                {"id": i, "title": title, "state": "played" if i in self.played else w["state"], "asked": len(w["names"]), "mine": phone in w["names"]}
                for i, title in songs for w in [self.wishes.get(i, none)]]}


def handler(guests, host):
    # ponytail: one thread per request and no rate limit, fine among guests on your own Wi-Fi; cap both before using it on an open network
    class Handler(BaseHTTPRequestHandler):
        timeout = 10  # a phone that walks out of range must not hold a thread

        def log_message(self, *a):
            pass

        def send(self, body, kind="application/json", code=200):
            body = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", f"{kind}; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def ours(self):  # not a page of some other website that a phone has open
            ok = self.headers.get("Host") == host and self.headers.get("Origin", f"http://{host}") == f"http://{host}"
            if not ok:
                self.send({"error": "forbidden"}, code=403)
            return ok

        def do_GET(self):
            path = self.path.split("?")[0]
            if not self.ours():
                return
            if path in PAGES:
                name, kind = PAGES[path]
                return self.send((APP / name).read_bytes(), kind)
            if path == "/songs":
                return self.send(guests.listing(self.client_address[0]))
            self.send({"error": "not found"}, code=404)

        def do_POST(self):
            if not self.ours():
                return
            if self.path != "/ask":
                return self.send({"error": "not found"}, code=404)
            try:
                n = int(self.headers.get("Content-Length") or 0)
                if not 0 < n <= 1000:
                    raise ValueError("size")
                want = json.loads(self.rfile.read(n))
                guests.ask(want["id"], want.get("name", ""), self.client_address[0])
            except Problem as e:
                return self.send({"error": str(e)}, code=400)
            except (ValueError, TypeError, KeyError, AttributeError):
                return self.send({"error": "That didn't work. Reload the page and try again."}, code=400)
            self.send(guests.listing(self.client_address[0]))

        def handle(self):
            try:
                super().handle()
            except OSError:  # the phone went away
                self.close_connection = True

    return Handler
