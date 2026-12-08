"""Helpers shared by the robot adapters: one cue palette, gaze geometry, WAV files."""

from __future__ import annotations

import io
import math
import os
import socket
import wave
from typing import Optional

from ..body import Cue

# One palette for every body, so Kairos looks the same on all of them (0-255 RGB, None = off).
CUE_RGB = {
    Cue.LISTENING: None,
    Cue.THINKING: (0, 38, 153),  # blue
    Cue.HAND_RAISED: (255, 140, 0),  # amber
    Cue.SPEAKING: (0, 153, 128),  # teal
}
HAND_RAISED_TEXT = "I have a thought"
WORDS_PER_S = 2.6


def rgb(cue: Cue) -> tuple[int, int, int]:
    return CUE_RGB[cue] or (0, 0, 0)


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def gaze_point(azimuth_deg: Optional[float], distance_m: float = 1.0) -> tuple[float, float]:
    """(forward, left) in meters for a direction: 0 = straight ahead, positive = the
    robot's left, None = straight ahead."""
    a = math.radians(azimuth_deg or 0.0)
    return distance_m * math.cos(a), distance_m * math.sin(a)


def speech_seconds(text: str) -> float:
    """Roughly how long a robot takes to say `text`."""
    return len(text.split()) / WORDS_PER_S


def wav_bytes(pcm: bytes, rate: int, channels: int = 1) -> bytes:
    """16-bit PCM wrapped in a WAV file."""
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return out.getvalue()


def host_from(host: Optional[str], env: str, robot: str) -> str:
    """The robot's address from an option or an environment variable, or a clear error."""
    host = host or os.environ.get(env)
    if not host:
        raise SystemExit(f"Give {robot}'s name or IP address with --host (or --opt host=...) or {env}.")
    return host


def local_address_toward(host: str) -> str:
    """This computer's IP address as `host` sees it (for robots that fetch audio from us)."""
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe.connect((socket.gethostbyname(host), 9))  # no packet is sent
        return probe.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        probe.close()
