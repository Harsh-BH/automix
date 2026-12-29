#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.12.*"
# dependencies = ["numpy", "scipy", "soundfile", "torch", "torchaudio", "demucs", "beat-this", "safetensors", "huggingface-hub"]
# # ponytail: CPU torch is ~200 MB, the CUDA build is 3+ GB; drop the two tables below to use the GPU
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
# torchaudio = { index = "pytorch-cpu" }
# ///
"""automix: turn a folder of songs into one continuous party mix, the way a DJ would.

Pretrained models do the listening (Beat This! for beats/downbeats, Demucs for vocals, drums and bass).
DJ rules measured from real sets do the mixing (docs/superpowers/specs has the evidence): the speed is held or creeps
up from song to song, each song plays for about 70 s from where its singing starts, and each change is a blend, a
mashup (next singer over this song's beat), a build-up and drop, or an echo-out.

    uv run automix.py ~/Music/Party -o party_mix.mp3
    npm start                                          (the DJ app: live decks, EQ, and this plan to edit)
"""
import argparse
import hashlib
import json
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from itertools import groupby
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.ndimage import maximum_filter1d
from scipy.signal import butter, savgol_filter, sosfilt, sosfiltfilt

import hooks
from sounds import SR, impact_sound, kick_sound, noise, place, snare_sound, sweep  # noqa: F401 (server.py uses them too)

AUDIO_EXT = {".mp3", ".flac", ".m4a", ".wav", ".ogg", ".opus", ".aac"}
CACHE = Path.home() / ".cache" / "automix"
# measured from 5 Bollywood DJ sets lined up with the original songs (55 songs, 44 changes; see the design doc)
STRETCH = (0.95, 1.10)  # they speed songs up by as much as 10% but hardly ever slow one by more than 5%
JUMP = 0.08  # biggest tempo change between two songs that can be glided through; theirs is almost never bigger
SLOT = (50, 105)  # seconds of a song before its transition out (a mashup or build-up adds 8 bars)
SLOT_TARGET = 70
START, START_BY = 12, 80  # seconds into a song where it takes over: usually (tuned on the parts DJs played of 32 songs), and at the latest
LEAD, TAIL = 16, 16  # beats a blend fades in before the bass swap, and out after it
PHRASE = 32  # beats; dance music changes every 8 bars
FAMOUS, CLEAN = 5, 2  # what a slot gains by holding the song's famous part, and loses by cutting a line in two
PICKUP = 4  # beats a line may start before its song takes over, or run on after it hands over
PRE = 0.01  # seconds kept before every beat when cutting, so the kick's attack survives
STEMS = ("vocals", "drums", "bass")
# ways to blend: swap the basses, turn the filter knobs too, or throw the last word into an echo
BLENDS = ("swap", "sweep", "throw")
TARGET_RMS_DB = -15.0
VOC_HOP = 0.05  # seconds per vocal-loudness frame in the cache
BASS_LP = butter(4, 150, "low", fs=SR, output="sos")
LAYER_HP = butter(4, 200, "high", fs=SR, output="sos")
KICK_BAND = butter(2, 160, "low", fs=SR, output="sos")

# Krumhansl-Schmuckler key profiles, index 0 = tonic
KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


# ---------- analysis ----------

def decode(path):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "2", "-ar", str(SR), "-"],
        capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.float32).reshape(-1, 2).copy()


def camelot(tonic, minor):
    """Camelot wheel code: C major = 8B, A minor = 8A."""
    num = ((tonic + 3 * minor) * 7 % 12 + 7) % 12 + 1
    return f"{num}{'A' if minor else 'B'}"


def key_dist(a, b):
    """Steps on the Camelot wheel; 0-1 mixes cleanly."""
    na, nb = int(a[:-1]), int(b[:-1])
    return min((na - nb) % 12, (nb - na) % 12) + (a[-1] != b[-1])


