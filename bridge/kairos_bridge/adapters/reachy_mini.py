"""Kairos on Reachy Mini.

Uses the robot's Python SDK (`pip install "kairos-bridge[reachy-mini]"`), which
talks to the Reachy Mini daemon (on the Wireless version it runs on the robot;
on the Lite, start it on the computer the robot is plugged into). Built from the
Reachy Mini documentation's Python SDK guide and its ReachyMini API reference
(goto_target, look_at_world, media.push_audio_sample, media.get_audio_sample).

Cues are in the antennas ([right, left], radians in the SDK): upright = listening,
both a little out = thinking, one swung out like a raised hand = hand up (it
waves when reminded), slightly out = speaking. `look_at` points the head at a
spot a meter away (`look_at_world`, x forward, y left, z up; the body turns too
when needed); a nod is a quick dip of that gaze.

Speech: with `speaker=robot` (the default) each line is rendered with the
laptop's text-to-speech (or Kairos's synthesized voice) and played through the
robot's speaker; with `speaker=laptop` the laptop speaks (`output_device` picks
a sound device). The robot's microphones are used with `robot_mic=1`; otherwise
use the laptop's (the default).
"""

from __future__ import annotations

import asyncio
import math
import threading
import time
from typing import Optional

from ..body import Body, Cue
from ._common import gaze_point

ANTENNAS_DEG = {  # [right, left]
    Cue.LISTENING: (0, 0),
    Cue.THINKING: (35, 35),
    Cue.HAND_RAISED: (75, 0),
    Cue.SPEAKING: (15, 15),
}
MOVE_S = 0.4
GAZE_S = 0.6
GAZE_DISTANCE_M = 1.0
LEAD_S = 0.3  # how far ahead of playback audio is pushed to the robot


