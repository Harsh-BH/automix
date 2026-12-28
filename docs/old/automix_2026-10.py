#!/usr/bin/env python3
"""automix: turn a folder of songs into one continuous, beat-matched party mix.

Pretrained models do the listening (Beat This! for beats/downbeats, Demucs for vocals).
Plain DJ rules do the mixing: order by tempo and key, leave each song on a phrase boundary
where the singer is quiet, land the next song's beats on the current song's beats, swap the
bass on a downbeat and hand the vocals over so two singers never overlap. Tempos too far apart
to beatmatch get an echo-out instead.

    automix.py ~/Music/Party -o party_mix.mp3
"""
import argparse
import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import butter, savgol_filter, sosfiltfilt

SR = 44100
AUDIO_EXT = {".mp3", ".flac", ".m4a", ".wav", ".ogg", ".opus", ".aac"}
CACHE = Path.home() / ".cache" / "automix"
MAX_STRETCH = 0.08  # beatmatch only within ±8% tempo, like a DJ's pitch fader
PHRASE_BARS = 8
RAMP_BEATS = 32  # after a blend, glide back to the song's own tempo over 8 bars
TARGET_RMS_DB = -14.0
VOC_HOP = 0.05  # seconds per vocal-loudness frame in the cache
BASS_LP = butter(4, 150, "low", fs=SR, output="sos")
KICK_BAND = butter(4, [40, 150], "band", fs=SR, output="sos")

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
    hop = SR // 1000
    e = sosfiltfilt(KICK_BAND, x.mean(1)) ** 2
    e = np.log1p(1e4 * e[: len(e) // hop * hop].reshape(-1, hop).mean(1))
    e = np.maximum(np.diff(e, prepend=e[0]), 0)
    offs = []
    for blk in range(0, len(beats) - 16, 16):
        idx = (beats[blk: blk + 16] * 1000).astype(int)
        offs.append(np.argmax([e[np.clip(idx + lag, 0, len(e) - 1)].sum() for lag in range(-40, 41)]) - 40)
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

    def vocals(self, x):
        if self._sep is None:
            import demucs.api
            self._sep = demucs.api.Separator(model="htdemucs", device=self.dev, progress=False)
        wav = self.torch.from_numpy(x.T.copy())
        try:
            _, stems = self._sep.separate_tensor(wav, SR)
        except self.torch.cuda.OutOfMemoryError:
            self._sep.update_parameter(device="cpu")
            _, stems = self._sep.separate_tensor(wav, SR)
        return stems["vocals"].cpu().numpy().T


def cache_dir(path):
    path = Path(path)
    st = path.stat()
    return CACHE / hashlib.sha1(f"{path.resolve()}|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()[:16]


def analyze(path, models):
    d = cache_dir(path)
    meta_f, voc_f = d / "analysis.json", d / "vocals.flac"
    if meta_f.exists() and voc_f.exists():
        meta = json.loads(meta_f.read_text())
        if "rms_env" in meta:
            return meta
    if models[0] is None:
        models[0] = Models()
    m = models[0]
    x = decode(path)
    beats, downbeats = (np.asarray(a, float) for a in m.beats(x))
    if voc_f.exists():
        vocals = sf.read(voc_f, dtype="float32")[0]
    else:
        vocals = m.vocals(x)
        d.mkdir(parents=True, exist_ok=True)
        sf.write(voc_f, np.clip(vocals, -1, 1), SR, subtype="PCM_16")

    mono = x.mean(1)
    frame = mono[: len(mono) // SR * SR].reshape(-1, SR)
    frame_rms = np.sqrt((frame ** 2).mean(1))
    loud = frame_rms[frame_rms > 10 ** (-50 / 20)]
    hop = int(VOC_HOP * SR)
    v = vocals.mean(1)[: len(vocals) // hop * hop].reshape(-1, hop)
    mf = mono[: len(mono) // hop * hop].reshape(-1, hop)
    meta = {
        "path": str(path), "title": path.stem, "duration": len(x) / SR,
        "beats_raw": beats.round(4).tolist(), "downbeats_raw": downbeats.round(4).tolist(),
        "kick_offset": kick_offset(x, beats),
        "key": detect_key(mono),
        "rms_db": float(20 * np.log10(np.sqrt((loud ** 2).mean()) if len(loud) else 1e-3)),
        "voc_env": np.sqrt((v ** 2).mean(1)).round(5).tolist(),
        "rms_env": np.sqrt((mf ** 2).mean(1)).round(5).tolist(),
    }
    meta_f.write_text(json.dumps(meta))
    return meta


def regularize(beats, downbeats):
    """Beat trackers drop to half-time in breakdowns and miss beats in quiet bits; DJ software
    mixes on a steady grid. Fill gaps at the tempo, drop extra beats, lay bars on every 4th beat
    and keep the bar starts the tracker agrees with."""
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
    # ponytail: one global 4/4 bar phase; songs that drop/add a beat mid-way lose bars after it (confirmed-only keeps them out)
    near = [np.abs(grid - d).argmin() for d in downbeats if np.abs(grid - d).min() < 0.07]
    if not near:
        return grid, []
    phase = np.bincount(np.array(near) % 4, minlength=4).argmax()
    confirmed = set(near)
    return grid, [k for k in range(phase, len(grid), 4) if k in confirmed]


def prepare(meta):
    """Derive the mixing grid and per-beat vocal loudness from the cached raw analysis."""
    shift = meta["kick_offset"]
    beats, db = regularize(np.array(meta["beats_raw"]) + shift, np.array(meta["downbeats_raw"]) + shift)
    def per_beat(frames):
        c = np.concatenate([[0], np.cumsum(frames)])
        idx = np.clip((beats / VOC_HOP).astype(int), 0, len(c) - 1)
        return np.diff(c[idx]) / np.maximum(np.diff(idx), 1)

    nrg = 20 * np.log10(per_beat(meta["rms_env"]) + 1e-6)
    return {**meta, "beats": beats.tolist(), "downbeat_idx": db, "voc": per_beat(meta["voc_env"]).tolist(),
            "nrg": nrg.tolist(),
            "bpm": float(60 / np.median(np.diff(beats))) if len(beats) > 1 else 0.0}


# ---------- planning ----------

def order(tracks):
    """Greedy set: start slow, step to the closest tempo/key, prefer going up in tempo."""
    left = sorted(tracks, key=lambda t: t["bpm"])
    seq = [left.pop(0)]
    while left:
        a = seq[-1]

        def cost(b):
            r = np.log(b["bpm"] / a["bpm"])
            return abs(r) * (10 if r < 0 else 5) + 0.3 * key_dist(a["key"], b["key"])

        seq.append(left.pop(left.index(min(left, key=cost))))
    return seq


def steady(beats, k, n):
    """True if beats[k..k+n] keep within 25% of their median spacing (no missed/extra beats)."""
    if n == 0:
        return True
    iv = np.diff(beats[k: k + n + 1])
    return len(iv) == n and bool(np.all(np.abs(iv / np.median(iv) - 1) < 0.25))


def full_energy(t, k0, k1):
    """Music in beats k0..k1 isn't a fade-out or a sparse intro (within 4 dB of the song's typical level)."""
    nrg = np.array(t["nrg"])
    return nrg[max(k0, 0):k1].mean() >= np.median(nrg) - 4


def pick_in(t, kind):
    """Blends start at the intro (made for mixing); an echo slams in, so skip a quiet intro to the first full phrase."""
    db = t["downbeat_idx"]
    if kind == "blend":
        return db[0]
    early = [k for k in db if (k - db[0]) % (4 * PHRASE_BARS) == 0 and k < 0.4 * len(t["beats"])]
    return next((k for k in early if full_energy(t, k, k + 16)), db[0])


def pick_out(t, k_min, need):
    """Mix-out downbeat: a phrase start late in the song, with the singer quiet where we fade them.
    need=0 means an echo-out, which has to happen while the song is still at full energy."""
    beats, db, voc = np.array(t["beats"]), t["downbeat_idx"], np.array(t["voc"])
    cands = [k for k in db
             if (k - db[0]) % (4 * PHRASE_BARS) == 0 and k >= k_min and k + max(need, 8) < len(beats)
             and steady(beats, k, need) and (need or full_energy(t, k - 8, k))]
    if not cands:
        return None
    lo = (lambda k: (k + need // 2 - 4, k + need)) if need else (lambda k: (k, k + 8))
    mean_voc = voc.mean() + 1e-9
    return min(cands, key=lambda k: voc[slice(*lo(k))].mean() / mean_voc - 0.5 * k / len(beats))


def plan(seq, bars):
    n_blend = 4 * bars  # ponytail: assumes 4/4; 3/4 or 7/8 songs will blend off-bar
    steps = [{"k_in": 0, "src_start": 0.0, "in": "first"}]
    for i, (a, b) in enumerate(zip(seq, seq[1:])):
        pa, beats_a = steps[i], a["beats"]
        k_min = max(int(0.5 * len(beats_a)), pa["k_in"] + (n_blend + RAMP_BEATS if pa["in"] == "blend" else 0))
        close = abs(b["bpm"] / a["bpm"] - 1) <= MAX_STRETCH
        can_blend = close and steady(np.array(b["beats"]), pick_in(b, "blend"), n_blend + RAMP_BEATS)
        k_out = pick_out(a, k_min, n_blend) if can_blend else None
        kind = "blend" if k_out is not None else "echo"
        if k_out is None:
            k_out = pick_out(a, k_min, 0)
        if k_out is None:
            k_out = a["downbeat_idx"][-1]
        kb = pick_in(b, kind)
        pa.update(k_out=k_out, out=kind)
        steps.append({"k_in": kb, "src_start": b["beats"][kb], "in": kind})
    steps[-1].update(k_out=None, out="last")
    return steps


# ---------- rendering ----------

def blend_points(a_out, b_src, ramp):
    """Time map landing B's beats on A's beats (a_out, output clock), then gliding back to B's own tempo.
    b_src: B's beat times from its mix-in downbeat, source clock starting at 0."""
    n = len(a_out) - 1
    src, out = list(b_src[: n + 1]), list(a_out - a_out[0])
    s0 = (out[-1] - out[-2]) / (src[-1] - src[-2])
    for j in range(1, ramp + 1):
        if n + j >= len(b_src):
            break
        src.append(b_src[n + j])
        out.append(out[-1] + (b_src[n + j] - b_src[n + j - 1]) * (s0 + (1 - s0) * j / ramp))
    return np.array(src), np.array(out)


def stretch(y, src_pts, out_pts, out_len):
    with tempfile.TemporaryDirectory() as tmp:
        fi, fo, fm = (Path(tmp) / n for n in ("in.wav", "out.wav", "map.txt"))
        sf.write(fi, y, SR, subtype="FLOAT")
        fm.write_text("".join(f"{round(s * SR)} {round(o * SR)}\n" for s, o in zip(src_pts[:-1], out_pts[:-1])))
        subprocess.run(["rubberband", "-q", "-3", "-M", str(fm), "-D", f"{out_len:.6f}", str(fi), str(fo)],
                       check=True, capture_output=True)
        return sf.read(fo, dtype="float32")[0]


def ramp(t, t0, t1, up):
    u = np.clip((t - t0) / max(t1 - t0, 1e-6), 0, 1)
    return np.sin(u * np.pi / 2) if up else np.cos(u * np.pi / 2)


def render_track(t, step, prev, n_blend):
    """Returns (audio, global start second, global output time of every beat)."""
    beats = np.array(t["beats"])
    k_in, k_out = step["k_in"], step["k_out"]
    src_start = step["src_start"]
    src_end = beats[k_out + (n_blend if step["out"] == "blend" else 0)] if k_out is not None else t["duration"]
    if step["in"] == "blend":
        a_out, ka = prev
        t_start = a_out[ka]
        sp, op = blend_points(a_out[ka: ka + n_blend + 1], beats[k_in:] - src_start, RAMP_BEATS)
    else:
        t_start = prev[0][prev[1]] if prev else 0.0
        sp, op = np.array([0.0]), np.array([0.0])
    src_len = src_end - src_start
    sp, op = np.append(sp, src_len), np.append(op, op[-1] + src_len - sp[-1])
    out_beats = t_start + np.interp(beats - src_start, sp, op)

    x = decode(t["path"])
    v = sf.read(cache_dir(t["path"]) / "vocals.flac", dtype="float32")[0][: len(x)]
    v = np.pad(v, ((0, len(x) - len(v)), (0, 0)))
    s0, s1 = int(src_start * SR), int(src_end * SR)
    acc, voc = x[s0:s1] - v[s0:s1], v[s0:s1]
    if step["in"] == "blend":
        y = stretch(np.hstack([acc, voc]), sp, op, op[-1])
        acc, voc = y[:, :2], y[:, 2:]
    low = sosfiltfilt(BASS_LP, acc, axis=0).astype(np.float32)
    tl = np.arange(len(acc)) / SR
    g_acc, g_voc, bass_cut = np.ones(len(tl)), np.ones(len(tl)), np.zeros(len(tl))

    def local(k):
        return out_beats[k] - t_start

    if step["in"] == "blend":
        th, beat = local(k_in + n_blend // 2), local(k_in + 1) - local(k_in)
        g_acc *= ramp(tl, 0, th, up=True)
        g_voc *= ramp(tl, th, th + 4 * beat, up=True)
        bass_cut = np.maximum(bass_cut, 1 - ramp(tl, th - beat / 8, th + beat / 8, up=True))
    else:
        g_acc *= ramp(tl, 0, 0.01, up=True)
        g_voc *= ramp(tl, 0, 0.01, up=True)
    if step["out"] == "blend":
        th, t1 = local(k_out + n_blend // 2), local(k_out + n_blend)
        beat = local(k_out + 1) - local(k_out)
        g_acc *= ramp(tl, th, t1, up=False)
        g_voc *= ramp(tl, th - 4 * beat, th, up=False)
        bass_cut = np.maximum(bass_cut, ramp(tl, th - beat / 8, th + beat / 8, up=True))
    elif step["out"] == "echo":
        g_acc *= ramp(tl, tl[-1] - 0.01, tl[-1], up=False)
        g_voc *= ramp(tl, tl[-1] - 0.01, tl[-1], up=False)

    gain = 10 ** ((TARGET_RMS_DB - t["rms_db"]) / 20)
    y = ((acc - low * bass_cut[:, None]) * g_acc[:, None] + voc * g_voc[:, None]) * gain
    if step["out"] == "echo":
        # echo out: feed the last beat (bass removed) into a half-beat feedback delay and let it ring
        beat = local(k_out) - local(k_out - 1)
        seg = ((acc - low) + voc)[-int(beat * SR):] * gain
        d = int(beat * SR / 2)
        y = np.pad(y, ((0, d * 8), (0, 0)))
        for r in range(1, 9):
            y[len(y) - d * 8 - len(seg) + r * d: len(y) - d * 8 + r * d] += seg * 0.55 ** r
    return y.astype(np.float32), t_start, out_beats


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


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("music_dir", type=Path)
    ap.add_argument("-o", "--out", type=Path, default=Path("party_mix.mp3"))
    ap.add_argument("--bars", type=int, default=16, help="length of a blend in bars (default 16)")
    args = ap.parse_args()
    files = sorted(p for p in args.music_dir.expanduser().rglob("*")
                   if p.suffix.lower() in AUDIO_EXT and p.resolve() != args.out.resolve())
    if len(files) < 2:
        sys.exit(f"need at least 2 songs in {args.music_dir}, found {len(files)}")

    models, tracks = [None], []
    for i, p in enumerate(files, 1):
        print(f"[{i}/{len(files)}] analyzing {p.name}", flush=True)
        t = prepare(analyze(p, models))
        if len(t["beats"]) < 4 * args.bars + RAMP_BEATS or not t["downbeat_idx"]:
            print(f"   skipped: not enough steady beats to mix", flush=True)
            continue
        tracks.append(t)

    seq = order(tracks)
    steps = plan(seq, args.bars)
    n_blend = 4 * args.bars
    wav = args.out.with_suffix(".wav")
    w, prev, lines = Writer(wav), None, []
    for t, step in zip(seq, steps):
        y, t_start, out_beats = render_track(t, step, prev, n_blend)
        w.add(y, int(round(t_start * SR)))
        prev = (out_beats, step["k_out"]) if step["k_out"] is not None else None
        mm, ss = divmod(int(t_start), 60)
        lines.append(f"{mm:02d}:{ss:02d}  {t['title']}  ({t['bpm']:.0f} BPM, {t['key']}, in: {step['in']})")
        print(lines[-1], flush=True)
    w.close()
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(wav), "-b:a", "320k", str(args.out)], check=True)
    wav.unlink()
    args.out.with_suffix(".txt").write_text("\n".join(lines) + "\n")
    print(f"done: {args.out} (tracklist in {args.out.with_suffix('.txt')})")


if __name__ == "__main__":
    main()