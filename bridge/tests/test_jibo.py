"""The Jibo body against a stand-in for the robot: the MCP tool calls behind each cue, line,
nod and turn, Kairos's voice streamed to his speaker, his microphone, and a session
through the whole bridge. The stand-in speaks the same three things Jibo does: MCP over
HTTP, the speaker's streamed upload, and the microphone's WebSocket."""

import asyncio
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import pytest
import websockets
from bodies_helpers import MockBrain, bind_any, bind_any_async, wait_for

from kairos_bridge import Bridge, Cue
from kairos_bridge.adapters import make_body
from kairos_bridge.adapters import jibo as jibo_module
from kairos_bridge.adapters.jibo import HAND_RAISED, SPEAKING, SPEECH_GESTURES, THINKING, JiboBody, JiboClient, McpError

AMBER, BLUE, TEAL = (dict(zip("rgb", color)) for color in (HAND_RAISED, THINKING, SPEAKING))


class FakeJibo:
    """MCP tools on one port, the speaker on another, the microphone on a third."""

    def __init__(self):
        self.calls: list[tuple[str, dict]] = []  # (tool, arguments), in order
        self.initializes: list[dict] = []
        self.session = 0
        self.unknown_sessions = 0  # tool calls refused because the session wasn't his current one
        self.fail: dict[str, str] = {}  # tool -> the error text of an isError result
        self.rpc_error: dict[str, str] = {}  # tool -> a JSON-RPC error
        self.slow: dict[str, float] = {}  # tool -> seconds before it answers
        self.plays: list[tuple[dict, bytes]] = []  # (query, PCM) of each upload to the speaker
        self.answer_plays = False  # the real robot never answers a streamed upload
        self.mic_chunks = [bytes([i]) * 480 for i in range(1, 4)]
        self.mic_connections = 0
        fake = self

        class Mcp(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                method, params = body["method"], body.get("params", {})
                headers = {}
                if method == "initialize":
                    fake.initializes.append(params)
                    fake.session += 1
                    headers["Mcp-Session-Id"] = f"session-{fake.session}"
                    payload = {"result": {"protocolVersion": params["protocolVersion"]}}
                elif self.headers.get("Mcp-Session-Id") != f"session-{fake.session}":
                    fake.unknown_sessions += 1
                    return self._send(404, {"error": {"message": "unknown session"}}, {})
                else:
                    tool, arguments = params["name"], params["arguments"]
                    fake.calls.append((tool, arguments))
                    time.sleep(fake.slow.get(tool, 0))
                    if tool in fake.rpc_error:
                        payload = {"error": {"code": -32602, "message": fake.rpc_error[tool]}}
                    elif tool in fake.fail:
                        payload = {"result": {"isError": True, "content": [{"type": "text", "text": fake.fail[tool]}]}}
                    else:
                        payload = {"result": {"content": [{"type": "text", "text": f"{tool} done"}]}}
                self._send(200, {"jsonrpc": "2.0", "id": body["id"], **payload}, headers)

            def _send(self, status, payload, headers):
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                for key, value in headers.items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        class Speaker(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802 - a chunked upload of raw PCM
                url = urlparse(self.path)
                pcm = bytearray()
                entry = [url.path, {k: v[0] for k, v in parse_qs(url.query).items()}, pcm]
                fake.plays.append(entry)
                while True:
                    size = int(self.rfile.readline().strip() or b"0", 16)
                    if size == 0:
                        break
                    pcm += self.rfile.read(size)
                    self.rfile.readline()
                if fake.answer_plays:
                    self.send_response(200)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                else:
                    time.sleep(1.0)  # longer than the client waits for an answer

            def log_message(self, *args):
                pass

        self.mcp = bind_any(lambda port: ThreadingHTTPServer(("127.0.0.1", port), Mcp))
        self.speaker = bind_any(lambda port: ThreadingHTTPServer(("127.0.0.1", port), Speaker))
        self.mcp_port, self.speaker_port = self.mcp.server_address[1], self.speaker.server_address[1]
        for server in (self.mcp, self.speaker):
            threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

    async def start_mic(self) -> int:
        async def stream(ws):
            self.mic_connections += 1
            await ws.send("not audio")  # text frames are skipped
            for chunk in self.mic_chunks:
                await ws.send(chunk)
            await asyncio.sleep(0.05)  # then the stream drops

        self.mic = await bind_any_async(lambda port: websockets.serve(stream, "127.0.0.1", port))
        return self.mic.sockets[0].getsockname()[1]

    def forget_session(self) -> None:
        """His MCP server restarted: the old session id means nothing to it."""
        self.session += 100

    def tools(self) -> list[str]:
        return [tool for tool, _ in self.calls]

    def of(self, tool: str) -> list[dict]:
        return [arguments for name, arguments in self.calls if name == tool]

    async def stop(self) -> None:
        for server in (self.mcp, self.speaker):
            server.shutdown()
            server.server_close()
        if getattr(self, "mic", None):
            self.mic.close()
            await self.mic.wait_closed()


@pytest.fixture
async def fake():
    f = FakeJibo()
    yield f
    await f.stop()


def body_for(fake: FakeJibo, **options) -> JiboBody:
    return JiboBody(host="127.0.0.1", mcp_port=fake.mcp_port, audio_port=fake.speaker_port, **options)


async def connected(fake: FakeJibo, **options) -> JiboBody:
    body = body_for(fake, **options)
    await body.connect()
    fake.calls.clear()
    return body


# ── His MCP tools ────────────────────────────────────────────────────────


def test_the_client_opens_a_session_and_calls_his_tools(fake):
    client = JiboClient("127.0.0.1", fake.mcp_port, fake.speaker_port).connect()
    assert fake.initializes[0]["protocolVersion"] == "2024-11-05" and fake.initializes[0]["clientInfo"]["name"] == "kairos-bridge"
    assert client.speak("Hello there.") == "speak done"
    client.light(1.0, 0.5, 0.0)
    client.light_off()
    client.motion("nod")
    client.show_text("Hi", 60, 4)
    client.clear_screen()
    client.look(0.25, 0.2, 0.433)
    client.stop()
    assert fake.calls == [
        ("speak", {"text": "Hello there."}),
        ("light_ring_on", {"r": 1.0, "g": 0.5, "b": 0.0}),
        ("light_ring_off", {}),
        ("play_motion", {"name": "nod"}),
        ("display_text", {"text": "Hi", "hold_seconds": 4, "font_size": 60}),
        ("dismiss_display", {}),
        ("lookat", {"x": 0.25, "y": 0.2, "z": 0.433}),
        ("stop", {}),
    ]
    assert fake.unknown_sessions == 0  # every call carried the session he gave


def test_a_tool_call_opens_the_session_if_there_is_none(fake):
    client = JiboClient("127.0.0.1", fake.mcp_port, fake.speaker_port)
    client.light_off()
    assert len(fake.initializes) == 1 and fake.tools() == ["light_ring_off"]


def test_the_client_starts_over_when_he_forgets_the_session(fake):
    client = JiboClient("127.0.0.1", fake.mcp_port, fake.speaker_port).connect()
    fake.forget_session()
    assert client.speak("Still there?") == "speak done"
    assert fake.unknown_sessions == 1 and len(fake.initializes) == 2 and fake.tools() == ["speak"]


def test_a_tool_that_fails_raises_what_he_said(fake):
    client = JiboClient("127.0.0.1", fake.mcp_port, fake.speaker_port).connect()
    fake.fail["play_motion"] = "no animation named wiggle"
    with pytest.raises(McpError, match="play_motion: no animation named wiggle"):
        client.motion("wiggle")
    fake.rpc_error["lookat"] = "x must be a number"
    with pytest.raises(McpError, match="lookat: x must be a number"):
        client.look()


def test_the_command_line_options_reach_the_body(monkeypatch):
    body = make_body("jibo", host="jibo.local", mirror_gaze="yes", mcp_port="9011", audio_port="3839")
    assert (body.host, body.mirror_gaze, body.mcp_port, body.audio_port) == ("jibo.local", True, 9011, 3839)
    monkeypatch.delenv("JIBO_HOST", raising=False)
    with pytest.raises(SystemExit, match="--host or JIBO_HOST"):
        JiboBody()
    monkeypatch.setenv("JIBO_HOST", "jibo.local")
    assert JiboBody().host == "jibo.local" and (JiboBody().mcp_port, JiboBody().audio_port) == (9010, 3838)


# ── Cues, lines, the nod, the turn, the recording light ─────────────────


async def test_connecting_and_closing_leave_him_at_rest(fake):
    body = body_for(fake)
    await body.connect()
    assert fake.tools() == ["light_ring_off", "dismiss_display"]
    fake.calls.clear()
    await body.close()
    assert fake.tools() == ["light_ring_off", "dismiss_display"]


async def test_each_cue(fake):
    body = await connected(fake)

    await body.show(Cue.HAND_RAISED)  # amber ring, the words on his screen, a small animation
    await wait_for(lambda: "play_motion" in fake.tools())
    assert fake.calls[:2] == [("light_ring_on", AMBER), ("display_text", {"text": "I have a thought", "hold_seconds": -1, "font_size": 90})]
    assert fake.of("play_motion") == [{"name": "Thinking_Lightbulb"}]
    assert "dismiss_display" not in fake.tools()  # his screen keeps the words while the hand is up

    fake.calls.clear()
    await body.show(Cue.THINKING)
    await wait_for(lambda: "play_motion" in fake.tools())
    assert fake.calls[:2] == [("dismiss_display", {}), ("light_ring_on", BLUE)] and fake.of("play_motion") == [{"name": "Thinking_00"}]

    fake.calls.clear()
    await body.show(Cue.SPEAKING)
    assert fake.calls == [("dismiss_display", {}), ("light_ring_on", TEAL)]

    fake.calls.clear()
    await body.show(Cue.LISTENING)
    assert fake.calls == [("dismiss_display", {}), ("light_ring_off", {})]


async def test_a_reminder_blinks_the_amber_ring(fake):
    body = await connected(fake)
    await body.remind()
    assert fake.calls == [("light_ring_off", {}), ("light_ring_on", AMBER)] * 2


async def test_a_line_in_his_own_voice_returns_when_he_has_said_it(fake):
    body = await connected(fake)
    fake.slow["speak"] = 0.3
    started: list[float] = []
    t0 = time.time()
    await body.say("Is that the only reading of it?", on_start=started.append)
    assert fake.of("speak") == [{"text": "Is that the only reading of it?"}]
    assert time.time() - t0 >= 0.3 and len(started) == 1 and started[0] - t0 < 0.2  # the start is reported at once


async def test_stopping_cuts_his_speech(fake):
    body = await connected(fake)
    await body.stop_speaking()
    assert fake.tools() == ["stop"]


async def test_a_nod_and_a_turn(fake):
    body = await connected(fake)
    await body.acknowledge()
    await wait_for(lambda: fake.of("play_motion") == [{"name": "nod"}])
    await body.look_at(30)  # to his left
    await body.look_at(None)  # back to rest
    assert fake.of("lookat") == [{"x": 0.25, "y": 0.2, "z": 0.433}, {"x": 0.0, "y": 0.2, "z": 0.5}]

    mirrored = await connected(fake, mirror_gaze=True)
    await mirrored.look_at(30)
    assert fake.of("lookat") == [{"x": -0.25, "y": 0.2, "z": 0.433}]


async def test_a_missing_animation_does_not_stop_anything(fake, capsys):
    body = await connected(fake)
    fake.fail["play_motion"] = "no animation named nod"
    await body.acknowledge()
    await wait_for(lambda: "play_motion" in fake.tools())
    await body.show(Cue.SPEAKING)  # the body goes on
    assert ("light_ring_on", TEAL) in fake.calls
    await wait_for(lambda: "no animation named nod" in capsys.readouterr().out, timeout=2)


async def test_recording_is_shown_on_his_screen_but_not_over_a_raised_hand(fake):
    body = await connected(fake)
    await body.show_recording(True)
    await body.show_recording(False)
    assert fake.of("display_text") == [
        {"text": "Transcript on\n(no audio)", "hold_seconds": 4, "font_size": 60},
        {"text": "Transcript off", "hold_seconds": 4, "font_size": 60},
    ]
    await body.show(Cue.HAND_RAISED)
    fake.calls.clear()
    await body.show_recording(True)
    assert fake.of("display_text") == []


# ── Kairos's own voice, and his microphone ───────────────────────────────


def tone(seconds: float, rate: int = 24000, chunk_s: float = 0.1) -> list[bytes]:
    return [bytes([i % 251]) * int(rate * 2 * chunk_s) for i in range(round(seconds / chunk_s))]


async def test_kairos_voice_is_streamed_to_his_speaker_with_gestures(fake, monkeypatch):
    monkeypatch.setattr(jibo_module.random, "uniform", lambda a, b: 0.05)  # the first gesture comes at once
    body = await connected(fake)
    frames = tone(1.0)
    started: list[float] = []
    t0 = time.time()
    await body.play(iter(frames), 24000, on_start=started.append)
    took = time.time() - t0
    path, query, pcm = fake.plays[0]
    assert path == "/play" and query == {"channels": "1", "samplerate": "24000", "bitdepth": "16"}
    assert bytes(pcm) == b"".join(frames)
    # It returns about when he has finished playing: the audio's length and his speaker's delay.
    assert 0.9 <= took <= 3.0
    assert len(started) == 1 and abs(started[0] - (t0 + jibo_module.PLAY_DELAY_S)) < 0.3
    gestures = [m["name"] for m in fake.of("play_motion")]
    assert gestures and set(gestures) <= set(SPEECH_GESTURES)


async def test_playing_also_works_if_the_speaker_answers(fake):
    fake.answer_plays = True
    body = await connected(fake)
    await body.play(iter(tone(0.2)), 24000)
    assert bytes(fake.plays[0][2]) == b"".join(tone(0.2))


async def test_stopping_cuts_kairos_voice_short(fake):
    body = await connected(fake)
    frames = tone(4.0)
    playing = asyncio.create_task(body.play(iter(frames), 24000))
    await wait_for(lambda: fake.plays and len(fake.plays[0][2]) > 0)
    t0 = time.time()
    await body.stop_speaking()
    await asyncio.wait_for(playing, 3)
    assert time.time() - t0 < 2.0 and "stop" in fake.tools()
    assert len(fake.plays[0][2]) < len(b"".join(frames))


async def test_his_microphone_streams_and_reconnects(fake):
    mic_port = await fake.start_mic()
    body = JiboBody(host="127.0.0.1", mcp_port=fake.mcp_port, audio_port=mic_port)
    await body.connect()
    chunks: list[bytes] = []
    async def listen():
        async for chunk in body.mic():
            chunks.append(chunk)
    task = asyncio.create_task(listen())
    await wait_for(lambda: len(chunks) >= 6, timeout=5)  # two connections' worth: it came back after the drop
    task.cancel()
    assert chunks[:3] == fake.mic_chunks and chunks[3:6] == fake.mic_chunks and fake.mic_connections >= 2
    assert all(isinstance(c, bytes) for c in chunks) and body.mic_rate == 24000


# ── A session through the whole bridge ───────────────────────────────────


async def test_a_session_on_jibo_through_the_bridge(fake, monkeypatch):
    async def quiet_mic(self):
        while True:
            await asyncio.sleep(0.05)
            yield bytes(2400)

    monkeypatch.setattr(JiboBody, "mic", quiet_mic)
    brain = await MockBrain().start()
    body = body_for(fake)
    bridge = Bridge(body, brain.url, log=lambda _s: None)
    run = asyncio.create_task(bridge.run())
    try:
        await asyncio.wait_for(brain.connected.wait(), 3)
        await wait_for(lambda: "condition" in brain.types())
        condition = next(m for m in brain.received if m["type"] == "condition")
        assert condition["body"] == "jibo" and condition["voice"] == "robot" and "Jibo" in condition["body_description"]
        assert brain.received[0]["sample_rate"] == 24000
        await brain.send(type="ready")
        await wait_for(lambda: brain.binary > 0)  # his microphone reaches the brain

        # Kairos raises its hand: amber ring and the words, held until someone calls on it.
        await brain.send(type="state", state="hand_raised")
        await brain.send(type="thread", hook="who is harmed", angle="question", preview="")
        await wait_for(lambda: ("light_ring_on", AMBER) in fake.calls and fake.of("display_text"))
        await brain.send(type="hand_raised_reminder")
        await wait_for(lambda: fake.calls.count(("light_ring_on", AMBER)) >= 3)  # the reminder's two blinks

        # Called on: he says the line in his own voice, markup removed, then rests.
        fake.calls.clear()
        await bridge.call_on()
        await wait_for(lambda: "call_on" in brain.types())
        await brain.send(type="state", state="speaking")
        await brain.send(type="agent_utterance", line_id=1,
                         text='Who is harmed, if <<q src="Lindqvist">>trust is the victim<</q>>?')
        await wait_for(lambda: fake.of("speak"))
        assert fake.of("speak") == [{"text": "Who is harmed, if trust is the victim?"}]
        assert ("light_ring_on", TEAL) in fake.calls
        await wait_for(lambda: [m["state"] for m in brain.received if m["type"] == "playback"] == ["start", "end"])
        await brain.send(type="state", state="listening")
        await wait_for(lambda: fake.calls[-1] == ("light_ring_off", {}))

        # Someone tells a story: he nods, and no hand goes up.
        fake.calls.clear()
        await brain.send(type="acknowledge", utterance_id="u9", reason="a personal story")
        await wait_for(lambda: fake.of("play_motion") == [{"name": "nod"}])
        assert "light_ring_on" not in fake.tools()

        # The brain starts recording: his screen says so, and he tells the room once.
        fake.calls.clear()
        await brain.send(type="eval_status", on=True, run="2026-01-01_120000")
        await wait_for(lambda: fake.of("display_text") and fake.of("speak"))
        assert fake.of("display_text")[0]["text"].startswith("Transcript on")
        assert fake.of("speak") == [{"text": "I'm keeping a transcript of this session, not audio."}]
    finally:
        bridge.quit()
        await asyncio.wait_for(run, 5)
        await brain.stop()
    assert fake.calls[-2:] == [("light_ring_off", {}), ("dismiss_display", {})]  # left at rest
