"""A brain that asks for a token (its KAIROS_TOKEN): the bridge sends it, keeps it out of
the log, and says what is wrong when the brain refuses. First against stand-ins, then
against the real brain started with a token."""

import asyncio
import json
import urllib.error

import pytest
import websockets

from e2e_support import PORT_BASE, KeylessBrain, brain_unavailable
from kairos_bridge import Bridge
from kairos_bridge.adapters.fake import FakeBody
from kairos_bridge.bridge import refused_status, with_token
from kairos_bridge.rehearse import _http_json, course_context_url

TOKEN = "a token with spaces & signs"


async def wait_for(cond, timeout=5.0):
    loop = asyncio.get_running_loop()
    end = loop.time() + timeout
    while not cond():
        if loop.time() > end:
            raise AssertionError("timed out")
        await asyncio.sleep(0.02)


def test_the_token_goes_into_the_address_once():
    assert with_token("ws://127.0.0.1:8787/ws/audio", None) == "ws://127.0.0.1:8787/ws/audio"
    assert with_token("ws://127.0.0.1:8787/ws/audio", "abc") == "ws://127.0.0.1:8787/ws/audio?token=abc"
    assert with_token("ws://h/ws/audio?voice_id=v", "a b&c") == "ws://h/ws/audio?voice_id=v&token=a+b%26c"
    # An address that already carries one is left as it is.
    assert with_token("ws://h/ws/audio?token=mine", "abc") == "ws://h/ws/audio?token=mine"


def test_the_status_of_a_refusal_is_read_from_either_kind_of_error():
    class Old(Exception):
        status_code = 401

    class New(Exception):
        class response:  # noqa: N801 - the shape of the library's error
            status_code = 403

    assert refused_status(Old()) == 401 and refused_status(New()) == 403 and refused_status(OSError()) is None


class RecordingBrain:
    """A stand-in brain that notes the address each client asked for."""

    def __init__(self):
        self.paths: list[str] = []
        self.received: list[dict] = []

    async def handler(self, ws):
        request = getattr(ws, "request", None)
        self.paths.append(request.path if request is not None else ws.path)
        async for msg in ws:
            if not isinstance(msg, bytes):
                self.received.append(json.loads(msg))


@pytest.fixture
async def recording_brain():
    rb = RecordingBrain()
    server = await websockets.serve(rb.handler, "127.0.0.1", 0)
    rb.url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/ws/audio"
    yield rb
    server.close()
    await server.wait_closed()


async def run_until_connected(bridge, brain):
    task = asyncio.create_task(bridge.run())
    await wait_for(lambda: any(m["type"] == "condition" for m in brain.received))
    bridge.quit()
    await asyncio.wait_for(task, 3)


async def test_the_bridge_sends_its_token_and_never_logs_it(recording_brain):
    log: list[str] = []
    await run_until_connected(Bridge(FakeBody(), recording_brain.url, log=log.append, token=TOKEN), recording_brain)
    assert recording_brain.paths == ["/ws/audio?token=a+token+with+spaces+%26+signs"]
    assert not any(TOKEN in line or "token=" in line for line in log)


async def test_the_token_defaults_to_this_computers_KAIROS_TOKEN(recording_brain, monkeypatch):
    monkeypatch.setenv("KAIROS_TOKEN", "from-the-environment")
    await run_until_connected(Bridge(FakeBody(), recording_brain.url, log=lambda _s: None), recording_brain)
    assert recording_brain.paths == ["/ws/audio?token=from-the-environment"]


async def test_without_a_token_nothing_is_added(recording_brain, monkeypatch):
    monkeypatch.delenv("KAIROS_TOKEN", raising=False)
    await run_until_connected(Bridge(FakeBody(), recording_brain.url, log=lambda _s: None), recording_brain)
    assert recording_brain.paths == ["/ws/audio"]


