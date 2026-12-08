"""A stand-in for the ESP32 DIY body (firmware/esp32-kairos): the same line protocol,
over TCP or a pseudo-terminal, so the `diy` body can be tried and tested without
hardware.

    python -m kairos_bridge.diy_sim --tcp 7777        # then: --body diy --host 127.0.0.1
    python -m kairos_bridge.diy_sim --pty             # prints a serial device path for --opt serial=...

Type Enter in the simulator's terminal to press its button (call on Kairos), or
"l" and Enter for a long press (dismiss).

The protocol (one command per line, any case; every command gets one reply, in order):
  HELLO                                   OK KAIROS 1
  CUE listening|thinking|hand|speaking    OK
  REMIND                                  OK      (blink the hand)
  NOD                                     OK
  LOOK <degrees>|REST                     OK      (0 ahead, positive to the robot's left)
  REC 0|1                                 OK      (red dot while the session is recorded)
  BRIGHT <0-255>                          OK
  STATE                                   OK cue=hand rec=0 look=-20 bright=80
  anything else                           ERR unknown command / ERR bad argument / ERR line too long
The body also sends "EVT ready" when it starts, "EVT button" and "EVT button long"
when its button is pressed; lines starting with # are comments.
"""

from __future__ import annotations

import argparse
import asyncio
import math
import os
import re
import sys
from dataclasses import dataclass, field
from typing import Callable, Optional

PROTOCOL_VERSION = 1
MAX_LINE = 64
DEFAULT_BRIGHTNESS = 80
CUES = ("listening", "thinking", "hand", "speaking")
NUMBER_RE = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\Z", re.ASCII)


@dataclass
class DiyState:
    cue: str = "listening"
    recording: bool = False
    look: Optional[int] = None  # None = rest
    brightness: int = DEFAULT_BRIGHTNESS
    nods: int = 0
    reminds: int = 0
    commands: list[str] = field(default_factory=list)


def wrap_round(degrees: float) -> int:
    """Wrap to (-180, 180] and round half away from zero, exactly as the firmware does."""
    w = math.fmod(degrees + 180.0, 360.0)
    if w < 0:
        w += 360.0
    w -= 180.0
    r = int(math.copysign(math.floor(abs(w) + 0.5), w))
    return 180 if r == -180 else r


def _ascii_lower(text: str) -> str:
    return "".join(c.lower() if "A" <= c <= "Z" else c for c in text)


def handle_line(line: str, state: DiyState) -> Optional[str]:
    """The firmware's reply to one line (without the newline), or None for a blank line."""
    line = line.replace("\r", "")
    if len(line) > MAX_LINE:
        return "ERR line too long"
    tokens = [_ascii_lower(t) for t in re.split(r"[ \t]", line) if t]
    if not tokens:
        return None
    state.commands.append(" ".join(tokens))
    cmd, args = tokens[0], tokens[1:]
    bad = "ERR bad argument"
    if cmd == "hello":
        return f"OK KAIROS {PROTOCOL_VERSION}" if not args else bad
    if cmd == "state":
        if args:
            return bad
        look = "rest" if state.look is None else str(state.look)
        return f"OK cue={state.cue} rec={int(state.recording)} look={look} bright={state.brightness}"
    if cmd in ("remind", "nod"):
        if args:
            return bad
        if cmd == "nod":
            state.nods += 1
        else:
            state.reminds += 1
        return "OK"
    if cmd not in ("cue", "look", "rec", "bright"):
        return "ERR unknown command"
    if len(args) != 1:
        return bad
    arg = args[0]
    if cmd == "cue":
        if arg not in CUES:
            return bad
        state.cue = arg
    elif cmd == "look":
        if arg == "rest":
            state.look = None
        elif NUMBER_RE.match(arg) and math.isfinite(float(arg)):
            state.look = wrap_round(float(arg))
        else:
            return bad
    elif cmd == "rec":
        if arg not in ("0", "1"):
            return bad
        state.recording = arg == "1"
    else:  # bright
        if not (arg.isascii() and arg.isdigit()) or len(arg) > 3 or int(arg) > 255:
            return bad
        state.brightness = int(arg)
    return "OK"


