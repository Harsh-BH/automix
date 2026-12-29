"""Build-ups: the 8 bars between two songs, made from both of them. Every style is a function (B) -> audio of that window.

chant   the next song's title line, chopped shorter and shorter over this song's drums
rocket  this song's loop climbs an octave with a siren, triplet snares and an air horn
tihai   a dhol phrase played three times so that its last stroke is the drop, as in Indian classical rhythm
fake    everything stops, the next singer has the hook alone, then the drop
brake   the record grinds to a halt, then the next song's own drums kick in
roll    this song's most sung bar looped 4, 2, 1, 1/2 beats under a rising filter
"""
import hashlib

import numpy as np
import soundfile as sf

import automix as am
import hooks
from sounds import (SR, clap_sound, dhol_high, dhol_low, horn_sound, impact_sound, kick_sound, noise, place, siren_sound,
                    snare_sound, sweep)

N = am.PHRASE
STYLES = ("chant", "rocket", "tihai", "fake", "brake", "roll")
RISE = [40, 150, 350, 700, 1200, 1800]  # Hz, the high-pass filter's way up


def title_line(t, s, e):
    """The beat where the song's title line, or its most repeated line, first starts in the part we play. None if unknown."""
    lines = hooks.weigh(t["title"], t.get("famous", {}).get("lines") or [])
    top = max((w for *_, w in lines), default=0)
    for a, b, w in lines:
        k = float(np.interp(a + 0.15, t["beats"], np.arange(len(t["beats"]))))
        if w >= max(0.6 * top, 0.3) and s - am.PICKUP <= k < e - 8 and k > 1:
            k += am.breath(t, k, -0.75, 0.5)[0]
            if t["voc"][int(k): int(k) + 3].mean() > 0.5 * t["voc"].mean():
                return k
    return None


def pick(steps):
    """Give every build-up a style: the ones used least so far, and otherwise always the same one for the same two songs."""
    used = []
    for a, b in zip(steps, steps[1:]):
        if a["out"] != "build":
            continue
        can = [k for k in STYLES if k not in ("chant", "fake") or title_line(b["t"], b["s"], b["e"]) is not None]
        first = int(hashlib.sha1((a["t"]["title"] + b["t"]["title"]).encode()).hexdigest(), 16)
        a["style"] = min(can, key=lambda k: (used.count(k), k in used[-2:], (STYLES.index(k) + first) % len(STYLES)))
        used.append(a["style"])


