"""Text-to-speech engines for the laptop body (`--tts system|piper|print`).

    system   the computer's own voice: `say` on macOS, spd-say/espeak-ng/espeak on
             Linux, SAPI on Windows (the default; prints lines if none is found)
    piper    Piper, a fast local neural voice (`pip install "kairos-bridge[piper]"`
             and a voice model: `--tts piper --tts-voice en_US-lessac-medium.onnx`)
    print    no sound: prints each line and waits about as long as saying it would take

An engine has two methods, so another one is easy to add:

    class MyTts(Tts):
        name = "mine"
        async def say(self, text, on_start=None):   # return when it has finished speaking
            ...
        async def stop(self):                        # cut it off
            ...
"""

from __future__ import annotations

import asyncio
import json
import os
import platform
import shutil
import tempfile
import time
import wave
from typing import Callable, Optional

WORDS_PER_S = 2.6  # for printing lines when there is no text-to-speech
TTS_ENGINES = ("system", "piper", "print")


class Tts:
    name = "tts"

    async def say(self, text: str, on_start=None) -> None:
        """Say `text`; call `on_start(time.time())` when the sound starts; return when it's done."""
        raise NotImplementedError

    async def stop(self) -> None:
        """Cut off whatever is being said."""


class PrintTts(Tts):
    """No sound: print the line and take as long as saying it would."""

    name = "print"

    def __init__(self, words_per_s: float = WORDS_PER_S):
        self.words_per_s = words_per_s
        self._stop = asyncio.Event()

    async def say(self, text: str, on_start=None) -> None:
        if on_start:
            on_start(time.time())
        print(f"  [Kairos says] {text}", flush=True)
        self._stop = asyncio.Event()
        try:
            await asyncio.wait_for(self._stop.wait(), len(text.split()) / self.words_per_s)
        except asyncio.TimeoutError:
            pass

    async def stop(self) -> None:
        self._stop.set()


class SystemTts(Tts):
    """The computer's own text-to-speech, run as a command per line."""

    name = "system"

    def __init__(self, voice: Optional[str] = None, language: Optional[str] = None):
        self.voice = voice
        self.language = language
        self._proc: asyncio.subprocess.Process | None = None
        self._fallback = PrintTts()

    def command(self, text: str) -> list[str] | None:
        system = platform.system()
        if system == "Darwin" and shutil.which("say"):
            return ["say", "-v", self.voice, text] if self.voice else ["say", text]
        if system == "Linux":
            for exe in ("spd-say", "espeak-ng", "espeak"):
                if shutil.which(exe):
                    if exe == "spd-say":
                        opts = (["-y", self.voice] if self.voice else []) + (["-l", self.language] if self.language else [])
                        return [exe, "--wait", *opts, text]
                    choice = self.voice or self.language
                    return [exe, "-v", choice, text] if choice else [exe, text]
        if system == "Windows":
            select = f"$s.SelectVoice('{self.voice.replace(chr(39), chr(39) * 2)}'); " if self.voice else ""
            ps = ("Add-Type -AssemblyName System.Speech; "
                  "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
                  f"{select}$s.Speak([Console]::In.ReadToEnd())")
            return ["powershell", "-NoProfile", "-Command", ps]
        return None

    async def say(self, text: str, on_start=None) -> None:
        cmd = self.command(text)
        if cmd is None:
            await self._fallback.say(text, on_start)
            return
        if on_start:
            on_start(time.time())
        stdin = asyncio.subprocess.PIPE if platform.system() == "Windows" else None
        self._proc = await asyncio.create_subprocess_exec(*cmd, stdin=stdin, stdout=asyncio.subprocess.DEVNULL,
                                                          stderr=asyncio.subprocess.DEVNULL)
        if stdin:
            self._proc.stdin.write(text.encode())
            self._proc.stdin.close()
        await self._proc.wait()
        self._proc = None

    async def stop(self) -> None:
        if self._proc and self._proc.returncode is None:
            self._proc.kill()
        await self._fallback.stop()


# ── Playing raw PCM (for engines that make audio rather than sound) ───────────


class Sink:
    """Somewhere to play 16-bit mono PCM as it arrives."""

    async def write(self, data: bytes) -> None:
        raise NotImplementedError

    async def close(self) -> None:
        """Wait until everything written has played."""

    async def abort(self) -> None:
        """Stop now."""


class SoundDeviceSink(Sink):
    def __init__(self, rate: int):
        import sounddevice as sd  # noqa: PLC0415 - optional

        self.stream = sd.RawOutputStream(samplerate=rate, channels=1, dtype="int16")
        self.stream.start()

    async def write(self, data: bytes) -> None:
        await asyncio.to_thread(self.stream.write, data)

    async def close(self) -> None:
        await asyncio.to_thread(self.stream.stop)
        self.stream.close()

    async def abort(self) -> None:
        self.stream.abort()
        self.stream.close()


