"""Look at whoever is speaking: direction of arrival from a microphone array.

Microphones a known distance apart hear a voice at slightly different times, and
the delays say where it came from. `DoaMic` wraps a multi-channel microphone: it
passes mono audio on to the brain and, while someone speaks from a steady
direction, calls `on_azimuth(degrees)`, usually `body.look_at`.

    source = device_input("ReSpeaker", rate=16000, channels=4)
    mic = DoaMic(source, channels=4, spacing_m=0.046, geometry="circular", on_azimuth=body.look_at)
    bridge = Bridge(body, url, mic=lambda: mic)

Angles follow `Body.look_at`: 0 is straight ahead, positive is to the robot's
left. A row of microphones can't tell front from back, so it reports -90..90
and assumes people sit in front of it; a ring of three or more covers -180..180.

Method: for every pair of microphones, GCC-PHAT (the cross-spectrum weighted by
the phase transform) is evaluated at the delay each candidate direction would
cause, and the pairs are summed (steered response power, SRP-PHAT). With two
microphones this is GCC-PHAT's delay turned into an angle. Needs numpy.
"""

from __future__ import annotations

import asyncio
import inspect
import math
from collections import deque
from typing import Callable, Optional, Sequence

import numpy as np

SPEED_OF_SOUND = 343.0  # m/s, at about 20 degrees C


def wrap_deg(angle: float) -> float:
    """The same angle in (-180, 180]."""
    angle = (angle + 180.0) % 360.0 - 180.0
    return 180.0 if angle == -180.0 else angle


def angle_diff(a: float, b: float) -> float:
    return abs(wrap_deg(a - b))


def circular_mean(angles: Sequence[float]) -> float:
    rad = np.radians(angles)
    return wrap_deg(math.degrees(math.atan2(np.sin(rad).mean(), np.cos(rad).mean())))


def circular_median(angles: Sequence[float]) -> float:
    """The angle in `angles` closest, in total, to all the others."""
    return min(angles, key=lambda a: sum(angle_diff(a, b) for b in angles))


# ── Array geometry: positions in meters as (forward, left) ───────────────

def linear_array(n: int, spacing_m: float) -> np.ndarray:
    """A row of `n` microphones across the robot's front, `spacing_m` apart, channel 0
    at the robot's left end (the left channel of a stereo microphone facing the room).
    A negative spacing reverses the order."""
    offsets = ((n - 1) / 2.0 - np.arange(n)) * spacing_m
    return np.stack([np.zeros(n), offsets], axis=1)


def circular_array(n: int, spacing_m: Optional[float] = None, radius_m: Optional[float] = None,
                   first_deg: float = 0.0, clockwise: bool = False) -> np.ndarray:
    """`n` microphones on a ring, neighbours `spacing_m` apart (or give `radius_m`).
    Channel 0 sits at `first_deg` (0 = straight ahead); the others follow
    counter-clockwise seen from above (toward the robot's left), or clockwise."""
    if radius_m is None:
        if not spacing_m:
            raise ValueError("a circular array needs spacing_m or radius_m")
        radius_m = abs(spacing_m) / (2 * math.sin(math.pi / n))
    step = -1.0 if clockwise else 1.0
    angles = np.radians(first_deg + step * 360.0 * np.arange(n) / n)
    return np.stack([radius_m * np.cos(angles), radius_m * np.sin(angles)], axis=1)


# ── Estimation ───────────────────────────────────────────────────────────

def gcc_phat(sig: np.ndarray, ref: np.ndarray, rate: float, max_tau: Optional[float] = None,
             interp: int = 16) -> tuple[float, float]:
    """The delay of `sig` relative to `ref` in seconds (positive: `sig` hears the sound
    later) and the height of the correlation peak (about 1 for a clean delay)."""
    n = len(sig) + len(ref)
    spec = np.fft.rfft(sig, n=n) * np.conj(np.fft.rfft(ref, n=n))
    spec /= np.abs(spec) + 1e-12
    cc = np.fft.irfft(spec, n=interp * n) * interp
    max_shift = interp * n // 2
    if max_tau is not None:
        max_shift = min(int(interp * rate * max_tau), max_shift)
    cc = np.concatenate((cc[-max_shift:], cc[:max_shift + 1]))
    peak = int(np.argmax(cc))
    return (peak - max_shift) / float(interp * rate), float(cc[peak])


