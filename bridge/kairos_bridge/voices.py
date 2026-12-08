"""Telling voices apart without knowing who anyone is.

`VoiceTracker` listens to the speech segments the bridge finds in the
microphone (see vad.py) and labels each one "Voice 1", "Voice 2", ... by its
sound: the average shape of its spectrum (mel cepstrum) and its pitch. A
segment that sounds like a voice heard before gets that voice's label; one
that sounds like none of them starts a new label. The bridge sends the label
to the brain (`set_speaker`) whenever it changes, so the transcript says which
anonymous voice said what, and the brain can notice who has had the floor.

No audio is kept: each 30 ms frame is reduced to a few numbers as it arrives,
and a segment is only their running sums. It is a rough estimate: two people
with similar voices may share a label, one person may get two (near and far
from the microphone), and nobody is identified. Needs numpy.
"""

from __future__ import annotations

from typing import Callable, Optional

import numpy as np

from .audio import RATE
from .vad import FRAME_MS

N_FFT = 512
N_MELS = 26
N_CEPS = 12  # cepstral coefficients c1..c12 (c0, the overall level, is left out)
F0_RANGE = (70.0, 400.0)
SPECTRAL_FLOOR = 1e-5  # bands 50 dB below a frame's strongest are clamped: there it's the room's noise, not the voice


def mel(f):
    return 2595.0 * np.log10(1.0 + np.asarray(f) / 700.0)


def mel_inv(m):
    return 700.0 * (10.0 ** (np.asarray(m) / 2595.0) - 1.0)


def mel_filterbank(rate: int = RATE, n_fft: int = N_FFT, n_mels: int = N_MELS,
                   fmin: float = 100.0, fmax: float = 7000.0) -> np.ndarray:
    edges = mel_inv(np.linspace(mel(fmin), mel(fmax), n_mels + 2))
    bins = np.fft.rfftfreq(n_fft, 1.0 / rate)
    fb = np.zeros((n_mels, len(bins)))
    for i in range(n_mels):
        lo, mid, hi = edges[i], edges[i + 1], edges[i + 2]
        fb[i] = np.clip(np.minimum((bins - lo) / (mid - lo), (hi - bins) / (hi - mid)), 0.0, None)
    return fb


def dct_matrix(n_in: int = N_MELS, n_out: int = N_CEPS + 1) -> np.ndarray:
    """Orthonormal DCT-II rows 0..n_out-1."""
    k = np.arange(n_out)[:, None]
    n = np.arange(n_in)[None, :]
    m = np.cos(np.pi * k * (2 * n + 1) / (2 * n_in)) * np.sqrt(2.0 / n_in)
    m[0] /= np.sqrt(2.0)
    return m