class ReachyMiniBody(Body):
    name = "reachy-mini"
    description = ("you speak through Reachy Mini, a small expressive robot with a moving head and two antennas, "
                   "in the room")
    mic_rate = 16000
    has_own_voice = True
    looks = {
        "listening": "both antennas are upright",
        "thinking": "both antennas lean out a little",
        "hand": "one antenna swings out like a raised hand and the other stays upright",
        "speaking": "both antennas lean out slightly",
        "remind": "the raised antenna waves twice",
        "nod": "its head dips and comes back",
        "look": "its head turns that way (its body too, for a wide turn)",
        "voice": "this computer's text-to-speech, from the robot's speaker (this computer's with --opt speaker=laptop)",
    }

    def __init__(self, host: Optional[str] = None, port: int = 8000, speaker: str = "robot",
                 robot_mic: bool = False, hand: str = "right", look_height_m: float = 0.15,
                 output_device: Optional[str] = None, media_backend: str = "default"):
        self.host, self.port = host, int(port)
        self.speaker = speaker if speaker in ("robot", "laptop") else "robot"
        self.robot_mic = bool(robot_mic)
        self.hand = hand
        self.look_height_m = float(look_height_m)
        self.media_backend = media_backend
        from .laptop import LaptopBody
        self.laptop = LaptopBody(quiet=True, output_device=output_device)
        self.mini = None
        self.cue: Optional[Cue] = None
        self.gaze: Optional[float] = None
        self._motion = asyncio.Lock()
        self._stop = threading.Event()
        self._playing = False

    @property
    def can_play_audio(self) -> bool:
        """Kairos's synthesized voice plays through the robot's speaker, or, when the laptop
        speaks, through the laptop's (which needs sounddevice)."""
        return self.speaker == "robot" or self.laptop.can_play_audio

    def _antennas(self, cue: Cue) -> list[float]:
        right, left = ANTENNAS_DEG[cue]
        if self.hand == "left":
            right, left = left, right
        return [math.radians(right), math.radians(left)]

    async def _move(self, fn, *args, **kwargs) -> None:
        async with self._motion:  # the daemon refuses a move while another runs
            await asyncio.to_thread(fn, *args, **kwargs)

    # ── Body ─────────────────────────────────────────────────────────────

    async def connect(self) -> None:
        try:
            from reachy_mini import ReachyMini
        except ImportError as e:
            raise SystemExit('The Reachy Mini body needs its SDK: pip install "kairos-bridge[reachy-mini]"') from e
        options = {"media_backend": self.media_backend if (self.speaker == "robot" or self.robot_mic)
                   else "no_media"}
        if self.host:
            options.update(host=self.host, port=self.port, connection_mode="network")
        self.mini = await asyncio.to_thread(lambda: ReachyMini(**options))
        if self.speaker == "robot" and await asyncio.to_thread(self._audio_rate, "output") <= 0:
            print("[reachy-mini] the robot's speaker isn't available from here (see the SDK's media docs); "
                  "speaking through the laptop")
            self.speaker = "laptop"
        await self.look_at(None)
        await self.show(Cue.LISTENING)

    def _audio_rate(self, which: str) -> int:
        """The robot's audio rate, or -1 if its audio isn't available (the SDK then returns -1)."""
        try:
            media = self.mini.media
            rate = media.get_output_audio_samplerate() if which == "output" else media.get_input_audio_samplerate()
            return int(rate)
        except Exception:  # noqa: BLE001 - no media backend
            return -1

    async def close(self) -> None:
        if self.mini is None:
            return
        try:
            await self.show(Cue.LISTENING)
        finally:
            await asyncio.to_thread(self.mini.__exit__, None, None, None)

    async def show(self, cue: Cue) -> None:
        self.cue = cue
        await self._move(self.mini.goto_target, antennas=self._antennas(cue), duration=MOVE_S, body_yaw=None)

    async def remind(self) -> None:
        raised = self._antennas(Cue.HAND_RAISED)
        lowered = [a * 0.5 for a in raised]
        for antennas in (lowered, raised, lowered, raised):
            await self._move(self.mini.goto_target, antennas=antennas, duration=0.2, body_yaw=None)

    async def acknowledge(self) -> None:
        forward, left = gaze_point(self.gaze, GAZE_DISTANCE_M)
        await self._move(self.mini.look_at_world, forward, left, self.look_height_m - 0.25, duration=0.25)
        await self._move(self.mini.look_at_world, forward, left, self.look_height_m, duration=0.3)

    async def look_at(self, azimuth_deg: Optional[float]) -> None:
        self.gaze = azimuth_deg
        forward, left = gaze_point(azimuth_deg, GAZE_DISTANCE_M)
        await self._move(self.mini.look_at_world, forward, left, self.look_height_m, duration=GAZE_S)

    # ── Voice ────────────────────────────────────────────────────────────

    async def say(self, text: str, on_start=None) -> None:
        if self.speaker == "robot":
            from ..speech_render import render
            rendered = await render(text)
            if rendered is not None:
                pcm, rate = rendered
                await self.play([pcm], rate, on_start)
                return
            print("[reachy-mini] no text-to-speech to render with; speaking through the laptop")
            self.speaker = "laptop"
        await self.laptop.say(text, on_start)

    async def play(self, pcm, rate: int, on_start=None) -> None:
        if self.speaker == "laptop":
            await self.laptop.play(pcm, rate, on_start)
            return
        self._stop = threading.Event()
        await asyncio.to_thread(self._play_on_robot, b"".join(pcm), rate, self._stop, on_start)

    def _play_on_robot(self, data: bytes, rate: int, stop: threading.Event, on_start) -> None:
        import numpy as np

        from ..pcm import Resampler, pcm_to_array
        media = self.mini.media
        if not self._playing:
            media.start_playing()
            self._playing = True
        out_rate = self._audio_rate("output")
        if out_rate <= 0:
            raise RuntimeError("the robot's speaker isn't available")
        samples = pcm_to_array(data)[:, 0]
        if out_rate != rate:
            samples = np.concatenate([Resampler(rate, out_rate).process(samples), np.zeros(64, np.float32)])
        step = out_rate // 10  # 100 ms
        start = time.monotonic()
        if on_start:
            on_start(time.time())
        for i in range(0, len(samples), step):
            if stop.is_set():
                return
            media.push_audio_sample(samples[i:i + step].astype(np.float32))
            ahead = start + (i + step) / out_rate - time.monotonic()
            if ahead > LEAD_S and stop.wait(ahead - LEAD_S):
                return
        stop.wait(max(0.0, start + len(samples) / out_rate - time.monotonic()))

    async def stop_speaking(self) -> None:
        self._stop.set()
        await self.laptop.stop_speaking()

    # ── Microphone ───────────────────────────────────────────────────────

    def mic(self):
        if not self.robot_mic:
            raise NotImplementedError
        return self._robot_mic()

    async def _robot_mic(self):
        from ..pcm import Resampler, array_to_pcm
        media = self.mini.media
        rate = await asyncio.to_thread(self._audio_rate, "input")
        if rate <= 0:
            print("[reachy-mini] the robot's microphones aren't available from here; using the laptop's")
            async for chunk in self.laptop.mic():
                yield chunk
            return
        await asyncio.to_thread(media.start_recording)
        resampler = Resampler(rate, self.mic_rate) if rate != self.mic_rate else None
        try:
            while True:
                sample = await asyncio.to_thread(media.get_audio_sample)
                if sample is None or len(sample) == 0:
                    await asyncio.sleep(0.02)
                    continue
                mono = sample.mean(axis=1) if sample.ndim == 2 else sample
                if resampler:
                    mono = resampler.process(mono)
                yield array_to_pcm(mono)
        finally:
            await asyncio.to_thread(media.stop_recording)