class RefusingServer:
    """Answers every request with one HTTP status, as a brain does when it refuses a session."""

    def __init__(self, status: int, reason: str):
        self.status, self.reason, self.requests = status, reason, 0

    async def handle(self, reader, writer):
        self.requests += 1
        await reader.readuntil(b"\r\n\r\n")
        body = b'{"error":"refused"}'
        writer.write(f"HTTP/1.1 {self.status} {self.reason}\r\nContent-Type: application/json\r\n"
                     f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
        await writer.drain()
        writer.close()

    async def __aenter__(self):
        self.server = await asyncio.start_server(self.handle, "127.0.0.1", 0)
        self.url = f"ws://127.0.0.1:{self.server.sockets[0].getsockname()[1]}/ws/audio"
        return self

    async def __aexit__(self, *exc):
        self.server.close()
        await self.server.wait_closed()


@pytest.mark.parametrize("token, hint", [(None, "pass --brain-token"), ("not-it", "the one given isn't it")])
async def test_a_refused_token_is_explained_and_not_retried(monkeypatch, token, hint):
    monkeypatch.delenv("KAIROS_TOKEN", raising=False)
    log: list[str] = []
    async with RefusingServer(401, "Unauthorized") as server:
        bridge = Bridge(FakeBody(), server.url, log=log.append, token=token)
        task = asyncio.create_task(bridge.run())
        await wait_for(lambda: any("needs its token" in line for line in log))
        await asyncio.sleep(0.3)  # long enough for a second try to show, if there were one
        assert server.requests == 1 and bridge.session_state == "stopped" and not bridge.session_wanted
        line = next(line for line in log if "needs its token" in line)
        assert hint in line and "Not retrying" in line and "not-it" not in line
        bridge.quit()
        await asyncio.wait_for(task, 3)


async def test_another_refusal_is_reported_with_its_status(monkeypatch):
    monkeypatch.delenv("KAIROS_TOKEN", raising=False)
    monkeypatch.setattr("kairos_bridge.bridge.RECONNECT_S", 0.05)
    log: list[str] = []
    async with RefusingServer(403, "Forbidden") as server:
        bridge = Bridge(FakeBody(), server.url, log=log.append)
        task = asyncio.create_task(bridge.run())
        await wait_for(lambda: server.requests >= 2)  # this one is tried again
        assert any("refused the session (HTTP 403)" in line for line in log)
        bridge.quit()
        await asyncio.wait_for(task, 3)


# ── The real brain, started with a token ─────────────────────────────────


@pytest.fixture(scope="module")
def token_brain(tmp_path_factory):
    if brain_unavailable():
        pytest.skip(brain_unavailable())
    b = KeylessBrain(PORT_BASE + 8, tmp_path_factory.mktemp("token-brain"), env={"KAIROS_TOKEN": TOKEN}).start()
    yield b
    b.stop()


async def test_the_real_brain_takes_the_bridge_with_its_token_and_refuses_it_without(token_brain, monkeypatch):
    monkeypatch.delenv("KAIROS_TOKEN", raising=False)
    body, log = FakeBody(), []
    bridge = Bridge(body, token_brain.ws_url, log=log.append, token=TOKEN)
    task = asyncio.create_task(bridge.run())
    await wait_for(lambda: bridge.session_state == "running", timeout=10)
    await bridge.inject("Kairos, are you there?", "Maya")  # the keyless brain answers its name with a fallback line
    await wait_for(lambda: body.said, timeout=20)
    bridge.quit()
    await asyncio.wait_for(task, 5)
    assert not any(TOKEN in line for line in log)

    log = []
    bridge = Bridge(FakeBody(), token_brain.ws_url, log=log.append)
    task = asyncio.create_task(bridge.run())
    await wait_for(lambda: any("needs its token" in line for line in log), timeout=10)
    assert bridge.session_state == "stopped"
    bridge.quit()
    await asyncio.wait_for(task, 5)


def test_the_rehearsals_calls_to_the_real_brain_carry_the_token(token_brain):
    url = course_context_url(token_brain.ws_url)
    with pytest.raises(urllib.error.HTTPError) as refused:
        _http_json(url)
    assert refused.value.code == 401
    assert "course_context" in _http_json(url, token=TOKEN)
    assert _http_json(url, {"course_context": "A rehearsal's readings."}, TOKEN)["course_context"] == "A rehearsal's readings."
    _http_json(url, {"course_context": ""}, TOKEN)