class DoaEstimator:
    """Direction of arrival for one block of multi-channel audio (SRP-PHAT)."""

    def __init__(self, positions, rate: int, *, nfft: Optional[int] = None, fmin: float = 300.0,
                 fmax: float = 4000.0, step_deg: float = 1.0, c: float = SPEED_OF_SOUND):
        pos = np.asarray(positions, dtype=float)
        if pos.ndim != 2 or pos.shape[1] != 2 or len(pos) < 2:
            raise ValueError("give at least two microphone positions as (forward, left) pairs in meters")
        self.positions, self.rate = pos, rate
        self.nfft = nfft or 2 ** int(round(math.log2(rate * 0.064)))  # about 64 ms
        self.linear = bool(np.linalg.matrix_rank(pos - pos.mean(axis=0), tol=1e-6) <= 1)
        top = 90.0 + 1e-9 if self.linear else 180.0
        self.angles = np.arange(-90.0 if self.linear else -180.0, top, step_deg)
        self.step = step_deg
        freqs = np.fft.rfftfreq(self.nfft, 1.0 / rate)
        self.bins = np.nonzero((freqs >= fmin) & (freqs <= min(fmax, rate / 2.0)))[0]
        if not len(self.bins):
            raise ValueError("no frequencies between fmin and fmax")
        pairs = [(i, j) for i in range(len(pos)) for j in range(i + 1, len(pos))]
        self._i = np.array([i for i, _ in pairs])
        self._j = np.array([j for _, j in pairs])
        rad = np.radians(self.angles)
        toward = np.stack([np.cos(rad), np.sin(rad)], axis=1)  # unit vectors to each candidate
        # A plane wave from direction u reaches mic p (p.u)/c early, so mic i hears it
        # ((p_j - p_i).u)/c later than mic j.
        tau = (pos[self._j] - pos[self._i]) @ toward.T / c  # (pairs, angles)
        omega = 2 * np.pi * freqs[self.bins]
        self.steer = np.exp(1j * tau[:, :, None] * omega[None, None, :]).astype(np.complex64)
        self.window = np.hanning(self.nfft).astype(np.float32)

    def power(self, block: np.ndarray) -> np.ndarray:
        """Response at every candidate angle for a block of shape (nfft, mics); close to 1
        at the direction of a single clean source, near 0 for diffuse noise."""
        x = np.asarray(block, dtype=np.float32)
        spec = np.fft.rfft(x * self.window[:, None], n=self.nfft, axis=0)[self.bins]  # (freqs, mics)
        cross = spec[:, self._i] * np.conj(spec[:, self._j])  # (freqs, pairs)
        cross /= np.abs(cross) + 1e-12
        resp = np.matmul(self.steer, cross.T[:, :, None].astype(np.complex64))[..., 0].real  # (pairs, angles)
        return resp.sum(axis=0) / (len(self._i) * len(self.bins))

    def estimate(self, block: np.ndarray) -> tuple[float, float]:
        """(azimuth in degrees, confidence 0..1) for one block."""
        p = self.power(block)
        k, n = int(np.argmax(p)), len(p)
        if self.linear and not 0 < k < n - 1:
            return float(self.angles[k]), float(p[k])
        left, right = p[(k - 1) % n], p[(k + 1) % n]
        curve = left - 2 * p[k] + right
        offset = 0.5 * (left - right) / curve if curve < 0 else 0.0
        azimuth = float(self.angles[k] + offset * self.step)
        return (azimuth if self.linear else wrap_deg(azimuth)), float(p[k])


# ── From noisy estimates to calm head turns ─────────────────────────────

