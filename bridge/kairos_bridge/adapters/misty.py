"""Kairos on Misty II.

Talks to Misty over its REST API on the local network and listens to its event
WebSocket (ws://<robot>/pubsub) to know when it has finished a line. Built from
Misty Robotics' documentation for Misty II: the Web API reference (Speak,
StopSpeaking, ChangeLED, TransitionLED, MoveArm, MoveHead, DisplayImage,
DisplayText, SaveAudio, StopAudio) and the event types page (TextToSpeechComplete,
AudioPlayComplete).

Give the bridge Misty's IP address (`--host` or MISTY_HOST). Cues: chest light off
= listening, blue with eyes glancing aside = thinking, amber with one arm up and
"I have a thought" on its face screen = hand up, teal = speaking. A nod is a quick
head dip; `look_at` turns the head (yaw -81..81 degrees, positive to the left).

Microphone: Misty's API records to files or streams through a media server, not
live to a client, so use the laptop's microphone (the default for this body).
Kairos's synthesized voice (`--voice agent`) works: each line is uploaded as a
WAV file and played at once.
"""

from __future__ import annotations

import asyncio
import base64
import itertools
import json
import time
from typing import Optional

import requests
import websockets

from ..body import Body, Cue
from ._common import HAND_RAISED_TEXT, clamp, host_from, rgb, speech_seconds, wav_bytes

ARM_DOWN, ARM_UP = 90, -29  # degrees: 0 points forward, 90 down; -29 is as high as the arms go
HEAD_YAW_LIMIT = 81
REST_PITCH = -5  # a little up, toward the faces around the table (-40 up .. 26 down)
NOD_PITCH = 15
EYES = {Cue.THINKING: "e_ContentLeft.jpg"}  # Misty's built-in eye images; the rest use the default
DEFAULT_EYES = "e_DefaultContent.jpg"
TEXT_LAYER = "kairos"
AUDIO_FILE = "kairos-line.wav"
MAX_AUDIO_BYTES = 3_000_000  # Misty's upload limit


class MistyError(RuntimeError):
    """Misty refused a command."""