class CommandSink(Sink):
    """A player that reads raw PCM on its standard input (aplay, paplay, ffplay)."""

    def __init__(self, cmd: list[str]):
        self.cmd = cmd
        self.proc: asyncio.subprocess.Process | None = None

    async def write(self, data: bytes) -> None:
        if self.proc is None:
            self.proc = await asyncio.create_subprocess_exec(*self.cmd, stdin=asyncio.subprocess.PIPE,
                                                             stdout=asyncio.subprocess.DEVNULL,
                                                             stderr=asyncio.subprocess.DEVNULL)
        self.proc.stdin.write(data)
        await self.proc.stdin.drain()

    async def close(self) -> None:
        if self.proc:
            self.proc.stdin.close()
            await self.proc.wait()

    async def abort(self) -> None:
        if self.proc and self.proc.returncode is None:
            self.proc.kill()


class FileSink(Sink):
    """Collects the audio, then plays it as a WAV file (afplay on macOS)."""

    def __init__(self, rate: int, player: list[str]):
        self.rate, self.player = rate, player
        self.data = bytearray()
        self.proc: asyncio.subprocess.Process | None = None
        self.aborted = False

    async def write(self, data: bytes) -> None:
        self.data += data

    async def close(self) -> None:
        if self.aborted or not self.data:
            return
        fd, path = tempfile.mkstemp(suffix=".wav")
        os.close(fd)
        try:
            with wave.open(path, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(self.rate)
                w.writeframes(bytes(self.data))
            self.proc = await asyncio.create_subprocess_exec(*self.player, path, stdout=asyncio.subprocess.DEVNULL,
                                                             stderr=asyncio.subprocess.DEVNULL)
            await self.proc.wait()
        finally:
            os.unlink(path)

    async def abort(self) -> None:
        self.aborted = True
        if self.proc and self.proc.returncode is None:
            self.proc.kill()


def pcm_sink(rate: int) -> Sink:
    """The best way this computer has to play raw PCM."""
    try:
        return SoundDeviceSink(rate)
    except Exception:  # noqa: BLE001 - no sounddevice, or no output device
        pass
    if shutil.which("aplay"):
        return CommandSink(["aplay", "-q", "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", str(rate), "-"])
    if shutil.which("paplay"):
        return CommandSink(["paplay", "--raw", "--format=s16le", "--channels=1", f"--rate={rate}"])
    if shutil.which("ffplay"):
        return CommandSink(["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", "-f", "s16le",
                            "-ar", str(rate), "-ac", "1", "-i", "-"])
    if shutil.which("afplay"):
        return FileSink(rate, ["afplay"])
    raise RuntimeError("no way to play audio: pip install sounddevice, or install aplay/paplay/ffplay")


class PiperTts(Tts):
    """Piper (a local neural voice): `piper --model voice.onnx --output-raw`, played as it is made."""

    name = "piper"

    def __init__(self, model: str, *, piper: Optional[str] = None, rate: Optional[int] = None,
                 sink: Callable[[int], Sink] = pcm_sink):
        self.model = model
        self.piper = piper or os.environ.get("KAIROS_PIPER") or shutil.which("piper") or "piper"
        self.rate = rate or model_rate(model)
        self.sink_factory = sink
        self._proc: asyncio.subprocess.Process | None = None
        self._sink: Sink | None = None

    async def say(self, text: str, on_start=None) -> None:
        self._proc = proc = await asyncio.create_subprocess_exec(
            self.piper, "--model", self.model, "--output-raw", stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        proc.stdin.write(text.encode() + b"\n")
        proc.stdin.close()
        self._sink = sink = self.sink_factory(self.rate)
        started = False
        carry = b""
        try:
            while True:
                chunk = await proc.stdout.read(8192)
                if not chunk:
                    break
                chunk, carry = carry + chunk, b""
                if len(chunk) % 2:  # keep whole samples
                    chunk, carry = chunk[:-1], chunk[-1:]
                if not started:
                    started = True
                    if on_start:
                        on_start(time.time())
                await sink.write(chunk)
            await sink.close()
        finally:
            if proc.returncode is None:
                await proc.wait()
            self._proc = self._sink = None

    async def stop(self) -> None:
        if self._proc and self._proc.returncode is None:
            self._proc.kill()
        if self._sink:
            await self._sink.abort()


def model_rate(model: str, default: int = 22050) -> int:
    """A Piper voice's sample rate, from the .onnx.json next to it."""
    for config in (model + ".json", os.path.splitext(model)[0] + ".json"):
        try:
            with open(config, encoding="utf-8") as f:
                return int(json.load(f)["audio"]["sample_rate"])
        except (OSError, KeyError, ValueError, TypeError):
            continue
    return default


def make_tts(kind: str = "system", voice: Optional[str] = None, language: Optional[str] = None) -> Tts:
    """An engine by name: system, piper (`voice` is the .onnx model, or PIPER_MODEL), print."""
    if kind == "system":
        return SystemTts(voice=voice, language=language)
    if kind == "print":
        return PrintTts()
    if kind == "piper":
        model = voice or os.environ.get("PIPER_MODEL")
        if not model:
            raise ValueError("--tts piper needs a voice model: --tts-voice path/to/voice.onnx (or PIPER_MODEL)")
        return PiperTts(model)
    raise ValueError(f"unknown text-to-speech engine {kind!r}: use {', '.join(TTS_ENGINES)}")
