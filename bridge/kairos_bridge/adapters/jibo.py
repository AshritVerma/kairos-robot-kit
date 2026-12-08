"""Kairos on Jibo.

Talks to Jibo over the local network: the MCP tools of its `@be/be` skill on
port 9010 (speech, light ring, screen, animations) and its microphone and
speaker on port 3838 (the options `mcp_port` and `audio_port`, if you reach
them through other ports). Before running: put Jibo on the same Wi-Fi, launch
`@be/be` from its Skill Manager, and tick "Enable MCP server" and "Allow
network access". Give the bridge his name or IP address (`--host` or JIBO_HOST).

Light ring: off = listening, amber with "I have a thought" on screen = hand up,
blue = thinking, teal = speaking. When recording starts or stops, his screen
says so for a few seconds (not while his hand is up). `look_at` turns his head
with the `lookat` tool.
"""

from __future__ import annotations

import asyncio
import itertools
import json
import math
import os
import random
import socket
import threading
import time

import requests
import websockets

from ..body import Body, Cue

MCP_PORT = 9010  # his `@be/be` skill's MCP tools: speech, light ring, screen, animations
AUDIO_PORT = 3838  # his microphone (/openai) and his speaker (/play)
MIC_RATE = 24000  # /openai: mono 16-bit PCM, echo-cancelled
MIC_STALL_S = 3.0  # the stream sends ~9 chunks a second, so this much silence means it died
LEAD_S = 0.5  # how far ahead of playback audio is sent; also roughly how late a stop takes effect
PLAY_DELAY_S = float(os.environ.get("JIBO_PLAY_DELAY_S", "0.3"))  # how long his speaker takes to start

THINKING = (0.0, 0.15, 0.6)
HAND_RAISED = (1.0, 0.55, 0.0)
SPEAKING = (0.0, 0.6, 0.5)
HAND_RAISED_TEXT = "I have a thought"
RECORDING_TEXT = {True: "Transcript on\n(no audio)", False: "Transcript off"}
RECORDING_TEXT_S = 4
HAND_RAISED_ANIMATION = "Thinking_Lightbulb"
THINKING_ANIMATION = "Thinking_00"
# Silent animations that start and end in his neutral pose, so they chain while he plays audio.
SPEECH_GESTURES = ("Present_02", "shift_19", "Present_05", "shift_10", "Present_04", "shift_22", "shift_16", "shift_12")


def resolve_ipv4(host: str) -> str:
    # His .local name can resolve to IPv6 first, which he refuses; connecting by IPv4 avoids a 2 s stall.
    return socket.getaddrinfo(host, None, socket.AF_INET)[0][4][0]


class McpError(RuntimeError):
    """A tool call that Jibo's MCP server rejected or reported as failed."""


