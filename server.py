"""The DJ app's back end: hands songs, stems and plans to the window (app/) and renders exports with automix.py.

Started by app/main.js through `automix.py --app FOLDER`. Listens on this computer only;
guests.py is the one part phones can reach, and only while the DJ has it open.
"""
import json
import os
import re
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

import automix as am
import guests
import ytmusic
from roman import roman

APP = Path(__file__).parent / "app"
PAGES = {"/": ("index.html", "text/html"), "/ui.js": ("ui.js", "text/javascript"),
         "/engine.js": ("engine.js", "text/javascript"), "/style.css": ("style.css", "text/css"),
         "/tour.js": ("tour.js", "text/javascript"), "/show": ("show.html", "text/html"), "/show.js": ("show.js", "text/javascript"), "/show.css": ("show.css", "text/css")}
MIXES = Path.home() / "Music" / "Mixes"
STEM_SCALE = 0.7 * 32767  # room for peaks above full scale; engine.js undoes it
PEAK_HOP = 256
KINDS = ("blend", "mashup", "build", "echo")


class BadRequest(Exception):
    pass


def step_back():
    """Lower this thread's priority, so the music does not stutter while it works."""
    me = threading.get_native_id()
    os.setpriority(os.PRIO_PROCESS, me, max(10, os.getpriority(os.PRIO_PROCESS, me)))  # raising it again is not allowed


class Library:
    """The songs of one folder. A single worker analyses new ones, already analysed ones first."""

    def __init__(self, folder):
        self.folder, self.songs, self.models = Path(folder).expanduser(), {}, [None]
        self.wake = threading.Event()
        self.scan()
        threading.Thread(target=self.work, daemon=True).start()

    def scan(self):
        found = {}
        for p in am.songs_in(self.folder):
            if MIXES not in p.parents:
                i = am.cache_dir(p).name
                found[i] = self.songs.get(i) or {"id": i, "title": p.stem, "path": p, "state": "waiting", "t": None, "why": ""}
        self.songs = found
        self.wake.set()

    def work(self):
        step_back()
        while True:
            todo = [s for s in list(self.songs.values()) if s["state"] == "waiting"]
            if not todo:
                self.wake.wait()
                self.wake.clear()
                continue
            s = min(todo, key=lambda s: not (am.cache_dir(s["path"]) / "drums.flac").exists())
            s["state"] = "analysing"
            try:
                t = am.prepare(am.analyze(s["path"], self.models))
                why = am.mixable(t)
                s.update(t=t, why=why or "", state="unusable" if t is None else "ready")
            except Exception as e:  # one broken file must not stop the rest
                print(f"{s['path']}: {e!r}", file=sys.stderr, flush=True)
                s.update(state="failed", why=str(e)[:200])

    def track(self, i):
        t = self.songs.get(i, {}).get("t")
        if t is None:
            raise BadRequest("that song isn't ready")
        return t

    def listing(self):
        return [{k: s[k] for k in ("id", "title", "state", "why")} | (
            {"bpm": s["t"]["bpm"], "key": s["t"]["key"], "duration": s["t"]["duration"], "trust": s["t"]["trust"],
             "energy": float(np.percentile(s["t"]["rms"], 80)), "mixable": not s["why"]} if s["t"] else {})
            for s in self.songs.values()]


def song_info(t):
    n = len(t["beats"]) - 1
    s, e, _ = am.pick_slot(t, t["bpm"] if t["trust"] >= 0.6 else None, False) or (0, n, 0)
    hook = np.interp(np.arange(n), np.arange(len(t["hook"])) + am.PHRASE / 2, t["hook"])
    level = lambda x: np.clip(x / (np.percentile(t["rms"], 99) + 1e-9), 0, 1).round(3)
    return {"title": t["title"], "bpm": t["bpm"], "key": t["key"], "duration": t["duration"], "trust": t["trust"],
            "lines": [[at, words, roman(words)] for at, words in (t.get("famous") or {}).get("lines") or []],  # its lyrics, also in English letters
            "beats": t["beats"].round(5), "phase": np.append(t["phase"], t["phase"][-1]), "slot": [s, e], "gain": am.loudness_gain(t, s, e),
            "rms": level(t["rms"]), "voc": level(t["voc"]), "drum": level(t["drum"]),
            "hook": ((hook - hook.min()) / (np.ptp(hook) + 1e-9)).round(3)}


