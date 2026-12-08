"""Kairos on a handmade body: an ESP32 with a NeoPixel ring and hobby servos.

The firmware is in firmware/esp32-kairos; the build (parts, wiring, flashing) is in
docs/diy-body.md. The bridge talks to it with a tiny line protocol (see
kairos_bridge/diy_sim.py) over USB serial (`--opt serial=/dev/ttyUSB0`, or COM3;
needs `pip install "kairos-bridge[diy]"` on Windows) or Wi-Fi (`--host` its IP
address, port 7777). Without hardware, run `python -m kairos_bridge.diy_sim --tcp 7777`
and `--body diy --host 127.0.0.1`.

The ring shows the cues (off = listening, blue = thinking, amber = hand up, teal =
speaking) and a red dot while the session is recorded; one servo raises a flag
like a hand, another nods, an optional third turns toward the speaker (the ring
shows the direction too). The body's button calls on Kairos; a long press
dismisses it. Kairos speaks and listens through the laptop.
"""

from __future__ import annotations

import asyncio
import os
import select
import threading
from typing import Callable, Optional

from ..body import Body, Cue

TCP_PORT = 7777
BAUD = 115200
HELLO_TIMEOUT_S = 6.0  # an ESP32 restarts when its serial port opens


class DiyError(RuntimeError):
    """The body refused a command or didn't answer."""


class DiyLink:
    """One connection to the body: send a command, wait for its reply; events go to `on_event`."""

    def __init__(self, on_event: Callable[[str], None], timeout: float = 2.0):
        self.on_event, self.timeout = on_event, timeout
        self.replies: asyncio.Queue[str] = asyncio.Queue()
        self.lock = asyncio.Lock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._write: Optional[Callable[[bytes], None]] = None
        self._closers: list[Callable[[], None]] = []
        self._stop = threading.Event()

    def _on_line(self, line: str) -> None:
        line = line.strip()
        if line.startswith("EVT"):
            self.on_event(line[3:].strip())
        elif line.startswith("OK") or line.startswith("ERR"):
            self.replies.put_nowait(line)
        # anything else (comments, boot messages) is ignored

    async def open_tcp(self, host: str, port: int = TCP_PORT) -> None:
        self._loop = asyncio.get_running_loop()
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=5)

        async def pump():
            while True:
                raw = await reader.readline()
                if not raw:
                    break
                self._on_line(raw.decode("latin-1"))

        task = asyncio.create_task(pump())
        self._write = writer.write
        self._closers += [task.cancel, writer.close]

    async def open_serial(self, path: str, baud: int = BAUD) -> None:
        self._loop = asyncio.get_running_loop()
        try:
            import serial  # pyserial
        except ImportError:
            serial = None
        if serial is not None:
            port = serial.serial_for_url(path, baudrate=baud, timeout=0.2)
            read, self._write = port.read, port.write
            self._closers.append(port.close)
        elif os.name == "posix":
            fd = _open_posix_serial(path, baud)

            def read(n: int) -> bytes:
                ready, _, _ = select.select([fd], [], [], 0.2)
                return os.read(fd, n) if ready else b""

            self._write = lambda data: os.write(fd, data)
            self._closers.append(lambda: os.close(fd))
        else:
            raise SystemExit('The serial connection needs pyserial: pip install "kairos-bridge[diy]"')
        threading.Thread(target=self._read_serial, args=(read,), daemon=True).start()

    def _read_serial(self, read) -> None:
        buf = b""
        while not self._stop.is_set():
            try:
                data = read(256)
            except Exception as e:  # noqa: BLE001 - closed under us (any error), or unplugged
                if not self._stop.is_set():
                    self._loop.call_soon_threadsafe(print, f"[diy] lost the serial connection: {e}")
                break
            buf += data
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                try:
                    self._loop.call_soon_threadsafe(self._on_line, raw.decode("latin-1"))
                except RuntimeError:  # the program is ending
                    return

    async def command(self, text: str, timeout: Optional[float] = None) -> str:
        """Send one command and return its "OK ..." reply."""
        if self._write is None:
            raise DiyError("not connected")
        async with self.lock:
            while not self.replies.empty():  # a reply that came after its command timed out
                self.replies.get_nowait()
            self._write(text.encode("ascii") + b"\n")
            try:
                reply = await asyncio.wait_for(self.replies.get(), timeout or self.timeout)
            except asyncio.TimeoutError:
                raise DiyError(f"no answer to {text!r}") from None
        if reply.startswith("ERR"):
            raise DiyError(f"{text!r}: {reply}")
        return reply

    async def hello(self, within: float = HELLO_TIMEOUT_S) -> str:
        """Wait until the body answers (it may be starting up)."""
        deadline = asyncio.get_running_loop().time() + within
        while True:
            try:
                return await self.command("HELLO", timeout=0.5)
            except DiyError:
                if asyncio.get_running_loop().time() > deadline:
                    raise

    def close(self) -> None:
        self._stop.set()
        for close in self._closers:
            try:
                close()
            except OSError:
                pass
        self._closers.clear()
        self._write = None


