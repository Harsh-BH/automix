"""Run like test_automix.py: every style of build-up, on made-up songs."""
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

import automix
import builds
from automix import SR, TARGET_RMS_DB, plan
from test_automix import fake_song


def test_every_style_fills_its_window():
    with tempfile.TemporaryDirectory() as tmp:
        automix.CACHE, real = Path(tmp) / "cache", automix.CACHE
        try:
            a, b = fake_song(tmp, "a", 120, 0, 128), fake_song(tmp, "b", 124, 6, 160)
            steps, clock = plan([(a, 120), (b, 124)], {a["path"]: "build"})
            hook = b["beats"][steps[1]["s"] + 8]
            b["famous"] = {"lines": [[hook, "kala chashma"], [hook + 3, "else"]]}
            b["title"], b["voc_env"], b["voc"] = "kala chashma", np.full(4000, 0.1), np.full(len(b["voc"]), 0.1)
            assert builds.title_line(b, steps[1]["s"], steps[1]["e"]) is not None
            when = lambda g: np.interp(g, np.arange(len(clock)), clock)
            L = steps[0]["leave"]
            with ThreadPoolExecutor(4) as pool:
                made = dict(zip(builds.STYLES, pool.map(lambda k: builds.render({**steps[0], "style": k}, steps[1], clock), builds.STYLES)))
            for k, (y, start) in made.items():
                assert abs(start / SR - when(L - 32)) < 0.001 and abs((start + len(y)) / SR - when(L)) < 0.001, k
                assert np.isfinite(y).all() and np.abs(y).max() < 2.5, (k, np.abs(y).max())
                db = 20 * np.log10(np.sqrt((y[: len(y) * 5 // 8] ** 2).mean()))
                assert TARGET_RMS_DB - 8 < db < TARGET_RMS_DB + 5, (k, db)  # no hole and no blast before the tricks at the end
        finally:
            automix.CACHE = real


def test_styles_take_turns():
    song = lambda n: {"t": {"title": f"song {n}", "beats": np.arange(400) * 0.5, "voc": np.ones(399)}, "s": 40, "e": 180, "out": "build"}
    steps = [song(n) for n in range(9)]
    builds.pick(steps)
    styles = [s["style"] for s in steps[:-1]]
    assert set(styles) == {"rocket", "tihai", "brake", "roll"}  # no lyrics known: nothing to chant
    assert all(len({*styles[i: i + 3]}) == 3 for i in range(6)), styles


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_") and callable(f):
            f()
            print("ok", name)