class FrameFeatures:
    """Mel cepstrum and pitch of one frame."""

    def __init__(self, rate: int = RATE):
        self.rate = rate
        self.window = None
        self.fb = mel_filterbank(rate)
        self.dct = dct_matrix()
        self.lags = (int(rate / F0_RANGE[1]), int(rate / F0_RANGE[0]))

    def __call__(self, frame: np.ndarray) -> tuple[np.ndarray, Optional[float]]:
        x = np.asarray(frame, dtype=np.float64)
        if self.window is None or len(self.window) != len(x):
            self.window = np.hanning(len(x))
        x = x - x.mean()
        spec = np.abs(np.fft.rfft(x * self.window, N_FFT)) ** 2
        bands = self.fb @ spec
        ceps = self.dct @ np.log(bands + SPECTRAL_FLOOR * bands.max() + 1e-12)
        return ceps[1:], self._pitch(x)

    def _pitch(self, x: np.ndarray) -> Optional[float]:
        """Autocorrelation pitch, or None if the frame isn't clearly periodic."""
        n = len(x)
        lo, hi = self.lags
        if hi >= n:
            return None
        spec = np.fft.rfft(x, 2 * n)
        ac = np.fft.irfft(np.abs(spec) ** 2)[:n]
        if ac[0] <= 0:
            return None
        ac = ac / ac[0] * n / np.maximum(n - np.arange(n), 1)  # unbiased, normalized
        lag = lo + int(np.argmax(ac[lo:hi + 1]))
        if ac[lag] < 0.5:
            return None
        # Prefer the shortest lag that is nearly as strong (avoids picking 2x the period).
        for sub in (lag // 3, lag // 2):
            if sub >= lo and ac[sub] > 0.9 * ac[lag]:
                lag = sub
                break
        return self.rate / lag


class SegmentStats:
    """Running sums for one segment: no audio, a fixed few numbers however long it runs."""

    def __init__(self):
        self.n = 0
        self.ceps = np.zeros(N_CEPS)
        self.f0_n = 0
        self.log_f0 = 0.0

    def add(self, ceps: np.ndarray, f0: Optional[float]) -> None:
        self.n += 1
        self.ceps += ceps
        if f0:
            self.f0_n += 1
            self.log_f0 += np.log2(f0)

    def vector(self) -> tuple[np.ndarray, Optional[float]]:
        f0 = self.log_f0 / self.f0_n if self.f0_n >= 3 else None
        return self.ceps / max(self.n, 1), f0


class Voice:
    def __init__(self, label: str, ceps: np.ndarray, log_f0: Optional[float], weight: float):
        self.label, self.ceps, self.log_f0, self.weight = label, ceps.copy(), log_f0, weight

    def update(self, ceps: np.ndarray, log_f0: Optional[float], weight: float, max_weight: float) -> None:
        w = weight / (self.weight + weight)
        self.ceps += w * (ceps - self.ceps)
        if log_f0 is not None:
            self.log_f0 = log_f0 if self.log_f0 is None else self.log_f0 + w * (log_f0 - self.log_f0)
        self.weight = min(self.weight + weight, max_weight)


def voice_distance(ceps_a, f0_a, ceps_b, f0_b, pitch_weight: float = 1.0) -> float:
    """How different two voices sound: cepstral distance plus pitch distance in octaves."""
    d = float(np.sqrt(np.mean(np.square(ceps_a - ceps_b))))
    if f0_a is not None and f0_b is not None:
        d += pitch_weight * abs(f0_a - f0_b)
    return d


class VoiceTracker:
    """Labels speech segments with anonymous voice labels by online clustering.

    It first guesses a segment's voice once it has heard `early_ms` of speech,
    so the label reaches the brain before the transcript line does: a voice
    within `threshold` of the segment so far, or a new voice if the segment is
    clearly unlike all of them (`new_margin` times the threshold). At the end
    it decides again with the whole segment, which can correct the guess.
    Segments shorter than `min_new_ms` never start a new voice.
    """

    def __init__(self, threshold: float = 1.3, *, max_voices: int = 8, early_ms: int = 900,
                 min_new_ms: int = 900, new_margin: float = 1.5, pitch_weight: float = 1.0,
                 max_weight: float = 30.0, on_label: Optional[Callable[[str], None]] = None,
                 prefix: str = "Voice"):
        self.threshold, self.new_margin = threshold, new_margin
        self.max_voices, self.early_ms, self.min_new_ms = max_voices, early_ms, min_new_ms
        self.pitch_weight, self.max_weight = pitch_weight, max_weight
        self.on_label = on_label
        self.prefix = prefix
        self.features = FrameFeatures()
        self.voices: list[Voice] = []
        self.label: Optional[str] = None  # the label last announced
        self.segment_label: Optional[str] = None  # the label of the latest segment
        self.labels: list[str] = []  # every segment's final label, in order (for tests and logs)
        self._stats: Optional[SegmentStats] = None
        self._guess: Optional[Voice] = None  # the early guess for the open segment
        self._guessed = False
        self._created: Optional[Voice] = None  # a voice the open segment started

    # ── Segment listener ────────────────────────────────────────────────
    def on_start(self, start_ms: int) -> None:  # noqa: ARG002
        self._stats = SegmentStats()
        self._guess, self._guessed, self._created = None, False, None

    def on_frame(self, frame: np.ndarray, voiced: bool) -> None:
        if not voiced or self._stats is None:
            return
        self._stats.add(*self.features(frame))
        if not self._guessed and self._stats.n * FRAME_MS >= self.early_ms:
            self._guessed = True
            ceps, f0 = self._stats.vector()
            voice, d = self._nearest(ceps, f0)
            if voice is not None and d <= self.threshold:
                self._guess = voice
            elif d > self.new_margin * self.threshold and len(self.voices) < self.max_voices:
                self._guess = self._created = self._new_voice(ceps, f0)
            if self._guess is not None:
                self._announce(self._guess.label)

    def on_end(self, start_ms: int, end_ms: int, voiced_ms: int) -> None:  # noqa: ARG002
        stats, guess, created = self._stats, self._guess, self._created
        self._stats, self._guess, self._created = None, None, None
        if stats is None or stats.n == 0:
            return
        ceps, f0 = stats.vector()
        heard_ms = stats.n * FRAME_MS
        other, d = self._nearest(ceps, f0, skip=created)
        if other is not None and d <= self.threshold:
            voice = other  # the whole segment sounds like a voice heard before
        elif guess is not None:
            voice = guess
        elif heard_ms >= self.min_new_ms and len(self.voices) < self.max_voices:
            voice = self._new_voice(ceps, f0)
        elif other is not None and (d <= self.new_margin * self.threshold or len(self.voices) >= self.max_voices):
            voice = other  # too short to start a voice, or no room left: the nearest one
        else:
            return  # too short to tell, and unlike anyone: keep the current label
        if created is not None and voice is not created:
            self.voices.remove(created)  # the early guess of a new voice was wrong
        voice.update(ceps, f0, heard_ms / 1000.0, self.max_weight)
        self.labels.append(voice.label)
        self._announce(voice.label)

    # ── Clustering ──────────────────────────────────────────────────────
    def distance(self, voice: Voice, ceps: np.ndarray, f0: Optional[float]) -> float:
        return voice_distance(voice.ceps, voice.log_f0, ceps, f0, self.pitch_weight)

    def _nearest(self, ceps: np.ndarray, f0: Optional[float], skip: Optional[Voice] = None):
        candidates = [v for v in self.voices if v is not skip]
        if not candidates:
            return None, float("inf")
        dists = [self.distance(v, ceps, f0) for v in candidates]
        best = int(np.argmin(dists))
        return candidates[best], dists[best]

    def _new_voice(self, ceps: np.ndarray, f0: Optional[float]) -> Voice:
        voice = Voice(f"{self.prefix} {len(self.voices) + 1}", ceps, f0, weight=0.0)
        self.voices.append(voice)
        return voice

    def _announce(self, label: str) -> None:
        self.segment_label = label
        if label != self.label:
            self.label = label
            if self.on_label:
                self.on_label(label)
