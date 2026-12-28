"""Links are read correctly, names are safe, and nothing half-downloaded or already owned lands in the folder. Needs no internet."""
import subprocess
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

import ytmusic
from ytmusic import Adder, Problem, file_name, read_query, same, seconds


def refused(f, *a):
    try:
        f(*a)
    except Problem as e:
        return str(e)
    raise AssertionError(f"{a} was accepted")


def test_links():
    v, p = "NPdgPZ0u3zQ", "PLMT1u81EaOi2g9E3yhRhKmkECtjdGo53a"
    for text, want in {
        f"https://music.youtube.com/watch?v={v}&si=abc": ("song", v),
        f"https://music.youtube.com/watch?v={v}&list=RDAMVM{v}": ("song", v),
        f"https://youtu.be/{v}?t=3": ("song", v),
        f"music.youtube.com/watch?v={v}": ("song", v),
        f"https://music.youtube.com/playlist?list={p}&si=x": ("list", p),
        "https://music.youtube.com/browse/MPREb_sFEu09HmDBb": ("album", "MPREb_sFEu09HmDBb"),
        "  gal  mitthi mitthi ": ("search", "gal mitthi mitthi"),
        "--exec rm": ("search", "--exec rm"),
    }.items():
        assert read_query(text) == want, text
    for bad in ("", "x" * 501, "https://evil.example/watch?v=" + v, "https://music.youtube.com.evil.example/watch?v=" + v,
                "https://music.youtube.com/watch?v=--exec", "https://music.youtube.com/", "https://[bad/watch?v=" + v):
        refused(read_query, bad)


def test_names():
    assert file_name("../../etc/passwd") == "etc passwd" and file_name("AC/DC: Live?") == "AC DC Live" and file_name("...") == "Untitled"
    assert file_name("PAPPU CAN'T DANCE") == "PAPPU CAN'T DANCE" and len(file_name("गल मिट्ठी " * 40).encode()) <= 150
    assert seconds("3:28") == 208 and seconds("1:00:01") == 3601 and seconds(None) is None and seconds("live") is None
    owned = [("DARLING", 208.09), ("New One", None)]
    assert same("Darling", 209, owned) and not same("Darling", 85, owned) and same("New one", 100, owned)


def test_downloads():
    """A stand-in for yt-dlp: good songs land under a free name, a bad one is reported and the queue goes on."""
    def fake(cmd, **_):
        if cmd[-1].endswith("bad"):
            return SimpleNamespace(returncode=1, stderr="ERROR: [youtube] bad: This video is unavailable")
        Path(cmd[cmd.index("-P") + 1], "song.m4a").write_bytes(b"x")
        return SimpleNamespace(returncode=0, stderr="")

    real, ytmusic.subprocess.run = subprocess.run, fake
    try:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "Darling.opus").write_bytes(b"mine")
            a = Adder(folder, lambda: [])
            a.known = {i: {"title": t, "artist": who} for i, t, who in (("bad", "Gone", "X"), ("one", "Darling", "Deezy"), ("two", "Its Magic", "Y"))}
            a.add(["bad", "one", "two", "two", "never-shown"])
            until = time.time() + 5
            while time.time() < until and any(s["state"] in ("waiting", "downloading") for s in a.listing()):
                time.sleep(0.01)
            assert [(s["id"], s["state"]) for s in a.listing()] == [("bad", "failed"), ("one", "done"), ("two", "done")]
            assert a.listing()[0]["why"] == "This video is unavailable"
            assert sorted(p.name for p in folder.iterdir()) == ["Darling (Deezy).m4a", "Darling.opus", "Its Magic.m4a"]
            assert (folder / "Darling.opus").read_bytes() == b"mine"

            a.todo.put = lambda i: None
            a.known |= {str(n): {"title": str(n), "artist": ""} for n in range(10 ** 5)}
            assert "disk space" in refused(a.add, [str(n) for n in range(10 ** 5)])
    finally:
        ytmusic.subprocess.run = real


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            f()
            print("ok", name)
