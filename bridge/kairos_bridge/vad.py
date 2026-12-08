"""Finding speech in the microphone stream, for local recognition and voice tracking.

A `Segmenter` cuts 16 kHz audio into speech segments with a voice-activity
detector (`EnergyVad` by default, `WebRtcVad` if `webrtcvad` is installed) and
tells its listeners about each segment as it happens:

    on_start(start_ms)                       a segment begins (with a little audio from before it)
    on_frame(frame, voiced)                  every 30 ms frame of the segment (float32, 16 kHz)
    on_end(start_ms, end_ms, voiced_ms)      the segment is over; end_ms is where speech stopped

Times are milliseconds since the segmenter started (or was reset). Only the
current frame and a short pre-roll are held here; what a listener keeps is up
to it.

Needs numpy.
"""

from __future__ import annotations

from collections import deque
from typing import Iterable, Optional, Protocol

import numpy as np

from .audio import RATE, float_to_pcm

FRAME_MS = 30
FRAME = RATE * FRAME_MS // 1000  # 480 samples


def level_db(frame: np.ndarray) -> float:
    """Frame power in dB relative to full scale (a full-scale sine is about -3 dB)."""
    return float(10.0 * np.log10(np.mean(np.square(frame, dtype=np.float64)) + 1e-12))


class Vad(Protocol):
    def is_speech(self, frame: np.ndarray) -> bool: ...


class EnergyVad:
    """Speech is a frame clearly louder than the room's background, and not too quiet overall.

    The background level is tracked as the session goes: it falls quickly when
    the room gets quieter and rises slowly when it gets noisier. A sound that
    stays within `steady_db` of the same level for `steady_s` (a fan, a
    projector) becomes the background at once: speech is never that even.
    """

    def __init__(self, margin_db: float = 10.0, min_db: float = -50.0, floor_db: float = -60.0,
                 steady_s: float = 1.5, steady_db: float = 6.0):
        self.margin_db, self.min_db = margin_db, min_db
        self.floor = floor_db
        self.steady_db = steady_db
        self.recent: deque[float] = deque(maxlen=max(2, int(steady_s * 1000 / FRAME_MS)))

    def is_speech(self, frame: np.ndarray) -> bool:
        level = level_db(frame)
        self.recent.append(level)
        if len(self.recent) == self.recent.maxlen and max(self.recent) - min(self.recent) < self.steady_db:
            self.floor = max(self.floor, sum(self.recent) / len(self.recent))
        speech = level > max(self.floor + self.margin_db, self.min_db)
        if level < self.floor:
            self.floor += 0.2 * (level - self.floor)
        elif not speech:
            self.floor += 0.02 * (level - self.floor)
        else:
            self.floor += 0.0005 * (level - self.floor)  # very slowly, so long turns aren't lost
        self.floor = min(max(self.floor, -80.0), -25.0)
        return speech


class WebRtcVad:
    """The WebRTC voice-activity detector (`pip install webrtcvad-wheels`), with a minimum level."""

    def __init__(self, aggressiveness: int = 2, min_db: float = -55.0):
        import webrtcvad  # noqa: PLC0415 - optional

        self.vad = webrtcvad.Vad(aggressiveness)
        self.min_db = min_db

    def is_speech(self, frame: np.ndarray) -> bool:
        return level_db(frame) > self.min_db and self.vad.is_speech(float_to_pcm(frame), RATE)


def make_vad(kind: str = "energy") -> Vad:
    if kind == "webrtc":
        return WebRtcVad()
    if kind == "energy":
        return EnergyVad()
    raise ValueError(f"unknown voice-activity detector {kind!r}: use energy or webrtc")


class SegmentListener(Protocol):
    def on_start(self, start_ms: int) -> None: ...
    def on_frame(self, frame: np.ndarray, voiced: bool) -> None: ...
    def on_end(self, start_ms: int, end_ms: int, voiced_ms: int) -> None: ...


