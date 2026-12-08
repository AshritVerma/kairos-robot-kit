"""No robot needed: Kairos on a laptop.

Cues show in the terminal, lines are spoken with the computer's own
text-to-speech (`say` on macOS, `espeak`/`spd-say` on Linux, SAPI on Windows)
or another engine (`--tts`, see tts.py), and the microphone is the laptop's
(needs `pip install sounddevice`). It is also the simplest example of a body
to copy.
"""

from __future__ import annotations

import asyncio
import sys
import time

from ..body import Body, Cue
from ..tts import WORDS_PER_S, SystemTts, Tts  # noqa: F401 - WORDS_PER_S kept for older imports

GLYPHS = {
    Cue.LISTENING: ("\033[90m", "( listening )"),
    Cue.THINKING: ("\033[34m", "( thinking… )"),
    Cue.HAND_RAISED: ("\033[33m", "[ ✋ I have a thought ]"),
    Cue.SPEAKING: ("\033[36m", "( speaking )"),
}


def tts_command(text: str) -> list[str] | None:
    """The command the computer's own text-to-speech would run for `text` (see tts.SystemTts)."""
    return SystemTts().command(text)


async def laptop_mic(rate: int = 16000, block_ms: int = 100):
    """16-bit mono PCM from the default input device."""
    try:
        import sounddevice as sd
    except (ImportError, OSError) as e:  # OSError: installed, but no PortAudio library
        raise NotImplementedError("the laptop microphone needs `pip install sounddevice` (and PortAudio)") from e
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[bytes] = asyncio.Queue()

    def callback(indata, frames, time_info, status):  # noqa: ARG001
        loop.call_soon_threadsafe(queue.put_nowait, bytes(indata))

    with sd.RawInputStream(samplerate=rate, channels=1, dtype="int16", blocksize=rate * block_ms // 1000,
                           callback=callback):
        while True:
            yield await queue.get()


class LaptopBody(Body):
    name = "laptop"
    description = "you hear and speak through a laptop in the room"
    mic_rate = 16000
    has_own_voice = True
    looks = {
        "listening": 'this terminal prints "( listening )"',
        "thinking": 'this terminal prints "( thinking… )"',
        "hand": 'this terminal prints "[ ✋ I have a thought ]"',
        "speaking": 'this terminal prints "( speaking )"',
        "remind": "this terminal prints the hand line again",
        "nod": 'this terminal prints "( nods )"',
        "look": 'this terminal prints where it looks, such as "( looking 40° to the left )"',
        "recording": 'this terminal prints "( ● recording the transcript, no audio )", then "( not recording )"',
        "voice": "this computer's own text-to-speech, from its speakers",
    }

    def __init__(self, quiet: bool = False, tts: Tts | None = None, output_device: str | None = None):
        """`tts`: the text-to-speech engine (default: the computer's own, tts.SystemTts).
        `output_device`: play Kairos's voice on this sound device instead of the
        default one, e.g. a virtual cable into a video call (see docs/rooms.md)."""
        self.quiet = quiet
        self.tts: Tts = tts or SystemTts()
        self._output = None
        try:
            import sounddevice  # noqa: F401
            self.can_play_audio = True
        except (ImportError, OSError):  # OSError: installed, but no PortAudio library
            self.can_play_audio = False
        if output_device:
            from ..devices import DeviceOutput
            self._output = DeviceOutput(output_device)

    def mic(self):
        return laptop_mic(self.mic_rate)

    async def show(self, cue: Cue) -> None:
        if self.quiet:
            return
        color, label = GLYPHS[cue]
        tty = sys.stdout.isatty()
        print(f"{color if tty else ''}{label}{chr(27) + '[0m' if tty else ''}", flush=True)

    async def remind(self) -> None:
        await self.show(Cue.HAND_RAISED)

    async def look_at(self, azimuth_deg) -> None:
        if self.quiet:
            return
        if azimuth_deg is None:
            where = "straight ahead"
        else:
            side = "left" if azimuth_deg > 0 else "right"
            where = "straight ahead" if abs(azimuth_deg) < 1 else f"{abs(azimuth_deg):.0f}° to the {side}"
        print(f"( looking {where} )", flush=True)

    async def say(self, text: str, on_start=None) -> None:
        if self._output is not None:  # into a sound device, such as a video call's microphone
            from ..speech_render import render
            rendered = await render(text)
            if rendered is not None:
                pcm, rate = rendered
                from ..voice import frames
                await self._output.play(frames(pcm, rate // 5), rate, on_start)
                return
        await self.tts.say(text, on_start)

    async def play(self, pcm, rate: int, on_start=None) -> None:
        if self._output is not None:
            await self._output.play(pcm, rate, on_start)
            return
        import sounddevice as sd
        data = b"".join(pcm)
        if on_start:
            on_start(time.time())
        await asyncio.to_thread(self._play_blocking, sd, data, rate)

    @staticmethod
    def _play_blocking(sd, data: bytes, rate: int) -> None:
        with sd.RawOutputStream(samplerate=rate, channels=1, dtype="int16") as out:
            out.write(data)

    async def stop_speaking(self) -> None:
        if self._output is not None:
            self._output.stop()
        await self.tts.stop()
        try:
            import sounddevice as sd
            sd.stop()
        except Exception:  # noqa: BLE001
            pass

    async def acknowledge(self) -> None:
        if not self.quiet:
            print("( nods )", flush=True)

    async def show_recording(self, on: bool) -> None:
        if self.quiet:
            return
        tty = sys.stdout.isatty()
        color, reset = ("\033[31m", "\033[0m") if tty else ("", "")
        print(f"{color}( ● recording the transcript, no audio ){reset}" if on else "( not recording )", flush=True)
