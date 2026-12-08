"""The phone remote (remote.py): the token, the page, controls and status against the stand-in brain,
the page on a phone-sized Chrome, and `python -m kairos_bridge --remote` against a keyless brain."""

import asyncio
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

import pytest
import websockets

from e2e_support import FALLBACK_LINE, PORT_BASE, KeylessBrain, brain_unavailable, chrome_path
from kairos_bridge.adapters.fake import FakeBody
from kairos_bridge.remote import Remote
from test_bridge import brain, started, stopped, wait_for  # noqa: F401 - brain is a fixture


async def http_get(url: str) -> tuple[int, str]:
    def get():
        try:
            with urllib.request.urlopen(url, timeout=3) as r:
                return r.status, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    return await asyncio.to_thread(get)


@pytest.fixture
async def remote(brain):
    body = FakeBody()
    bridge, task = await started(brain, body)
    r = Remote(bridge, port=0, host="127.0.0.1", log=lambda _s: None)
    await r.start()
    yield r, bridge, body
    await r.stop()
    await stopped(bridge, task)


def ws_url(r: Remote, token: str | None = None) -> str:
    return f"ws://127.0.0.1:{r.port}/ws?t={token or r.token}"


async def next_message(ws, want=lambda m: True, timeout: float = 3.0) -> dict:
    loop = asyncio.get_running_loop()
    end = loop.time() + timeout
    while True:
        msg = json.loads(await asyncio.wait_for(ws.recv(), max(0.01, end - loop.time())))
        if want(msg):
            return msg


async def next_status(ws, want=lambda s: True, timeout: float = 3.0) -> dict:
    msg = await next_message(ws, lambda m: m["type"] == "status" and want(m["status"]), timeout)
    return msg["status"]


async def test_the_remote_needs_its_token(remote):
    r, _, _ = remote
    base = f"http://127.0.0.1:{r.port}"
    assert (await http_get(f"{base}/"))[0] == 403
    assert (await http_get(f"{base}/?t=wrong"))[0] == 403
    status, page = await http_get(f"{base}/?t={r.token}")
    assert status == 200 and "Call on Kairos" in page
    assert (await http_get(f"{base}/elsewhere?t={r.token}"))[0] == 404
    with pytest.raises(websockets.exceptions.InvalidStatus) as refused:
        async with websockets.connect(ws_url(r, "wrong")):
            pass
    assert refused.value.response.status_code == 403
    assert r.url == f"{base}/?t={r.token}" and len(r.token) >= 16


async def test_the_remote_controls_the_bridge(remote, brain):
    r, bridge, body = remote
    async with websockets.connect(ws_url(r)) as ws:
        status = await next_status(ws)
        assert status["session"] == "running" and status["body"] == "fake" and status["cue"] == "listening"
        await ws.send(json.dumps({"action": "call_on"}))
        await wait_for(lambda: "call_on" in brain.types())
        await brain.send(type="agent_utterance", line_id=1, text="Is that the only reading of it?")
        await wait_for(lambda: body.said)
        await ws.send(json.dumps({"action": "repeat"}))
        await wait_for(lambda: "repeat" in brain.types())
        await ws.send(json.dumps({"action": "dismiss"}))
        await wait_for(lambda: "dismiss" in brain.types())
        await ws.send(json.dumps({"action": "mute"}))
        assert (await next_status(ws, lambda s: s["muted"]))["muted"] and bridge.muted
        await ws.send(json.dumps({"action": "unmute"}))
        await next_status(ws, lambda s: not s["muted"])
        await ws.send(json.dumps({"action": "stop"}))
        await ws.send(json.dumps({"action": "end"}))
        await next_status(ws, lambda s: s["session"] == "stopped")
        brain.connected.clear()
        await ws.send(json.dumps({"action": "start"}))
        await asyncio.wait_for(brain.connected.wait(), 3)  # a new session with the brain
        await brain.send(type="ready")
        await next_status(ws, lambda s: s["session"] == "running")
        await ws.send(json.dumps({"action": "explode"}))
        error = await next_message(ws, lambda m: m["type"] == "error")
        assert "explode" in error["message"]


