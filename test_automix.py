import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import soundfile as sf

import automix
from automix import (JUMP, PHRASE, PICKUP, PRE, SLOT, SR, START_BY, STRETCH, bar_phase, breath, camelot, detect_key, key_dist,
                     find_slot, kick_offset, kick_sound, loop_roll, plan, prepare, regularize, render_track, running_order,
                     shift_key, speeds, splice)


def chord(*freqs, secs=8):
    t = np.arange(secs * SR) / SR
    return sum(np.sin(2 * np.pi * f * t) for f in freqs).astype(np.float32)


def test_camelot():
    assert camelot(0, 0) == "8B"  # C major
    assert camelot(9, 1) == "8A"  # A minor
    assert camelot(4, 1) == "9A"  # E minor
    assert camelot(7, 0) == "9B"  # G major
    assert key_dist("8A", "9A") == 1 and key_dist("8A", "8B") == 1 and key_dist("1A", "12A") == 1
    assert key_dist("8A", "2A") == 6


def test_detect_key():
    assert detect_key(chord(130.81, 261.63, 329.63, 392.00)) == "8B"  # C E G
    assert detect_key(chord(110.00, 220.00, 261.63, 329.63)) == "8A"  # A C E


def test_shift_key():
    assert shift_key("8B", 1) == camelot(1, 0) and shift_key("8A", -1) == camelot(8, 1)  # C to C#, A minor to G# minor


def test_kick_offset_finds_late_kicks():
    beats, y, k = 0.5 + np.arange(64) * 0.5, np.zeros((34 * SR, 2), np.float32), kick_sound()
    for b in beats:
        i = int((b + 0.015) * SR)
        y[i: i + len(k)] += k[:, None]
    assert abs(kick_offset(y, beats) - 0.015) <= 0.006


def test_speeds_hold_or_creep_up():
    playlist = [80, 92, 100, 120, 126, 129.6, 130, 131]
    v = np.array(speeds([{"bpm": b} for b in playlist]))
    assert all(STRETCH[0] <= x / b <= STRETCH[1] for x, b in zip(v, playlist))
    steps = np.log(v[1:] / v[:-1])
    assert (steps >= 0).all() and (steps > JUMP + 1e-6).sum() == 1  # only 100 to 120 is too far to glide
    assert len(set(speeds([{"bpm": b} for b in (126, 128, 130, 131)]))) == 1  # close songs share one speed
    order = running_order([{"bpm": b, "trust": tr, "key": "8A"} for b, tr in ((90, 1), (100, 0.4), (92, 1))])
    assert [bpm is None for _, bpm in order] == [False, False, True]  # unsure where its bars are: keeps its own timing


def test_bar_phase_follows_a_shift_and_spots_guessing():
    near = list(range(0, 200, 4)) + list(range(201, 400, 4))  # the song gains a beat halfway
    phase, trust = bar_phase(near, 400)
    assert phase[50] == 0 and phase[350] == 1 and trust > 0.9
    assert bar_phase(list(np.random.default_rng(0).integers(0, 400, 120)), 400)[1] < 0.6


def test_splice_counts_beats_through_loops():
    beats = np.arange(100) * 0.5 + 1
    pieces = [(8, 16), (12, 16), (12, 12.5), (12, 12.5)]
    y, pos, cnt = splice(np.ones((60 * SR, 2), np.float32), beats, pieces)
    assert abs(len(y) / SR - 13 * 0.5) < 1e-3 and np.all(np.diff(pos) > 0)
    assert np.allclose(pos / SR - PRE, cnt * 0.5, atol=1e-3)  # steady song: position is just beats x 0.5 s
    assert sum(b - a for a, b in loop_roll({"voc": np.ones(200)}, 100)) == PHRASE


def fake_song(folder, name, bpm, tonic, hook_at):
    """Kick on every beat, a chord, and a louder 'sung' hook; stems and analysis written like analyze() would."""
    n, secs = 360, 360 * 60 / bpm
    beats, x = 0.5 + np.arange(n) * 60 / bpm, np.zeros((int((secs + 1) * SR), 2), np.float32)
    drums, voc, k = x.copy(), x.copy(), kick_sound()
    for b in beats:
        i = int(b * SR)
        drums[i: i + len(k)] += 0.5 * k[: len(drums) - i, None]
    t = np.arange(len(x)) / SR
    a, b = (np.searchsorted(t, beats[h]) for h in (hook_at, hook_at + 96))
    voc[a:b] = 0.2 * np.sin(2 * np.pi * 440 * 2 ** (tonic / 12) * t[a:b])[:, None]
    x = drums + voc + (0.05 * np.sin(2 * np.pi * 220 * 2 ** (tonic / 12) * t))[:, None].astype(np.float32)
    path = Path(folder) / f"{name}.wav"
    sf.write(path, x, SR)
    d = automix.cache_dir(path)
    d.mkdir(parents=True)
    for stem, y in (("vocals", voc), ("drums", drums), ("bass", 0 * x)):
        sf.write(d / f"{stem}.flac", y, SR)
    return prepare({
        "path": str(path), "title": name, "duration": len(x) / SR, "beats_raw": beats, "downbeats_raw": beats[::4],
        "kick_offset": 0.0, "key": camelot(tonic, 0), "voc_env": automix.envelope(voc), "rms_env": automix.envelope(x),
        "drum_env": automix.envelope(drums), "chroma": automix.chroma_frames(x.mean(1))})


