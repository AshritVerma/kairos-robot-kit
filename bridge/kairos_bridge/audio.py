"""Small audio helpers for listening on the bridge: PCM conversion and resampling.

Needs numpy (`pip install "kairos-bridge[voices]"`). Nothing here keeps audio
beyond the few samples a filter needs between one chunk and the next.
"""

from __future__ import annotations

import numpy as np

RATE = 16000  # what the segmenter, the voice tracker and the recognizers work at


def pcm_to_float(pcm: bytes) -> np.ndarray:
    """16-bit little-endian PCM to float32 in [-1, 1)."""
    return np.frombuffer(pcm[: len(pcm) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0


def float_to_pcm(x: np.ndarray) -> bytes:
    """float in [-1, 1] to 16-bit little-endian PCM (clipped)."""
    return (np.clip(x, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


def lowpass_taps(cutoff: float, taps: int = 31) -> np.ndarray:
    """A Hamming-windowed sinc low-pass filter. `cutoff` is in cycles per sample (0 to 0.5)."""
    n = np.arange(taps) - (taps - 1) / 2
    h = 2 * cutoff * np.sinc(2 * cutoff * n) * np.hamming(taps)
    return (h / h.sum()).astype(np.float64)


class Resampler:
    """Streaming resampler for mono audio: feed chunks of any size, get chunks back.

    Downsampling low-passes first (so 8-12 kHz from a 24 kHz robot microphone
    doesn't fold into the speech band), then interpolates linearly. Good enough
    for speech recognition and voice features; not for music.
    """

    def __init__(self, in_rate: int, out_rate: int = RATE, taps: int = 31):
        self.in_rate, self.out_rate = in_rate, out_rate
        self.step = in_rate / out_rate  # input samples per output sample
        self.passthrough = in_rate == out_rate
        self.h = lowpass_taps(0.45 * min(1.0, out_rate / in_rate), taps) if in_rate > out_rate else None
        self.tail = np.zeros(len(self.h) - 1 if self.h is not None else 0)  # filter state
        self.prev = 0.0  # the last filtered sample of the previous chunk
        self.t = 1.0  # position of the next output sample, in input samples after `prev`

    def process(self, x: np.ndarray) -> np.ndarray:
        """Float samples in, float samples out."""
        if self.passthrough or len(x) == 0:
            return np.asarray(x, dtype=np.float32)
        x = np.asarray(x, dtype=np.float64)
        if self.h is not None:
            joined = np.concatenate([self.tail, x])
            self.tail = joined[len(joined) - len(self.tail):] if len(self.tail) else self.tail
            x = np.convolve(joined, self.h, mode="valid")
        # Samples at positions 0 (prev), 1..len(x); outputs at self.t, self.t + step, ...
        series = np.concatenate([[self.prev], x])
        last = len(x)
        count = int(np.floor((last - self.t) / self.step)) + 1 if self.t <= last else 0
        pos = self.t + self.step * np.arange(count)
        out = np.interp(pos, np.arange(last + 1), series)
        self.t = (pos[-1] + self.step - last) if count else self.t - last
        self.prev = series[-1]
        return out.astype(np.float32)

    def pcm(self, pcm: bytes) -> np.ndarray:
        """16-bit PCM in, float samples at `out_rate` out."""
        return self.process(pcm_to_float(pcm))


def dominant_frequency(x: np.ndarray, rate: int) -> float:
    """The strongest frequency in a signal (for tests and diagnostics)."""
    x = np.asarray(x, dtype=np.float64)
    spectrum = np.abs(np.fft.rfft(x * np.hanning(len(x))))
    spectrum[0] = 0.0
    return float(np.argmax(spectrum) * rate / len(x))