def _open_posix_serial(path: str, baud: int) -> int:
    """A serial port in raw mode, without pyserial (Linux, macOS)."""
    import termios
    import tty
    fd = os.open(path, os.O_RDWR | os.O_NOCTTY)
    tty.setraw(fd)
    attrs = termios.tcgetattr(fd)
    speed = getattr(termios, f"B{baud}", None)
    if speed is not None:
        attrs[4] = attrs[5] = speed
    attrs[2] |= termios.CLOCAL | termios.CREAD
    termios.tcsetattr(fd, termios.TCSANOW, attrs)
    return fd


class DiyBody(Body):
    name = "diy"
    description = ("you speak through a small handmade robot on the table: a ring of light and a little flag it "
                   "raises like a hand; you hear through a microphone next to it and talk through a speaker")
    mic_rate = 16000
    has_own_voice = True
    looks = {
        "listening": "the ring is off and the flag is down",
        "thinking": "the ring is blue",
        "hand": "the ring is amber and the flag is up",
        "speaking": "the ring is teal",
        "remind": "the ring blinks and the flag waves",
        "nod": "the head tilts down and back (without a nod servo, the ring dims for a moment)",
        "look": "a dot on the ring moves to that side (and the third servo turns, if fitted)",
        "recording": "a red dot on the ring, then no dot",
        "voice": "this computer's text-to-speech, from its speakers",
        "controls": "press the body's button",
    }

    def __init__(self, host: Optional[str] = None, tcp_port: int = TCP_PORT, serial: Optional[str] = None,
                 baud: int = BAUD, output_device: Optional[str] = None, timeout: float = 2.0):
        self.host = host or (None if serial else os.environ.get("KAIROS_DIY_HOST"))
        self.serial = serial or (None if self.host else os.environ.get("KAIROS_DIY_SERIAL"))
        if not self.host and not self.serial:
            raise SystemExit("Tell the bridge where the DIY body is: --opt serial=/dev/ttyUSB0 (or COM3) for USB, "
                             "or --host its IP address for Wi-Fi.")
        self.tcp_port, self.baud, self.timeout = int(tcp_port), int(baud), timeout
        from .laptop import LaptopBody
        self.laptop = LaptopBody(quiet=True, output_device=output_device)
        self.can_play_audio = self.laptop.can_play_audio
        self.link: Optional[DiyLink] = None
        self.bridge = None
        self.version: Optional[str] = None
        self._tasks: set[asyncio.Task] = set()

    def attach(self, bridge) -> None:
        self.bridge = bridge

    def _event(self, event: str) -> None:
        if self.bridge is None:
            return
        action = {"button": self.bridge.call_on, "button long": self.bridge.dismiss}.get(event)
        if action is not None:
            task = asyncio.ensure_future(action())
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)

    async def connect(self) -> None:
        self.link = DiyLink(self._event, self.timeout)
        where = self.serial or f"{self.host}:{self.tcp_port}"
        try:
            if self.serial:
                await self.link.open_serial(self.serial, self.baud)
            else:
                await self.link.open_tcp(self.host, self.tcp_port)
            self.version = await self.link.hello()
        except (OSError, asyncio.TimeoutError, DiyError) as e:
            self.link.close()
            raise SystemExit(f"Can't reach the DIY body at {where} ({e}). Is it powered and flashed?") from e
        await self.show(Cue.LISTENING)

    async def close(self) -> None:
        if self.link is None:
            return
        try:
            for command in ("CUE listening", "REC 0", "LOOK REST"):
                await self.link.command(command)
        except DiyError:
            pass
        finally:
            self.link.close()

    async def show(self, cue: Cue) -> None:
        await self.link.command(f"CUE {cue.value}")

    async def remind(self) -> None:
        await self.link.command("REMIND")

    async def acknowledge(self) -> None:
        await self.link.command("NOD")

    async def look_at(self, azimuth_deg: Optional[float]) -> None:
        await self.link.command("LOOK REST" if azimuth_deg is None else f"LOOK {round(azimuth_deg)}")

    async def show_recording(self, on: bool) -> None:
        await self.link.command(f"REC {1 if on else 0}")

    # Voice and hearing are the laptop's.
    def mic(self):
        return self.laptop.mic()

    async def say(self, text: str, on_start=None) -> None:
        await self.laptop.say(text, on_start)

    async def play(self, pcm, rate: int, on_start=None) -> None:
        await self.laptop.play(pcm, rate, on_start)

    async def stop_speaking(self) -> None:
        await self.laptop.stop_speaking()
