"""What the bridge does with the microphone besides streaming it to the brain.

`Listening` resamples the body's microphone to 16 kHz and cuts it into speech
segments (vad.py) for the voice tracker (voices.py) and local speech
recognition (asr.py). The bridge creates it when either is on. Needs numpy.
"""

from __future__ import annotations

from typing import Optional

from .audio import RATE, Resampler
from .vad import Segmenter, Vad


class Listening:
    def __init__(self, in_rate: int, *, tracker=None, recognition=None, vad: Optional[Vad] = None):
        self.in_rate = in_rate
        self.resampler = Resampler(in_rate, RATE)
        # The tracker goes first, so a segment's voice label is ready when recognition takes the segment.
        self.segmenter = Segmenter(vad, [x for x in (tracker, recognition) if x is not None])

    def feed(self, pcm: bytes) -> None:
        """One chunk of the body's microphone (16-bit mono PCM at `in_rate`)."""
        self.segmenter.feed(self.resampler.pcm(pcm))

    def cut(self) -> None:
        """End the segment in progress (the microphone was muted or the session ended)."""
        self.segmenter.end()

    def restart(self) -> None:
        """A new session: times start again from zero. Voices heard so far are kept."""
        self.segmenter.end()
        self.segmenter.reset()
        self.resampler = Resampler(self.in_rate, RATE)