def detect_key(mono):
    # ponytail: global chroma + KS profiles, ~70% right on pop; swap in essentia's KeyExtractor if keys matter more
    n = 16384
    frames = mono[: len(mono) // n * n].reshape(-1, n) * np.hanning(n)
    spec = np.abs(np.fft.rfft(frames, axis=1)).mean(0)
    f = np.fft.rfftfreq(n, 1 / SR)
    band = (f > 60) & (f < 2000)
    pc = np.round(12 * np.log2(f[band] / 440) + 69).astype(int) % 12
    chroma = np.bincount(pc, weights=np.log1p(spec[band]), minlength=12)
    scores = [(np.corrcoef(chroma, np.roll(prof, k))[0, 1], k, minor)
              for minor, prof in ((0, KS_MAJOR), (1, KS_MINOR)) for k in range(12)]
    _, tonic, minor = max(scores)
    return camelot(tonic, minor)


def kick_offset(x, beats):
    """Seconds to shift the tracker's beats so they sit on the kick drum (median over 4-bar blocks)."""
    # a kick's tail swings at ~50 Hz, and in 1 ms steps every swing looks like a new hit: hold the last 25 ms' peak
    hop = SR // 1000
    e = sosfilt(KICK_BAND, x.mean(1)) ** 2
    e = np.sqrt(e[: len(e) // hop * hop].reshape(-1, hop).mean(1))
    e = maximum_filter1d(e, 25, origin=12)
    e = np.log(e + 0.05 * e.max() + 1e-9)
    e = np.maximum(e - np.roll(e, 3), 0)
    offs = []
    for blk in range(0, len(beats) - 16, 16):
        idx = (np.asarray(beats[blk: blk + 16]) * SR / hop).round().astype(int)  # a hop is 0.998 ms, not 1
        fit = [e[np.clip(idx + lag, 0, len(e) - 1)].sum() for lag in range(-40, 41)]
        if max(fit) > 0:
            offs.append(np.argmax(fit) - 40)
    return float(np.median(offs)) / 1000 if offs else 0.0


class Models:
    """Loads torch and the models only when a track isn't cached yet."""

    def __init__(self):
        self._beats = self._sep = None
        import torch
        self.torch = torch
        self.dev = "cuda" if torch.cuda.is_available() else "cpu"

    def beats(self, x):
        if self._beats is None:
            from beat_this.inference import Audio2Beats
            try:
                self._beats = Audio2Beats("final0", device=self.dev)
            except ValueError:
                # the official checkpoint server (cloud.cp.jku.at) goes down; same weights as safetensors on HF
                from huggingface_hub import hf_hub_download
                from safetensors.torch import load_file
                self._beats = Audio2Beats(None, device=self.dev)
                sd = load_file(hf_hub_download("safe-models/beat-this-final0", "model.safetensors"))
                missing, unexpected = self._beats.model.load_state_dict(sd, strict=False)
                # safetensors drops the shared rotary tables; they're fixed at init, not learned
                if unexpected or any(not k.endswith("rotary_embed.freqs") for k in missing):
                    raise RuntimeError(f"beat model mirror mismatch: {missing} {unexpected}")
        return self._beats(x, SR)

    def stems(self, x):
        if self._sep is None:
            import demucs.api
            self._sep = demucs.api.Separator(model="htdemucs", device=self.dev, progress=False)
        wav = self.torch.from_numpy(x.T.copy())
        try:
            _, stems = self._sep.separate_tensor(wav, SR)
        except self.torch.cuda.OutOfMemoryError:
            self._sep.update_parameter(device="cpu")
            _, stems = self._sep.separate_tensor(wav, SR)
        return {k: stems[k].cpu().numpy().T for k in STEMS}


def cache_dir(path):
    path = Path(path)
    st = path.stat()
    return CACHE / hashlib.sha1(f"{path.resolve()}|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()[:16]


def envelope(y):
    hop = int(VOC_HOP * SR)
    m = y.mean(1)[: len(y) // hop * hop].reshape(-1, hop)
    return np.sqrt((m ** 2).mean(1)).round(5).tolist()


def chroma_frames(mono, hop=SR // 10, n=8192):
    """12 pitch-class levels every 0.1 s, for finding the parts of a song that repeat."""
    f = np.fft.rfftfreq(n, 1 / SR)
    band = (f > 80) & (f < 2000)
    pc = np.round(12 * np.log2(f[band] / 440) + 69).astype(int) % 12
    fold = (pc[None] == np.arange(12)[:, None]).astype(float)
    y = np.pad(mono, (n // 2, n))
    win, out = np.hanning(n), []
    for i in range(0, len(mono), hop):
        out.append(fold @ np.abs(np.fft.rfft(y[i: i + n] * win))[band])
    return np.log1p(np.array(out))


def analyze(path, models):
    meta = listen(path, models)
    return {**meta, "famous": hooks.famous(path.stem, meta["duration"], cache_dir(path) / "hook.json", singing(meta["voc_env"]))}


def singing(voc_env):
    """A function that says if anyone sings in the moment after a lyric line is shown."""
    v = np.array(voc_env)
    loud = 0.3 * np.percentile(v, 95)
    return lambda at: v[int((at + 0.3) / VOC_HOP): int((at + 1.8) / VOC_HOP)].sum() > loud * int(1.5 / VOC_HOP)


def listen(path, models):
    d = cache_dir(path)
    meta_f, files = d / "analysis.json", [d / f"{k}.flac" for k in STEMS]
    meta = json.loads(meta_f.read_text()) if meta_f.exists() else {}
    if "chroma" in meta and all(f.exists() for f in files):
        return meta

    def model():
        if models[0] is None:
            models[0] = Models()
        return models[0]

    x = decode(path)
    if "beats_raw" in meta:
        beats, downbeats = np.array(meta["beats_raw"]), np.array(meta["downbeats_raw"])
    else:
        beats, downbeats = (np.asarray(a, float) for a in model().beats(x))
    if not all(f.exists() for f in files):
        d.mkdir(parents=True, exist_ok=True)
        for f, y in zip(files, model().stems(x).values()):
            sf.write(f, np.clip(y, -1, 1), SR, subtype="PCM_16")
    voc, drums, _ = (stem(path, k, len(x)) for k in STEMS)

    mono = x.mean(1)
    tonal = mono - drums.mean(1)
    meta = {
        "path": str(path), "title": path.stem, "duration": len(x) / SR,
        "beats_raw": beats.round(4).tolist(), "downbeats_raw": downbeats.round(4).tolist(),
        "kick_offset": kick_offset(drums, beats),
        "key": detect_key(tonal),
        "voc_env": envelope(voc), "rms_env": envelope(x), "drum_env": envelope(drums),
        "chroma": chroma_frames(tonal).round(2).tolist(),
    }
    hooks.save(meta_f, meta)
    return meta


def stem(path, name, n):
    y = sf.read(cache_dir(path) / f"{name}.flac", dtype="float32")[0][:n]
    return np.pad(y, ((0, n - len(y)), (0, 0)))


def regularize(beats, downbeats):
    """Beat trackers drop to half-time in breakdowns and miss beats in quiet bits; DJ software
    mixes on a steady grid. Fill gaps at the tempo, drop extra beats. Returns the grid and the
    beat numbers the tracker called a bar start."""
    if len(beats) < 8:
        return np.asarray(beats), []
    T = np.median(np.diff(beats))
    grid = [beats[0]]
    for b in beats[1:]:
        gap = b - grid[-1]
        if gap < 0.6 * T:
            continue
        k, base = max(1, round(gap / T)), grid[-1]
        grid += [base + gap * j / k for j in range(1, k + 1)]
    # the tracker works in 20 ms frames; a moving line fit over 17 beats removes that jitter but follows drift
    grid = savgol_filter(grid, 17, 1, mode="interp") if len(grid) >= 17 else np.array(grid)
    grid = grid[grid >= 0]  # the fit can nudge a beat at 0.00 s slightly negative
    return grid, [int(np.abs(grid - d).argmin()) for d in downbeats if np.abs(grid - d).min() < 0.07]


def bar_phase(near, n, switch=8):
    """Which beat (0-3) starts the bar at each beat. Songs do add a half bar midway, but rarely, so changing phase
    has to be worth `switch` downbeats. Also how many downbeats agree with the result (guessing gives ~0.35)."""
    # ponytail: assumes 4/4; a 3/4 or 7/8 song scores low agreement and gets echo-outs only
    votes = np.zeros((n, 4))
    for k in near:
        votes[k, k % 4] += 1
    score, back = votes[0].copy(), np.zeros((n, 4), int)
    for k in range(1, n):
        top = score.argmax()
        move = score[top] - switch > score
        back[k] = np.where(move, top, np.arange(4))
        score = np.where(move, score[top] - switch, score) + votes[k]
    phase = np.zeros(n, int)
    phase[-1] = score.argmax()
    for k in range(n - 1, 0, -1):
        phase[k - 1] = back[k, phase[k]]
    return phase, float(np.mean([phase[k] == k % 4 for k in near])) if near else 0.0


def repetition(c):
    """For each beat, how well the 8 bars from there match their three closest repeats elsewhere in the song."""
    c = c - c.mean(0)
    c = c / (np.linalg.norm(c, axis=1, keepdims=True) + 1e-9)
    b, n = c @ c.T, len(c)
    d = np.full((n, n), -1.0)
    for lag in range(PHRASE, n - PHRASE):
        s = np.concatenate([[0], np.cumsum(np.diagonal(b, lag))])
        m = (s[PHRASE:] - s[:-PHRASE]) / PHRASE
        i = np.arange(len(m))
        d[i, i + lag] = d[i + lag, i] = m
    return np.sort(d, 1)[:, -3:].mean(1)


def zscore(x):
    return (x - x.mean()) / (x.std() + 1e-9)


def fame(meta, beats, hook):
    """How famous each beat is, 0-1: people sing along to the title line and the lines that keep coming back, and replay
    those parts on YouTube. Songs nobody has written about go by `hook`, their sound."""
    known, n = meta.get("famous", {}), len(beats) - 1
    rank = lambda x: np.argsort(np.argsort(x)) / max(len(x) - 1, 1)
    sound = rank(np.r_[hook, np.full(n - len(hook), hook.min())])
    heat, late = sound, 0.15  # lyrics are shown just before they are sung: by -0.1 to 0.45 s in 33 songs
    if known.get("heat"):
        at, v = np.array(known["heat"]).T
        heat = np.interp(beats[:-1], at, v)
        heat = rank(np.where(beats[:-1] < 12, np.minimum(heat, np.median(heat)), heat))  # everyone hears the first seconds
    sung = np.zeros(n)
    for a, b, w in hooks.weigh(meta.get("title", ""), known.get("lines") or []):
        i, j = np.searchsorted(beats, [a + late, b + late])
        sung[i: j] = w
    if not sung.any():
        return 0.7 * heat + 0.3 * sound
    return 0.7 * sung / sung.max() + 0.3 * heat


def prepare(meta):
    """Derive the mixing grid and per-beat features from the cached raw analysis."""
    shift = meta["kick_offset"]
    beats, near = regularize(np.array(meta["beats_raw"]) + shift, np.array(meta["downbeats_raw"]) + shift)
    if len(beats) < 4 * PHRASE:
        return None
    # beats the tracker heard that fit nowhere on the grid: where these pile up it was guessing
    stray = [r for r in np.array(meta["beats_raw"]) + shift if np.abs(beats - r).min() > 0.05]
    # bring every song into 75-150 BPM: people dance to a 180 BPM bhangra track at 90
    bpm = 60 / np.median(np.diff(beats))
    if bpm > 150:
        odd = int(np.median(np.array(near) % 2)) if near else 0
        beats = beats[odd::2]
        near = [(k - odd) // 2 for k in near if (k - odd) % 2 == 0 and k >= odd]
        main = np.bincount(np.array(near) % 4, minlength=4).argmax() if near else 0
        near = [k for k in near if k % 4 == main and k < len(beats)]
    elif bpm < 75:
        beats = np.interp(np.arange(2 * len(beats) - 1) / 2, np.arange(len(beats)), beats)
        near = [2 * k for k in near]

    def per_beat(frames, hop):
        c = np.concatenate([np.zeros((1,) + np.shape(frames)[1:]), np.cumsum(frames, axis=0)])
        i = np.clip((beats / hop).astype(int), 0, len(c) - 1)
        w = np.maximum(np.diff(i), 1)
        return np.diff(c[i], axis=0) / (w[:, None] if c.ndim > 1 else w)

    n = len(beats) - 1
    phase, trust = bar_phase(near, n + 1)
    phase = phase[:n]
    voc, rms, drum = (per_beat(np.array(meta[k]), VOC_HOP) for k in ("voc_env", "rms_env", "drum_env"))
    chroma = per_beat(np.array(meta["chroma"]), 0.1)
    nrg = 20 * np.log10(rms + 1e-4)
    avg = lambda x: np.convolve(x, np.ones(PHRASE) / PHRASE, "valid")
    # a hook is loud, sung and comes back later
    hook = zscore(avg(np.maximum(nrg, np.median(nrg) - 20))) + 0.8 * zscore(avg(voc)) \
        + zscore(repetition(chroma)[: n - PHRASE + 1])
    # a section edge is where the sound changes and nobody is mid-word
    feat = np.c_[zscore(nrg), zscore(voc), 0.5 * (chroma - chroma.mean(0)) / (chroma.std() + 1e-9)]
    c = np.concatenate([np.zeros((1, feat.shape[1])), feat.cumsum(0)])
    i = np.arange(n)
    lo, hi = np.maximum(i - 16, 0), np.minimum(i + 16, n)
    change = np.linalg.norm((c[hi] - c[i]) / np.maximum(hi - i, 1)[:, None]
                            - (c[i] - c[lo]) / np.maximum(i - lo, 1)[:, None], axis=1)
    mid_word = np.minimum(np.minimum(np.roll(voc, 1), voc) / (voc.mean() + 1e-4), 2) * (voc.mean() > 0.01)
    return {**meta, "beats": beats, "phase": phase, "trust": trust, "voc": voc, "rms": rms, "drum": drum,
            "stray": np.histogram(stray, beats)[0] > 0,
            "hook": hook, "fame": fame(meta, beats, hook), "edge": zscore(change) - mid_word, "bpm": float(60 / np.median(np.diff(beats)))}


# ---------- planning ----------

def speeds(songs):
    """The tempo each song plays at, for songs sorted slow to fast: hold one speed or creep up, stretching little."""
    grid = 75 * 1.01 ** np.arange(80)
    step = np.abs(np.log(grid[:, None] / grid))  # [to, from]
    over = np.maximum(step - JUMP, 0)
    jump = np.where(step < 0.005, 0, 0.5 + step / 0.02) + 5 * (over > 0) + (over / 0.03) ** 2
    cost, back = np.zeros(len(grid)), []
    for i, t in enumerate(songs):
        r = grid / t["bpm"]
        fit = np.where((r >= STRETCH[0]) & (r <= STRETCH[1]), (np.log(r) / 0.04) ** 2, np.inf)
        ways = cost + jump if i else np.zeros((len(grid), 1))
        back.append(ways.argmin(1))
        cost = ways.min(1) + fit
    k, out = int(cost.argmin()), []
    for b in back[::-1]:
        out.append(float(grid[k]))
        k = b[k]
    return out[::-1]


def by_key(songs, before=None):
    """Order songs of one speed so neighbours (and the song before) are close on the key wheel: best greedy chain."""
    def chain(first):
        seq, left, cost = [first], [t for t in songs if t is not first], key_dist(before, first["key"]) if before else 0
        while left:
            nxt = min(left, key=lambda t: key_dist(seq[-1]["key"], t["key"]))
            cost += key_dist(seq[-1]["key"], nxt["key"])
            seq.append(nxt)
            left = [t for t in left if t is not nxt]
        return cost, seq
    return min((chain(t) for t in songs), key=lambda c: c[0])[1]


def running_order(tracks):
    """[(song, bpm to play it at)]. Long parties get several climbs of ~40 min instead of one endless one.
    Songs whose bars can't be trusted keep their own timing: bpm None."""
    climbs = max(1, round(len(tracks) * SLOT_TARGET / 60 / 40))
    ts, out = sorted(tracks, key=lambda t: t["bpm"]), []
    for c in range(climbs):
        part = ts[c::climbs]
        good = [t for t in part if t["trust"] >= 0.6]
        runs = [(bpm, [t for t, _ in g]) for bpm, g in groupby(zip(good, speeds(good)), key=lambda p: p[1])]
        runs += [(None, [t]) for t in part if t["trust"] < 0.6]
        for bpm, g in sorted(runs, key=lambda z: z[0] or z[1][0]["bpm"]):
            out += [(t, bpm) for t in by_key(g, out[-1][0]["key"] if out else None)]
    return out


def steady(beats, k, n):
    """True if beats[k..k+n] keep within 25% of their median spacing (no missed/extra beats)."""
    iv = np.diff(beats[k: k + n + 1])
    return len(iv) == n and bool(np.all(np.abs(iv / np.median(iv) - 1) < 0.25))


def breath(t, k, lo, hi):
    """Where a singer can come in or stop near beat k without a word being cut: the quietest moment from lo to hi beats
    away, the nearer the better. Returns (beats from k, how loud the singing still is there; 1 is their usual level)."""
    if "singing" not in t:  # worked out once: find_slot() asks for every bar
        v = np.array(t["voc_env"])
        t["singing"] = np.cumsum(np.r_[0, v]), v[v > 0.15 * np.percentile(v, 95)].mean() if v.mean() >= 0.01 else 0
    (sung, usual), at = t["singing"], np.arange(lo, hi + 0.01, 0.125)
    if not usual:
        return 0.0, 0.0
    i = (np.interp(k + at, np.arange(len(t["beats"])), t["beats"]) / VOC_HOP).astype(int)
    a, b = np.clip([i - 1, i + 2], 0, len(sung) - 1)
    level = (sung[b] - sung[a]) / np.maximum(b - a, 1) * (i < len(sung) - 1) / usual
    j = np.argmin(np.maximum(level, 0.2) + 0.06 * np.abs(at))
    return float(at[j]), float(level[j])


def shift_key(key, semitones):
    return f"{(int(key[:-1]) - 1 + 7 * semitones) % 12 + 1}{key[-1]}"


def pick_slot(t, bpm, land, sung_lead_in=False):
    """find_slot(), remembered: the app plans again after every edit."""
    memo, key = t.setdefault("slots", {}), (bpm, land, sung_lead_in)
    if key not in memo:
        memo[key] = find_slot(t, bpm, land, sung_lead_in)
    return memo[key]


def find_slot(t, bpm, land, sung_lead_in):
    """The part of the song to play: (first beat, last beat, score), on bar lines, ending where a section ends.
    land: the song has to arrive at full strength. sung_lead_in: it needs vocals in the 8 bars before (for a mashup)."""
    beats, phase, hook, edge, voc, stray = (t[k] for k in ("beats", "phase", "hook", "edge", "voc", "stray"))
    n, best = len(beats) - 1, None
    bars = [k for k in range(n) if k % 4 == phase[k]] if bpm else range(0, n, 4)
    secs = 60 / (bpm or t["bpm"])
    # two songs overlap only around each end, so that is where bars must not shift
    even = lambda a, b: not bpm or len(set(phase[max(a, 0): min(b, n)])) == 1
    early = [s for s in bars if beats[s] <= START_BY]
    # quietest bar in a stretch, in dB below the song's loud parts: a dramatic pause sounds like a mistake in a change
    bar = lambda x: np.convolve(x, np.ones(4) / 4, "valid") / np.percentile(t["rms"], 70)
    whole, backing = bar(t["rms"]), bar(np.sqrt(np.maximum(t["rms"] ** 2 - voc ** 2, 0)))
    pause = lambda x, a, b: 20 * np.log10(x[a: b - 3].min() + 1e-4)
    known = np.concatenate([[0], np.cumsum(t["fame"])])
    part = lambda a, b: (known[b] - known[a]) / (b - a)  # how famous beats a to b are
    peak = (known[PHRASE:] - known[:-PHRASE]) / PHRASE
    top = peak.max() + 1e-9
    peak = peak / top
    torn = lambda k, lo, hi: max(breath(t, k, lo, hi)[1] - 0.25, 0)  # singing that has to be cut there
    # nor while it plays or is about to come
    leaving = {e: CLEAN * torn(e, -0.5, PICKUP) + FAMOUS * part(e - 2, min(e + 16, n)) / top for e in bars if e + 8 <= n}
    for starts in (early, bars):
        for s in starts:
            lead = max(s - (PHRASE if sung_lead_in else LEAD), 0)
            if not even(lead, s + 4) or (sung_lead_in and (
                    s < PHRASE or voc[lead: s].mean() < 0.6 * voc.mean())):
                continue
            # ponytail: DJs start ~20 s in; cues like "where the singing starts" found their exact spot no better than that
            weak = min(pause(whole, s, s + 16) + 4, 0)  # theirs come in at full level
            begin = 0.5 * edge[s] - abs(np.log((beats[s] + 1) / START)) + weak / (1 if land else 1.5) \
                + 0.5 * (voc[s: s + 16].mean() - voc[max(s - 16, 0): s + 1].mean()) / (voc.mean() + 1e-4)
            heard = s - PHRASE if sung_lead_in else s  # the beat its singer comes in
            # not halfway through the famous part
            begin -= CLEAN * torn(heard, -min(PICKUP, heard), 0.25) + FAMOUS * part(max(heard - 12, 0), heard + 1) / top
            for e in bars:
                size = e - s
                if not SLOT[0] <= size * secs <= SLOT[1] or e + 8 > n or not even(e - PHRASE, e + TAIL):
                    continue
                if not steady(beats, lead, min(e + TAIL, n) - lead) or stray[lead: e + TAIL].mean() > 0.05:
                    continue
                inner = [hook[min(k, len(hook) - 1)] for k in range(s, e - PHRASE // 2, PHRASE)]
                score = begin + min(pause(backing, e - PHRASE, e) + 8, 0) / 3 + 0.3 * np.mean(inner) \
                    + 0.6 * edge[e] - abs(size * secs - SLOT_TARGET) / 25 + 0.5 * (size % PHRASE == 0) \
                    + FAMOUS * (peak[heard: e - PHRASE + 1].max() + part(heard, e) / top) - leaving[e]
                if best is None or score > best[2]:
                    best = (s, e, float(score))
        if best:
            return best


def loop_roll(t, e):
    """Beat spans for an 8-bar build-up: the most sung bar near the end of the slot, looped 4, 2, 1, 1/2 beats."""
    k = max((e - 4 * j for j in range(1, 5)), key=lambda k: t["voc"][k: k + 4].mean())
    return [(k, k + d) for d, times in ((4, 4), (2, 4), (1, 4), (0.5, 8)) for _ in range(times)]


def close(za, zb):
    """Two songs can overlap if their tempos are near enough to glide from one to the other."""
    return bool(za and zb) and abs(np.log(zb / za)) <= JUMP + 1e-6


def choices(za, b, zb):
    """The kinds of change that can work from a song at tempo za into song b at zb."""
    return (["blend"] if close(za, zb) else []) + (["mashup"] if close(za, zb) and pick_slot(b, zb, True, True) else []) \
        + (["build"] if za and zb else []) + ["echo"]


def plan(order, own_kinds={}, own_slots={}):
    """Decide every transition, then every song's slot, then lay it all on one beat clock.
    own_kinds {path: change after that song} and own_slots {path: (first beat, last beat)} are the user's choices."""
    kinds, shifts, own = [], [0] * len(order), []
    for (a, za), (b, zb) in zip(order, order[1:]):
        own.append(own_kinds.get(a["path"]) in choices(za, b, zb))
        kinds.append(own_kinds[a["path"]] if own[-1] else
                     "blend" if close(za, zb) else "build" if za and zb and zb > za else "echo")
    # mashups go to the best-fitting pairs, never closer than three changes apart
    fits = []
    for i, ((a, za), (b, zb)) in enumerate(zip(order, order[1:])):
        d, s = min((key_dist(a["key"], shift_key(b["key"], s)) + 0.5 * abs(s), s) for s in (0, 1, -1))
        if kinds[i] == "mashup":
            shifts[i + 1] = s
        elif kinds[i] == "blend" and not own[i] and d <= 1.5 and pick_slot(b, zb, True, True):
            fits.append((d, i, s))
    for d, i, s in sorted(fits):
        if all(abs(i - j) >= 3 for j, k in enumerate(kinds) if k == "mashup"):
            kinds[i], shifts[i + 1] = "mashup", s
    # DJs hold the bass back and drop it at about one change in five: spend those on the biggest tempo steps, then on
    # the worst key clashes
    step = lambda i: (abs(np.log(order[i + 1][1] / order[i][1])), key_dist(order[i][0]["key"], order[i + 1][0]["key"]))
    for i in sorted((i for i, k in enumerate(kinds) if k == "blend" and not own[i]), key=step, reverse=True):
        if "build" not in kinds[max(i - 3, 0): i + 4]:
            kinds[i] = "build"

    steps, spb = [], []
    for i, (t, bpm) in enumerate(order):
        kin = kinds[i - 1] if i else "first"
        out = kinds[i] if i < len(kinds) else "last"
        slot = (*own_slots[t["path"]], 0) if t["path"] in own_slots else \
            pick_slot(t, bpm, kin in ("build", "echo", "mashup"), kin == "mashup") or pick_slot(t, bpm, False)
        if slot is None:
            raise ValueError(f"no steady {SLOT[0]} s stretch in {t['title']}; take it out of the folder")
        s, e, _ = slot
        n = len(t["beats"]) - 1
        pre = min({"first": PHRASE, "mashup": PHRASE + PICKUP, "blend": LEAD, "build": PICKUP}.get(kin, 0), s // 4 * 4)
        sing = s - PHRASE if kin == "mashup" else s  # the beat its singer is due
        early = min(PICKUP, pre - (s - sing))
        own = [60 / bpm] * (e - s) if bpm else list(np.diff(t["beats"][s: e + 1]))
        if i == 0:
            spb += [own[0]] * pre
        take = len(spb)
        spb += own
        pieces = [(s - pre, e)]
        if out == "blend":  # glide to the next song's speed while the two overlap
            pieces = [(s - pre, min(e + TAIL, n))]
            spb[-LEAD:] = 60 / np.linspace(bpm, order[i + 1][1], LEAD)
        elif out == "mashup":
            pieces += [(e - PHRASE, min(e + TAIL, n))]
            spb += list(60 / np.linspace(bpm, order[i + 1][1], PHRASE))
        elif out == "build":
            pieces += loop_roll(t, e)
            spb += list(60 / np.linspace(bpm, order[i + 1][1], PHRASE))
        else:  # echo, last: a bar of nothing but echo
            spb += own[-1:] * 4
        steps.append({"t": t, "bpm": bpm, "in": kin, "out": out, "s": s, "e": e, "start": take - pre, "take": take,
                      "leave": len(spb), "pieces": pieces, "tail": min(TAIL, n - e), "shift": shifts[i], "layer": None,
                      "sing_in": breath(t, sing, -early, 0.25)[0] if kin in ("blend", "mashup", "build") else 0,
                      # a blend plays on past e; a mashup loops there, so its singer has to stop before
                      "sing_out": breath(t, e, *((-0.5, min(PICKUP, n - e)) if out == "blend" else (-PICKUP, 0)))[0]
                      if out in ("blend", "mashup") else 0,
                      "clash": bool(i) and key_dist(order[i - 1][0]["key"], shift_key(t["key"], shifts[i])) > 2})
    blends = 0
    for a, b in zip(steps, steps[1:]):
        a["clash_out"] = b["clash"]
        if a["out"] == "blend":
            a["style"] = b["came"] = BLENDS[blends % len(BLENDS)]
            blends += 1
    import builds  # it needs this module first
    builds.pick(steps)
    add_layers(steps)
    clock = 0.5 + np.concatenate([[0], np.cumsum(spb + [spb[-1]] * 2 * PHRASE)])
    return steps, clock


def best_loop(t):
    """The 2 bars with the steadiest drums and least singing: (first beat, how strong the drums are)."""
    ks = [k for k in range(PHRASE, len(t["phase"]) - PHRASE) if k % 4 == t["phase"][k]]
    k = max(ks, key=lambda k: t["drum"][k: k + 8].min() - 2 * t["voc"][k: k + 8].mean())
    return k, float(t["drum"][k: k + 8].mean() / (t["rms"].mean() + 1e-9))


def layer_beats(st):
    """How long a drum layer plays before its song hands over."""
    return min(2 * PHRASE, (st["e"] - st["s"]) // 2) // 8 * 8


def loudness_gain(t, s, e):
    return 10 ** (TARGET_RMS_DB / 20) / np.sqrt((t["rms"][s:e] ** 2).mean())


def add_layers(steps):
    """Put a real drum loop from one song under the last hook of the third of songs with the weakest drums."""
    good = [s for s in steps if s["bpm"]]
    share = lambda s: s["t"]["drum"][s["s"]: s["e"]].mean() / s["t"]["rms"][s["s"]: s["e"]].mean()
    bank = [(s["t"], *best_loop(s["t"])) for s in good]
    used = []  # the best loop fits half the set: pass it around so nobody hears the same two bars all night
    for s in sorted(good, key=share)[: len(steps) // 3]:
        near = [(q, t, k) for t, k, q in bank if t is not s["t"] and abs(s["bpm"] / t["bpm"] - 1) <= 0.12]
        if near:
            _, t, k = max(near, key=lambda b: b[0] / (1 + used.count(b[1]["title"])))
            used.append(t["title"])
            s["layer"] = (t, k)


# ---------- rendering ----------

def splice(x, beats, pieces):
    """Cut beat spans out of x and butt them together (5 ms crossfades). Returns the audio and, for every whole
    beat inside, its sample position and its beat count from the start."""
    at = lambda k: np.interp(k, np.arange(len(beats)), beats) - PRE
    xf, total = SR // 200, sum(round((at(b) - at(a)) * SR) for a, b in pieces)
    out, pos, src, cnt, g = np.zeros((total + xf + 8, x.shape[1]), np.float32), 0, [], [], 0.0
    fade = np.linspace(0, 1, xf, dtype=np.float32)[:, None]
    for i, (a, b) in enumerate(pieces):
        i0, n = max(round(at(a) * SR), 0), round((at(b) - at(a)) * SR)
        seg = x[i0: i0 + n + xf].copy()
        if i:
            seg[:xf] *= fade
        if len(seg) == n + xf:
            seg[-xf:] *= fade[::-1]
        out[pos: pos + len(seg)] += seg
        for k in np.arange(a, b, 1.0):
            src.append(pos + (at(k) - at(a) + PRE) * SR)
            cnt.append(g + k - a)
        pos, g = pos + n, g + b - a
    return out[:pos], np.array(src + [pos + PRE * SR]), np.array(cnt + [g])


def stretch(y, src, out, shift=0):
    """Rubber Band time map: sample src[i] of y lands on sample out[i]."""
    with tempfile.TemporaryDirectory() as tmp:
        fi, fo, fm = (Path(tmp) / n for n in ("in.wav", "out.wav", "map.txt"))
        sf.write(fi, y, SR, subtype="FLOAT")
        rows = [(round(a), round(b)) for a, b in zip(src, out) if 0 < a < len(y)]
        fm.write_text("".join(f"{a} {b}\n" for a, b in rows))
        total = out[-1] + (len(y) - src[-1])
        cmd = ["rubberband", "-q", "-3", "-M", str(fm), "-D", f"{total / SR:.6f}"]
        subprocess.run(cmd + (["-p", str(shift)] if shift else []) + [str(fi), str(fo)], check=True, capture_output=True)
        return sf.read(fo, dtype="float32", always_2d=True)[0]


def render_track(st, clock):
    """One song's part of the mix: (audio, start sample, seconds its beats miss the clock by)."""
    t, beats = st["t"], st["t"]["beats"]
    x = decode(t["path"])
    src = np.hstack([x] + [stem(t["path"], k, len(x)) for k in STEMS])
    pieces = st["pieces"][:1] if st["out"] == "build" else st["pieces"]
    y, src_pos, cnt = splice(src, beats, pieces)
    del x, src
    when = lambda g: np.interp(g, np.arange(len(clock)), clock)  # global beat -> seconds
    t0 = when(st["start"]) - PRE
    y = stretch(y, src_pos, (when(st["start"] + cnt) - t0) * SR, st["shift"])
    mix, voc, drums, bass = (y[:, i: i + 2] for i in (0, 2, 4, 6))
    u = np.interp(t0 + np.arange(len(y)) / SR, clock, np.arange(len(clock))).astype(np.float32)
    up = lambda a, b: np.sin(np.clip((u - a) / (b - a), 0, 1) * np.pi / 2)
    down = lambda a, b: np.cos(np.clip((u - a) / (b - a), 0, 1) * np.pi / 2)
    T, L = st["take"], st["leave"]
    sing, hush = T + st["sing_in"], L + st["sing_out"]  # between two lines, not on the bar line
    g_oth, g_voc, g_drm, g_bas = (np.ones(len(y), np.float32) for _ in range(4))
    lows = np.ones(len(y), np.float32)  # everything under 150 Hz: one song owns it at a time

    if st["in"] == "blend":
        lows *= up(T - 0.125, T + 0.125)
        g_bas *= up(T - 0.125, T + 0.125)
        g_voc *= up(sing - 0.25, sing)
        g_drm *= 0.8 * up(T - LEAD, T - LEAD / 2) + 0.2 * up(T - 0.125, T)
        # clashing keys: only the drums come in early
        g_oth *= up(T - 1, T) if st["clash"] else 0.7 * up(T - LEAD, T - 4) + 0.3 * up(T - 0.125, T)
    elif st["in"] == "mashup":  # the new singer over the old song
        for g in (lows, g_bas, g_drm, g_oth):
            g *= up(T - 0.125, T + 0.125)
        g_voc *= up(sing - PHRASE - 0.25, sing - PHRASE)
    elif st["in"] == "build":  # the first words may come in over the last beats of the build-up
        for g in (lows, g_bas, g_drm, g_oth):
            g *= up(T - 0.02, T)
        g_voc *= up(sing - 0.05, sing)
    elif st["in"] == "first":
        g_all = up(st["start"], st["start"] + 2)
        for g in (g_oth, g_voc, g_drm, g_bas):
            g *= g_all
    style = st.get("style")
    if st["out"] in ("blend", "mashup"):
        n = st["tail"]  # some songs end sooner
        lows *= down(L - 0.125, L + 0.125)
        g_bas *= down(L - 0.125, L + 0.125)
        g_voc *= down(hush - 0.25, hush + 0.5) if st["out"] == "blend" else down(hush - PHRASE - 0.25, hush - PHRASE + 0.25)
        g_oth *= down(L, L + (n // 4 if st["clash_out"] or style == "throw" else n))
        g_drm *= down(L + n // 4, L + n)
    elif st["out"] == "build":  # builds.py takes over from here
        for g in (lows, g_oth, g_voc, g_drm, g_bas):
            g *= down(L - PHRASE - 0.02, L - PHRASE + 0.02)

    s, e = st["s"], st["e"]
    gain = loudness_gain(t, s, e)
    # with all gains at 1 this is exactly the original song, so stem artefacts only exist inside transitions
    out = mix * g_oth[:, None] + voc * (g_voc - g_oth)[:, None] + drums * (g_drm - g_oth)[:, None] \
        + bass * (g_bas - g_oth)[:, None]
    if lows.min() < 1:
        out = out - sosfiltfilt(BASS_LP, out, axis=0) * (1 - lows)[:, None]
    out = (out * gain).astype(np.float32)
    at = lambda g: int(np.clip((when(g) - t0) * SR, 0, len(out)))
    if st["out"] == "blend" and style == "sweep":
        i, j = at(L - LEAD), at(L + st["tail"])
        out[i:j] = sweep(out[i:j], [0, 80, 200, 450, 900, 1600])
        out[j:] *= 0  # it has faded out by now
    if st.get("came") == "sweep":
        i, j = at(T - LEAD), at(T)
        out[i:j] = sweep(out[i:j], [350, 600, 1100, 2200, 5000, 0], "low")
    if st["out"] == "blend" and style == "throw":
        i, j = at(hush - 1), at(hush)
        word = sosfiltfilt(LAYER_HP, voc[i:j] * g_voc[i:j, None], axis=0) * gain * np.hanning(j - i)[:, None] ** 0.3
        out = np.pad(out, ((0, max(at(L) + 7 * (j - i) - len(out), 0)), (0, 0)))
        for k in range(1, 8):  # three quarters of a beat apart, so the repeats dance around the new song's beat
            m = i + int(0.75 * k * (j - i))
            seg = word[: max(len(out) - m, 0)]
            out[m: m + len(seg)] += (0.65 ** k * seg).astype(np.float32)

    if st["layer"]:
        lt, k = st["layer"]
        n = layer_beats(st) // 8
        g0 = T + (e - s) - 8 * n
        ld = stem(lt["path"], "drums", int(lt["duration"] * SR))
        ly, lp, lc = splice(ld, lt["beats"], [(k, k + 8)] * n)
        l0 = when(g0) - PRE
        ly = sosfiltfilt(LAYER_HP, stretch(ly, lp, (when(g0 + lc) - l0) * SR), axis=0)
        ly *= 10 ** ((TARGET_RMS_DB - 9) / 20) / (np.sqrt((ly ** 2).mean()) + 1e-9)
        i = int((l0 - t0) * SR)
        m = min(len(ly), len(out) - i)
        fade = np.minimum(1, np.minimum(np.arange(m), m - np.arange(m)) / (SR / 4))[:, None]
        out[i: i + m] += (ly[:m] * fade).astype(np.float32)

    sec = lambda g: (when(g) - t0) * SR
    if st["out"] in ("echo", "last"):
        a, b = int(sec(L - 5)), min(int(sec(L - 4)), len(out))
        tail = out[a:b] - sosfiltfilt(BASS_LP, out[a:b], axis=0)
        tail = tail * np.minimum(1, np.minimum(np.arange(b - a), b - a - np.arange(b - a)) / (SR / 200))[:, None]
        out[b - SR // 200: b] *= np.linspace(1, 0, min(SR // 200, b))[:, None]
        out = np.pad(out[:b], ((0, int(sec(L + 4)) - b), (0, 0)))
        for j in range(1, 8):
            i = int(sec(L - 5 + j))
            m = min(len(tail), len(out) - i)
            out[i: i + m] += (0.62 ** j * tail[:m]).astype(np.float32)
    if st["in"] in ("build", "echo"):
        k = SR // 500
        out[:k] *= np.linspace(0, 1, k)[:, None]
    if st["in"] == "build":
        place(out, impact_sound(), sec(T), 0.45)

    grid = when(np.arange(T, T + e - s)) - t0
    hits = drums if drums.std() > 0.2 * bass.std() else drums + bass  # a laid-back bass player is not an error
    return out.astype(np.float32), int(round(t0 * SR)), kick_offset(hits, grid)


def limit(y, t=0.7, ceil=0.89):
    """Soft knee above t, never past -1 dBFS so the MP3 encoder's overshoot doesn't clip."""
    a = np.abs(y)
    return np.where(a > t, np.sign(y) * (t + (ceil - t) * np.tanh((a - t) / (ceil - t))), y)


class Writer:
    """Streams the mix to disk: everything before the newest track's start is final."""

    def __init__(self, path):
        self.f = sf.SoundFile(path, "w", SR, 2, "PCM_16")
        self.buf, self.t0 = np.zeros((0, 2), np.float32), 0

    def _grow(self, n):
        if n > len(self.buf):
            self.buf = np.vstack([self.buf, np.zeros((n - len(self.buf), 2), np.float32)])

    def add(self, y, start):
        n = start - self.t0
        self._grow(n)
        self.f.write(limit(self.buf[:n]))
        self.buf, self.t0 = self.buf[n:], start
        self._grow(len(y))
        self.buf[: len(y)] += y

    def close(self):
        self.f.write(limit(self.buf))
        self.f.close()


def check_mix(path, steps, clock):
    """Listen back to the rendered file: silent gaps outside echo-outs and build-ups, and clipping."""
    hop, lv, peak = SR // 20, [], 0.0
    for b in sf.blocks(path, hop):
        lv.append(np.sqrt((b ** 2).mean()))
        peak = max(peak, float(np.abs(b).max()))
    quiet, bad, run = np.array(lv) < 10 ** (-45 / 20), [], 0
    calm = [(clock[s["leave"] - pause], clock[s["leave"]]) for s in steps if (pause := {"echo": 5, "build": 13}.get(s["out"]))]
    for i, q in enumerate(quiet[: int(clock[steps[-1]["leave"] - 4] * 20)]):
        run = run + 1 if q else 0
        at = i / 20
        if run == 7 and at > 1 and not any(a <= at <= b for a, b in calm):
            bad.append(f"silence at {int(at) // 60:02d}:{int(at) % 60:02d}")
    return bad + (["clipping"] if peak >= 0.999 else [])


def render_mix(steps, clock, out, say=print):
    """Render a plan to an mp3 and its tracklist; say() gets a line per finished song. Returns the problems found."""
    import builds
    wav, lines, notes = out.with_suffix(".wav"), [], []
    w = Writer(wav)
    with ThreadPoolExecutor(3) as pool:  # ponytail: 3 songs at a time keeps it under ~3 GB of RAM
        for c in range(0, len(steps), 3):
            # a build-up starts after its song and before the next one, so it goes to disk between the two
            extra = [pool.submit(builds.render, a, b, clock) if a["out"] == "build" else None
                     for a, b in zip(steps[c: c + 3], steps[c + 1: c + 4] + [None])]
            for st, (y, start, miss), more in zip(steps[c: c + 3], pool.map(lambda s: render_track(s, clock), steps[c: c + 3]), extra):
                w.add(y, max(start, 0))
                if more:
                    w.add(*more.result())
                t, at, secs = st["t"], int(clock[st["take"]]), clock[st["leave"]] - clock[st["take"]]
                speed = f"{100 * (st['bpm'] / t['bpm'] - 1):+.0f}%" if st["bpm"] else "own speed"
                lines.append(f"{at // 60:02d}:{at % 60:02d}  {t['title']}  ({secs:.0f} s from "
                             f"{int(t['beats'][st['s']]) // 60}:{int(t['beats'][st['s']]) % 60:02d}, "
                             f"{st['bpm'] or t['bpm']:.0f} BPM {speed}, {shift_key(t['key'], st['shift'])}, in: {st['in']}"
                             + (f", drums from {st['layer'][0]['title']}" if st["layer"] else "") + ")")
                say(lines[-1])
                if st["bpm"] and abs(miss) > 0.02:
                    notes.append(f"{t['title']}: beats are {1000 * miss:+.0f} ms off the clock")
    w.close()
    notes += check_mix(wav, steps, clock)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(wav), "-b:a", "320k", str(out)], check=True)
    wav.unlink()
    out.with_suffix(".txt").write_text("\n".join(lines) + "\n")
    return notes


def songs_in(folder):
    return sorted(p for p in Path(folder).expanduser().rglob("*") if p.suffix.lower() in AUDIO_EXT)


def mixable(t):
    """None if the song can be mixed, otherwise why not."""
    if t is None or not pick_slot(t, t["bpm"] if t["trust"] >= 0.6 else None, False):
        return f"no steady {SLOT[0]} seconds to mix"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("music_dir", type=Path)
    ap.add_argument("-o", "--out", type=Path, default=Path("party_mix.mp3"))
    ap.add_argument("--app", action="store_true", help="serve the DJ app instead (npm start does this for you)")
    args = ap.parse_args()
    if args.app:
        import server
        return server.serve(args.music_dir)
    files = [p for p in songs_in(args.music_dir) if p.resolve() != args.out.resolve()]
    if len(files) < 2:
        sys.exit(f"need at least 2 songs in {args.music_dir}, found {len(files)}")

    models, tracks, notes = [None], [], []
    for i, p in enumerate(files, 1):
        print(f"[{i}/{len(files)}] analyzing {p.name}", flush=True)
        t = prepare(analyze(p, models))
        if why := mixable(t):
            notes.append(f"left out {p.stem}: {why}")
            continue
        if t["trust"] < 0.6:
            notes.append(f"{p.stem}: unsure where its bars start, so it only gets echo-outs")
        tracks.append(t)
    if len(tracks) < 2:
        sys.exit("\n".join(notes + ["fewer than 2 songs can be mixed"]))

    notes += render_mix(*plan(running_order(tracks)), args.out, lambda line: print(line, flush=True))
    print("\n".join(["check: " + n for n in notes] or ["check: no problems found"]))
    print(f"done: {args.out} (tracklist in {args.out.with_suffix('.txt')})")


if __name__ == "__main__":
    main()
