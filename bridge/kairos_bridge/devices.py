"""Sound devices by name: a microphone array, a video call's audio, a second output.

Needs sounddevice and numpy (`pip install "kairos-bridge[rooms]"`). A device is
given by its number or by part of its name, as `python -m kairos_bridge
--list-devices` prints them ("BlackHole 2ch", "CABLE Output", "ReSpeaker", ...).
"""

from __future__ import annotations

import asyncio
import threading
import time
from typing import AsyncIterator, Iterable, Optional

FRAME_MS = 100


def _sd():
    try:
        import sounddevice as sd
    except (ImportError, OSError) as e:  # OSError: sounddevice is installed but PortAudio isn't
        raise RuntimeError('audio devices need sounddevice and PortAudio: pip install "kairos-bridge[rooms]"') from e
    return sd


def list_devices() -> str:
    """Every audio device with its number, channels and default rate."""
    sd = _sd()
    lines = []
    for i, d in enumerate(sd.query_devices()):
        lines.append(f"{i:3d}  {d['name']}  (in {d['max_input_channels']}, out {d['max_output_channels']}, "
                     f"{int(d['default_samplerate'])} Hz)")
    return "\n".join(lines)


def find_device(spec, kind: str = "input") -> Optional[int]:
    """The number of the device `spec` names (a number, or part of a name, any case).
    None stands for the system's default device."""
    if spec is None or spec == "":
        return None
    sd = _sd()
    devices = sd.query_devices()
    key = "max_input_channels" if kind == "input" else "max_output_channels"
    if isinstance(spec, int) or str(spec).strip().isdigit():
        index = int(spec)
        if 0 <= index < len(devices) and devices[index][key] > 0:
            return index
        raise ValueError(f"device {index} has no {kind}s; see --list-devices")
    want = str(spec).lower()
    matches = [i for i, d in enumerate(devices) if want in d["name"].lower() and d[key] > 0]
    if not matches:
        raise ValueError(f"no {kind} device matching {spec!r}; see --list-devices")
    exact = [i for i in matches if devices[i]["name"].lower() == want]
    return (exact or matches)[0]


def device_rate(device: Optional[int], kind: str = "input") -> int:
    sd = _sd()
    info = sd.query_devices(device, kind)
    return int(info["default_samplerate"])


def _supports(device, kind: str, rate: int, channels: int) -> bool:
    sd = _sd()
    check = sd.check_input_settings if kind == "input" else sd.check_output_settings
    try:
        check(device=device, channels=channels, dtype="int16", samplerate=rate)
        return True
    except Exception:  # noqa: BLE001 - PortAudio says no in several ways
        return False


async def device_input(device=None, rate: int = 16000, channels: int = 1,
                       block_ms: int = FRAME_MS) -> AsyncIterator[bytes]:
    """Interleaved 16-bit PCM with `channels` channels at `rate` from an input device.
    If the device can't record at `rate`, it records at its own rate and the audio is
    resampled."""
    sd = _sd()
    index = find_device(device, "input")
    native = rate if _supports(index, "input", rate, channels) else device_rate(index, "input")
    resampler = None
    if native != rate:
        from .pcm import Resampler
        resampler = Resampler(native, rate, channels)
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[bytes] = asyncio.Queue()

    def callback(indata, frames, time_info, status):  # noqa: ARG001
        loop.call_soon_threadsafe(queue.put_nowait, bytes(indata))

    with sd.RawInputStream(device=index, samplerate=native, channels=channels, dtype="int16",
                           blocksize=max(1, native * block_ms // 1000), callback=callback):
        while True:
            chunk = await queue.get()
            yield resampler.process_pcm(chunk) if resampler else chunk


async def device_mic(device=None, rate: int = 16000, block_ms: int = FRAME_MS) -> AsyncIterator[bytes]:
    """Mono 16-bit PCM at `rate` from an input device with any number of channels (a
    call's audio through a virtual device is usually stereo): the channels are averaged."""
    sd = _sd()
    index = find_device(device, "input")
    channels = max(1, min(2, int(sd.query_devices(index, "input")["max_input_channels"])))
    async for chunk in device_input(index, rate, channels, block_ms):
        yield downmix(chunk, channels)


def downmix(pcm: bytes, channels: int) -> bytes:
    if channels == 1:
        return pcm
    from .pcm import array_to_pcm, pcm_to_array
    return array_to_pcm(pcm_to_array(pcm, channels).mean(axis=1))


class DeviceOutput:
    """Plays 16-bit mono PCM on a chosen output device: a virtual cable into a video
    call ("BlackHole 16ch", "CABLE Input", a PulseAudio null sink), or a macOS
    Multi-Output Device that feeds the room's speakers and the call at once."""

    def __init__(self, device):
        self.spec = device
        self.index = find_device(device, "output")
        self._stop = threading.Event()

    async def play(self, frames: Iterable[bytes], rate: int, on_start=None) -> None:
        self._stop = threading.Event()
        await asyncio.to_thread(self._play_blocking, list(frames), rate, self._stop, on_start)

    def _play_blocking(self, frames: list[bytes], rate: int, stop: threading.Event, on_start) -> None:
        sd = _sd()
        native = rate if _supports(self.index, "output", rate, 1) else device_rate(self.index, "output")
        resampler = None
        if native != rate:
            from .pcm import Resampler
            resampler = Resampler(rate, native)
        with sd.RawOutputStream(device=self.index, samplerate=native, channels=1, dtype="int16") as out:
            if on_start:
                on_start(time.time())
            for frame in frames:
                if stop.is_set():
                    out.abort()
                    return
                out.write(resampler.process_pcm(frame) if resampler else frame)

    def stop(self) -> None:
        self._stop.set()
