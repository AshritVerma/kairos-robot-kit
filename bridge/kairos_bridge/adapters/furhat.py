"""Kairos on Furhat.

Talks to Furhat's Remote API, a REST API on port 54321 (start the Remote API skill
on the robot first), as described in Furhat Robotics' Remote API documentation and
its Python client (the furhat-remote-api package).
Used: POST /furhat/say (text, or the url of a WAV file; blocking), /furhat/say/stop,
/furhat/gesture?name=..., /furhat/led?red=&green=&blue=, /furhat/attend
(location=x,y,z, or user=closest), /furhat/voice?name=...

Give the bridge Furhat's IP address (`--host` or FURHAT_HOST). Cues: LED ring off
= listening, blue with a glance away = thinking, amber with raised brows = hand
up, teal = speaking. A nod is Furhat's Nod gesture. `look_at` attends a point
1.5 m away in that direction; at rest it attends the closest user it sees.
Locations are taken as x to Furhat's left, y up, z forward; if it looks the wrong
way, pass `--opt mirror_gaze=1`.

Microphone: the Remote API gives recognized text, not live audio, so use the
laptop's microphone (the default for this body). Kairos's synthesized voice
(`--voice agent`) works: the bridge serves each line as a WAV file that Furhat
fetches and lip-syncs (Furhat must be able to reach this computer).
"""

from __future__ import annotations

import asyncio
import itertools
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Optional

import requests

from ..body import Body, Cue
from ._common import gaze_point, host_from, local_address_toward, rgb, speech_seconds, wav_bytes

PORT = 54321
GESTURES = {Cue.THINKING: "GazeAway", Cue.HAND_RAISED: "BrowRaise"}
NOD = "Nod"
GAZE_DISTANCE_M = 1.5


class FurhatError(RuntimeError):
    """Furhat refused a command."""


class FurhatBody(Body):
    name = "furhat"
    description = ("you speak through Furhat, a robot head with an animated face in the room: you hear through "
                   "a microphone next to it and talk through its speaker")
    mic_rate = 16000
    has_own_voice = True
    can_play_audio = True
    looks = {
        "listening": "its LED ring is off",
        "thinking": "its LED ring is blue and it glances away",
        "hand": "its LED ring is amber and it raises its brows",
        "speaking": "its LED ring is teal",
        "remind": "its LED ring goes dark for a moment, then amber again, and it raises its brows",
        "nod": "it nods",
        "look": ("it looks that way, and at rest at the closest person it sees (the wrong way round? "
                 "add --opt mirror_gaze=1)"),
        "voice": "its own voice, with its lips moving",
    }

    def __init__(self, host: Optional[str] = None, port: int = PORT, voice: Optional[str] = None,
                 mirror_gaze: bool = False, audio_host: Optional[str] = None, audio_port: int = 0,
                 timeout: float = 5.0):
        self.host = host_from(host, "FURHAT_HOST", "Furhat")
        self.base = f"http://{self.host}:{int(port)}"
        self.voice = voice
        self.mirror_gaze = bool(mirror_gaze)
        self.audio_host, self.audio_port = audio_host, int(audio_port)
        self.timeout = timeout
        self._http = requests.Session()
        self._server: Optional[_ClipServer] = None
        self._clips = itertools.count(1)
        self.cue: Optional[Cue] = None

    def _request(self, method: str, path: str, timeout: Optional[float] = None, **params) -> str:
        query = {k: ("true" if v is True else "false" if v is False else v) for k, v in params.items()}
        r = self._http.request(method, self.base + path, params=query, timeout=timeout or self.timeout)
        if r.status_code >= 400:
            raise FurhatError(f"{path}: HTTP {r.status_code} {r.text[:200]}")
        return r.text

    async def _post(self, path: str, timeout: Optional[float] = None, **params) -> str:
        return await asyncio.to_thread(self._request, "POST", path, timeout, **params)

    async def led(self, r: int, g: int, b: int) -> None:
        await self._post("/furhat/led", red=r, green=g, blue=b)

    async def gesture(self, name: str) -> None:
        await self._post("/furhat/gesture", name=name, blocking=False)

    async def connect(self) -> None:
        try:
            await asyncio.to_thread(self._request, "GET", "/furhat")
        except (requests.RequestException, FurhatError) as e:
            raise SystemExit(f"Can't reach Furhat's Remote API at {self.base} ({e}). Is the Remote API skill "
                             "running?") from e
        if self.voice:
            await self._post("/furhat/voice", name=self.voice)
        await self.show(Cue.LISTENING)

    async def close(self) -> None:
        try:
            await self.show(Cue.LISTENING)
        finally:
            if self._server:
                self._server.close()

    async def show(self, cue: Cue) -> None:
        self.cue = cue
        await self.led(*rgb(cue))
        if cue in GESTURES:
            await self.gesture(GESTURES[cue])

    async def remind(self) -> None:
        await self.led(0, 0, 0)
        await asyncio.sleep(0.3)
        await self.led(*rgb(Cue.HAND_RAISED))
        await self.gesture(GESTURES[Cue.HAND_RAISED])

    async def say(self, text: str, on_start=None) -> None:
        if on_start:
            on_start(time.time())  # a blocking say returns when Furhat has finished
        await self._post("/furhat/say", timeout=30 + 3 * speech_seconds(text), text=text, blocking=True)

    async def play(self, pcm, rate: int, on_start=None) -> None:
        data = b"".join(pcm)
        if self._server is None:
            self._server = _ClipServer(self.audio_port)
        name = f"kairos-{next(self._clips)}.wav"
        self._server.clips = {name: wav_bytes(data, rate)}  # keep only the current line
        where = self.audio_host or local_address_toward(self.host)
        url = f"http://{where}:{self._server.port}/{name}"
        if on_start:
            on_start(time.time())
        await self._post("/furhat/say", timeout=30 + 3 * len(data) / (2 * rate), url=url, blocking=True,
                         lipsync=True)

    async def stop_speaking(self) -> None:
        await self._post("/furhat/say/stop")

    async def acknowledge(self) -> None:
        await self.gesture(NOD)

    async def look_at(self, azimuth_deg: Optional[float]) -> None:
        if azimuth_deg is None:
            await self._post("/furhat/attend", user="closest")
            return
        forward, left = gaze_point(azimuth_deg, GAZE_DISTANCE_M)
        x = -left if self.mirror_gaze else left
        await self._post("/furhat/attend", location=f"{x:.2f},0.00,{forward:.2f}")


class _ClipServer:
    """Serves the line Furhat should play, for /furhat/say?url=..."""

    def __init__(self, port: int = 0):
        self.clips: dict[str, bytes] = {}
        server = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - http.server's naming
                data = server.clips.get(self.path.lstrip("/"))
                if data is None:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):  # keep the terminal quiet
                pass

        self.httpd = ThreadingHTTPServer(("0.0.0.0", port), Handler)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
