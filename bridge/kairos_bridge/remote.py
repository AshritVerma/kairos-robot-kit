"""A phone remote for the facilitator (`--remote PORT`).

The bridge serves one small web page and a WebSocket on PORT. Open the page on
a phone on the same network and it shows what Kairos is doing (listening, hand
up and what about, thinking, speaking), whether the session is recorded and
whether the microphone is muted, with big buttons to call on Kairos, dismiss
it, have it say that again, stop it talking, mute the microphone and start or
end the session.

A random token in the URL keeps other people on the network out: the bridge
prints the full URL when it starts (`--remote-token` or KAIROS_REMOTE_TOKEN
fixes it, for a bookmark).

The page's WebSocket (`/ws?t=TOKEN`) is simple enough for other remotes:
send `{"action": "call_on"}` (or dismiss, repeat, stop, mute, unmute, start,
end) and receive `{"type": "status", "status": {...}}` (Bridge.status())
whenever something changes.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import os
import secrets
import socket
from http import HTTPStatus
from importlib import resources
from typing import Callable, Optional
from urllib.parse import parse_qs, urlsplit

from websockets.asyncio.server import ServerConnection, serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response

ACTIONS = ("call_on", "dismiss", "repeat", "stop", "mute", "unmute", "start", "end")
COALESCE_S = 0.05  # changes this close together go out as one status


def page_html() -> bytes:
    return (resources.files("kairos_bridge") / "web" / "remote.html").read_bytes()


def lan_address() -> str:
    """This computer's address on the local network (no packet is sent to find it)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


class Remote:
    def __init__(self, bridge, port: int = 0, host: str = "0.0.0.0", token: Optional[str] = None,
                 log: Callable[[str], None] = print):
        self.bridge = bridge
        self.port, self.host = port, host
        self.token = token or os.environ.get("KAIROS_REMOTE_TOKEN") or secrets.token_urlsafe(12)
        self.log = log
        self.page = page_html()
        self.clients: set[ServerConnection] = set()
        self.server = None
        self._dirty: Optional[asyncio.Event] = None
        self._pusher: Optional[asyncio.Task] = None
        self._sent: Optional[dict] = None

    @property
    def url(self) -> str:
        """The page's address, for a phone on the same network."""
        host = lan_address() if self.host in ("0.0.0.0", "", "::") else self.host
        return f"http://{host}:{self.port}/?t={self.token}"

    async def start(self) -> None:
        self._dirty = asyncio.Event()
        self.server = await serve(self._session, self.host, self.port, process_request=self._http,
                                  max_size=4096, ping_interval=20)
        self.port = self.server.sockets[0].getsockname()[1]
        self.bridge.watch(self._dirty.set)
        self._pusher = asyncio.create_task(self._push())

    async def stop(self) -> None:
        if self._dirty is not None:
            self.bridge.unwatch(self._dirty.set)
        if self._pusher:
            self._pusher.cancel()
        if self.server:
            self.server.close()
            await self.server.wait_closed()

    # ── HTTP: the page, and the token check for everything ──────────────

    def _authorized(self, query: str) -> bool:
        given = parse_qs(query).get("t", [""])[0]
        return hmac.compare_digest(given.encode(), self.token.encode())

    def _http(self, connection: ServerConnection, request: Request) -> Optional[Response]:
        url = urlsplit(request.path)
        if url.path not in ("/", "/index.html", "/ws"):
            return connection.respond(HTTPStatus.NOT_FOUND, "Not found.\n")
        if not self._authorized(url.query):
            return connection.respond(HTTPStatus.FORBIDDEN, "This page needs the link the bridge printed.\n")
        if url.path == "/ws":
            return None  # go on with the WebSocket handshake
        headers = Headers([("Content-Type", "text/html; charset=utf-8"), ("Content-Length", str(len(self.page))),
                           ("Cache-Control", "no-store"), ("Referrer-Policy", "no-referrer"),
                           ("X-Content-Type-Options", "nosniff")])
        return Response(HTTPStatus.OK.value, "OK", headers, self.page)

    # ── WebSocket ─────────────────────────────────────────────────────────

    async def _session(self, ws: ServerConnection) -> None:
        self.clients.add(ws)
        try:
            await ws.send(json.dumps({"type": "status", "status": self.bridge.status()}))
            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except (TypeError, ValueError):
                    continue
                action = msg.get("action") if isinstance(msg, dict) else None
                if action not in ACTIONS:
                    await ws.send(json.dumps({"type": "error", "message": f"unknown action {action!r}"}))
                    continue
                await self.act(action)
        except ConnectionClosed:
            pass
        finally:
            self.clients.discard(ws)

    async def act(self, action: str) -> None:
        b = self.bridge
        self.log(f"  (remote: {action.replace('_', ' ')})")
        if action == "call_on":
            await b.call_on()
        elif action == "dismiss":
            await b.dismiss()
        elif action == "repeat":
            await b.repeat()
        elif action == "stop":
            await b.stop_talking()
        elif action in ("mute", "unmute"):
            b.set_muted(action == "mute")
        elif action == "start":
            await b.start_session()
        elif action == "end":
            await b.end_session()
        self._dirty.set()

    async def _push(self) -> None:
        while True:
            await self._dirty.wait()
            await asyncio.sleep(COALESCE_S)
            self._dirty.clear()
            status = self.bridge.status()
            if status == self._sent:
                continue
            self._sent = status
            frame = json.dumps({"type": "status", "status": status})
            for ws in list(self.clients):
                try:
                    await ws.send(frame)
                except ConnectionClosed:
                    self.clients.discard(ws)
