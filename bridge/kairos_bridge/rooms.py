"""Several bodies at once, and rooms with people on a video call.

`MultiBody([jibo, misty], voice=0)`: one Kairos in several robots. Every body
shows the cues, nods, shows the recording light and turns toward whoever is
speaking; one of them speaks (`voice`), and the bridge hears through the
voice body's microphone, or else through the first body that has one.

`mix_mics(room, call)`: hear the room and a video call at once. Each source is a
stream of mono 16-bit PCM; give a source's own rate as `MicSource(stream, 48000)`.
The mix comes out at one rate and keeps time with the first source (the room).
See docs/rooms.md for the video-call setup (BlackHole, VB-Cable, PulseAudio).
"""

from __future__ import annotations

import asyncio
from typing import AsyncIterator, Callable, NamedTuple, Optional, Sequence

from .body import Body, Cue


def has_mic(body: Body) -> bool:
    """Whether `body.mic()` gives a stream (it isn't started)."""
    try:
        body.mic()
    except NotImplementedError:
        return False
    return True


class MultiBody(Body):
    """Mirrors cues, acknowledgments, gaze and the recording light to every body and
    speaks through one of them. A single body wrapped in it behaves as itself, which
    the command line uses to know when Kairos is talking (see `talking`)."""

    def __init__(self, bodies: Sequence[Body], voice: int = 0, *, mic: Optional[int] = None,
                 name: Optional[str] = None, description: Optional[str] = None,
                 log: Callable[[str], None] = print):
        if not bodies:
            raise ValueError("MultiBody needs at least one body")
        self.bodies = list(bodies)
        self.voice = self.bodies[voice]
        if mic is not None:
            self.mic_body: Optional[Body] = self.bodies[mic]
        else:
            ordered = [self.voice] + [b for b in self.bodies if b is not self.voice]
            self.mic_body = next((b for b in ordered if has_mic(b)), None)
        self.name = name or "+".join(b.name for b in self.bodies)
        self.description = description or self._describe()
        self.mic_rate = (self.mic_body or self.voice).mic_rate
        self.has_own_voice = self.voice.has_own_voice
        self.can_play_audio = self.voice.can_play_audio
        self.hears_itself = self.voice.hears_itself
        self.bridge = None
        self.cue: Optional[Cue] = None
        self.log = log

    def _describe(self) -> Optional[str]:
        others = [b.name for b in self.bodies if b is not self.voice]
        if not others:
            return self.voice.description
        base = self.voice.description or f"you speak through {self.voice.name}, a robot in the room"
        return f"{base}; other robots in the room ({', '.join(others)}) show your signals too"

    @property
    def talking(self) -> bool:
        """True while the bridge has Kairos talking (its microphone is then muted)."""
        return bool(self.bridge is not None and getattr(self.bridge, "talking", False))

    def attach(self, bridge) -> None:
        self.bridge = bridge
        for body in self.bodies:
            body.attach(bridge)

    async def connect(self) -> None:
        await asyncio.gather(*(body.connect() for body in self.bodies))

    async def close(self) -> None:
        await self._each("close")

    def mic(self):
        if self.mic_body is None:
            raise NotImplementedError
        return self.mic_body.mic()

    async def show(self, cue: Cue) -> None:
        self.cue = cue
        await self._each("show", cue)

    async def remind(self) -> None:
        await self._each("remind")

    async def acknowledge(self) -> None:
        await self._each("acknowledge")

    async def look_at(self, azimuth_deg: Optional[float]) -> None:
        await self._each("look_at", azimuth_deg)

    async def show_recording(self, on: bool) -> None:
        await self._each("show_recording", on)

    async def say(self, text: str, on_start=None) -> None:
        await self.voice.say(text, on_start)

    async def play(self, pcm, rate: int, on_start=None) -> None:
        await self.voice.play(pcm, rate, on_start)

    async def stop_speaking(self) -> None:
        await self.voice.stop_speaking()

    async def _each(self, method: str, *args) -> None:
        async def one(body: Body) -> None:
            fn = getattr(body, method, None)
            if fn is None:
                return
            try:
                await fn(*args)
            except Exception as e:  # noqa: BLE001 - one robot's trouble shouldn't stop the others
                self.log(f"[{body.name}] {method} failed: {e}")

        await asyncio.gather(*(one(body) for body in self.bodies))


# ── Mixing microphones ───────────────────────────────────────────────────

class MicSource(NamedTuple):
    """A microphone stream (an async iterable of mono 16-bit PCM, or a function
    returning one) and its sample rate."""

    stream: object
    rate: int


async def mix_mics(*sources, rate: int = 16000, gains: Optional[Sequence[float]] = None,
                   max_lag_ms: int = 500, log: Callable[[str], None] = print) -> AsyncIterator[bytes]:
    """Mono 16-bit PCM at `rate`: the sum of `sources`, each resampled to `rate`.

    The first source sets the pace: each of its chunks comes out mixed with whatever
    the other sources delivered meanwhile (silence if nothing came; at most
    `max_lag_ms` is kept, so a faster clock can't build up a delay). The mix ends
    when the first source does; another source that stops is treated as silence."""
    import numpy as np

    from .pcm import Resampler, array_to_pcm, pcm_to_array

    specs = [s if isinstance(s, MicSource) else MicSource(*s) if isinstance(s, tuple) else MicSource(s, rate)
             for s in sources]
    if not specs:
        raise ValueError("mix_mics needs at least one source")
    gains = [float(g) for g in gains] if gains else [1.0] * len(specs)
    gains += [1.0] * (len(specs) - len(gains))
    streams = [s.stream() if callable(s.stream) else s.stream for s in specs]
    resamplers = [Resampler(s.rate, rate) if s.rate != rate else None for s in specs]
    cap = max(1, rate * max_lag_ms // 1000)
    pending = [np.zeros(0, dtype=np.float32) for _ in specs]

    def convert(k: int, chunk: bytes):
        x = pcm_to_array(chunk)[:, 0]
        return resamplers[k].process(x) if resamplers[k] else x

    async def pump(k: int) -> None:
        try:
            async for chunk in streams[k]:
                joined = np.concatenate([pending[k], convert(k, chunk)])
                pending[k] = joined[-cap:]
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - the room keeps going without this input
            log(f"[mix] input {k + 1} stopped: {e}")

    tasks = [asyncio.create_task(pump(k)) for k in range(1, len(specs))]
    try:
        async for chunk in streams[0]:
            out = convert(0, chunk) * gains[0]
            for k in range(1, len(specs)):
                take = pending[k][:len(out)]
                out[:len(take)] += take * gains[k]
                pending[k] = pending[k][len(take):]
            if len(out):
                yield array_to_pcm(out)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for stream in streams:
            close = getattr(stream, "aclose", None)
            if close is not None:
                try:
                    await close()
                except RuntimeError:  # already running or closed
                    pass
