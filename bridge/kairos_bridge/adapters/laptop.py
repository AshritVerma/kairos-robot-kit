"""No robot needed: Kairos on a laptop.

Cues show in the terminal, lines are spoken with the computer's own
text-to-speech (`say` on macOS, `espeak`/`spd-say` on Linux, SAPI on Windows),
and the microphone is the laptop's (needs `pip install sounddevice`). It is
also the simplest example of a body to copy.
"""

from __future__ import annotations

import asyncio
import platform
import shutil
import sys
import time

from ..body import Body, Cue

GLYPHS = {
    Cue.LISTENING: ("\033[90m", "( listening )"),
    Cue.THINKING: ("\033[34m", "( thinking… )"),
    Cue.HAND_RAISED: ("\033[33m", "[ ✋ I have a thought ]"),
    Cue.SPEAKING: ("\033[36m", "( speaking )"),
}
WORDS_PER_S = 2.6  # for printing lines when there is no text-to-speech


def tts_command(text: str) -> list[str] | None:
    system = platform.system()
    if system == "Darwin" and shutil.which("say"):
        return ["say", text]
    if system == "Linux":
        for exe in ("spd-say", "espeak-ng", "espeak"):
            if shutil.which(exe):
                return [exe, "--wait", text] if exe == "spd-say" else [exe, text]
    if system == "Windows":
        ps = ("Add-Type -AssemblyName System.Speech; "
              "(New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak([Console]::In.ReadToEnd())")
        return ["powershell", "-NoProfile", "-Command", ps]
    return None


async def laptop_mic(rate: int = 16000, block_ms: int = 100):
    """16-bit mono PCM from the default input device."""
    try:
        import sounddevice as sd
    except (ImportError, OSError) as e:  # OSError: sounddevice is installed but PortAudio isn't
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

    def __init__(self, quiet: bool = False, output_device: str | None = None):
        """`output_device`: play Kairos's voice on this sound device instead of the
        default one, e.g. a virtual cable into a video call (see docs/rooms.md)."""
        self.quiet = quiet
        self._proc: asyncio.subprocess.Process | None = None
        self._output = None
        try:
            import sounddevice  # noqa: F401
            self.can_play_audio = True
        except (ImportError, OSError):  # OSError: sounddevice is installed but PortAudio isn't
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
        if self._output is not None:
            from ..speech_render import render
            rendered = await render(text)
            if rendered is not None:
                pcm, rate = rendered
                from ..voice import frames
                await self._output.play(frames(pcm, rate // 5), rate, on_start)
                return
        cmd = tts_command(text)
        if on_start:
            on_start(time.time())
        if cmd is None:
            print(f"  [Kairos says] {text}", flush=True)
            await asyncio.sleep(len(text.split()) / WORDS_PER_S)
            return
        stdin = asyncio.subprocess.PIPE if platform.system() == "Windows" else None
        self._proc = await asyncio.create_subprocess_exec(*cmd, stdin=stdin, stdout=asyncio.subprocess.DEVNULL,
                                                          stderr=asyncio.subprocess.DEVNULL)
        if stdin:
            self._proc.stdin.write(text.encode())
            self._proc.stdin.close()
        await self._proc.wait()
        self._proc = None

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
        if self._proc and self._proc.returncode is None:
            self._proc.kill()
        try:
            import sounddevice as sd
            sd.stop()
        except Exception:  # noqa: BLE001
            pass