def pack(stems):
    """Interleave 4 stereo stems as 16-bit audio, preceded by their peaks (one byte per stem every PEAK_HOP samples)."""
    n = len(stems[0])
    pcm, peaks = np.empty((n, 8), np.int16), np.zeros((-(-n // PEAK_HOP), 4), np.uint8)
    for i, y in enumerate(stems):
        pcm[:, 2 * i: 2 * i + 2] = np.clip(y * STEM_SCALE, -32767, 32767)
        top = np.maximum.reduceat(np.abs(y).max(1), np.arange(0, n, PEAK_HOP))
        peaks[:, i] = np.clip(top * 255, 0, 255)
    return peaks.tobytes(), pcm


def song_audio(t):
    x = am.decode(t["path"])
    voc, drums, bass = (am.stem(t["path"], k, len(x)) for k in am.STEMS)
    return pack([voc, drums, bass, x - voc - drums - bass])


def loop_audio(t):
    """Two bars of a song's own drums, cut and levelled the way automix.py layers them. Returns (info, audio)."""
    k, _ = am.best_loop(t)
    x = am.sosfiltfilt(am.LAYER_HP, am.stem(t["path"], "drums", int(t["duration"] * am.SR)), axis=0)
    a, b = max(int((t["beats"][k] - 0.05) * am.SR), 0), int((t["beats"][k + 8] + 0.3) * am.SR)
    y = x[a:b].astype(np.float32)
    rms = np.sqrt((y ** 2).mean()) + 1e-9
    beats = t["beats"][k: k + 9] - a / am.SR
    return {"beats": beats.round(5), "bpm": float(60 / np.diff(beats).mean()), "gain": 10 ** ((am.TARGET_RMS_DB - 9) / 20) / rms}, \
        pack([0 * y, y, 0 * y, 0 * y])


def pads():
    t = np.arange(int(0.25 * am.SR)) / am.SR
    clap = am.noise(len(t), 1000, 3) * sum(np.where(t >= d, np.exp(-(t - d) / 0.012), 0) for d in (0, 0.011, 0.023)) \
        + 0.6 * am.noise(len(t), 1500, 4) * np.exp(-t / 0.07)
    hat = am.noise(len(t), 7000, 5) * np.exp(-t / 0.03)
    # a dhol's two sides: the bass skin glides down after the hit, the thin skin rings short and high
    tone = lambda f, bend, fall, decay: np.sin(2 * np.pi * np.cumsum(f + bend * np.exp(-t / fall)) / am.SR) * np.exp(-t / decay)
    dha = tone(68, 75, 0.035, 0.11) + 0.35 * tone(136, 90, 0.03, 0.05) + 0.12 * am.noise(len(t), 1200, 6) * np.exp(-t / 0.008)
    na = 0.7 * tone(410, 60, 0.01, 0.035) + 0.45 * tone(655, 40, 0.01, 0.025) + 0.3 * am.noise(len(t), 3000, 7) * np.exp(-t / 0.012)
    sounds = {"kick": am.kick_sound(), "snare": am.snare_sound(), "clap": clap, "hat": hat, "impact": am.impact_sound(), "dha": dha, "na": na}
    return {k: (y / np.abs(y).max()).round(4) for k, y in sounds.items()}


def make_plan(lib, want):
    """Turn the window's wishes {order, kinds, slots} into automix.py's plan. Everything in `want` is checked here."""
    ready = {i: s["t"] for i, s in lib.songs.items() if s["t"] and not s["why"]}
    ids = {t["path"]: i for i, t in ready.items()}
    order = am.running_order(list(ready.values()))
    tempo = {ids[t["path"]]: bpm for t, bpm in order}
    if want.get("order") is not None:
        picked = list(dict.fromkeys(i for i in want["order"] if i in ready))
        if want.get("pinned") is not None:  # only the first ones are fixed; every other song that is ready follows in the usual order
            picked = list(dict.fromkeys(picked[: max(int(want["pinned"]), 0)] + [ids[t["path"]] for t, _ in order]))
        order = [(ready[i], tempo[i]) for i in picked]
    if not order:
        raise BadRequest("no songs are ready to mix yet")
    kinds = {ready[i]["path"]: k for i, k in (want.get("kinds") or {}).items() if i in ready and k in KINDS}
    slots = {}
    for i, (s, e) in (want.get("slots") or {}).items():
        if i in ready:
            n, phase = len(ready[i]["beats"]) - 1, ready[i]["phase"]
            on_bar = (lambda b: b % 4 == phase[b]) if tempo[i] else (lambda b: b % 4 == 0)  # same rule as find_slot()
            bar = lambda k, lo, hi: min(filter(on_bar, range(lo, hi + 1)), key=lambda b: abs(b - int(k)))
            s = bar(s, 0, n - 32)
            slots[ready[i]["path"]] = (s, bar(e, s + 16, n - 8))  # 8 beats stay free for the way out
    steps, clock = am.plan(order, kinds, slots)
    out = []
    for i, st in enumerate(steps):
        t = st["t"]
        more = {"id": ids[t["path"]], "title": t["title"], "key": am.shift_key(t["key"], st["shift"]), "own_bpm": t["bpm"],
                "gain": am.loudness_gain(t, st["s"], st["e"]), "clash_out": bool(st.get("clash_out")), "layer": None,
                "can": am.choices(st["bpm"], steps[i + 1]["t"], steps[i + 1]["bpm"]) if i + 1 < len(steps) else [],
                "own": {"slot": t["path"] in slots, "kind": kinds.get(t["path"]) == st["out"]}}
        if st["layer"]:
            beats = am.layer_beats(st)
            more["layer"] = {"id": ids[st["layer"][0]["path"]], "title": st["layer"][0]["title"], "beats": beats,
                             "from": st["take"] + st["e"] - st["s"] - beats}
        out.append({k: v for k, v in st.items() if k != "t"} | more)
    return {"steps": out, "spb": np.diff(clock)}, steps, clock


class Exporter:
    """Renders one mix at a time in the background."""

    def __init__(self):
        self.state = {"running": False}

    def start(self, steps, clock):
        if self.state["running"]:
            raise BadRequest("an export is already running")
        MIXES.mkdir(parents=True, exist_ok=True)
        out = MIXES / time.strftime("automix_%Y-%m-%d_%H%M%S.mp3")
        self.state = {"running": True, "done": 0, "of": len(steps), "file": str(out), "notes": [], "error": ""}
        threading.Thread(target=self.run, args=(steps, clock, out), daemon=True).start()

    def run(self, steps, clock, out):
        step_back()
        try:
            self.state["notes"] = am.render_mix(steps, clock, out, lambda _: self.state.update(done=self.state["done"] + 1))
        except Exception as e:
            print(f"export: {e!r}", file=sys.stderr, flush=True)
            self.state["error"] = str(e)[:200]
        self.state["running"] = False


recordings = set()  # .webm files still being written


def finish_recording(raw):
    mp3 = raw.with_suffix(".mp3")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(raw), "-b:a", "320k", str(mp3)], check=True)
    raw.unlink()  # only once the mp3 is safely there
    recordings.discard(raw)
    return mp3


def handler(lib, exporter, adder, party, port):
    hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def send(self, body, kind="application/json", code=200, extra={}):
            parts = body if isinstance(body, tuple) else (body,)
            self.send_response(code)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(sum(memoryview(p).nbytes for p in parts)))
            self.send_header("Cache-Control", "no-store")
            for k, v in extra.items():
                self.send_header(k, v)
            self.end_headers()
            for p in parts:
                self.wfile.write(memoryview(p).cast("B") if memoryview(p).nbytes else b"")

        def json(self, x, code=200):
            self.send(json.dumps(x, default=lambda o: o.tolist()).encode(), code=code)

        def handle_any(self, route):
            # other websites open in a browser on this computer must not be able to drive this server
            if self.headers.get("Host") not in hosts or self.headers.get("Origin", f"http://{self.headers.get('Host')}") not in {f"http://{h}" for h in hosts}:
                return self.json({"error": "forbidden"}, 403)
            try:
                route(self.path.split("?")[0])
            except (BadRequest, ytmusic.Problem) as e:
                self.json({"error": str(e)}, 400)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except Exception as e:
                print(f"{self.path}: {e!r}", file=sys.stderr, flush=True)
                self.json({"error": f"{type(e).__name__}: {e}"[:300]}, 500)

        def do_GET(self):
            self.handle_any(self.get)

        def do_POST(self):
            self.handle_any(self.post)

        def get(self, path):
            if path in PAGES:
                name, kind = PAGES[path]
                return self.send((APP / name).read_bytes(), f"{kind}; charset=utf-8")
            if path == "/favicon.ico":
                return self.send(b"", "image/x-icon")
            if path == "/songs":
                lib.scan()
                return self.json({"folder": str(lib.folder), "songs": lib.listing(), "export": exporter.state})
            if path == "/adding":
                return self.json(adder.listing())
            if path == "/qr.svg" and party.code:
                return self.send(party.code, "image/svg+xml")
            if path == "/pads":
                return self.json(pads())
            if m := re.fullmatch(r"/(song|audio|loop|loopinfo)/([0-9a-f]{16})", path):
                t = lib.track(m[2])
                if m[1] == "song":
                    return self.json(song_info(t))
                if m[1] == "loopinfo":
                    return self.json(loop_audio(t)[0])
                peaks, pcm = song_audio(t) if m[1] == "audio" else loop_audio(t)[1]
                return self.send((pcm, peaks), "application/octet-stream", extra={"X-Frames": str(len(pcm))})
            self.json({"error": "not found"}, 404)

        def body(self, most):
            n = int(self.headers.get("Content-Length") or 0)
            if not 0 <= n <= most:
                raise BadRequest("too large")
            return self.rfile.read(n)

        def post(self, path):
            if path in ("/find", "/add"):
                try:
                    want = json.loads(self.body(1 << 16))
                    return self.json(adder.find(want["q"]) if path == "/find" else adder.add(want["ids"]))
                except (ValueError, TypeError, KeyError) as e:
                    raise BadRequest(f"bad request: {e}")
            if path == "/guests":
                try:
                    return self.json(party.tell(json.loads(self.body(1 << 20) or b"{}")))
                except (ValueError, TypeError, AttributeError) as e:
                    raise BadRequest(f"bad request: {e}")
            if path in ("/plan", "/export"):
                try:
                    want = json.loads(self.body(1 << 20) or b"{}")
                    out, steps, clock = make_plan(lib, want)
                except (ValueError, TypeError, AttributeError) as e:
                    raise BadRequest(str(e))
                if path == "/plan":
                    return self.json(out)
                exporter.start(steps, clock)
                return self.json(exporter.state)
            # a recording arrives in pieces while you play, so a crash loses seconds, not the set
            if m := re.fullmatch(r"/record/(live_[0-9_-]{8,30})(/end)?", path):
                MIXES.mkdir(parents=True, exist_ok=True)
                raw, piece = MIXES / f"{m[1]}.webm", self.body(64 << 20)
                recordings.add(raw)
                with open(raw, "ab") as f:
                    f.write(piece)
                return self.json({"file": str(finish_recording(raw) if m[2] else raw)})
            self.json({"error": "not found"}, 404)

    return Handler