class SpeakerTracker:
    """Turns per-block directions into occasional, steady gaze changes.

    `observe(t, azimuth)` takes one estimate (None while nobody speaks) at time t in
    seconds and returns (True, direction) when the body should turn: when most
    recent estimates agree (smoothing), the direction differs enough from the last
    one (hysteresis) and the last turn was long enough ago (rate limit). With
    `rest_after_s`, a long silence returns (True, None): back to rest."""

    def __init__(self, *, window_s: float = 0.6, min_votes: int = 5, agree_deg: float = 12.0,
                 agree_frac: float = 0.6, hysteresis_deg: float = 15.0, min_interval_s: float = 1.0,
                 rest_after_s: Optional[float] = None):
        self.window_s, self.min_votes, self.agree_deg, self.agree_frac = window_s, min_votes, agree_deg, agree_frac
        self.hysteresis_deg, self.min_interval_s, self.rest_after_s = hysteresis_deg, min_interval_s, rest_after_s
        self.votes: deque[tuple[float, float]] = deque()
        self.current: Optional[float] = None
        self.last_turn = -math.inf
        self.last_voice: Optional[float] = None

    def reset(self) -> None:
        self.votes.clear()

    def observe(self, t: float, azimuth: Optional[float]) -> tuple[bool, Optional[float]]:
        while self.votes and self.votes[0][0] < t - self.window_s:
            self.votes.popleft()
        if azimuth is None:
            quiet = self.last_voice is not None and t - self.last_voice >= (self.rest_after_s or math.inf)
            if quiet and self.current is not None and t - self.last_turn >= self.min_interval_s:
                return self._turn(t, None)
            return False, None
        self.last_voice = t
        self.votes.append((t, azimuth))
        if len(self.votes) < self.min_votes:
            return False, None
        angles = [a for _, a in self.votes]
        center = circular_median(angles)
        near = [a for a in angles if angle_diff(a, center) <= self.agree_deg]
        if len(near) < self.agree_frac * len(angles):
            return False, None
        direction = round(circular_mean(near), 1)
        if self.current is not None and angle_diff(direction, self.current) < self.hysteresis_deg:
            return False, None
        if t - self.last_turn < self.min_interval_s:
            return False, None
        return self._turn(t, direction)

    def _turn(self, t: float, direction: Optional[float]) -> tuple[bool, Optional[float]]:
        self.current, self.last_turn = direction, t
        return True, direction


