"""Adds songs from YouTube Music: ytmusicapi looks up the titles, yt-dlp downloads the chosen songs into the music folder.

Both run through uv in their own processes, not as dependencies of automix.py: YouTube breaks old versions every few
weeks, and this way each start uses the newest one. No account is used, so only public and unlisted playlists open.
"""
import json
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HOSTS = {"music.youtube.com", "www.youtube.com", "youtube.com", "m.youtube.com", "youtu.be"}
LOOKUP = ["uv", "run", "--no-project", "--with", "ytmusicapi", "python", __file__]
DOWNLOAD = ["uvx", "--from", "yt-dlp[default]@latest", "yt-dlp", "--ignore-config", "--js-runtimes", "node", "--no-playlist",
            "--no-progress", "--no-warnings", "-f", "bestaudio[ext=m4a]/bestaudio", "-x", "-o", "song.%(ext)s"]
MOST = 300  # songs shown from one playlist
LONGEST = 15 * 60  # seconds; longer ones are mixes and loops, and splitting an hour of audio into stems fills the memory
SONG_BYTES = 50e6  # the song plus its stems in the cache
SPARE_BYTES = 1e9


class Problem(Exception):
    """Something the user can read and act on."""


def read_query(text):
    """What was typed: ("song" | "list" | "album", id) for a link, ("search", words) for anything else."""
    text = " ".join(str(text).split())
    if not text or len(text) > 500:
        raise Problem("Paste a YouTube Music link, or type a song name.")
    if not re.match(r"(https?://|(www\.|m\.|music\.)?youtu(be\.com|\.be)/)", text, re.I):
        return "search", text
    try:
        url = urlsplit(text if "://" in text else "https://" + text)
        host = url.hostname
    except ValueError:
        host = None
    if host not in HOSTS:
        raise Problem("That link isn't from YouTube Music or YouTube.")
    args = {k: v[0] for k, v in parse_qs(url.query).items()}
    last = url.path.rstrip("/").split("/")[-1]
    video = last if host == "youtu.be" or "/shorts/" in url.path else args.get("v", "")
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", video):  # a song opened from a playlist carries both ids: it means the song
        return "song", video
    if re.fullmatch(r"[A-Za-z0-9_-]{2,80}", args.get("list", "")):
        return "list", args["list"]
    if re.fullmatch(r"MPREb_[A-Za-z0-9_-]{5,40}", last):
        return "album", last
    raise Problem("That link isn't a song, an album or a playlist.")


def seconds(text):
    """'3:28' -> 208; None if there is no length."""
    return sum(int(p) * 60 ** i for i, p in enumerate(reversed(text.split(":")))) if re.fullmatch(r"\d+(:\d\d)*", text or "") else None


def look_up(kind, value):
    """Runs inside the ytmusicapi process."""
    from ytmusicapi import YTMusic
    yt, total = YTMusic(), 0
    if kind == "search":
        name, found = "", yt.search(value, filter="songs", limit=10)[:10]
    elif kind == "song":
        name, found = "", yt.get_watch_playlist(value, limit=1)["tracks"][:1]
    else:
        r = yt.get_album(value) if kind == "album" else yt.get_playlist(value, limit=MOST)
        name, found, total = r["title"], r["tracks"], r.get("trackCount") or 0
    songs = [{"id": t.get("videoId"), "title": t["title"], "artist": ", ".join(a["name"] for a in t.get("artists") or []),
              "secs": t.get("duration_seconds") or seconds(t.get("duration") or t.get("length")),
              "there": t.get("isAvailable") is not False} for t in found]
    return {"name": name, "songs": songs[:MOST], "more": max(max(total, len(songs)) - MOST, 0)}


def find(text):
    kind, value = read_query(text)
    try:
        r = subprocess.run([*LOOKUP, kind, value], capture_output=True, text=True, timeout=60)
    except subprocess.TimeoutExpired:
        raise Problem("YouTube Music took too long to answer. Try again.")
    if r.returncode:
        print(r.stderr[-1500:], file=sys.stderr, flush=True)
        if "ConnectionError" in r.stderr or "dns error" in r.stderr:
            raise Problem("Can't reach YouTube Music. Is the internet connected?")
        raise Problem({"search": "The search failed. Try again.", "song": "YouTube Music doesn't have that song."}.get(
            kind, "Can't open that playlist. If it's private, set it to Unlisted in YouTube Music. Your Liked songs can't be opened: copy them into a playlist."))
    out = json.loads(r.stdout)
    for s in out["songs"]:
        s["why"] = "Not available" if not s["there"] or not s["id"] or not s["secs"] else "Longer than 15 minutes" if s["secs"] > LONGEST else ""
    return out


