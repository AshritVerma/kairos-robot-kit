"""PCM helpers for rooms and bodies: sample-rate conversion and format changes.

Needs numpy (`pip install "kairos-bridge[rooms]"`). Audio is 16-bit little-endian
PCM throughout; several channels are interleaved.
"""

from __future__ import annotations

import numpy as np

INT16_MAX = 32767.0


def pcm_to_array(pcm: bytes, channels: int = 1) -> np.ndarray:
    """16-bit PCM as a float32 array of shape (samples, channels), in -1..1."""
    usable = len(pcm) // (2 * channels) * (2 * channels)
    data = np.frombuffer(pcm[:usable], dtype="<i2").astype(np.float32) / INT16_MAX
    return data.reshape(-1, channels)


def array_to_pcm(data: np.ndarray) -> bytes:
    """A float array in -1..1 (any shape; rows are interleaved) as 16-bit PCM, clipped."""
    clipped = np.clip(np.asarray(data, dtype=np.float32), -1.0, 1.0)
    return (clipped * INT16_MAX).round().astype("<i2").tobytes()


class Resampler:
    """Streaming sample-rate converter: a windowed-sinc low-pass filter, then
    linear interpolation. Keeps its state between chunks, so a stream can be fed
    in pieces of any size. Good enough for speech, cheap enough for real time."""

    def __init__(self, in_rate: int, out_rate: int, channels: int = 1, taps: int = 101):
        self.in_rate, self.out_rate, self.channels = int(in_rate), int(out_rate), int(channels)
        self.step = self.in_rate / self.out_rate  # input samples per output sample
        self.passthrough = self.in_rate == self.out_rate
        # Cut off a little below the lower of the two Nyquist frequencies (in cycles per input sample).
        cutoff = 0.5 * min(1.0, self.out_rate / self.in_rate) * 0.9
        n = np.arange(taps) - (taps - 1) / 2
        h = 2 * cutoff * np.sinc(2 * cutoff * n) * np.blackman(taps)
        self.h = (h / h.sum()).astype(np.float32)
        self.history = np.zeros((taps - 1, self.channels), dtype=np.float32)
        self.prev = np.zeros((1, self.channels), dtype=np.float32)  # the previous chunk's last filtered sample
        self.pos = 1.0  # where the next output sample falls, in input samples counted from self.prev

    def process(self, data: np.ndarray) -> np.ndarray:
        """Convert float samples of shape (n, channels) (or (n,) for mono)."""
        mono = np.ndim(data) == 1
        x = np.asarray(data, dtype=np.float32).reshape(-1, self.channels)
        if self.passthrough or len(x) == 0:
            return x[:, 0] if mono else x
        padded = np.concatenate([self.history, x])
        self.history = padded[len(padded) - len(self.history):]
        filtered = np.stack([np.convolve(padded[:, c], self.h, mode="valid") for c in range(self.channels)], axis=1)
        buf = np.concatenate([self.prev, filtered])  # buf[0] is the previous chunk's last sample
        last = len(buf) - 1
        count = int(np.floor((last - self.pos) / self.step)) + 1 if last >= self.pos else 0
        idx = self.pos + self.step * np.arange(count)
        i0 = np.floor(idx).astype(int)
        frac = (idx - i0)[:, None].astype(np.float32)
        i1 = np.minimum(i0 + 1, last)
        out = buf[i0] * (1 - frac) + buf[i1] * frac
        self.pos = (self.pos + self.step * count) - last
        self.prev = buf[last:]
        return out[:, 0] if mono else out

    def process_pcm(self, pcm: bytes) -> bytes:
        return array_to_pcm(self.process(pcm_to_array(pcm, self.channels)))


def resample_pcm(pcm: bytes, in_rate: int, out_rate: int, channels: int = 1) -> bytes:
    """Convert a whole piece of 16-bit PCM from one rate to another."""
    if in_rate == out_rate:
        return pcm
    r = Resampler(in_rate, out_rate, channels)
    # The filter delays the sound by `half` input samples. Start interpolating where that
    # delay is a whole number (`lead`) of output samples, so the output lines up exactly.
    half = (len(r.h) - 1) // 2
    lead = int(half // r.step)
    r.pos = 1.0 + half - r.step * lead
    tail = np.zeros((half + int(np.ceil(r.step)) + 2, channels), dtype=np.float32)  # flush the filter
    out = np.concatenate([r.process(pcm_to_array(pcm, channels)), r.process(tail)])
    keep = int(round(len(pcm) // (2 * channels) * out_rate / in_rate))
    return array_to_pcm(out[lead:lead + keep])