class DoaMic:
    """A multi-channel microphone that turns the body toward whoever is speaking.

    Iterate it like any bridge microphone: it yields mono 16-bit PCM (the mean of
    the microphones, or channel `mono`). `source` yields interleaved 16-bit PCM with
    `channels` channels at `rate` (or is a function returning such a stream).
    Microphone layout: `geometry` "linear" (a row, channel 0 at the robot's left) or
    "circular" (a ring), with `spacing_m` between neighbours, or explicit
    `positions` as (forward, left) meters. `mic_channels` picks the channels that
    are microphones (some arrays add a processed or playback channel). `flip`
    mirrors left and right; `offset_deg` turns the array relative to the robot.
    `paused()` returning True (the body is talking) stops tracking.
    `on_azimuth(degrees or None)` may be a function or a coroutine function."""

    def __init__(self, source, channels: int, spacing_m: Optional[float] = None,
                 on_azimuth: Optional[Callable] = None, *, rate: int = 16000, geometry: str = "linear",
                 positions=None, mic_channels=None, mono: Optional[int] = None, first_deg: float = 0.0,
                 clockwise: bool = False, flip: bool = False, offset_deg: float = 0.0, fmin: float = 300.0,
                 fmax: float = 4000.0, min_level_db: float = -50.0, margin_db: float = 8.0,
                 min_confidence: float = 0.2, window_s: float = 0.6, min_votes: int = 5,
                 agree_deg: float = 12.0, hysteresis_deg: float = 15.0, min_interval_s: float = 1.0,
                 rest_after_s: Optional[float] = None, paused: Optional[Callable[[], bool]] = None,
                 log: Callable[[str], None] = print):
        self.source, self.channels, self.rate = source, int(channels), int(rate)
        if isinstance(mic_channels, str):
            mic_channels = [int(c) for c in mic_channels.replace(" ", "").split(",") if c]
        self.mic_channels = list(mic_channels) if mic_channels is not None else list(range(self.channels))
        if len(self.mic_channels) < 2 or max(self.mic_channels) >= self.channels:
            raise ValueError(f"looking at the speaker needs two or more microphone channels out of {self.channels}")
        n = len(self.mic_channels)
        if positions is None:
            if geometry == "circular":
                positions = circular_array(n, spacing_m, first_deg=first_deg, clockwise=clockwise)
            elif geometry == "linear":
                if not spacing_m:
                    raise ValueError("give the distance between neighbouring microphones (spacing_m, in meters)")
                positions = linear_array(n, spacing_m)
            else:
                raise ValueError(f"unknown microphone geometry {geometry!r}: use linear or circular")
        self.estimator = DoaEstimator(positions, self.rate, fmin=fmin, fmax=fmax)
        self.tracker = SpeakerTracker(window_s=window_s, min_votes=min_votes, agree_deg=agree_deg,
                                      hysteresis_deg=hysteresis_deg, min_interval_s=min_interval_s,
                                      rest_after_s=rest_after_s)
        self.on_azimuth, self.paused, self.log = on_azimuth, paused, log
        self.mono = mono
        self.flip, self.offset_deg = bool(flip), float(offset_deg)
        self.min_level_db, self.margin_db, self.min_confidence = min_level_db, margin_db, min_confidence
        self.hop = self.estimator.nfft // 2
        self.turns: list[Optional[float]] = []  # every direction sent to on_azimuth
        self.last_estimate: Optional[tuple[float, float, float]] = None  # (azimuth, confidence, level dB)
        self._buf = np.zeros((0, n), dtype=np.float32)
        self._t = 0.0
        self._floor: deque[float] = deque(maxlen=8)  # quietest level in each of the last eight half-seconds
        self._bucket = (0.0, math.inf)
        self._busy = False
        self._pending: Optional[tuple[Optional[float]]] = None
        self._task: Optional[asyncio.Future] = None

    def __aiter__(self):
        return self._run()

    async def _run(self):
        stream = self.source() if callable(self.source) else self.source
        frame_bytes = 2 * self.channels
        rest = b""
        try:
            async for chunk in stream:
                data = rest + chunk
                usable = len(data) // frame_bytes * frame_bytes
                rest = data[usable:]
                if not usable:
                    continue
                frames = np.frombuffer(data[:usable], dtype="<i2").reshape(-1, self.channels)
                self.feed(frames)
                yield self._mono(frames)
        finally:
            close = getattr(stream, "aclose", None)
            if close is not None:
                await close()

    def _mono(self, frames: np.ndarray) -> bytes:
        if self.mono is not None:
            return np.ascontiguousarray(frames[:, int(self.mono)]).astype("<i2").tobytes()
        mixed = frames[:, self.mic_channels].astype(np.int32).mean(axis=1)
        return np.round(mixed).astype("<i2").tobytes()

    def feed(self, frames: np.ndarray) -> None:
        """Analyse interleaved int16 frames of shape (samples, channels)."""
        x = frames[:, self.mic_channels].astype(np.float32) / 32767.0
        self._buf = np.concatenate([self._buf, x])
        nfft = self.estimator.nfft
        while len(self._buf) >= nfft:
            block, self._buf = self._buf[:nfft], self._buf[self.hop:]
            self._t += self.hop / self.rate
            self._block(block, self._t)

    def _noise_floor(self, level: float, t: float) -> float:
        start, quietest = self._bucket
        if t - start >= 0.5:
            if quietest < math.inf:
                self._floor.append(quietest)
            start, quietest = t, math.inf
        self._bucket = (start, min(quietest, level))
        return min([self._bucket[1], *self._floor])

    def _block(self, block: np.ndarray, t: float) -> None:
        if self.paused is not None and self.paused():
            self.tracker.reset()
            return
        level = 10 * math.log10(float(np.mean(block * block)) + 1e-12)
        floor = self._noise_floor(level, t)
        azimuth = None
        if level >= max(self.min_level_db, floor + self.margin_db):
            estimate, confidence = self.estimator.estimate(block)
            self.last_estimate = (estimate, confidence, level)
            if confidence >= self.min_confidence:
                azimuth = wrap_deg((-estimate if self.flip else estimate) + self.offset_deg)
        turn, direction = self.tracker.observe(t, azimuth)
        if turn:
            self._dispatch(direction)

    # ── Calling on_azimuth without holding up the audio ──────────────────

    def _dispatch(self, direction: Optional[float]) -> None:
        self.turns.append(direction)
        if self.on_azimuth is None:
            return
        if self._busy:  # the body is still turning: keep only the latest direction
            self._pending = (direction,)
            return
        self._start(direction)

    def _start(self, direction: Optional[float]) -> None:
        try:
            result = self.on_azimuth(direction)
        except Exception as e:  # noqa: BLE001 - a failed turn shouldn't stop the microphone
            self.log(f"[look-at] turning failed: {e}")
            return
        if inspect.isawaitable(result):
            self._busy = True
            self._task = asyncio.ensure_future(result)
            self._task.add_done_callback(self._finished)

    def _finished(self, task: asyncio.Future) -> None:
        self._busy = False
        if not task.cancelled() and task.exception() is not None:
            self.log(f"[look-at] turning failed: {task.exception()}")
        if self._pending is not None:
            (direction,), self._pending = self._pending, None
            self._start(direction)