def file_name(title):
    """A title as a safe file name (without its ending)."""
    name = re.sub(r'[\x00-\x1f\x7f/\\:*?"<>|]+', " ", title)
    name = " ".join(name.split()).strip(". ")
    return name.encode()[:150].decode(errors="ignore").strip() or "Untitled"


def same(name, secs, owned):
    """Is this song among `owned`, a list of (file name, seconds or None if not known yet)?"""
    return any(file_name(name).casefold() == n.casefold() and (d is None or abs(d - secs) < 4) for n, d in owned)


def download(video, folder, title, artist):
    """Fetch one song into `folder`. The file only gets its real name once it is complete."""
    with tempfile.TemporaryDirectory(prefix="automix-") as tmp:
        try:
            r = subprocess.run([*DOWNLOAD, "-P", tmp, "--", f"https://music.youtube.com/watch?v={video}"],
                               capture_output=True, text=True, timeout=600)
        except subprocess.TimeoutExpired:
            raise Problem("The download took too long")
        got = [p for p in Path(tmp).iterdir() if p.stem == "song"]
        if r.returncode or len(got) != 1:
            why = [x for x in r.stderr.splitlines() if x.startswith("ERROR")] or ["The download failed"]
            raise Problem(re.sub(r"^ERROR: (\[\w+\] [\w-]+: )?", "", why[-1])[:160])
        end = got[0].suffix
        taken = {p.stem.casefold() for p in folder.iterdir()}
        names = [file_name(title), file_name(f"{title} ({artist})"), file_name(f"{title} ({video})")]
        name = next(n for n in names if n.casefold() not in taken or n == names[-1])
        part = folder / f"{name}{end}.part"  # not an audio ending, so automix doesn't read half a song
        try:
            shutil.move(got[0], part)
            part.rename(folder / f"{name}{end}")
        finally:
            part.unlink(missing_ok=True)


class Adder:
    """Downloads the chosen songs one at a time. `owned()` lists the folder's songs as (file name, seconds or None)."""

    def __init__(self, folder, owned):
        self.folder, self.owned = folder, owned
        self.known, self.state, self.todo, self.lock = {}, {}, queue.Queue(), threading.Lock()
        threading.Thread(target=self.work, daemon=True).start()

    def find(self, text):
        out, owned = find(text), self.owned()
        for s in out["songs"]:
            s["have"] = bool(s["secs"]) and same(s["title"], s["secs"], owned)
            if not s["why"]:
                self.known[s["id"]] = s
        return out

    def add(self, ids):
        """Only songs that find() has shown can be added, so nothing here trusts what the window says about them."""
        with self.lock:
            new = [i for i in dict.fromkeys(ids) if i in self.known and self.state.get(i, {}).get("state") not in ("waiting", "downloading", "done")]
            waiting = sum(s["state"] in ("waiting", "downloading") for s in self.state.values())
            need, free = (len(new) + waiting) * SONG_BYTES, shutil.disk_usage(self.folder).free - SPARE_BYTES
            if need > free:
                raise Problem(f"Not enough disk space: {len(new)} songs need about {need / 1e9:.1f} GB and there is room for {max(int(free // SONG_BYTES) - waiting, 0)} songs.")
            for i in new:
                self.state[i] = {"id": i, "title": self.known[i]["title"], "state": "waiting", "why": ""}
                self.todo.put(i)
        return self.listing()

    def listing(self):
        return list(self.state.values())

    def work(self):
        while True:
            i = self.todo.get()
            s, song = self.state[i], self.known[i]
            s["state"] = "downloading"
            try:
                download(i, self.folder, song["title"], song["artist"])
                s["state"] = "done"
            except Exception as e:  # one missing song must not stop the rest
                print(f"{song['title']}: {e!r}", file=sys.stderr, flush=True)
                s.update(state="failed", why=str(e)[:200])


if __name__ == "__main__":
    print(json.dumps(look_up(*sys.argv[1:3])))
