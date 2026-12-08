"""Speech recognition on the bridge (`--asr whisper`), instead of in the brain.

The bridge finds speech segments in the microphone (vad.py), turns each one
into text with a `Recognizer`, and sends it to the brain as an `utterance`
message; the session starts with `"asr": "client"`, so the brain opens no
speech-recognition stream of its own and no audio leaves the computer.

A recognizer is one method, so any engine fits:

    class MyRecognizer(Recognizer):
        name = "my-engine"
        def load(self):                      # optional: load models once, before the session
            ...
        def transcribe(self, pcm, rate):     # 16-bit mono PCM of one segment -> text ("" for none)
            return my_engine(pcm, rate)

`WhisperRecognizer` runs faster-whisper (`pip install "kairos-bridge[whisper]"`);
`FakeRecognizer` returns fixed lines, for tests.
"""

from __future__ import annotations

import asyncio
import os
import re
from dataclasses import dataclass
from typing import Awaitable, Callable, Iterable, Optional

import numpy as np

from .audio import RATE, float_to_pcm, pcm_to_float
from .vad import FRAME_MS


class Recognizer:
    """Turns one speech segment into text. Subclass and implement `transcribe`."""

    name = "recognizer"

    def load(self) -> None:
        """Load models. Called once, off the event loop, before the first segment."""

    def transcribe(self, pcm: bytes, rate: int) -> str:
        """Text for 16-bit little-endian mono PCM at `rate` (one speech segment). Blocking is fine."""
        raise NotImplementedError


class FakeRecognizer(Recognizer):
    """Deterministic stand-in: the given lines in order, then `fallback` (or a function of the audio)."""

    name = "fake"

    def __init__(self, lines: Iterable[str] = (), fallback: str = "", fn: Optional[Callable[[bytes, int], str]] = None):
        self.lines = list(lines)
        self.fallback, self.fn = fallback, fn
        self.heard: list[float] = []  # seconds of audio in each segment it was given
        self.loaded = False

    def load(self) -> None:
        self.loaded = True

    def transcribe(self, pcm: bytes, rate: int) -> str:
        self.heard.append(len(pcm) / 2 / rate)
        if self.fn:
            return self.fn(pcm, rate)
        return self.lines.pop(0) if self.lines else self.fallback


# Whisper sometimes "hears" these in noise or silence.
_NON_SPEECH = re.compile(r"^[\s.,!?…-]*$|^\s*[\[(].*[\])]\s*$")


class WhisperRecognizer(Recognizer):
    """faster-whisper on the CPU (or GPU). `model` is a size ("tiny.en", "base.en", "small",
    "large-v3"...) downloaded on first use, or the path of a converted model folder."""

    name = "whisper"

    def __init__(self, model: Optional[str] = None, *, language: Optional[str] = None, device: str = "auto",
                 compute_type: str = "int8", cpu_threads: int = 0, beam_size: int = 1,
                 download_root: Optional[str] = None, no_speech: float = 0.6):
        english = not language or language.lower().startswith("en")
        self.model_name = model or os.environ.get("KAIROS_WHISPER_MODEL") or ("base.en" if english else "base")
        self.language = (language or ("en" if self.model_name.endswith(".en") else None))
        if self.language:
            self.language = self.language.split("-")[0].lower()
        self.device, self.compute_type, self.cpu_threads = device, compute_type, cpu_threads
        self.beam_size, self.download_root, self.no_speech = beam_size, download_root, no_speech
        self.model = None

    def load(self) -> None:
        if self.model is not None:
            return
        try:
            from faster_whisper import WhisperModel  # noqa: PLC0415 - optional
        except ImportError as e:
            raise RuntimeError('local speech recognition needs faster-whisper: pip install "kairos-bridge[whisper]"') from e
        self.model = WhisperModel(self.model_name, device=self.device, compute_type=self.compute_type,
                                  cpu_threads=self.cpu_threads, download_root=self.download_root)

    def transcribe(self, pcm: bytes, rate: int) -> str:
        self.load()
        audio = pcm_to_float(pcm)
        if rate != RATE:
            from .audio import Resampler  # noqa: PLC0415
            audio = Resampler(rate, RATE).process(audio)
        segments, _info = self.model.transcribe(
            audio, language=self.language, beam_size=self.beam_size, vad_filter=False,
            condition_on_previous_text=False, without_timestamps=True)
        words = []
        for s in segments:
            text = s.text.strip()
            if getattr(s, "no_speech_prob", 0.0) > self.no_speech and getattr(s, "avg_logprob", 0.0) < -1.0:
                continue
            if text and not _NON_SPEECH.match(text):
                words.append(text)
        return " ".join(words)


