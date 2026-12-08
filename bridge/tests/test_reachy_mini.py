"""The Reachy Mini body against a fake `reachy_mini` SDK: antenna cues, gaze and nods
through look_at_world, speech through the robot's speaker, and its microphones."""

import asyncio
import math
import sys
import threading
import time
import types

import numpy as np
import pytest

from kairos_bridge import Cue
from kairos_bridge.adapters.reachy_mini import ReachyMiniBody


class FakeMedia:
    def __init__(self, out_rate=16000, in_rate=16000):
        self.out_rate, self.in_rate = out_rate, in_rate
        self.calls: list[str] = []
        self.pushed: list[np.ndarray] = []
        self.samples = [np.full((1600, 2), 0.25, dtype=np.float32), None, np.full((1600, 2), -0.5, dtype=np.float32)]

    def get_output_audio_samplerate(self):
        return self.out_rate

    def get_input_audio_samplerate(self):
        return self.in_rate

    def start_playing(self):
        self.calls.append("start_playing")

    def push_audio_sample(self, data):
        self.pushed.append(data)

    def start_recording(self):
        self.calls.append("start_recording")

    def stop_recording(self):
        self.calls.append("stop_recording")

    def get_audio_sample(self):
        return self.samples.pop(0) if self.samples else None


class FakeReachyMini:
    instances: list["FakeReachyMini"] = []
    out_rate = 16000

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.calls: list[tuple] = []
        self.media = FakeMedia(out_rate=self.out_rate)
        self.moving = threading.Lock()
        FakeReachyMini.instances.append(self)

    def _move(self, *call):
        if not self.moving.acquire(blocking=False):  # the real daemon raises MoveBusyError
            raise RuntimeError("another move is running")
        try:
            self.calls.append(call)
            time.sleep(0.01)
        finally:
            self.moving.release()

    def goto_target(self, head=None, antennas=None, duration=0.5, method="minjerk", body_yaw=0.0):
        self._move("goto_target", None if antennas is None else list(antennas), body_yaw, duration)

    def look_at_world(self, x, y, z, duration=1.0, perform_movement=True):
        self._move("look_at_world", round(x, 3), round(y, 3), round(z, 3), duration)

    def __exit__(self, *exc):
        self.calls.append(("exit",))


@pytest.fixture
def sdk(monkeypatch):
    module = types.ModuleType("reachy_mini")
    module.ReachyMini = FakeReachyMini
    monkeypatch.setitem(sys.modules, "reachy_mini", module)
    FakeReachyMini.instances.clear()
    FakeReachyMini.out_rate = 16000
    return FakeReachyMini


def deg(values):
    return [round(math.degrees(v)) for v in values]


async def test_connect_and_cues(sdk):
    body = ReachyMiniBody(host="192.168.1.40")
    await body.connect()
    mini = sdk.instances[0]
    assert mini.kwargs == {"media_backend": "default", "host": "192.168.1.40", "port": 8000,
                           "connection_mode": "network"}
    assert mini.calls[0] == ("look_at_world", 1.0, 0.0, 0.15, 0.6)  # straight ahead
    await body.show(Cue.HAND_RAISED)
    _, antennas, body_yaw, _ = mini.calls[-1]
    assert deg(antennas) == [75, 0] and body_yaw is None  # [right, left]; the body stays put
    await body.show(Cue.THINKING)
    assert deg(mini.calls[-1][1]) == [35, 35]
    await body.show(Cue.LISTENING)
    assert deg(mini.calls[-1][1]) == [0, 0]
    await body.close()
    assert mini.calls[-1] == ("exit",)


async def test_left_hand_and_reminder(sdk):
    body = ReachyMiniBody(hand="left", speaker="laptop")
    await body.connect()
    mini = sdk.instances[0]
    assert mini.kwargs == {"media_backend": "no_media"}  # no robot audio needed
    await body.show(Cue.HAND_RAISED)
    assert deg(mini.calls[-1][1]) == [0, 75]
    n = len(mini.calls)
    await body.remind()
    assert len(mini.calls) == n + 4  # two little waves


async def test_gaze_and_nod(sdk):
    body = ReachyMiniBody()
    await body.connect()
    mini = sdk.instances[0]
    await body.look_at(30)
    x, y = math.cos(math.radians(30)), math.sin(math.radians(30))
    assert mini.calls[-1] == ("look_at_world", round(x, 3), round(y, 3), 0.15, 0.6)  # y > 0: to the left
    await body.acknowledge()
    down, up = mini.calls[-2], mini.calls[-1]
    assert down[1:3] == up[1:3] == (round(x, 3), round(y, 3))  # the nod keeps the gaze
    assert down[3] < up[3] == 0.15


async def test_moves_never_overlap(sdk):
    body = ReachyMiniBody()
    await body.connect()
    # Cue changes and head turns arrive together; the daemon would refuse overlapping moves.
    await asyncio.gather(body.show(Cue.HAND_RAISED), body.look_at(-20), body.acknowledge(), body.show(Cue.SPEAKING))
    assert len(sdk.instances[0].calls) == 1 + 1 + 1 + 2 + 1 + 1  # connect's gaze and cue, then 5 moves


async def test_play_through_the_robot(sdk):
    body = ReachyMiniBody()
    await body.connect()
    mini = sdk.instances[0]
    pcm = (np.sin(np.arange(12000) / 10) * 8000).astype("<i2").tobytes()  # 0.5 s at 24 kHz
    started = []
    await body.play([pcm], 24000, on_start=started.append)
    assert started and mini.media.calls[0] == "start_playing"
    pushed = np.concatenate(mini.media.pushed)
    assert pushed.dtype == np.float32 and abs(len(pushed) - 8000) < 100  # resampled to 16 kHz


async def test_say_renders_and_plays_on_the_robot(sdk, monkeypatch):
    import kairos_bridge.speech_render as tts

    async def fake_render(text):
        return bytes(2 * 1600), 16000

    monkeypatch.setattr(tts, "render", fake_render)
    body = ReachyMiniBody()
    await body.connect()
    await body.say("Hello")
    assert sum(len(p) for p in sdk.instances[0].media.pushed) == 1600


async def test_falls_back_to_the_laptop_without_robot_audio(sdk):
    sdk.out_rate = -1  # what the SDK reports when it has no audio backend
    body = ReachyMiniBody()
    await body.connect()
    assert body.speaker == "laptop"


async def test_robot_microphone(sdk):
    body = ReachyMiniBody(robot_mic=True)
    await body.connect()
    stream = body.mic()
    first = await stream.__anext__()
    second = await stream.__anext__()
    await stream.aclose()
    a, b = np.frombuffer(first, "<i2"), np.frombuffer(second, "<i2")
    assert len(a) == len(b) == 1600
    assert abs(int(a[0]) - 8192) < 2 and abs(int(b[0]) + 16384) < 2  # the mean of the two channels
    assert sdk.instances[0].media.calls == ["start_recording", "stop_recording"]
    with pytest.raises(NotImplementedError):
        ReachyMiniBody().mic()


async def test_missing_sdk_is_explained(monkeypatch):
    monkeypatch.setitem(sys.modules, "reachy_mini", None)
    with pytest.raises(SystemExit, match="reachy-mini"):
        await ReachyMiniBody().connect()