class JiboClient:
    """Blocking client for Jibo's MCP tools and audio ports."""

    def __init__(self, host: str, mcp_port: int = MCP_PORT, audio_port: int = AUDIO_PORT):
        self.host = host
        self.ip = resolve_ipv4(host)
        self.audio_port = audio_port
        self._mcp_url = f"http://{self.ip}:{mcp_port}/mcp"
        self._http = requests.Session()
        self._ids = itertools.count(1)
        self._session_id: str | None = None

    def connect(self) -> "JiboClient":
        self._session_id = None
        r = self._post("initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                      "clientInfo": {"name": "kairos-bridge", "version": "0.1"}}, timeout=10)
        self._session_id = r.headers["Mcp-Session-Id"]
        return self

    def _post(self, method: str, params: dict, timeout: float) -> requests.Response:
        headers = {"Content-Type": "application/json"}
        if self._session_id:
            headers["Mcp-Session-Id"] = self._session_id
        body = {"jsonrpc": "2.0", "id": next(self._ids), "method": method, "params": params}
        r = self._http.post(self._mcp_url, data=json.dumps(body), headers=headers, timeout=timeout)
        r.raise_for_status()
        return r

    def call(self, tool: str, timeout: float = 30, **arguments) -> str:
        if not self._session_id:
            self.connect()
        params = {"name": tool, "arguments": arguments}
        try:
            r = self._post("tools/call", params, timeout)
        except requests.HTTPError as e:
            if e.response is None or e.response.status_code not in (400, 404):
                raise
            self.connect()  # his MCP server restarted and forgot our session
            r = self._post("tools/call", params, timeout)
        data = r.json()
        if "error" in data:
            raise McpError(f"{tool}: {data['error'].get('message', data['error'])}")
        result = data.get("result", {})
        text = "".join(c.get("text", "") for c in result.get("content", []) if c.get("type") == "text")
        if result.get("isError"):
            raise McpError(f"{tool}: {text}")
        return text

    def speak(self, text: str) -> str:
        return self.call("speak", timeout=120, text=text)

    def stop(self) -> str:
        return self.call("stop")

    def light(self, r: float, g: float, b: float) -> str:
        return self.call("light_ring_on", r=r, g=g, b=b)

    def light_off(self) -> str:
        return self.call("light_ring_off")

    def motion(self, name: str) -> str:
        return self.call("play_motion", timeout=60, name=name)

    def show_text(self, text: str, font_size: int = 90, hold_seconds: float = -1) -> str:
        return self.call("display_text", text=text, hold_seconds=hold_seconds, font_size=font_size)

    def clear_screen(self) -> str:
        return self.call("dismiss_display")

    def look(self, x: float = 0.0, y: float = 0.2, z: float = 0.5) -> str:
        return self.call("lookat", x=x, y=y, z=z)

    def play(self, pcm_frames, rate: int) -> None:
        """Stream mono 16-bit PCM to his speaker as it arrives. He never answers a
        streamed upload, so a read timeout after the last chunk is the normal way out."""
        url = f"http://{self.ip}:{self.audio_port}/play?channels=1&samplerate={rate}&bitdepth=16"
        for attempt in range(2):
            try:
                requests.post(url, data=pcm_frames, headers={"Content-Type": "audio/raw"}, timeout=(3, 0.5))
                return
            except requests.exceptions.ReadTimeout:
                return
            except requests.exceptions.ConnectionError:
                if attempt:
                    raise
                time.sleep(0.3)


class JiboBody(Body):
    name = "jibo"
    description = ("you speak through Jibo, a small social robot in the room: you hear through his microphone "
                   "and talk through his speaker")
    mic_rate = MIC_RATE
    has_own_voice = True
    can_play_audio = True
    looks = {
        "listening": "his light ring is off and his screen is clear",
        "thinking": "his light ring is blue and he makes a small thinking movement",
        "hand": 'his light ring is amber, his screen says "I have a thought", and he makes a small movement',
        "speaking": "his light ring is teal",
        "remind": "his light ring blinks amber twice",
        "nod": "he nods",
        "look": "he turns his head that way (the wrong way round? add --opt mirror_gaze=1)",
        "recording": 'his screen says "Transcript on (no audio)", then "Transcript off", a few seconds each',
        "voice": "his own voice, from his speaker",
    }

    def __init__(self, host: str | None = None, mirror_gaze: bool = False, mcp_port: int = MCP_PORT,
                 audio_port: int = AUDIO_PORT):
        host = host or os.environ.get("JIBO_HOST")
        if not host:
            raise SystemExit("Give Jibo's name or IP address with --host or JIBO_HOST.")
        self.host = host
        self.mirror_gaze = bool(mirror_gaze)
        self.mcp_port, self.audio_port = int(mcp_port), int(audio_port)
        self.jibo: JiboClient | None = None
        self._stop = threading.Event()
        self._cue: Cue | None = None

    async def connect(self) -> None:
        self.jibo = await asyncio.to_thread(lambda: JiboClient(self.host, self.mcp_port, self.audio_port).connect())
        await self._do(self.jibo.light_off)
        await self._do(self.jibo.clear_screen)

    async def close(self) -> None:
        if self.jibo:
            await self._do(self.jibo.light_off)
            await self._do(self.jibo.clear_screen)

    async def _do(self, fn, *args, **kwargs):
        return await asyncio.to_thread(fn, *args, **kwargs)

    def _background(self, fn, *args):
        asyncio.get_running_loop().run_in_executor(None, lambda: _quietly(fn, *args))

    async def mic(self):
        """PCM from his microphone, reconnecting whenever the stream drops or goes quiet."""
        url = f"ws://{self.jibo.ip}:{self.jibo.audio_port}/openai"
        while True:
            try:
                async with websockets.connect(url, max_size=None, open_timeout=5, ping_interval=None) as ws:
                    while True:
                        chunk = await asyncio.wait_for(ws.recv(), timeout=MIC_STALL_S)
                        if isinstance(chunk, bytes):
                            yield chunk
            except (OSError, asyncio.TimeoutError, websockets.exceptions.WebSocketException):
                await asyncio.sleep(0.25)

    async def show(self, cue: Cue) -> None:
        j = self.jibo
        self._cue = cue
        if cue != Cue.HAND_RAISED:
            await self._do(j.clear_screen)
        if cue == Cue.THINKING:
            await self._do(j.light, *THINKING)
            self._background(j.motion, THINKING_ANIMATION)
        elif cue == Cue.HAND_RAISED:
            await self._do(j.light, *HAND_RAISED)
            await self._do(j.show_text, HAND_RAISED_TEXT)
            self._background(j.motion, HAND_RAISED_ANIMATION)
        elif cue == Cue.SPEAKING:
            await self._do(j.light, *SPEAKING)
        else:
            await self._do(j.light_off)

    async def remind(self) -> None:
        j = self.jibo
        for _ in range(2):
            await self._do(j.light_off)
            await asyncio.sleep(0.3)
            await self._do(j.light, *HAND_RAISED)
            await asyncio.sleep(0.3)

    async def say(self, text: str, on_start=None) -> None:
        if on_start:
            on_start(time.time())  # `speak` doesn't report when his voice starts
        await self._do(self.jibo.speak, text)

    async def play(self, pcm, rate: int, on_start=None) -> None:
        stop = self._stop = threading.Event()
        threading.Thread(target=self._gestures, args=(stop,), daemon=True).start()
        try:
            await asyncio.to_thread(self._play_paced, list(pcm), rate, stop, on_start)
        finally:
            stop.set()

    def _play_paced(self, frames: list[bytes], rate: int, stop: threading.Event, on_start) -> None:
        bytes_per_s = rate * 2
        clock = {"start": None, "sent": 0.0}

        def paced():
            for frame in frames:
                if stop.is_set():
                    return
                now = time.monotonic()
                if clock["start"] is None:
                    clock["start"] = now
                    if on_start:
                        on_start(time.time() + PLAY_DELAY_S)
                ahead = clock["start"] + clock["sent"] - now
                if ahead > LEAD_S and stop.wait(ahead - LEAD_S):
                    return
                yield frame
                clock["sent"] += len(frame) / bytes_per_s

        self.jibo.play(paced(), rate)
        if clock["start"] is not None:
            stop.wait(max(0.0, clock["start"] + clock["sent"] + PLAY_DELAY_S - time.monotonic()))

    def _gestures(self, stop: threading.Event) -> None:
        names = list(SPEECH_GESTURES)
        random.shuffle(names)
        for name in itertools.cycle(names):
            if stop.wait(random.uniform(0.1, 0.5)):
                return
            if not _quietly(self.jibo.motion, name):
                return

    async def stop_speaking(self) -> None:
        self._stop.set()
        await self._do(self.jibo.stop)

    async def acknowledge(self) -> None:
        self._background(self.jibo.motion, "nod")

    async def show_recording(self, on: bool) -> None:
        if self._cue != Cue.HAND_RAISED:  # his screen is saying "I have a thought"; the log has it
            await self._do(self.jibo.show_text, RECORDING_TEXT[on], 60, RECORDING_TEXT_S)

    async def look_at(self, azimuth_deg) -> None:
        """Turn toward a direction (degrees, positive to his left), or back to rest (None)."""
        await self._do(self.jibo.look, *look_point(azimuth_deg, self.mirror_gaze))


def look_point(azimuth_deg, mirror: bool = False) -> tuple[float, float, float]:
    """The point for his `lookat` tool: x across (positive to his left), y up, z ahead, in
    meters; at rest (None) it is the tool's default, half a meter ahead and a little up.
    If he turns the wrong way, the body's `mirror_gaze` option flips x."""
    a = math.radians(azimuth_deg or 0.0)
    x = 0.5 * math.sin(a)
    return round(-x if mirror else x, 3), 0.2, round(0.5 * math.cos(a), 3)


def _quietly(fn, *args) -> bool:
    try:
        fn(*args)
        return True
    except Exception as e:  # noqa: BLE001 - a missing animation shouldn't stop anything
        print(f"[jibo] {getattr(fn, '__name__', fn)} failed: {e}")
        return False