async def test_the_remote_shows_what_kairos_is_doing(remote, brain):
    r, _, _ = remote
    async with websockets.connect(ws_url(r)) as ws, websockets.connect(ws_url(r)) as second_phone:
        await next_status(ws)
        await next_status(second_phone)
        await brain.send(type="state", state="hand_raised")
        await brain.send(type="thread", hook="whether trust can be designed", angle="question", preview="…")
        status = await next_status(ws, lambda s: s["hand"] and s["hook"])
        assert status["cue"] == "hand" and status["hook"] == "whether trust can be designed"
        await next_status(second_phone, lambda s: s["hand"])  # every open remote hears it
        await brain.send(type="eval_status", on=True, run="2026-01-01_100000")
        assert (await next_status(ws, lambda s: s["recording"]))["recording"]
        await brain.send(type="state", state="thinking")
        await brain.send(type="agent_utterance", line_id=1, text="Could trust be designed at all?")
        status = await next_status(ws, lambda s: s["last_line"] == "Could trust be designed at all?")
        assert status["hand"] is False and status["hook"] is None


async def test_the_remote_page_on_a_phone(remote, brain):
    playwright = pytest.importorskip("playwright.async_api")
    r, bridge, _ = remote
    async with playwright.async_playwright() as p:
        try:
            browser = await p.chromium.launch(executable_path=chrome_path())
        except Exception as e:  # noqa: BLE001
            pytest.skip(f"can't start Chrome: {e}")
        try:
            context = await browser.new_context(**p.devices["Pixel 7"])
            page = await context.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            await page.goto(r.url)
            await page.wait_for_function("window.kairosRemote.status.session === 'running'")
            assert await page.inner_text("#state-label") == "Listening"

            await page.tap("#call_on")
            await wait_for(lambda: "call_on" in brain.types())

            await brain.send(type="state", state="hand_raised")
            await brain.send(type="thread", hook="what counts as evidence", angle="challenge", preview="…")
            await page.wait_for_selector("#call_on.ready")
            assert await page.inner_text("#state-label") == "Hand up"
            assert "what counts as evidence" in await page.inner_text("#hook")

            await brain.send(type="eval_status", on=True, run="2026-01-01_100000")
            await page.wait_for_selector("#rec:not([hidden])")

            await page.tap("#mute")
            await wait_for(lambda: bridge.muted)
            await page.wait_for_function("document.querySelector('#mute').textContent === 'Unmute mic'")

            async def accept(dialog):
                await dialog.accept()

            page.on("dialog", accept)  # "End the session?"
            await page.tap("#session")
            await wait_for(lambda: bridge.session_state == "stopped")
            await page.wait_for_function("document.querySelector('#session').textContent === 'Start session'")
            assert errors == []
        finally:
            await browser.close()


@pytest.mark.skipif(bool(brain_unavailable()), reason=brain_unavailable() or "")
async def test_the_remote_from_the_command_line_with_a_real_brain(tmp_path):
    """`python -m kairos_bridge --body fake --remote PORT`: the printed link works and call-on reaches the brain."""
    brain = KeylessBrain(PORT_BASE + 3, tmp_path).start()
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-m", "kairos_bridge", "--body", "fake", "--brain", brain.ws_url,
            "--remote", str(PORT_BASE + 4), "--remote-host", "127.0.0.1", "--label", "remote-e2e", "--nod",
            cwd=Path(__file__).resolve().parents[1], env={**os.environ, "PYTHONUNBUFFERED": "1"},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        url = None
        while url is None:
            line = (await asyncio.wait_for(proc.stdout.readline(), 15)).decode()
            assert line, "the bridge exited before printing the remote's link"
            found = re.search(r"phone remote: (\S+)", line)
            url = found and found.group(1)
        assert url.startswith(f"http://127.0.0.1:{PORT_BASE + 4}/?t=")
        token = url.split("?t=")[1]
        async with websockets.connect(f"ws://127.0.0.1:{PORT_BASE + 4}/ws?t={token}") as ws:
            await next_status(ws, lambda s: s["session"] == "running", timeout=10)
            await ws.send(json.dumps({"action": "call_on"}))
            status = await next_status(ws, lambda s: s["last_line"] == FALLBACK_LINE, timeout=15)
            assert status["label"] == "remote-e2e"
        log = brain.log()
        assert "call_on received" in log and "condition: fake, robot voice" in log
        proc.stdin.close()  # end of input: the bridge quits
        assert await asyncio.wait_for(proc.wait(), 10) == 0
    finally:
        if proc and proc.returncode is None:
            proc.kill()
            await proc.wait()
        brain.stop()
