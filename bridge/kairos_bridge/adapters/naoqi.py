"""Kairos on NAO and Pepper.

Uses NAOqi through its Python SDK, the `qi` package (`pip install
"kairos-bridge[naoqi]"`; it talks to NAOqi 2.8+ robots such as NAO 6). Built from
the NAOqi 2.8 API documentation (Aldebaran) for ALTextToSpeech, ALAnimatedSpeech,
ALLeds (fadeRGB), ALMotion (setAngles, angleInterpolation, setStiffnesses) and
ALAudioDevice (setClientPreferences, subscribe, sendRemoteBufferToOutput).

Give the bridge the robot's IP address (`--host`, or NAO_HOST / PEPPER_HOST). Cues:
eye LEDs (and NAO's chest) off = listening, blue = thinking, amber with the right
arm raised = hand up, teal = speaking; lines are said with ALAnimatedSpeech (with
gestures), or ALTextToSpeech with `--opt animated=0`. A nod dips HeadPitch;
`look_at` turns HeadYaw (positive to the left, up to 100 degrees either way).
Robots with autonomous life also turn toward sounds on their own: with
`--look-at doa`, pass `--opt awareness=0` to switch ALBasicAwareness off.

Microphone: `--opt robot_mic=1` streams the robot's front microphone (16 kHz)
through an ALAudioDevice subscriber; the robot then calls back into this
computer, so it must be able to reach it. Otherwise use the laptop's (the default).
Kairos's synthesized voice (`--voice agent`) is sent to the robot's speakers with
ALAudioDevice.sendRemoteBufferToOutput.

The ROS 2 route works too, and suits robots that only take the old Python 2 SDK:
run the naoqi_driver2 package (it publishes the robot's audio and joint states and
says text published on its speech topic), run the bridge with `--body ros2`, and
map Kairos's topics onto the driver's with a small node (see docs/adapters.md).
"""

from __future__ import annotations

import asyncio
import math
import threading
import time
from typing import Optional

from ..body import Body, Cue
from ._common import clamp, host_from, rgb

PORT = 9559
RECEIVER = "KairosSoundReceiver"
FRONT_CHANNEL = 3  # ALAudioDevice: 0 all, 1 left, 2 right, 3 front, 4 rear
OUTPUT_RATE = 48000
HEAD_YAW_LIMIT = 100.0
NOD_PITCH = 0.25  # radians, down
LEAD_S = 0.3


def _arm(side: str, pitch, roll, elbow_yaw, elbow_roll, wrist, hand) -> tuple[list[str], list[float]]:
    """Joint names and angles for one arm, given for the right arm and mirrored for the left."""
    s = side[0].upper()
    names = [f"{s}ShoulderPitch", f"{s}ShoulderRoll", f"{s}ElbowYaw", f"{s}ElbowRoll", f"{s}WristYaw", f"{s}Hand"]
    mirror = -1.0 if s == "L" else 1.0
    return names, [pitch, mirror * roll, mirror * elbow_yaw, mirror * elbow_roll, mirror * wrist, hand]


