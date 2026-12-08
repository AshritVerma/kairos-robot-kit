"""The NAO and Pepper bodies against a fake `qi` module: the NAOqi calls for each cue,
line, nod and gaze, Kairos's voice sent to the speakers, and the microphone subscriber."""

import asyncio
import math
import sys
import threading
import types

import pytest

from kairos_bridge import Cue
from kairos_bridge.adapters.naoqi import NaoBody, PepperBody


class FakeService:
    def __init__(self, name, session):
        self._name, self._session = name, session

    def __getattr__(self, method):
        def call(*args):
            self._session.calls.append((self._name, method, args))
            return self._session.answer(self._name, method, args)
        return call


class FakeSession:
    def __init__(self):
        self.calls: list[tuple] = []
        self.url = None
        self.services: dict[str, object] = {}
        self.feeder = None

    def connect(self, url):
        self.url = url

    def service(self, name):
        self.calls.append(("session", "service", (name,)))
        return FakeService(name, self)

    def listen(self, url):
        self.calls.append(("session", "listen", (url,)))

    def registerService(self, name, obj):  # noqa: N802 - qi's name
        self.services[name] = obj
        return 7

    def unregisterService(self, service_id):  # noqa: N802
        self.calls.append(("session", "unregisterService", (service_id,)))

    def close(self):
        self.calls.append(("session", "close", ()))

    def answer(self, service, method, args):
        if (service, method) == ("ALAudioDevice", "subscribe"):  # the robot starts calling back with audio
            receiver = self.services[args[0]]

            def feed():
                for i in range(3):
                    receiver.processRemote(1, 160, [0, i], bytes([i]) * 320)
            self.feeder = threading.Thread(target=feed)
            self.feeder.start()
        return None

    def of(self, service, method):
        return [args for s, m, args in self.calls if (s, m) == (service, method)]


@pytest.fixture
def qi(monkeypatch):
    module = types.ModuleType("qi")
    module.Session = FakeSession
    monkeypatch.setitem(sys.modules, "qi", module)
    return module


async def connected(cls, **options):
    body = cls(host="192.168.1.50", **options)
    await body.connect()
    return body, body.session


async def test_connect(qi):
    body, s = await connected(NaoBody, language="English", volume=60, awareness=False)
    assert s.url == "tcp://192.168.1.50:9559"
    used = {args[0] for _, m, args in s.calls if m == "service"}
    assert {"ALTextToSpeech", "ALAnimatedSpeech", "ALLeds", "ALMotion", "ALAudioDevice", "ALBasicAwareness"} <= used
    assert s.of("ALTextToSpeech", "setLanguage") == [("English",)]
    assert s.of("ALTextToSpeech", "setVolume") == [(0.6,)]
    assert s.of("ALBasicAwareness", "setEnabled") == [(False,)]
    assert s.of("ALMotion", "setStiffnesses") == [(["Head", "RArm"], [1.0, 1.0])]
    assert s.of("ALMotion", "setAngles")[-1] == ("HeadYaw", 0.0, 0.1)  # looks straight ahead
    await body.close()
    assert s.calls[-1] == ("session", "close", ())


async def test_nao_cues(qi):
    body, s = await connected(NaoBody)
    s.calls.clear()
    await body.show(Cue.HAND_RAISED)
    leds = s.of("ALLeds", "fadeRGB")
    assert [args[0] for args in leds] == ["FaceLeds", "ChestLeds"]
    assert leds[0][1:] == pytest.approx((1.0, 140 / 255, 0.0, 0.2))
    names, angles, speed = s.of("ALMotion", "setAngles")[-1]
    assert names[0] == "RShoulderPitch" and angles[0] < -1.0 and speed == 0.15  # the right arm goes up
    s.calls.clear()
    await body.show(Cue.LISTENING)
    assert s.of("ALLeds", "fadeRGB")[0][1:4] == (0.0, 0.0, 0.0)
    assert s.of("ALMotion", "setAngles")[-1][1][0] > 1.0  # and down again
    s.calls.clear()
    await body.remind()
    assert len(s.of("ALLeds", "fadeRGB")) == 8  # two blinks on two groups


