"""The sounds automix adds itself: drums, dhol, horn and siren, plus the filter sweep they ride on."""
import numpy as np
from scipy.signal import butter, sosfilt, sosfiltfilt

SR = 44100


# kick and snare adapted from ai-remixmate's scripts/core/beat_synth.py
# MIT License, Copyright (c) 2025 Aditya Chunduri

def noise(n, lo, seed=1):
    return sosfiltfilt(butter(2, lo, "high", fs=SR, output="sos"), np.random.default_rng(seed).standard_normal(n))


def kick_sound():
    t = np.arange(int(0.4 * SR)) / SR
    y = np.sin(np.cumsum(2 * np.pi * (50 + 100 * np.exp(-t / 0.07)) / SR)) * np.exp(-t / 0.2)
    return y / np.abs(y).max()


def snare_sound():
    t = np.arange(int(0.2 * SR)) / SR
    y = 0.5 * np.sin(2 * np.pi * 180 * t) * np.exp(-t / 0.025) + 0.5 * noise(len(t), 900) * np.exp(-t / 0.06)
    return y / np.abs(y).max()


def impact_sound():
    t = np.arange(2 * SR) / SR
    y = np.sin(np.cumsum(2 * np.pi * (38 + 60 * np.exp(-t / 0.15)) / SR)) * np.exp(-t / 0.5) \
        + 0.25 * noise(len(t), 3000) * np.exp(-t / 0.45)
    return y / np.abs(y).max()


def clap_sound():
    t = np.arange(int(0.25 * SR)) / SR
    y = sum(noise(len(t), 1100, 7 + i) * np.exp(-np.maximum(t - d, 0) / 0.05) * (t >= d) for i, d in enumerate((0, 0.011, 0.024)))
    return y / np.abs(y).max()


def dhol_low():
    """The bass side of a dhol: a thump that bends up as the stick stays on the skin."""
    t = np.arange(int(0.45 * SR)) / SR
    f = 62 + 38 * (1 - np.exp(-t / 0.09))
    y = np.sin(np.cumsum(2 * np.pi * f / SR)) * np.exp(-t / 0.16) + 0.35 * np.sin(np.cumsum(4 * np.pi * f / SR)) * np.exp(-t / 0.08) \
        + 0.25 * noise(len(t), 1500) * np.exp(-t / 0.006)
    return y / np.abs(y).max()


def dhol_high():
    """The treble side: a thin cane slap."""
    t = np.arange(int(0.16 * SR)) / SR
    y = 0.6 * np.sin(2 * np.pi * 410 * t) * np.exp(-t / 0.03) + 0.4 * np.sin(2 * np.pi * 845 * t) * np.exp(-t / 0.018) \
        + 0.6 * noise(len(t), 2500) * np.exp(-t / 0.012)
    return y / np.abs(y).max()


def horn_sound(secs):
    """A DJ's air horn."""
    t = np.arange(int(secs * SR)) / SR
    bend = 1 - 0.08 * np.exp(-t / 0.03)
    y = sum(2 * ((np.cumsum(f * bend / SR)) % 1) - 1 for f in (466, 470, 587, 698))
    y = sosfilt(butter(2, (350, 4500), "band", fs=SR, output="sos"), y) * np.minimum(1, np.minimum(t / 0.008, (secs - t) / 0.05))
    return y / np.abs(y).max()


def siren_sound(n):
    """Climbs two octaves over n samples, wobbling faster and faster."""
    x = np.linspace(0, 1, n)
    f = 330 * 4 ** x * (1 + 0.06 * np.sin(np.cumsum(2 * np.pi * (3 + 9 * x) / SR)))
    ph = np.cumsum(2 * np.pi * f / SR)
    return (np.sin(ph) + 0.4 * np.sin(2 * ph) + 0.2 * np.sin(3 * ph)) / 1.6


def place(y, sound, at, level):
    i = int(at)
    if 0 <= i < len(y):
        n = min(len(sound), len(y) - i)
        y[i: i + n] += (level * sound[:n]).astype(np.float32)[:, None]


def sweep(y, cuts, kind="high"):
    """A DJ's filter knob turned through the frequencies in `cuts` from the start of y to its end."""
    pos, out = np.linspace(0, len(cuts) - 1, len(y)), np.zeros_like(y)
    for j, f in enumerate(cuts):
        w = np.clip(1 - np.abs(pos - j), 0, 1)[:, None]
        out += ((sosfilt(butter(2, f, kind, fs=SR, output="sos"), y, axis=0) if f else y) * w).astype(np.float32)
    return out