class Build:
    """The window of a build-up: beat 0 is where song a stops, beat N is the drop into song b."""

    def __init__(self, a, b, clock):
        self.a, self.b, self.first = a, b, a["leave"] - N
        self.when = lambda g: np.interp(self.first + np.asarray(g, float), np.arange(len(clock)), clock)
        self.t0 = float(self.when(0))
        self.len = int((self.when(N) - self.t0) * SR)
        self.beat = self.len / N
        self.out = np.zeros((self.len, 2), np.float32)

    def at(self, g):
        return (self.when(g) - self.t0) * SR

    def grab(self, st, stems, pieces, g):
        """Beat spans of a song's stems, in time with the window from beat g on, at that song's level."""
        t, beats = st["t"], st["t"]["beats"]
        i = max(int((np.interp(min(a for a, _ in pieces), np.arange(len(beats)), beats) - 1) * SR), 0)
        n = int((np.interp(max(b for _, b in pieces), np.arange(len(beats)), beats) + 1) * SR) - i
        y = am.decode(t["path"])[i: i + n] if stems == "all" else \
            sum(sf.read(am.cache_dir(t["path"]) / f"{k}.flac", n, i, dtype="float32", always_2d=True)[0] for k in stems)
        y, src, cnt = am.splice(y, beats - i / SR, pieces)
        start = self.when(g) - am.PRE
        y = am.stretch(y, src, (self.when(g + cnt) - start) * SR, st["shift"]) * am.loudness_gain(t, st["s"], st["e"])
        i, out = int((start - self.t0) * SR), np.zeros_like(self.out)
        y, i = y[max(-i, 0):], max(i, 0)
        m = min(len(y), len(out) - i)
        out[i: i + m] = y[:m]
        return out

    def hit(self, sound, beats, level):
        for g, v in zip(beats, np.broadcast_to(level, len(beats))):
            place(self.out, sound, self.at(g), v)

    def quiet(self, y, a, b):
        """Silence y from beat a to beat b, without a click."""
        i, j, f = int(self.at(a)), int(self.at(b)), SR // 200
        i0 = max(i - f, 0)
        y[i0: i] *= np.linspace(1, 0, i - i0)[:, None]
        y[i: j] = 0

    def echo(self, y, wet):
        """Half-beat echoes, more of them as `wet` (per sample) rises."""
        d, dry = int(self.beat / 2), y.copy()
        for j in (1, 2, 3):
            y[j * d:] += (0.55 ** j * wet[: -j * d, None] * dry[: -j * d]).astype(np.float32)

    def level(self, y, lo, hi, most=4):
        """Hold y at a loudness that grows from lo to hi dB (against a song's level), at most `most` times louder."""
        d, h = int(self.beat), 64
        now = np.sqrt(np.convolve((y ** 2).mean(1)[::h], np.ones(d // h) / (d // h), "same") + 1e-9)
        want = 10 ** ((am.TARGET_RMS_DB + np.linspace(lo, hi, len(now))) / 20)
        y *= np.interp(np.arange(len(y)), np.arange(len(now)) * h, np.clip(want / now, 0.4, most))[:, None].astype(np.float32)

    def riser(self, a, b, level):
        i, j = int(self.at(a)), min(int(self.at(b)), self.len)
        y = noise(j - i, 2500) * np.linspace(0, 1, j - i) ** 2
        self.out[i:j] += (level * y / np.abs(y).max())[:, None].astype(np.float32)

    def snares(self, plan, lo=0.15, hi=0.5):
        """plan: (from beat, to beat, hits per beat)"""
        for a, b, per in plan:
            g = np.arange(a, b - 1e-6, 1 / per)
            self.hit(snare_sound(), g, lo + (hi - lo) * g / N)


def shorter(a, spans):
    """[(4, 2), (2, 4)]: two loops of the 4 beats from a, then four of the first 2."""
    return [(a, a + d) for d, times in spans for _ in range(times)]


def sung_bar(st):
    e = st["e"]
    return max((e - 4 * j for j in range(1, 5)), key=lambda k: st["t"]["voc"][k: k + 4].mean())


def roll(B):
    y = B.grab(B.a, "all", shorter(sung_bar(B.a), ((4, 4), (2, 4), (1, 4), (0.5, 8))), 0)
    y = sweep(y, RISE)
    B.echo(y, np.linspace(0, 1, B.len))
    B.level(y, -4, -1)
    B.out += y
    B.riser(0, N, 0.12)
    B.hit(kick_sound(), range(16), 0.5)
    B.snares([(8, 16, 1), (16, 24, 2), (24, 31, 4)])
    return B.out


def chant(B):
    h = title_line(B.b["t"], B.b["s"], B.b["e"])
    words = B.grab(B.b, ("vocals",), shorter(h, ((4, 4), (2, 4), (1, 4), (0.5, 6))), 0)
    B.quiet(words, 31, N)
    B.echo(words, np.linspace(0.2, 0.9, B.len))
    B.level(words, -6, -2)
    e = B.a["e"]
    drums = sweep(B.grab(B.a, ("drums",), [(e - 8, e)] * 3, 0), [40, 60, 120, 300, 900, 1800])
    B.out += words + 0.8 * drums
    B.hit(kick_sound(), range(24), 0.45)
    B.hit(clap_sound(), [g for g in range(24) if g % 2], 0.35)
    B.hit(clap_sound(), np.arange(24, 28, 0.5), 0.35)
    B.hit(clap_sound(), np.arange(28, 31, 0.25), np.linspace(0.3, 0.5, 12))
    B.riser(8, 31, 0.12)
    return B.out


def rocket(B):
    e = B.a["e"]
    y = B.grab(B.a, "all", shorter(e - 4, ((4, 4), (2, 4), (1, 4), (0.5, 6))), 0)
    for g in range(8, 31):  # a semitone every other beat: read each beat faster and wrap around
        i, j = int(B.at(g)), int(B.at(g + 1))
        n, r = j - i, 2 ** ((g - 7) / 2 / 12)
        p = (np.arange(n) * r) % n
        edge = np.clip(np.minimum(p, n - p) / 130, 0, 1)[:, None]
        y[i:j] = y[i:j][p.astype(int)] * edge
    y = sweep(y, RISE)
    B.quiet(y, 31, N)
    B.echo(y, np.linspace(0, 0.8, B.len))
    B.level(y, -5, -1)
    B.out += y
    i, j = int(B.at(8)), int(B.at(31))
    B.out[i:j] += (0.10 * siren_sound(j - i) * np.linspace(0, 1, j - i))[:, None].astype(np.float32)
    B.hit(kick_sound(), range(16), 0.5)
    B.snares([(8, 16, 1), (16, 22, 2), (22, 27, 3), (27, 31, 6)])
    B.hit(horn_sound(0.12), [28, 28.5], 0.22)
    B.hit(horn_sound(B.beat * 1.7 / SR), [29], 0.24)
    return B.out


def tihai(B):
    e = B.a["e"]
    y = B.grab(B.a, "all", [(e - 8, e - 4)] * 3 + [(e - 4, e - 2)] * 2, 0)
    y = sweep(y, [30, 30, 60, 200, 200])
    B.level(y, -3, -3, 2)
    low, high = [], []
    for bar in range(0, 16, 4):  # chaal, the bhangra groove
        low += [bar + g for g in (0, 1.5, 2, 3.5)]
        high += [bar + g for g in (0.5, 1, 1.25, 2.5, 3, 3.25)]
    for start in (16, 22, 28):  # three times 4 beats and a last stroke; the third last stroke is the drop
        low += [start + g for g in (0, 1, 2, 3, 3.5)] + ([start + 4] if start < 28 else [])
        high += [start + g for g in (0.5, 0.75, 1.5, 1.75, 2.25, 2.5, 2.75, 3.25, 3.75)]
        stab = B.grab(B.a, "all", [(e - 4, e - 3)], start)
        B.quiet(stab, start + 0.45, N)
        y += 0.8 * stab
    B.out += y
    B.hit(dhol_low(), low, 0.62)
    B.hit(dhol_high(), high, 0.42)
    B.hit(clap_sound(), [g for g in range(16) if g % 2] + [20, 26], 0.3)
    return B.out


def fake(B):
    t, h = B.b["t"], title_line(B.b["t"], B.b["s"], B.b["e"])
    y = sweep(B.grab(B.a, "all", shorter(sung_bar(B.a), ((4, 3), (2, 2), (1, 2), (0.5, 4))), 0), RISE)
    B.quiet(y, 20, N)
    B.echo(y, np.linspace(0.3, 1, B.len))
    B.level(y, -4, 1, 3)
    B.quiet(y, 23.5, N)
    B.out += y
    B.riser(0, 20, 0.12)
    B.hit(kick_sound(), range(16), 0.5)
    B.snares([(4, 12, 1), (12, 16, 2), (16, 20, 4)], 0.2, 0.7)
    place(B.out, impact_sound(), B.at(20), 0.35)
    bar = next(k for k in range(int(h + 0.75), -1, -1) if k % 4 == t["phase"][k])  # sung where it belongs in the bar
    alone = B.grab(B.b, ("vocals",), [(bar, bar + 8)], 24)
    k = 24 + h - bar
    if k > 24.3:
        B.quiet(alone, 24, k - 0.2)
    B.level(alone, -5, -3, 3)
    B.echo(alone, np.full(B.len, 0.35))
    B.out += alone
    B.hit(clap_sound(), [25, 27, 29, 31], 0.3)
    return B.out


def brake(B):
    e, s = B.a["e"], B.b["s"]
    y = B.grab(B.a, "all", shorter(e - 4, ((4, 4), (2, 4), (4, 1))), 0)
    y = sweep(y, [30, 30, 80, 150, 30])
    B.level(y, -3, -1, 2)
    i, j = int(B.at(24)), int(B.at(27))
    x = np.linspace(0, 1, j - i)
    p = i + (j - i) * (x - x ** 2 / 2)  # the platter slows from full speed to nothing
    k = p.astype(int)
    y[i:j] = (y[k] + (y[k + 1] - y[k]) * (p - k)[:, None]) * (1 - x ** 4)[:, None]
    B.quiet(y, 27, N)
    B.out += y
    B.hit(clap_sound(), [g for g in range(16) if g % 2], 0.35)
    B.hit(clap_sound(), np.arange(16, 24, 0.5), np.linspace(0.25, 0.5, 16))
    if s >= 4:
        fill = B.grab(B.b, ("drums",), [(s, s + 1), (s, s + 1), (s, s + 0.5), (s, s + 0.5), (s, s + 0.5), (s, s + 0.5)], 28)
        B.level(fill, -4, -1, 3)
        B.quiet(fill, 0, 28)
        B.out += fill
    B.snares([(30, 32, 4)], 0.3, 0.5)
    return B.out


def render(a, b, clock):
    """The build-up from step a into step b: (audio, start sample)."""
    B = Build(a, b, clock)
    y = globals()[a.get("style", "roll")](B)
    f = SR // 500
    y[:f] *= np.linspace(0, 1, f)[:, None]
    y[-f:] *= np.linspace(1, 0, f)[:, None]
    return y.astype(np.float32), int(round(B.t0 * SR))