class NaoqiBody(Body):
    """NAO by default; `PepperBody` changes the pose, lights and name."""

    name = "nao"
    description = ("you speak through NAO, a small humanoid robot in the room: you talk through its speaker and "
                   "raise its arm when you have a thought")
    mic_rate = 16000
    has_own_voice = True
    can_play_audio = True
    host_env = "NAO_HOST"
    robot = "NAO"
    led_groups_default = ("FaceLeds", "ChestLeds")
    looks = {
        "listening": "its eye lights are off (NAO's chest light too) and its arm is down",
        "thinking": "its eye lights are blue",
        "hand": "its eye lights are amber and one arm is up",
        "speaking": "its eye lights are teal",
        "remind": "its eye lights blink amber twice",
        "nod": "its head dips and comes back",
        "look": "its head turns that way",
        "voice": "its own voice, with gestures (plain with --opt animated=0)",
    }
    #: Right-arm angles in radians: shoulder pitch, shoulder roll, elbow yaw, elbow roll, wrist yaw, hand (0..1).
    arm_up = (-1.2, -0.3, 1.2, 0.4, 0.0, 1.0)
    arm_down = (1.45, -0.1, 1.2, 0.4, 0.1, 0.3)

    def __init__(self, host: Optional[str] = None, port: int = PORT, animated: bool = True,
                 language: Optional[str] = None, volume: Optional[int] = None, hand: str = "right",
                 led_groups: Optional[str] = None, robot_mic: bool = False, awareness: Optional[bool] = None,
                 listen_url: str = "tcp://0.0.0.0:0"):
        self.host = host_from(host, self.host_env, self.robot)
        self.url = f"tcp://{self.host}:{int(port)}"
        self.animated = bool(animated)
        self.language, self.volume = language, volume
        self.hand = "left" if hand == "left" else "right"
        groups = led_groups.split(",") if isinstance(led_groups, str) else led_groups
        self.led_groups = [g.strip() for g in (groups or self.led_groups_default) if g.strip()]
        self.robot_mic, self.awareness, self.listen_url = bool(robot_mic), awareness, listen_url
        self.session = None
        self.cue: Optional[Cue] = None
        self.yaw = 0.0
        self._stop = threading.Event()
        self._output_ready = False

    # ── Connection ───────────────────────────────────────────────────────

    async def connect(self) -> None:
        try:
            import qi
        except ImportError as e:
            raise SystemExit(f'The {self.robot} body needs the NAOqi SDK: pip install "kairos-bridge[naoqi]" '
                             "(or use the ROS 2 route, see docs/adapters.md)") from e
        self.session = qi.Session()
        try:
            await asyncio.to_thread(self.session.connect, self.url)
        except Exception as e:  # noqa: BLE001 - qi raises RuntimeError with a message
            raise SystemExit(f"Can't reach {self.robot} at {self.url} ({e}).") from e
        service = self.session.service
        self.tts = service("ALTextToSpeech")
        self.speech = service("ALAnimatedSpeech") if self.animated else None
        self.leds = service("ALLeds")
        self.motion = service("ALMotion")
        self.audio = service("ALAudioDevice")
        if self.language:
            await asyncio.to_thread(self.tts.setLanguage, self.language)
        if self.volume is not None:
            await asyncio.to_thread(self.tts.setVolume, max(0.0, min(1.0, float(self.volume) / 100)))
        if self.awareness is not None:
            awareness = service("ALBasicAwareness")
            await asyncio.to_thread(awareness.setEnabled, bool(self.awareness))
        arm_chain = "LArm" if self.hand == "left" else "RArm"
        await asyncio.to_thread(self.motion.setStiffnesses, ["Head", arm_chain], [1.0, 1.0])
        await self.show(Cue.LISTENING)
        await self.look_at(None)

    async def close(self) -> None:
        if self.session is None:
            return
        try:
            await self.show(Cue.LISTENING)
        finally:
            await asyncio.to_thread(self.session.close)

    # ── Cues and gestures ────────────────────────────────────────────────

    async def _leds(self, r: int, g: int, b: int, seconds: float = 0.2) -> None:
        for group in self.led_groups:
            await asyncio.to_thread(self.leds.fadeRGB, group, r / 255, g / 255, b / 255, seconds)

    async def _arm(self, pose) -> None:
        names, angles = _arm(self.hand, *pose)
        await asyncio.to_thread(self.motion.setAngles, names, angles, 0.15)

    async def show(self, cue: Cue) -> None:
        self.cue = cue
        await self._leds(*rgb(cue))
        await self._arm(self.arm_up if cue == Cue.HAND_RAISED else self.arm_down)

    async def remind(self) -> None:
        for _ in range(2):
            await self._leds(0, 0, 0, 0.15)
            await self._leds(*rgb(Cue.HAND_RAISED), 0.15)

    async def acknowledge(self) -> None:
        await asyncio.to_thread(self.motion.angleInterpolation, "HeadPitch", [NOD_PITCH, 0.0], [0.3, 0.7], True)

    async def look_at(self, azimuth_deg: Optional[float]) -> None:
        self.yaw = math.radians(clamp(azimuth_deg or 0.0, -HEAD_YAW_LIMIT, HEAD_YAW_LIMIT))
        await asyncio.to_thread(self.motion.setAngles, "HeadYaw", self.yaw, 0.1)

    # ── Voice ────────────────────────────────────────────────────────────

    async def say(self, text: str, on_start=None) -> None:
        text = text.replace("\\", " ").replace("^", " ")  # no stray speech or animation tags
        if on_start:
            on_start(time.time())
        if self.speech is not None:
            await asyncio.to_thread(self.speech.say, text, {"bodyLanguageMode": "contextual"})
        else:
            await asyncio.to_thread(self.tts.say, text)

    async def play(self, pcm, rate: int, on_start=None) -> None:
        self._stop = threading.Event()
        await asyncio.to_thread(self._play_blocking, b"".join(pcm), rate, self._stop, on_start)

    def _play_blocking(self, data: bytes, rate: int, stop: threading.Event, on_start) -> None:
        import numpy as np

        from ..pcm import array_to_pcm, pcm_to_array, resample_pcm
        if not self._output_ready:
            self.audio.setParameter("outputSampleRate", OUTPUT_RATE)
            self._output_ready = True
        mono = pcm_to_array(resample_pcm(data, rate, OUTPUT_RATE))[:, 0]
        stereo = array_to_pcm(np.repeat(mono, 2))  # 16-bit stereo interleaved
        frame_bytes, step = 4, OUTPUT_RATE // 10
        start = time.monotonic()
        if on_start:
            on_start(time.time())
        for i in range(0, len(stereo), step * frame_bytes):
            if stop.is_set():
                return
            chunk = stereo[i:i + step * frame_bytes]
            self.audio.sendRemoteBufferToOutput(len(chunk) // frame_bytes, chunk)
            ahead = start + (i // frame_bytes + step) / OUTPUT_RATE - time.monotonic()
            if ahead > LEAD_S and stop.wait(ahead - LEAD_S):
                return
        stop.wait(max(0.0, start + len(stereo) / frame_bytes / OUTPUT_RATE - time.monotonic()))

    async def stop_speaking(self) -> None:
        self._stop.set()
        await asyncio.to_thread(self.tts.stopAll)

    # ── Microphone ───────────────────────────────────────────────────────

    def mic(self):
        if not self.robot_mic:
            raise NotImplementedError
        return self._robot_mic()

    async def _robot_mic(self):
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[bytes] = asyncio.Queue(maxsize=100)

        def deliver(chunk: bytes) -> None:
            if not queue.full():
                queue.put_nowait(chunk)

        receiver = _SoundReceiver(lambda chunk: loop.call_soon_threadsafe(deliver, chunk))
        await asyncio.to_thread(self.session.listen, self.listen_url)  # the robot calls back here
        service_id = await asyncio.to_thread(self.session.registerService, RECEIVER, receiver)
        await asyncio.to_thread(self.audio.setClientPreferences, RECEIVER, self.mic_rate, FRONT_CHANNEL, 0)
        await asyncio.to_thread(self.audio.subscribe, RECEIVER)
        try:
            while True:
                yield await queue.get()
        finally:
            await asyncio.to_thread(self.audio.unsubscribe, RECEIVER)
            await asyncio.to_thread(self.session.unregisterService, service_id)


class _SoundReceiver:
    """The service ALAudioDevice calls with microphone audio (16-bit PCM)."""

    def __init__(self, deliver):
        self.deliver = deliver

    def processRemote(self, nbOfChannels, nbOfSamplesByChannel, timeStamp, inputBuffer):  # noqa: N802,N803 - NAOqi's names
        self.deliver(bytes(inputBuffer))


class NaoBody(NaoqiBody):
    pass


class PepperBody(NaoqiBody):
    name = "pepper"
    description = ("you speak through Pepper, a humanoid robot in the room: you talk through its speakers and "
                   "raise its arm when you have a thought")
    host_env = "PEPPER_HOST"
    robot = "Pepper"
    led_groups_default = ("FaceLeds",)
    arm_up = (-1.0, -0.2, 1.3, 0.5, 0.0, 0.9)
    arm_down = (1.55, -0.12, 1.2, 0.5, 0.0, 0.5)