def serve(folder):
    lib = Library(folder)
    srv = ThreadingHTTPServer(("127.0.0.1", 0), None)
    srv.daemon_threads = True
    exporter = Exporter()
    adder = ytmusic.Adder(lib.folder, lambda: [(s["path"].stem, s["t"]["duration"] if s["t"] else None) for s in list(lib.songs.values())])
    party = guests.Guests(lambda: [(i, s["title"]) for i, s in list(lib.songs.items()) if s["state"] == "ready" and not s["why"]])
    srv.RequestHandlerClass = handler(lib, exporter, adder, party, srv.server_port)

    def leave_with_window():  # app/main.js holds our stdin open; when it goes away, however it dies, so do we
        sys.stdin.buffer.read()
        for raw in list(recordings):
            try:
                finish_recording(raw)
            except Exception as e:  # the .webm stays, and it plays too
                print(f"{raw}: {e!r}", file=sys.stderr, flush=True)
        if exporter.state["running"]:
            for end in (".wav", ".mp3"):
                Path(exporter.state["file"]).with_suffix(end).unlink(missing_ok=True)
        os._exit(0)

    if not sys.stdin.isatty():
        threading.Thread(target=leave_with_window, daemon=True).start()
    print(f"PORT {srv.server_port}", flush=True)
    srv.serve_forever()