async def test_pepper_and_the_left_hand(qi):
    body, s = await connected(PepperBody, hand="left")
    assert body.name == "pepper"
    s.calls.clear()
    await body.show(Cue.HAND_RAISED)
    assert [args[0] for args in s.of("ALLeds", "fadeRGB")] == ["FaceLeds"]
    names, angles, _ = s.of("ALMotion", "setAngles")[-1]
    assert names == ["LShoulderPitch", "LShoulderRoll", "LElbowYaw", "LElbowRoll", "LWristYaw", "LHand"]
    assert angles[0] == -1.0 and angles[1] == 0.2 and angles[3] == -0.5  # mirrored for the left arm


async def test_speech(qi):
    body, s = await connected(NaoBody)
    started = []
    await body.say("Is that ^start(x) the \\pau=900\\ whole story?", on_start=started.append)
    text, config = s.of("ALAnimatedSpeech", "say")[-1]
    assert "^" not in text and "\\" not in text and config == {"bodyLanguageMode": "contextual"}
    assert started
    await body.stop_speaking()
    assert s.of("ALTextToSpeech", "stopAll") == [()]
    plain, s2 = await connected(NaoBody, animated=False)
    await plain.say("Plain words.")
    assert s2.of("ALTextToSpeech", "say") == [("Plain words.",)]
    assert not s2.of("ALAnimatedSpeech", "say")


async def test_nod_and_gaze(qi):
    body, s = await connected(NaoBody)
    await body.acknowledge()
    assert s.of("ALMotion", "angleInterpolation") == [("HeadPitch", [0.25, 0.0], [0.3, 0.7], True)]
    await body.look_at(30)
    assert s.of("ALMotion", "setAngles")[-1] == ("HeadYaw", pytest.approx(math.radians(30)), 0.1)
    await body.look_at(-150)
    assert s.of("ALMotion", "setAngles")[-1][1] == pytest.approx(math.radians(-100))
    await body.look_at(None)
    assert s.of("ALMotion", "setAngles")[-1][1] == 0.0


async def test_play_sends_stereo_48k(qi):
    body, s = await connected(NaoBody)
    pcm = bytes(2 * 4800)  # 0.2 s at 24 kHz
    started = []
    await body.play([pcm[:4800], pcm[4800:]], 24000, on_start=started.append)
    assert s.of("ALAudioDevice", "setParameter") == [("outputSampleRate", 48000)]
    sent = s.of("ALAudioDevice", "sendRemoteBufferToOutput")
    assert all(frames * 4 == len(data) for frames, data in sent)  # 16-bit stereo frames
    assert abs(sum(frames for frames, _ in sent) - 9600) <= 2 and started


async def test_robot_microphone(qi):
    body, s = await connected(NaoBody, robot_mic=True)
    stream = body.mic()
    chunks = [await asyncio.wait_for(stream.__anext__(), 2) for _ in range(3)]
    assert chunks == [bytes([i]) * 320 for i in range(3)]
    assert s.of("ALAudioDevice", "setClientPreferences") == [("KairosSoundReceiver", 16000, 3, 0)]
    assert s.of("session", "listen") == [("tcp://0.0.0.0:0",)]
    await stream.aclose()
    s.feeder.join()
    assert s.of("ALAudioDevice", "unsubscribe") == [("KairosSoundReceiver",)]
    assert s.of("session", "unregisterService") == [(7,)]
    with pytest.raises(NotImplementedError):
        NaoBody(host="x").mic()


async def test_missing_sdk_is_explained(monkeypatch):
    monkeypatch.setitem(sys.modules, "qi", None)
    with pytest.raises(SystemExit, match="naoqi"):
        await NaoBody(host="x").connect()
