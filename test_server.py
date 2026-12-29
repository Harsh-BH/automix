"""The app's wishes go through make_plan(): nonsense is ignored, and edits during a set never move what already played."""
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import numpy as np

import automix
import server
from test_automix import fake_song


def test_edits_are_checked_and_the_past_stays_put():
    with tempfile.TemporaryDirectory() as tmp:
        automix.CACHE, real = Path(tmp) / "cache", automix.CACHE
        try:
            with ThreadPoolExecutor(4) as pool:
                songs = list(pool.map(lambda a: fake_song(tmp, *a), [
                    ("a", 120, 0, 128), ("b", 124, 6, 160), ("c", 126, 6, 128), ("d", 148, 0, 128)]))
        finally:
            automix.CACHE = real
        lib = SimpleNamespace(songs={t["title"]: {"t": t, "why": ""} for t in songs})
        ids = lambda p: [s["id"] for s in p["steps"]]
        first = server.make_plan(lib, {})[0]
        assert sorted(ids(first)) == ["a", "b", "c", "d"] and len(first["spb"]) >= first["steps"][-1]["leave"]

        assert server.song_info({**songs[0], "famous": {"lines": [[1.5, "ला ला"]]}})["lines"] == [[1.5, "ला ला", "La la"]] and server.song_info({**songs[0], "famous": {}})["lines"] == []
        odd = server.make_plan(lib, {"order": ["d", "nope", "a", "d"], "kinds": {"d": "wobble", "zzz": "echo"}, "slots": {"a": [-50, 99999]}})[0]
        assert ids(odd) == ["d", "a"] and odd["steps"][0]["out"] in odd["steps"][0]["can"]
        late = ids(server.make_plan(lib, {"order": ["d", "a", "c"], "pinned": 2})[0])  # b became ready during the set
        assert late == ["d", "a", *[i for i in ids(first) if i in "bc"]], late
        n = len(songs[0]["beats"]) - 1
        assert 0 <= odd["steps"][1]["s"] < odd["steps"][1]["e"] <= n - 8 and odd["steps"][1]["s"] % 4 == 0
        for bad in ({"slots": {"a": "xy"}}, {"order": 5}):
            try:
                server.make_plan(lib, bad)
                assert False, bad
            except (ValueError, TypeError):
                pass

        # what ui.js sends mid-set: songs 0 and 1 pinned as they were, the rest swapped, song 1 cut short
        a, b, *rest = first["steps"]
        pins = {"order": [a["id"], b["id"], *reversed([s["id"] for s in rest])], "kinds": {a["id"]: a["out"]},
                "slots": {a["id"]: [a["s"], a["e"]], b["id"]: [b["s"], b["e"] - 32]}}
        live = server.make_plan(lib, pins)[0]
        for old, new in zip((a, b), live["steps"]):
            assert all(old[k] == new[k] for k in ("id", "start", "take", "s", "bpm", "shift", "in"))
        assert live["steps"][0]["pieces"] == a["pieces"] and np.allclose(live["spb"][: b["take"] + 8], first["spb"][: b["take"] + 8])


if __name__ == "__main__":
    test_edits_are_checked_and_the_past_stays_put()
    print("ok test_edits_are_checked_and_the_past_stays_put")