def make_recognizer(kind: str, *, model: Optional[str] = None, language: Optional[str] = None) -> Recognizer:
    if kind == "whisper":
        return WhisperRecognizer(model, language=language)
    raise ValueError(f"unknown recognizer {kind!r}")


@dataclass
class Segment:
    pcm: bytes
    start_ms: int
    end_ms: int
    speaker: Optional[str]


class LocalRecognition:
    """A segment listener (see vad.py) that sends each speech segment's text as an `utterance`.

    Recognition runs off the event loop, one segment at a time, in order. A
    segment's audio is held in memory only until it has been transcribed.
    """

    def __init__(self, recognizer: Recognizer, send: Callable[[dict], Awaitable[object]], *,
                 speaker: Callable[[], Optional[str]] = lambda: None, min_voiced_ms: int = 300,
                 tail_ms: int = 300, max_backlog: int = 8, log: Callable[[str], None] = print):
        self.recognizer, self.send, self.speaker = recognizer, send, speaker
        self.min_voiced_ms, self.tail_ms, self.max_backlog = min_voiced_ms, tail_ms, max_backlog
        self.log = log
        self.queue: asyncio.Queue[Segment] = asyncio.Queue()
        self.frames: list[np.ndarray] = []
        self.sent = 0

    # ── Segment listener ────────────────────────────────────────────────
    def on_start(self, start_ms: int) -> None:  # noqa: ARG002
        self.frames = []

    def on_frame(self, frame: np.ndarray, voiced: bool) -> None:  # noqa: ARG002
        self.frames.append(frame)

    def on_end(self, start_ms: int, end_ms: int, voiced_ms: int) -> None:
        frames, self.frames = self.frames, []
        if voiced_ms < self.min_voiced_ms or not frames:
            return
        keep = max(1, (end_ms + self.tail_ms - start_ms) // FRAME_MS)  # drop the long silence at the end
        if self.queue.qsize() >= self.max_backlog:
            self.log("[kairos] speech recognition is falling behind; skipped a segment")
            return
        pcm = float_to_pcm(np.concatenate(frames[:keep]))
        self.queue.put_nowait(Segment(pcm, start_ms, end_ms, self.speaker()))

    # ── Worker ──────────────────────────────────────────────────────────
    async def run(self) -> None:
        """Transcribe queued segments until cancelled."""
        try:
            await asyncio.to_thread(self.recognizer.load)
        except Exception as e:  # noqa: BLE001 - say why, keep the session going without it
            self.log(f"[kairos] local speech recognition is off: {e}")
            return
        while True:
            seg = await self.queue.get()
            try:
                await self._transcribe(seg)
            finally:
                self.queue.task_done()  # `await queue.join()` waits for everything queued so far

    async def _transcribe(self, seg: Segment) -> None:
        try:
            text = await asyncio.to_thread(self.recognizer.transcribe, seg.pcm, RATE)
        except Exception as e:  # noqa: BLE001 - one bad segment shouldn't stop recognition
            self.log(f"[kairos] couldn't transcribe a segment: {e}")
            return
        text = " ".join((text or "").split())
        if not text:
            return
        msg = {"type": "utterance", "text": text, "start_ms": seg.start_ms, "end_ms": seg.end_ms}
        if seg.speaker:
            msg["speaker"] = seg.speaker
        self.sent += 1
        await self.send(msg)
