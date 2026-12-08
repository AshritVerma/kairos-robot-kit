"""The Misty II body against a stand-in robot: its REST calls for each cue and gesture,
and waiting for the robot's events before a line counts as finished."""

import asyncio
import base64
import io
import json
import time
import wave

import pytest
import websockets
from bodies_helpers import StubHttp, bind_any_async, wait_for

from kairos_bridge import Cue
from kairos_bridge.adapters.misty import MistyBody, MistyError


class FakeMisty:
    """REST on one port, the event WebSocket on another; a line "finishes" 0.3 s after it starts."""

    def __init__(self, finish_after: float = 0.3):
        self.finish_after = finish_after
        self.subscriptions: list[dict] = []
        self.sockets = set()
        self.http = StubHttp(self._respond)

    async def start(self):
        self.loop = asyncio.get_running_loop()
        self.ws_server = await bind_any_async(lambda port: websockets.serve(self._events, "127.0.0.1", port))
        self.ws_url = f"ws://127.0.0.1:{self.ws_server.sockets[0].getsockname()[1]}/pubsub"
        return self

    async def _events(self, ws):
        self.sockets.add(ws)
        try:
            async for raw in ws:
                sub = json.loads(raw)
                self.subscriptions.append(sub)
                await ws.send(json.dumps({"eventName": sub["EventName"],
                                          "message": "Registration Status: API event registered."}))
        finally:
            self.sockets.discard(ws)

    def _respond(self, method, path, query, body):
        if path == "/api/tts/speak":
            event = {"eventName": "KairosSpeech", "message": {"utteranceId": body["UtteranceId"], "created": "now"}}
            self.loop.call_soon_threadsafe(self._later, event)
        elif path == "/api/audio":
            event = {"eventName": "KairosAudio", "message": {"metaData": {"name": body["FileName"]}}}
            self.loop.call_soon_threadsafe(self._later, event)
        elif path == "/api/arms" and body.get("Position") == 999:
            return 200, {"status": "Failed", "error": "bad position"}
        return None

    def _later(self, event):
        async def send():
            await asyncio.sleep(self.finish_after)
            for ws in list(self.sockets):
                await ws.send(json.dumps(event))
        asyncio.ensure_future(send())

    async def stop(self):
        self.http.close()
        self.ws_server.close()
        await self.ws_server.wait_closed()


@pytest.fixture
async def misty():
    fake = await FakeMisty().start()
    body = MistyBody(host="127.0.0.1", port=fake.http.port, pubsub_url=fake.ws_url)
    await body.connect()
    await wait_for(lambda: body.events_connected and len(fake.subscriptions) == 2)
    yield fake, body
    await body.close()
    await fake.stop()


async def test_connect_subscribes_and_rests(misty):
    fake, body = misty
    assert fake.http.paths()[0] == "/api/device"
    assert {s["Type"] for s in fake.subscriptions} == {"TextToSpeechComplete", "AudioPlayComplete"}
    assert all(s["Operation"] == "subscribe" for s in fake.subscriptions)
    assert fake.http.calls("/api/led")[-1][1] == {"red": 0, "green": 0, "blue": 0}
    assert fake.http.calls("/api/arms")[-1][1]["Position"] == 90
    head = fake.http.calls("/api/head")[-1][1]
    assert head["Yaw"] == 0 and head["Units"] == "degrees"


async def test_cues(misty):
    fake, body = misty
    fake.http.requests.clear()
    await body.show(Cue.HAND_RAISED)
    assert fake.http.calls("/api/led") == [({}, {"red": 255, "green": 140, "blue": 0})]
    assert fake.http.calls("/api/text/display")[-1][1] == {"Text": "I have a thought", "Layer": "kairos"}
    arm = fake.http.calls("/api/arms")[-1][1]
    assert arm["Arm"] == "right" and arm["Position"] == -29

    fake.http.requests.clear()
    await body.show(Cue.THINKING)
    transition = fake.http.calls("/api/led/transition")[-1][1]
    assert transition["TransitionType"] == "Breathe" and (transition["Red"], transition["Green"], transition["Blue"]) == (0, 38, 153)
    assert fake.http.calls("/api/images/display")[-1][1]["FileName"] == "e_ContentLeft.jpg"
    assert fake.http.calls("/api/arms")[-1][1]["Position"] == 90
    assert fake.http.calls("/api/text/display")[-1][1]["Text"] == ""

    fake.http.requests.clear()
    await body.show(Cue.SPEAKING)
    assert fake.http.calls("/api/led") == [({}, {"red": 0, "green": 153, "blue": 128})]
    assert fake.http.calls("/api/images/display")[-1][1]["FileName"] == "e_DefaultContent.jpg"


async def test_say_waits_for_the_robot(misty):
    fake, body = misty
    started = []
    t0 = time.monotonic()
    await body.say("Is that the only way to read it?", on_start=started.append)
    took = time.monotonic() - t0
    speak = fake.http.calls("/api/tts/speak")[-1][1]
    assert speak["Text"] == "Is that the only way to read it?" and speak["Flush"] is True
    assert speak["UtteranceId"].startswith("kairos-")
    assert started and 0.25 < took < 2.5  # returned on the robot's TextToSpeechComplete


async def test_say_without_events_waits_about_as_long_as_the_line(misty):
    fake, body = misty
    fake.finish_after = 30  # the event never comes in time
    body.events_connected = False
    t0 = time.monotonic()
    await body.say("Three short words")
    assert 0.5 < time.monotonic() - t0 < 3


async def test_gestures_and_gaze(misty):
    fake, body = misty
    fake.http.requests.clear()
    await body.look_at(30)
    assert fake.http.calls("/api/head")[-1][1]["Yaw"] == 30
    await body.acknowledge()
    nod, back = [b for _, b in fake.http.calls("/api/head")[-2:]]
    assert nod["Pitch"] == 15 and back["Pitch"] == -5
    assert nod["Yaw"] == back["Yaw"] == 30  # the nod keeps the gaze
    await body.look_at(-120)
    assert fake.http.calls("/api/head")[-1][1]["Yaw"] == -81
    await body.look_at(None)
    assert fake.http.calls("/api/head")[-1][1]["Yaw"] == 0
    await body.remind()
    assert fake.http.calls("/api/led/transition")[-1][1]["TransitionType"] == "Blink"


async def test_play_uploads_a_wav(misty):
    fake, body = misty
    pcm = bytes(24000 * 2 // 2)  # half a second at 24 kHz
    t0 = time.monotonic()
    await body.play([pcm[:12000], pcm[12000:]], 24000)
    assert time.monotonic() - t0 < 2.5
    upload = fake.http.calls("/api/audio")[-1][1]
    assert upload["ImmediatelyApply"] is True and upload["FileName"] == "kairos-line.wav"
    with wave.open(io.BytesIO(base64.b64decode(upload["Data"]))) as w:
        assert (w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()) == (24000, 1, 2, 12000)


async def test_stop_speaking(misty):
    fake, body = misty
    task = asyncio.create_task(body.say("A long line that is cut off before the robot finishes it"))
    await wait_for(lambda: "/api/tts/speak" in fake.http.paths())
    fake.finish_after = 30
    await body.stop_speaking()
    await asyncio.wait_for(task, 1)
    assert "/api/tts/stop" in fake.http.paths() and "/api/audio/stop" in fake.http.paths()


async def test_a_refused_command_raises(misty):
    fake, body = misty
    with pytest.raises(MistyError):
        await body.arm(999)


async def test_needs_an_address(monkeypatch):
    monkeypatch.delenv("MISTY_HOST", raising=False)
    with pytest.raises(SystemExit):
        MistyBody()