class DiySimulator:
    """Pretends to be the ESP32 body over TCP and/or a pseudo-terminal."""

    def __init__(self, on_change: Optional[Callable[[DiyState], None]] = None):
        self.state = DiyState()
        self.on_change = on_change
        self._writers: set[asyncio.StreamWriter] = set()
        self._pty: Optional[int] = None
        self._pty_buf = b""
        self._server: Optional[asyncio.base_events.Server] = None

    def _reply(self, line: str) -> Optional[str]:
        reply = handle_line(line, self.state)
        if reply is not None and self.on_change:
            self.on_change(self.state)
        return reply

    # ── TCP ──────────────────────────────────────────────────────────────

    async def serve_tcp(self, host: str = "127.0.0.1", port: int = 7777):
        self._server = await asyncio.start_server(self._client, host, port)
        return self._server

    async def _client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._writers.add(writer)
        writer.write(b"EVT ready\n")
        try:
            while True:
                raw = await reader.readline()
                if not raw:
                    break
                reply = self._reply(raw.decode("latin-1").rstrip("\n"))
                if reply is not None:
                    writer.write(reply.encode("latin-1") + b"\n")
                    await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            self._writers.discard(writer)
            writer.close()

    # ── Serial (a pseudo-terminal) ───────────────────────────────────────

    def open_pty(self) -> str:
        """Start answering on a new pseudo-terminal; returns the device path to open as a serial port."""
        import pty
        import tty
        master, slave = pty.openpty()
        tty.setraw(slave)  # no echo, no newline translation
        os.set_blocking(master, False)
        self._pty, self._pty_slave = master, slave
        asyncio.get_running_loop().add_reader(master, self._pty_readable)
        os.write(master, b"EVT ready\n")
        return os.ttyname(slave)

    def _pty_readable(self) -> None:
        try:
            data = os.read(self._pty, 1024)
        except (BlockingIOError, OSError):
            return
        self._pty_buf += data
        while b"\n" in self._pty_buf:
            raw, self._pty_buf = self._pty_buf.split(b"\n", 1)
            reply = self._reply(raw.decode("latin-1"))
            if reply is not None:
                os.write(self._pty, reply.encode("latin-1") + b"\n")

    # ── The button ───────────────────────────────────────────────────────

    async def press(self, long: bool = False) -> None:
        line = b"EVT button long\n" if long else b"EVT button\n"
        for writer in list(self._writers):
            writer.write(line)
            await writer.drain()
        if self._pty is not None:
            os.write(self._pty, line)

    async def close(self) -> None:
        if self._server is not None:
            self._server.close()
            for writer in list(self._writers):
                writer.close()
            await self._server.wait_closed()
        if self._pty is not None:
            asyncio.get_running_loop().remove_reader(self._pty)
            os.close(self._pty)
            os.close(self._pty_slave)
            self._pty = None


def _show(state: DiyState) -> None:
    look = "rest" if state.look is None else f"{state.look:+d} deg"
    print(f"  cue={state.cue:<9} rec={'on ' if state.recording else 'off'} look={look:<8} "
          f"nods={state.nods} reminds={state.reminds}", flush=True)


async def _main(args) -> None:
    sim = DiySimulator(on_change=_show)
    if args.tcp:
        await sim.serve_tcp(args.bind, args.tcp)
        print(f"[diy-sim] listening on {args.bind}:{args.tcp}")
    if args.pty:
        print(f"[diy-sim] serial device: {sim.open_pty()}")
    print("[diy-sim] Enter = press the button, l + Enter = long press, q + Enter = quit")
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line or line.strip().lower() == "q":
            break
        await sim.press(long=line.strip().lower() == "l")
    await sim.close()


def main(argv=None) -> None:
    p = argparse.ArgumentParser(prog="kairos_bridge.diy_sim", description="Simulate the ESP32 DIY body.")
    p.add_argument("--tcp", type=int, help="answer on this TCP port")
    p.add_argument("--bind", default="127.0.0.1", help="address to listen on (default 127.0.0.1)")
    p.add_argument("--pty", action="store_true", help="answer on a pseudo-terminal (Linux, macOS)")
    args = p.parse_args(argv)
    if not args.tcp and not args.pty:
        p.error("give --tcp PORT and/or --pty")
    try:
        asyncio.run(_main(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
