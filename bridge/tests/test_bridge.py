"""The bridge against a stand-in brain: the messages it sends and the cues and lines the body gets."""

import asyncio
import json

import pytest
import websockets

from kairos_bridge import Bridge, Cue
from kairos_bridge.adapters.fake import FakeBody


class MockBrain:
    def __init__(self):
        self.received: list[dict] = []
        self.binary = 0
        self.ws = None
        self.connected = asyncio.Event()

    async def handler(self, ws):
        self.ws = ws
        self.connected.set()
        async for msg in ws:
            if isinstance(msg, bytes):
                self.binary += 1
            else:
                self.received.append(json.loads(msg))

    async def send(self, **msg):
        await self.ws.send(json.dumps(msg))

    def types(self):
        return [m["type"] for m in self.received]

    def of(self, kind):
        return [m for m in self.received if m["type"] == kind]


async def wait_for(cond, timeout=3.0):
    loop = asyncio.get_running_loop()
    end = loop.time() + timeout
    while not cond():
        if loop.time() > end:
            raise AssertionError("timed out")
        await asyncio.sleep(0.02)


@pytest.fixture
async def brain():
    mb = MockBrain()
    server = await websockets.serve(mb.handler, "127.0.0.1", 0)
    mb.url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/ws/audio"
    yield mb
    server.close()
    await server.wait_closed()


async def started(brain, body, **kw):
    bridge = Bridge(body, brain.url, log=lambda _s: None, **kw)
    task = asyncio.create_task(bridge.run())
    await asyncio.wait_for(brain.connected.wait(), 3)
    await wait_for(lambda: "condition" in brain.types())
    await brain.send(type="ready")
    return bridge, task


async def stopped(bridge, task):
    bridge.quit()
    await asyncio.wait_for(task, 3)


async def test_session_start_and_condition(brain):
    body = FakeBody()
    bridge, task = await started(brain, body)
    start = brain.received[0]
    assert start["type"] == "start" and start["sample_rate"] == 16000 and start["client"] == "bridge"
    cond = brain.of("condition")[0]
    assert cond["body"] == "fake" and cond["voice"] == "robot"
    assert cond["body_description"].startswith("you speak through")
    await wait_for(lambda: brain.binary > 0)  # the body's microphone is streaming
    await stopped(bridge, task)
    assert body.events[0] == "connect" and body.events[-1] == "close"


async def test_hand_raise_call_on_answer(brain):
    body = FakeBody()
    bridge, task = await started(brain, body)
    await brain.send(type="state", state="hand_raised")
    await brain.send(type="thread", hook="a robot friend", angle="question", preview="…")
    await wait_for(lambda: body.cues[-1] == Cue.HAND_RAISED)
    await bridge.call_on()
    await wait_for(lambda: "call_on" in brain.types())
    await brain.send(type="state", state="thinking")
    await wait_for(lambda: body.cues[-1] == Cue.THINKING)
    await brain.send(type="agent_utterance", line_id=1,
                     text='What would <<q src="Maya">>real connection<</q>> need *here*?')
    await brain.send(type="state", state="listening")
    await wait_for(lambda: body.said)
    assert body.said == ["What would real connection need here?"]  # markup stripped for speech
    await wait_for(lambda: [p["state"] for p in brain.of("playback")] == ["start", "end"])
    assert brain.of("playback")[0]["line_id"] == 1 and brain.of("playback")[0]["voice"] == "robot"
    await wait_for(lambda: body.cues[-1] == Cue.LISTENING)
    assert body.cues == [Cue.LISTENING, Cue.HAND_RAISED, Cue.THINKING, Cue.SPEAKING, Cue.LISTENING]
    await stopped(bridge, task)


async def test_thinking_shows_only_when_an_answer_was_asked_for(brain):
    body = FakeBody()
    bridge, task = await started(brain, body)
    await brain.send(type="state", state="thinking")  # the brain mulling things over on its own
    await asyncio.sleep(0.2)
    assert Cue.THINKING not in body.cues
    await brain.send(type="utterance", speaker="Leo", text="Hey Kairos, what did the reading find?")
    await brain.send(type="state", state="thinking")
    await wait_for(lambda: body.cues[-1] == Cue.THINKING)
    await stopped(bridge, task)


async def test_reminder_and_dismiss(brain):
    body = FakeBody(speak_s=2.0)
    bridge, task = await started(brain, body)
    await brain.send(type="state", state="hand_raised")
    await wait_for(lambda: body.cues[-1] == Cue.HAND_RAISED)
    await brain.send(type="hand_raised_reminder")
    await wait_for(lambda: "remind" in body.events)
    await brain.send(type="agent_utterance", line_id=7, text="Is that the only reading of it?")
    await wait_for(lambda: body.said)
    await bridge.dismiss()
    assert "stop_speaking" in body.events
    await wait_for(lambda: "dismiss" in brain.types())
    await wait_for(lambda: [p["state"] for p in brain.of("playback")] == ["start", "stopped"])
    await stopped(bridge, task)


async def test_agent_voice_goes_through_play(brain):
    class FakeVoice:
        async def speak(self, body, text, on_start):
            await body.play([bytes(4800)], 24000, on_start)

    body = FakeBody()
    bridge, task = await started(brain, body, voice=FakeVoice())
    assert brain.of("condition")[0]["voice"] == "elevenlabs"
    await brain.send(type="agent_utterance", line_id=2, text="Hmm.", filler=True)
    await wait_for(lambda: body.played == [4800])
    assert body.said == []
    await stopped(bridge, task)


async def test_reconnects_when_the_brain_drops(brain):
    body = FakeBody()
    bridge, task = await started(brain, body)
    brain.connected.clear()
    await brain.ws.close()
    await asyncio.wait_for(brain.connected.wait(), 5)  # the bridge opened a new session
    await stopped(bridge, task)
