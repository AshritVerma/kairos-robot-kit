"""The computer's own text-to-speech, rendered to PCM instead of played (speech_render).

Bodies that play audio somewhere other than the default speaker (a video call's
virtual microphone, a robot's speaker) use this to speak in the system voice:
`say -o` on macOS, `espeak-ng -w` / `espeak -w` on Linux, SAPI on Windows.
"""

from __future__ import annotations

import asyncio
import io
import os
import platform
import shutil
import tempfile
import wave
from typing import Optional

WINDOWS_TO_FILE = ("Add-Type -AssemblyName System.Speech; "
                   "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
                   "$s.SetOutputToWaveFile('{path}'); $s.Speak([Console]::In.ReadToEnd()); $s.Dispose()")


def render_command(text: str, path: str) -> Optional[list[str]]:
    """The command that writes `text` as a WAV file to `path`, or None if there is no engine."""
    system = platform.system()
    if system == "Darwin" and shutil.which("say"):
        return ["say", "-o", path, "--data-format=LEI16@22050", text]
    if system == "Linux":
        for exe in ("espeak-ng", "espeak"):
            if shutil.which(exe):
                return [exe, "-w", path, text]
    if system == "Windows":  # the text goes in on stdin; the path is quoted for PowerShell
        return ["powershell", "-NoProfile", "-Command", WINDOWS_TO_FILE.format(path=path.replace("'", "''"))]
    return None


def can_render() -> bool:
    return render_command("x", "x.wav") is not None


def parse_wav(data: bytes) -> tuple[bytes, int]:
    """16-bit mono PCM and its rate from a WAV file (stereo is averaged)."""
    with wave.open(io.BytesIO(data)) as w:
        channels, width, rate = w.getnchannels(), w.getsampwidth(), w.getframerate()
        pcm = w.readframes(w.getnframes())
    if width != 2:
        raise ValueError(f"expected 16-bit audio, got {8 * width}-bit")
    if channels > 1:
        from .devices import downmix
        pcm = downmix(pcm, channels)
    return pcm, rate


async def render(text: str) -> Optional[tuple[bytes, int]]:
    """`text` spoken by the system voice, as (16-bit mono PCM, rate); None if there is no engine."""
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "line.wav")
        cmd = render_command(text, path)
        if cmd is None:
            return None
        windows = platform.system() == "Windows"
        proc = await asyncio.create_subprocess_exec(*cmd, stdin=asyncio.subprocess.PIPE if windows else None,
                                                    stdout=asyncio.subprocess.DEVNULL,
                                                    stderr=asyncio.subprocess.DEVNULL)
        if windows:
            proc.stdin.write(text.encode())
            proc.stdin.close()
        await proc.wait()
        if proc.returncode != 0 or not os.path.exists(path):
            return None
        with open(path, "rb") as f:
            return parse_wav(f.read())