class MistyBody(Body):
    name = "misty"
    description = ("you speak through Misty, a small robot on the table in the room: you hear through a "
                   "microphone next to it and talk through its speaker")
    mic_rate = 16000
    has_own_voice = True
    can_play_audio = True
    looks = {
        "listening": "its chest light is off, its arm is down and its eyes are at rest",
        "thinking": "its chest light breathes blue and its eyes glance aside",
        "hand": 'its chest light is amber, one arm is up, and its screen says "I have a thought"',
        "speaking": "its chest light is teal",
        "remind": "its chest light blinks amber and its raised arm waves once",
        "nod": "its head dips and comes back",
        "look": "its head turns that way",
        "voice": "its own voice, from its speaker",
    }

    def __init__(self, host: Optional[str] = None, port: int = 80, hand: str = "right",
                 pubsub_url: Optional[str] = None, volume: Optional[int] = None, timeout: float = 5.0):
        self.host = host_from(host, "MISTY_HOST", "Misty")
        self.base = f"http://{self.host}" + ("" if int(port) == 80 else f":{int(port)}")
        self.pubsub_url = pubsub_url or self.base.replace("http://", "ws://", 1) + "/pubsub"
        self.hand = hand if hand in ("left", "right") else "right"
        self.volume = volume
        self.timeout = timeout
        self._http = requests.Session()
        self._ids = itertools.count(1)
        self._waiting: dict[str, asyncio.Event] = {}
        self._events_task: Optional[asyncio.Task] = None
        self.events_connected = False
        self.cue: Optional[Cue] = None
        self.yaw = 0.0

    # ── REST ─────────────────────────────────────────────────────────────

    def _request(self, method: str, path: str, body: Optional[dict] = None) -> dict:
        r = self._http.request(method, self.base + path, json=body, timeout=self.timeout)
        if r.status_code >= 400:
            raise MistyError(f"{path}: HTTP {r.status_code} {r.text[:200]}")
        try:
            data = r.json()
        except ValueError:
            return {}
        if isinstance(data, dict) and str(data.get("status", "")).lower() == "failed":
            raise MistyError(f"{path}: {data.get('error') or data}")
        return data if isinstance(data, dict) else {"result": data}

    async def _post(self, path: str, body: Optional[dict] = None) -> dict:
        return await asyncio.to_thread(self._request, "POST", path, body)

    async def led(self, r: int, g: int, b: int) -> None:
        await self._post("/api/led", {"red": r, "green": g, "blue": b})

    async def breathe(self, r: int, g: int, b: int, ms: int = 900) -> None:
        await self._post("/api/led/transition", {"Red": r, "Green": g, "Blue": b, "Red2": r // 6, "Green2": g // 6,
                                                 "Blue2": b // 6, "TransitionType": "Breathe", "TimeMs": ms})

    async def arm(self, position: float, velocity: int = 60) -> None:
        await self._post("/api/arms", {"Arm": self.hand, "Position": position, "Velocity": velocity,
                                       "Units": "degrees"})

    async def head(self, pitch: float = REST_PITCH, yaw: Optional[float] = None, velocity: int = 50) -> None:
        await self._post("/api/head", {"Pitch": pitch, "Roll": 0, "Yaw": self.yaw if yaw is None else yaw,
                                       "Velocity": velocity, "Units": "degrees"})

    async def eyes(self, image: str) -> None:
        await self._post("/api/images/display", {"FileName": image, "Alpha": 1})

    async def text(self, text: str) -> None:
        await self._post("/api/text/display", {"Text": text, "Layer": TEXT_LAYER})

    # ── Events: when Misty finishes a line ───────────────────────────────

    async def _events(self) -> None:
        subscriptions = [("TextToSpeechComplete", "KairosSpeech"), ("AudioPlayComplete", "KairosAudio")]
        while True:
            try:
                async with websockets.connect(self.pubsub_url, open_timeout=5, ping_interval=None) as ws:
                    for kind, event_name in subscriptions:
                        await ws.send(json.dumps({"Operation": "subscribe", "Type": kind, "DebounceMs": None,
                                                  "EventName": event_name, "Message": "", "ReturnProperty": None}))
                    self.events_connected = True
                    async for raw in ws:
                        self._on_event(raw)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - Misty rebooting, Wi-Fi drop: try again
                pass
            self.events_connected = False
            await asyncio.sleep(2.0)

    def _on_event(self, raw) -> None:
        try:
            event = json.loads(raw)
        except (TypeError, ValueError):
            return
        name = event.get("eventName") or event.get("EventName")
        message = event.get("message", event.get("Message"))
        if not isinstance(message, dict):
            return  # e.g. "Registration Status: API event registered."
        if name == "KairosSpeech":
            said = _field(message, "utteranceId")
            for key, done in self._waiting.items():
                if key != "audio" and (said is None or said == key):
                    done.set()
        elif name == "KairosAudio" and "audio" in self._waiting:
            self._waiting["audio"].set()

    async def _wait(self, key: str, seconds: float) -> None:
        done = self._waiting.setdefault(key, asyncio.Event())
        try:
            if self.events_connected:
                await asyncio.wait_for(done.wait(), timeout=seconds * 2 + 3)
            else:  # no events: wait about as long as the line takes
                await asyncio.wait_for(done.wait(), timeout=seconds + 0.5)
        except asyncio.TimeoutError:
            pass
        finally:
            self._waiting.pop(key, None)

    # ── Body ─────────────────────────────────────────────────────────────

    async def connect(self) -> None:
        try:
            await asyncio.to_thread(self._request, "GET", "/api/device")
        except (requests.RequestException, MistyError) as e:
            raise SystemExit(f"Can't reach Misty at {self.base} ({e}). Is it on the same network?") from e
        self._events_task = asyncio.create_task(self._events())
        if self.volume is not None:
            await self._post("/api/audio/volume", {"Volume": int(self.volume)})
        await self._post("/api/text/settings", {"Layer": TEXT_LAYER, "Size": 40, "Weight": 600, "Red": 255,
                                                "Green": 140, "Blue": 0, "HorizontalAlignment": "Center",
                                                "VerticalAlignment": "Bottom"})
        await self.show(Cue.LISTENING)
        await self.head(REST_PITCH, 0)

    async def close(self) -> None:
        try:
            await self.show(Cue.LISTENING)
        finally:
            if self._events_task:
                self._events_task.cancel()

    async def show(self, cue: Cue) -> None:
        self.cue = cue
        r, g, b = rgb(cue)
        if cue == Cue.THINKING:
            await self.breathe(r, g, b)
        else:
            await self.led(r, g, b)
        await self.eyes(EYES.get(cue, DEFAULT_EYES))
        if cue == Cue.HAND_RAISED:
            await self.text(HAND_RAISED_TEXT)
            await self.arm(ARM_UP)
        else:
            await self.text("")
            await self.arm(ARM_DOWN)

    async def remind(self) -> None:
        await self._post("/api/led/transition", {"Red": 255, "Green": 140, "Blue": 0, "Red2": 0, "Green2": 0,
                                                 "Blue2": 0, "TransitionType": "Blink", "TimeMs": 300})
        await self.arm(0, velocity=90)
        await asyncio.sleep(0.4)
        await self.arm(ARM_UP, velocity=90)
        await asyncio.sleep(0.6)
        if self.cue == Cue.HAND_RAISED:
            await self.led(*rgb(Cue.HAND_RAISED))

    async def say(self, text: str, on_start=None) -> None:
        key = f"kairos-{next(self._ids)}"
        self._waiting[key] = asyncio.Event()
        await self._post("/api/tts/speak", {"Text": text, "Flush": True, "UtteranceId": key})
        if on_start:
            on_start(time.time())  # Misty starts speaking as soon as it has the line
        await self._wait(key, speech_seconds(text))

    async def play(self, pcm, rate: int, on_start=None) -> None:
        audio = wav_bytes(b"".join(pcm), rate)[:MAX_AUDIO_BYTES]
        self._waiting["audio"] = asyncio.Event()
        await self._post("/api/audio", {"FileName": AUDIO_FILE, "Data": base64.b64encode(audio).decode(),
                                        "ImmediatelyApply": True, "OverwriteExisting": True})
        if on_start:
            on_start(time.time())
        await self._wait("audio", (len(audio) - 44) / (2 * rate))

    async def stop_speaking(self) -> None:
        for done in self._waiting.values():
            done.set()
        await self._post("/api/tts/stop")
        await self._post("/api/audio/stop")

    async def acknowledge(self) -> None:
        await self.head(NOD_PITCH, velocity=90)
        await asyncio.sleep(0.35)
        await self.head(REST_PITCH, velocity=90)

    async def look_at(self, azimuth_deg: Optional[float]) -> None:
        self.yaw = clamp(azimuth_deg or 0.0, -HEAD_YAW_LIMIT, HEAD_YAW_LIMIT)
        await self.head(REST_PITCH, self.yaw)


def _field(message: dict, name: str):
    """A field of an event message, whatever the capitalization."""
    for key, value in message.items():
        if key.lower() == name.lower():
            return value
    return None

