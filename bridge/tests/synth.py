"""Synthetic test audio: speech-like voices with distinct spectra, and real synthetic speech if ffmpeg has flite.

A voice is a harmonic series (its pitch, with slow intonation) shaped by three
formant peaks and a syllable rhythm, plus a little noise. Different pitch and
formants make different "people".
"""

from __future__ import annotations

import shutil
import subprocess

import numpy as np

RATE = 16000
VOICES = {
    "A": dict(f0=110.0, formants=(500.0, 1500.0, 2500.0)),
    "B": dict(f0=215.0, formants=(850.0, 1250.0, 2900.0)),
    "C": dict(f0=160.0, formants=(330.0, 2250.0, 3150.0)),
}


def voice(name: str, seconds: float, seed: int = 0, rate: int = RATE, level: float = 0.25) -> np.ndarray:
    f0, formants = VOICES[name]["f0"], VOICES[name]["formants"]
    rng = np.random.default_rng(seed)
    t = np.arange(int(seconds * rate)) / rate
    f0_t = f0 * (1 + 0.04 * np.sin(2 * np.pi * 0.7 * t + rng.uniform(0, 6)))
    phase = 2 * np.pi * np.cumsum(f0_t) / rate
    out = np.zeros_like(t)
    for k in range(1, int(7000 / f0) + 1):
        amp = sum(np.exp(-0.5 * ((k * f0 - f) / 120.0) ** 2) for f in formants) + 0.02
        out += amp / np.sqrt(k) * np.sin(k * phase)
    out *= 0.65 + 0.35 * np.sin(2 * np.pi * 3.5 * t + rng.uniform(0, 6))
    out = level * out / np.max(np.abs(out))
    return (out + rng.normal(0, 0.0005, len(t))).astype(np.float32)


def silence(seconds: float, seed: int = 1, rate: int = RATE) -> np.ndarray:
    return np.random.default_rng(seed).normal(0, 0.0005, int(seconds * rate)).astype(np.float32)


def turns(*spec: tuple[str, float], gap: float = 0.9, lead: float = 1.0) -> np.ndarray:
    """Voices taking turns: turns(("A", 2.0), ("B", 1.5), ...) with `gap` seconds of quiet between."""
    parts = [silence(lead, seed=99)]
    for i, (name, seconds) in enumerate(spec):
        parts += [voice(name, seconds, seed=i + 1), silence(gap, seed=100 + i)]
    return np.concatenate(parts)


def pcm(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def chunks(x: np.ndarray, size: int = RATE // 10):
    for i in range(0, len(x), size):
        yield x[i:i + size]


def has_flite() -> bool:
    if not shutil.which("ffmpeg"):
        return False
    out = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True).stdout
    return " flite " in out


def flite(text: str, voice_name: str = "slt", rate: int = RATE) -> np.ndarray:
    """Real (synthetic) speech from ffmpeg's flite filter: voices slt, rms, awb, kal16."""
    raw = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                          "-i", f"flite=text='{text}':voice={voice_name}", "-ar", str(rate), "-ac", "1",
                          "-f", "s16le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
