"""Shared pieces for the body tests: servers in ports 8830-8839, a stand-in robot REST
API, a stand-in brain, and a body that records what it is asked to do."""

from __future__ import annotations

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, Optional
from urllib.parse import parse_qs, urlparse

import websockets

from kairos_bridge import Body, Cue

PORTS = range(8830, 8840)


def bind_any(make):
    """Call make(port) for the first port in range that is free."""
    last = None
    for port in PORTS:
        try:
            return make(port)
        except OSError as e:
            last = e
    raise RuntimeError(f"no free port in {PORTS.start}-{PORTS.stop - 1}: {last}")


async def bind_any_async(make):
    last = None
    for port in PORTS:
        try:
            return await make(port)
        except OSError as e:
            last = e
    raise RuntimeError(f"no free port in {PORTS.start}-{PORTS.stop - 1}: {last}")


async def wait_for(cond, timeout: float = 3.0) -> None:
    loop = asyncio.get_running_loop()
    end = loop.time() + timeout
    while not cond():
        if loop.time() > end:
            raise AssertionError("timed out")
        await asyncio.sleep(0.02)


class StubHttp:
    """A stand-in robot REST API: records each request as (method, path, query, json body)
    and answers with `respond(method, path, query, body)` -> (status, payload), or 200
    {"status": "Success"}."""

    def __init__(self, respond: Optional[Callable] = None):
        self.requests: list[tuple[str, str, dict, object]] = []
        self.respond = respond
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def _handle(self):
                url = urlparse(self.path)
                query = {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                body = json.loads(raw) if raw else None
                stub.requests.append((self.command, url.path, query, body))
                answer = stub.respond(self.command, url.path, query, body) if stub.respond else None
                status, payload = answer or (200, {"status": "Success", "result": True})
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PUT = do_DELETE = _handle

            def log_message(self, *args):
                pass

        self.httpd = bind_any(lambda port: ThreadingHTTPServer(("127.0.0.1", port), Handler))
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def paths(self) -> list[str]:
        return [path for _, path, _, _ in self.requests]

    def calls(self, path: str) -> list[tuple[dict, object]]:
        return [(query, body) for _, p, query, body in self.requests if p == path]

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


class MockBrain:
    """A stand-in brain on /ws/audio (like tests/test_bridge.py's, but in this workstream's ports)."""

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

    async def start(self) -> "MockBrain":
        self.server = await bind_any_async(lambda port: websockets.serve(self.handler, "127.0.0.1", port))
        port = self.server.sockets[0].getsockname()[1]
        self.url = f"ws://127.0.0.1:{port}/ws/audio"
        return self

    async def send(self, **msg) -> None:
        await self.ws.send(json.dumps(msg))

    def types(self) -> list[str]:
        return [m["type"] for m in self.received]

    async def stop(self) -> None:
        self.server.close()
        await self.server.wait_closed()


class RecordingBody(Body):
    """Records every call, in order, as (name, args)."""

    def __init__(self, name: str = "rec", mic: bool = False, voice: bool = True, mic_rate: int = 16000):
        self.name = name
        self.description = f"you speak through {name}"
        self.mic_rate = mic_rate
        self.can_play_audio = True
        self.calls: list[tuple[str, tuple]] = []
        self._mic = mic
        self.said: list[str] = []

    def names(self) -> list[str]:
        return [n for n, _ in self.calls]

    async def connect(self):
        self.calls.append(("connect", ()))

    async def close(self):
        self.calls.append(("close", ()))

    def mic(self):
        if not self._mic:
            raise NotImplementedError
        return self._silence()

    async def _silence(self):
        while True:
            await asyncio.sleep(0.05)
            yield bytes(self.mic_rate // 20 * 2)

    async def show(self, cue: Cue):
        self.calls.append(("show", (cue,)))

    async def remind(self):
        self.calls.append(("remind", ()))

    async def acknowledge(self):
        self.calls.append(("acknowledge", ()))

    async def look_at(self, azimuth_deg):
        self.calls.append(("look_at", (azimuth_deg,)))

    async def show_recording(self, on):
        self.calls.append(("show_recording", (on,)))

    async def say(self, text, on_start=None):
        if on_start:
            on_start(0.0)
        self.said.append(text)
        self.calls.append(("say", (text,)))
        await asyncio.sleep(0.02)

    async def play(self, pcm, rate, on_start=None):
        if on_start:
            on_start(0.0)
        self.calls.append(("play", (sum(len(f) for f in pcm), rate)))

    async def stop_speaking(self):
        self.calls.append(("stop_speaking", ()))
