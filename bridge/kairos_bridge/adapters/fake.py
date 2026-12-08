"""A body that only records what it was asked to do. For tests and dry runs."""

from __future__ import annotations

import asyncio
import time

from ..body import Body, Cue


class FakeBody(Body):
    name = "fake"
    description = "you speak through a test harness, not a real robot"
    mic_rate = 16000
    has_own_voice = True
    can_play_audio = True

    def __init__(self, speak_s: float = 0.05, mic_chunks: int | None = None, mic_audio: bytes | None = None,
                 mic_pace: float = 0.1):
        """`mic_audio`: 16-bit PCM at `mic_rate` that the microphone plays once (in 100 ms chunks,
        one every `mic_pace` seconds) before going silent; None streams only silence."""
        self.speak_s = speak_s
        self.mic_chunks = mic_chunks  # None: stream forever
        self.mic_audio = mic_audio
        self.mic_pace = mic_pace
        self.cues: list[Cue] = []
        self.said: list[str] = []
        self.played: list[int] = []  # bytes played per line
        self.events: list[str] = []
        self.recording: list[bool] = []  # every show_recording call
        self.connected = False

    async def connect(self) -> None:
        self.connected = True
        self.events.append("connect")

    async def close(self) -> None:
        self.events.append("close")

    async def mic(self):
        size = self.mic_rate // 10 * 2  # 100 ms
        audio = self.mic_audio or b""
        n = 0
        while self.mic_chunks is None or n < self.mic_chunks:
            await asyncio.sleep(self.mic_pace)
            chunk = audio[n * size:(n + 1) * size]
            n += 1
            yield chunk + bytes(size - len(chunk))

    async def show(self, cue: Cue) -> None:
        if not self.cues or self.cues[-1] != cue:
            self.cues.append(cue)

    async def remind(self) -> None:
        self.events.append("remind")

    async def say(self, text: str, on_start=None) -> None:
        if on_start:
            on_start(time.time())
        self.said.append(text)
        await asyncio.sleep(self.speak_s)

    async def play(self, pcm, rate: int, on_start=None) -> None:
        if on_start:
            on_start(time.time())
        self.played.append(sum(len(f) for f in pcm))
        await asyncio.sleep(self.speak_s)

    async def stop_speaking(self) -> None:
        self.events.append("stop_speaking")

    async def acknowledge(self) -> None:
        self.events.append("acknowledge")

    async def show_recording(self, on: bool) -> None:
        self.recording.append(on)
        self.events.append("recording on" if on else "recording off")