def test_whole_mix_stays_on_the_clock():
    with tempfile.TemporaryDirectory() as tmp:
        automix.CACHE, real = Path(tmp) / "cache", automix.CACHE
        try:
            with ThreadPoolExecutor(4) as pool:
                songs = list(pool.map(lambda a: fake_song(tmp, *a), [
                    ("a", 120, 0, 128), ("b", 124, 6, 160), ("c", 126, 6, 128), ("d", 148, 0, 128)]))
            steps, clock = plan(running_order(songs))
            assert [s["out"] for s in steps][-2:] == ["build", "last"]  # 126 to 148 needs a build-up
            assert all(s["t"]["beats"][s["s"]] <= START_BY for s in steps)
            for a, b in zip(steps, steps[1:]):
                assert a["leave"] == b["take"]  # one song hands over exactly where the next takes over
                assert SLOT[0] <= clock[a["leave"]] - clock[a["take"]] <= SLOT[1] + PHRASE * 60 / 110
            with ThreadPoolExecutor(4) as pool:
                rendered = list(pool.map(lambda s: render_track(s, clock), steps))
            for s, (y, start, miss) in zip(steps, rendered):
                assert abs(miss) <= 0.01, (s["t"]["title"], miss)
                assert np.isfinite(y).all() and np.abs(y).max() < 3
        finally:
            automix.CACHE = real


def test_no_word_is_cut_when_singers_change():
    v = np.full(2000, 0.001)
    v[int(38.9 / 0.05): int(41.8 / 0.05)] = 0.2  # a line from 38.9 s to 41.8 s
    v[int(60 / 0.05): int(70.7 / 0.05)] = 0.2
    t = {"beats": np.arange(200) * 0.5, "voc_env": v}
    at, loud = breath(t, 80, -PICKUP, 0.25)  # the song takes over at 40 s, in the middle of that line
    assert loud < 0.05 and 38 <= 40 + at * 0.5 <= 38.9
    at, loud = breath(t, 140, -0.5, PICKUP)  # it hands over at 70 s, just before the last word ends
    assert loud < 0.05 and 70.7 <= 70 + at * 0.5 <= 71.2
    assert abs(breath(t, 100, -PICKUP, 0.25)[0]) < 0.01  # nobody is singing: right on the bar line


def test_slot_plays_the_whole_hook():
    beats, rng = 0.5 + np.arange(480) * 0.5, np.random.default_rng(0)
    frames = {k: rng.uniform(0.1, 0.12, 4820) for k in ("voc_env", "rms_env", "drum_env")}
    song = {"beats_raw": beats, "downbeats_raw": beats[::4], "kick_offset": 0.0, "title": "Kala Chashma",
            "chroma": rng.uniform(0, 1, (2410, 12)), **frames}
    verse = [[t + 0.5, f"verse {chr(97 + t // 4 % 26) * 3}"] for t in range(4, 236, 4)]
    for first in (52, 84, 100):  # the hook is sung for 16 s from here
        lines = [[t, "tenu kala chashma"] if first <= t < first + 16 else [t, w] for t, w in verse]
        s, e, _ = find_slot(prepare({**song, "famous": {"heat": [], "lines": lines}}), 120, False, False)
        assert beats[s] <= first + 1 and beats[e] >= first + 16, (first, beats[s], beats[e])


def test_slot_avoids_beats_the_tracker_guessed():
    rng = np.random.default_rng(0)
    beats = 0.5 + np.arange(400) * 0.5
    doubles = beats[40:140:3] + 0.09  # from 20 s to 70 s it hears two beats where there is one
    frames = {k: rng.uniform(0.1, 0.2, 4020) for k in ("voc_env", "rms_env", "drum_env")}
    t = prepare({"beats_raw": np.sort(np.r_[beats, doubles]), "downbeats_raw": beats[::4], "kick_offset": 0.0,
                 "chroma": rng.uniform(0, 1, (2010, 12)), **frames})
    s, e, _ = find_slot(t, 120, False, False)
    assert t["stray"].sum() > 25 and t["stray"][s: e].mean() <= 0.06


def test_regularize_fills_half_time_and_drops_extras():
    true = 1.0 + np.arange(200) * 0.5  # 120 BPM, bars start on beat 0
    raw = np.r_[true[:40], true[40:80:2], true[80:120], true[119] + 0.13, true[120:]]  # half-time + an extra hit
    raw = np.delete(raw, 130)  # one plain missed beat too (index 100 is the extra beat)
    grid, db = regularize(raw, true[::4][5:])  # tracker found bar starts after the intro
    assert len(grid) == len(true) and np.allclose(grid, true, atol=1e-6)
    assert db == list(range(20, 200, 4))


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
