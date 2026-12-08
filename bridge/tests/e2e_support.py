"""Helpers for the end-to-end tests: a keyless brain, a WebSocket tap, Chrome, test audio.

The brain runs from this repository's brain/ folder (build it first: `cd brain
&& npm ci && npm run build`) with no API keys and typing allowed, on ports from
KAIROS_TEST_PORT_BASE (default 8840). Tests that need something missing here
are skipped, with the reason.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import shutil
import struct
import subprocess
import time
import urllib.request
import wave
from pathlib import Path

import websockets

REPO = Path(__file__).resolve().parents[2]
BRAIN_DIR = REPO / "brain"
PORT_BASE = int(os.environ.get("KAIROS_TEST_PORT_BASE", "8840"))
# Blanked for the test brain, so a brain/.env on this computer can't fill them in.
KEYS = ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "ASSEMBLYAI_API_KEY", "ELEVENLABS_API_KEY",
        "KAIROS_TOKEN", "KAIROS_ALLOWED_ORIGINS", "KAIROS_NAME", "KAIROS_NAME_HEARD_AS")
FALLBACK_LINE = "I had something to say, but I've lost the thread."  # the keyless brain's cold-draft line


def chrome_path() -> str | None:
    path = os.environ.get("KAIROS_TEST_CHROME") or "/usr/bin/google-chrome"
    return path if os.path.exists(path) else None  # None: Playwright's own Chromium, if installed


def brain_unavailable() -> str | None:
    """Why the brain can't run here, or None."""
    if not shutil.which("node"):
        return "node is not installed"
    if not (BRAIN_DIR / "dist-server" / "index.js").exists():
        return "build the brain first: cd brain && npm ci && npm run build"
    return None


class KeylessBrain:
    """The real brain, with no API keys: it passes on every line and answers with a fallback line."""

    def __init__(self, port: int, data_dir: Path, env: dict | None = None):
        self.port, self.data_dir, self.extra_env = port, Path(data_dir), dict(env or {})
        self.log_path = self.data_dir / "brain.log"
        self.proc: subprocess.Popen | None = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def ws_url(self) -> str:
        return f"ws://127.0.0.1:{self.port}/ws/audio"

    def start(self) -> "KeylessBrain":
        env = {**os.environ, "PORT": str(self.port), "KAIROS_HOST": "127.0.0.1", "KAIROS_ALLOW_INJECT": "1",
               "DATA_DIR": str(self.data_dir)}
        for key in KEYS:
            env[key] = ""
        env.update(self.extra_env)
        self.log_file = open(self.log_path, "w")  # noqa: SIM115 - closed in stop()
        self.proc = subprocess.Popen(["node", "dist-server/index.js"], cwd=BRAIN_DIR, env=env,
                                     stdout=self.log_file, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"the brain exited:\n{self.log()}")
            try:
                with urllib.request.urlopen(f"{self.url}/api/health", timeout=1) as r:
                    if r.status == 200:
                        return self
            except OSError:
                time.sleep(0.2)
        self.stop()
        raise RuntimeError(f"the brain didn't start on port {self.port}:\n{self.log()}")

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        if getattr(self, "log_file", None):
            self.log_file.close()

    def log(self) -> str:
        return self.log_path.read_text(errors="replace") if self.log_path.exists() else ""

    def eval_events(self) -> list[dict]:
        """Every event of every recorded run (data/eval-runs/*/events.jsonl)."""
        events = []
        for path in sorted((self.data_dir / "eval-runs").glob("*/events.jsonl")):
            events += [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
        return events


class Tap:
    """A WebSocket proxy between a client and the brain that keeps a copy of the traffic."""

    def __init__(self, upstream: str):
        self.upstream = upstream
        self.up_binary: list[bytes] = []  # client -> brain audio frames
        self.up_json: list[dict] = []  # client -> brain messages
        self.down_json: list[dict] = []  # brain -> client messages
        self.server = None
        self.client = None

    async def start(self, port: int) -> "Tap":
        self.server = await websockets.serve(self._handle, "127.0.0.1", port, max_size=None)
        self.url = f"ws://127.0.0.1:{port}/ws/audio"
        return self

    async def stop(self) -> None:
        if self.server:
            self.server.close()
            await self.server.wait_closed()

    async def to_client(self, msg) -> None:
        """Send the client a message as if the brain had (a dict as JSON, bytes as audio)."""
        await self.client.send(msg if isinstance(msg, bytes) else json.dumps(msg))

    async def _handle(self, client) -> None:
        self.client = client
        async with websockets.connect(self.upstream, max_size=None) as brain:
            async def up():
                async for msg in client:
                    if isinstance(msg, bytes):
                        self.up_binary.append(msg)
                    else:
                        self.up_json.append(json.loads(msg))
                    await brain.send(msg)
                await brain.close()

            async def down():
                async for msg in brain:
                    if not isinstance(msg, bytes):
                        self.down_json.append(json.loads(msg))
                    await client.send(msg)

            tasks = [asyncio.create_task(up()), asyncio.create_task(down())]
            try:
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for t in tasks:
                    t.cancel()

    def sent(self, kind: str) -> list[dict]:
        return [m for m in self.up_json if m.get("type") == kind]


def mp3_tone(path: Path, seconds: float = 0.8) -> bytes | None:
    """A short MP3, like the brain's synthesized lines (None if ffmpeg can't make one)."""
    if not shutil.which("ffmpeg"):
        return None
    done = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                           f"sine=frequency=660:duration={seconds}", "-ac", "1", "-ar", "44100", "-c:a", "libmp3lame",
                           "-b:a", "64k", str(path)], capture_output=True)
    return path.read_bytes() if done.returncode == 0 and path.exists() else None


def write_tone_wav(path: Path, freq: float = 440.0, seconds: float = 3.0, rate: int = 48000,
                   amplitude: float = 0.3) -> Path:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"".join(struct.pack("<h", int(amplitude * 32767 * math.sin(2 * math.pi * freq * i / rate)))
                               for i in range(int(seconds * rate))))
    return path


# Records what the page asks speechSynthesis to say, and pretends to say it (start, then end).
SPEECH_STUB = """
window.__speech = [];
if (window.speechSynthesis) {
  speechSynthesis.speak = (u) => {
    window.__speech.push(u.text);
    setTimeout(() => {
      u.dispatchEvent(new Event('start'));
      setTimeout(() => u.dispatchEvent(new Event('end')), 150);
    }, 20);
  };
  speechSynthesis.cancel = () => {};
}
"""


async def eventually(check, timeout: float = 10.0, interval: float = 0.05):
    """Wait until `check()` (sync or async) returns something truthy, and return it."""
    deadline = asyncio.get_running_loop().time() + timeout
    while True:
        result = check()
        if asyncio.iscoroutine(result):
            result = await result
        if result:
            return result
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("timed out waiting")
        await asyncio.sleep(interval)