class Segmenter:
    """Streaming speech segmentation. Feed float32 audio at 16 kHz in chunks of any size."""

    def __init__(self, vad: Optional[Vad] = None, listeners: Iterable[SegmentListener] = (), *,
                 onset_frames: int = 3, onset_window: int = 5, end_ms: int = 600, pre_roll_ms: int = 240,
                 max_ms: int = 20000):
        self.vad = vad or EnergyVad()
        self.listeners = list(listeners)
        self.onset_frames, self.end_frames = onset_frames, max(1, end_ms // FRAME_MS)
        self.max_frames = max(1, max_ms // FRAME_MS)
        self.recent: deque[bool] = deque(maxlen=onset_window)
        self.pre_roll: deque[np.ndarray] = deque(maxlen=max(onset_window, pre_roll_ms // FRAME_MS))
        self.reset()

    def reset(self) -> None:
        """Forget any open segment and start the clock again (a new session)."""
        self.buf = np.zeros(0, dtype=np.float32)
        self.frames = 0  # frames seen since reset
        self.in_speech = False
        self.recent.clear()
        self.pre_roll.clear()

    @property
    def now_ms(self) -> int:
        return self.frames * FRAME_MS

    def feed(self, x: np.ndarray) -> None:
        buf = np.concatenate([self.buf, np.asarray(x, dtype=np.float32)])
        n = len(buf) // FRAME
        for i in range(n):
            self._frame(buf[i * FRAME:(i + 1) * FRAME])
        self.buf = buf[n * FRAME:]

    def end(self) -> None:
        """End the open segment now, if there is one (the microphone was muted, the session ended)."""
        if self.in_speech:
            self._close(self.last_voiced_ms)

    def _frame(self, frame: np.ndarray) -> None:
        voiced = bool(self.vad.is_speech(frame))
        self.frames += 1
        if not self.in_speech:
            self.recent.append(voiced)
            self.pre_roll.append(frame)
            if voiced and sum(self.recent) >= self.onset_frames:
                self._open()
            return
        self._emit(frame, voiced)
        if self.seg_frames >= self.max_frames:  # a long turn: cut it, and go on if speech continues
            self._close(self.now_ms if voiced else self.last_voiced_ms)
            if voiced:
                self.recent.clear()
                self.recent.extend([True] * self.onset_frames)
                self._open(pre_roll=False)
        elif self.trailing >= self.end_frames:
            self._close(self.last_voiced_ms)

    def _open(self, pre_roll: bool = True) -> None:
        frames = list(self.pre_roll) if pre_roll else []
        flags = list(self.recent)[-len(frames):] if frames else []
        flags = [False] * (len(frames) - len(flags)) + flags
        self.in_speech = True
        self.seg_frames = self.voiced_frames = self.trailing = 0
        self.start_ms = self.now_ms - len(frames) * FRAME_MS
        self.last_voiced_ms = self.now_ms
        self.pre_roll.clear()
        for listener in self.listeners:
            listener.on_start(self.start_ms)
        offset = len(frames)
        for i, (frame, voiced) in enumerate(zip(frames, flags)):
            self._emit(frame, voiced, end_ms=self.now_ms - (offset - 1 - i) * FRAME_MS)

    def _emit(self, frame: np.ndarray, voiced: bool, end_ms: Optional[int] = None) -> None:
        self.seg_frames += 1
        if voiced:
            self.voiced_frames += 1
            self.trailing = 0
            self.last_voiced_ms = self.now_ms if end_ms is None else end_ms
        else:
            self.trailing += 1
        for listener in self.listeners:
            listener.on_frame(frame, voiced)

    def _close(self, end_ms: int) -> None:
        self.in_speech = False
        self.recent.clear()
        start, voiced_ms = self.start_ms, self.voiced_frames * FRAME_MS
        for listener in self.listeners:
            listener.on_end(start, max(end_ms, start), voiced_ms)
