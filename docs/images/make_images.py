#!/usr/bin/env python3
"""Make the pictures in this folder from the kit itself.

    cd brain && npm ci && npm run build
    cd ../bridge && pip install -e ".[test]" playwright     # and Chrome, or `playwright install chromium`
    python ../docs/images/make_images.py                    # writes docs/images/*.png

Nothing here needs an API key, and no model writes anything:

- face-cues.png, browser-body.png: the brain's own page (brain/public/) at phone
  size in headless Chrome. A stand-in for the brain sends it the messages a
  brain sends (docs/protocol.md), so each cue can be held still for its picture.
- remote.png: the bridge's phone remote (kairos_bridge/web/remote.html), served
  by a real bridge with the fake body and the same kind of stand-in.
- report.png: `npm run report` on a run the real brain recorded while a stand-in
  model server gave canned replies (brain/test/fake-openai-server.mjs).

The lines in the pictures come from the kit's invented scenes (eval/scenes.json)
and its tests. diy-wiring.svg is drawn by hand from docs/diy-body.md, not made here.
"""

import argparse
import asyncio
import base64
import json
import os
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

import websockets

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "bridge" / "tests"))
sys.path.insert(0, str(REPO / "bridge"))

from e2e_support import BRAIN_DIR, KeylessBrain, brain_unavailable, chrome_path, write_tone_wav  # noqa: E402

OUT = Path(__file__).resolve().parent
PHONE = {"viewport": {"width": 390, "height": 800}, "device_scale_factor": 2, "is_mobile": True, "has_touch": True}

# Scene S03 of eval/scenes.json (invented), and a line written for the picture.
LINES = [
    ("Jordan", "Moreau's whole argument is that people accept a ruling if they feel heard, even when they lose."),
    ("Maya", "Which is why an AI judge could actually be better. It can listen to everyone for as long as they want."),
    ("Theo", "But is being listened to by a machine the same as being heard?"),
]
HOOK = "feeling heard when nobody is listening"
KAIROS_LINE = "Moreau says his surveys can't tell whether anyone listened. Is a court that only produces the feeling still fair?"

# speechSynthesis that starts a line and doesn't finish it, so the speaking cue holds for the picture.
HOLD_SPEECH = """
if (window.speechSynthesis) {
  speechSynthesis.speak = (u) => setTimeout(() => u.dispatchEvent(new Event('start')), 20);
  speechSynthesis.cancel = () => {};
}
"""
# Stop the animations where they are, so two runs give the same pictures.
STILL = "*, *::before, *::after { animation: none !important; transition: none !important; }"


class ScriptedBrain:
    """Accepts one client on /ws/audio, says `ready`, and then sends what it is told to."""

    def __init__(self):
        self.ws = None
        self.connected = asyncio.Event()
        self.received: list[dict] = []

    async def start(self) -> "ScriptedBrain":
        self.server = await websockets.serve(self._handle, "127.0.0.1", 0, max_size=None)
        self.url = f"ws://127.0.0.1:{self.server.sockets[0].getsockname()[1]}/ws/audio"
        return self

    async def stop(self) -> None:
        self.server.close()
        await self.server.wait_closed()

    async def _handle(self, ws) -> None:
        self.ws = ws
        self.connected.set()
        async for msg in ws:
            if isinstance(msg, bytes):
                continue
            data = json.loads(msg)
            self.received.append(data)
            if data.get("type") == "start":
                await self.send(type="ready")
                await self.send(type="state", state="listening")

    async def send(self, **msg) -> None:
        await self.ws.send(json.dumps(msg))

    async def hears(self) -> None:
        for i, (speaker, text) in enumerate(LINES, 1):
            await self.send(type="utterance", id=f"u{i}", speaker=speaker, text=text, start_ms=i * 9000, end_ms=i * 9000 + 6000)


async def settle(page, ms: int = 250) -> None:
    await page.wait_for_timeout(ms)


async def face_pictures(p, brain_url: str, tmp: Path) -> None:
    wav = write_tone_wav(tmp / "tone.wav", seconds=2.0, amplitude=0.12)
    browser = await p.chromium.launch(executable_path=chrome_path(), args=[
        "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={wav}"])
    scripted = await ScriptedBrain().start()
    try:
        context = await browser.new_context(**PHONE)
        page = await context.new_page()
        await page.add_init_script(HOLD_SPEECH)
        await page.goto(f"{brain_url}/?ws={scripted.url}&voice=browser")
        await page.add_style_tag(content=STILL)
        await page.click("#btn-session")
        await page.wait_for_function("window.kairosBody.session === 'running'", timeout=10000)
        await scripted.hears()
        await page.wait_for_function("document.querySelectorAll('#transcript li').length >= 3")
        stage = page.locator(".stage")
        shots = {}

        await settle(page)
        shots["Listening"] = await stage.screenshot()

        await scripted.send(type="state", state="hand_raised")
        await scripted.send(type="thread", hook=HOOK, angle="question", preview=LINES[-1][1])
        await page.wait_for_function("window.kairosBody.cue === 'hand'")
        await settle(page)
        shots["Hand up"] = await stage.screenshot()
        await page.screenshot(path=str(OUT / "browser-body.png"), full_page=True)

        await page.click("#btn-call")  # the facilitator calls on it
        await scripted.send(type="state", state="thinking")
        await page.wait_for_function("window.kairosBody.cue === 'thinking'")
        await settle(page)
        shots["Thinking"] = await stage.screenshot()

        await scripted.send(type="state", state="speaking")
        await scripted.send(type="agent_utterance", text=KAIROS_LINE, line_id=1)
        await page.wait_for_function("window.kairosBody.cue === 'speaking'", timeout=10000)
        await settle(page)
        shots["Speaking"] = await stage.screenshot()

        # The four side by side; the page's own label under each face says which cue it is.
        cells = "".join(f'<img alt="{name}" src="data:image/png;base64,{base64.b64encode(png).decode()}">' for name, png in shots.items())
        sheet = await context.new_page()
        await sheet.set_viewport_size({"width": 1480, "height": 500})
        await sheet.set_content(
            "<style>body{margin:0;background:#121519}"
            "main{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding:14px 14px 18px;width:1452px;align-items:start}"
            "img{width:100%}</style>"
            f"<main>{cells}</main>")
        await sheet.wait_for_function("[...document.images].every((i) => i.complete && i.naturalWidth > 0)")
        await sheet.locator("main").screenshot(path=str(OUT / "face-cues.png"))
    finally:
        await browser.close()
        await scripted.stop()


async def remote_picture(p) -> None:
    from kairos_bridge import Bridge
    from kairos_bridge.adapters.fake import FakeBody
    from kairos_bridge.remote import Remote

    scripted = await ScriptedBrain().start()
    bridge = Bridge(FakeBody(), scripted.url, log=lambda _s: None, settings={"label": "B"})
    task = asyncio.create_task(bridge.run())
    remote = Remote(bridge, port=0, host="127.0.0.1", log=lambda _s: None)
    browser = await p.chromium.launch(executable_path=chrome_path())
    try:
        await asyncio.wait_for(scripted.connected.wait(), 5)
        await remote.start()
        context = await browser.new_context(**PHONE)
        page = await context.new_page()
        await page.goto(remote.url)
        await page.add_style_tag(content=STILL)
        await page.wait_for_function("window.kairosRemote.status.session === 'running'", timeout=10000)
        await scripted.send(type="eval_status", on=True, run="2026-01-01_100000")
        await page.wait_for_selector("#rec:not([hidden])")
        # The bridge says its recording notice first; wait until it has.
        await page.wait_for_function("window.kairosRemote.status.recording && !window.kairosRemote.status.talking")
        await scripted.send(type="state", state="hand_raised")
        await scripted.send(type="thread", hook=HOOK, angle="question", preview=LINES[-1][1])
        await page.wait_for_selector("#call_on.ready")
        await page.wait_for_function("window.kairosRemote.status.cue === 'hand' && document.querySelector('#state-label').textContent === 'Hand up'")
        await settle(page)
        await page.screenshot(path=str(OUT / "remote.png"), full_page=True)
    finally:
        await browser.close()
        await remote.stop()
        bridge.quit()
        await asyncio.wait_for(task, 5)
        await scripted.stop()


FAKE_MODELS = """
import { startFakeModelServer } from './test/fake-openai-server.mjs';
const fake = await startFakeModelServer({ port: Number(process.argv[1]), fastModel: 'stand-in-fast', speechModel: 'stand-in-speech' });
console.log(fake.url);
setInterval(() => {}, 1 << 30);
"""


async def recorded_run(tmp: Path) -> tuple[KeylessBrain, str]:
    """A session with the real brain and stand-in models, recorded: three raised hands and a direct question."""
    (tmp / "data").mkdir()
    models = subprocess.Popen(["node", "--input-type=module", "-e", FAKE_MODELS, str(free_port())], cwd=BRAIN_DIR,
                              stdout=subprocess.PIPE, text=True)
    brain = None
    try:
        url = models.stdout.readline().strip()
        brain = KeylessBrain(free_port(), tmp / "data", env={
            "KAIROS_LLM_PROVIDER": "openai", "KAIROS_LLM_BASE_URL": url, "KAIROS_LLM_API_KEY": "stand-in",
            "ANTHROPIC_CHECK_MODEL": "stand-in-fast", "KAIROS_DRAFTING_MODEL": "stand-in-speech", "ANTHROPIC_MODEL": "stand-in-general",
            "KAIROS_HAND_DROP_MS": "8000", "KAIROS_EVAL_DIR": "", "KAIROS_MODEL_PRICES": "",
        }).start()
        async with websockets.connect(brain.ws_url, max_size=None) as ws:
            seen: list[dict] = []

            async def until(want, timeout=20.0):
                async def read():
                    while True:
                        msg = await ws.recv()
                        if isinstance(msg, bytes):
                            continue
                        data = json.loads(msg)
                        seen.append(data)
                        if want(data):
                            return data
                return await asyncio.wait_for(read(), timeout)

            async def say(speaker, text):
                await ws.send(json.dumps({"type": "utterance", "speaker": speaker, "text": text}))

            await ws.send(json.dumps({"type": "start", "sample_rate": 16000, "client": "bridge", "asr": "client", "eval": True}))
            run = (await until(lambda m: m.get("type") == "eval_status" and m.get("on")))["run"]
            await ws.send(json.dumps({"type": "condition", "body": "laptop", "voice": "robot", "label": "B", "acknowledge": True}))
            await until(lambda m: m.get("type") == "condition_ack")

            # 1. A raised hand, called on. (The stand-in raises its hand at every line, so the two come together.)
            await say("Maya", "A companion chatbot is great for lonely people. It always listens.")
            await say("Leo", "But it always agrees with you. That's not being listened to, that's a mirror.")
            await until(lambda m: m.get("type") == "state" and m.get("state") == "hand_raised")
            await asyncio.sleep(4)
            await ws.send(json.dumps({"type": "call_on"}))
            await until(lambda m: m.get("type") == "agent_utterance" and not m.get("filler"))
            await until(lambda m: m.get("type") == "state" and m.get("state") == "listening")
            await asyncio.sleep(3)
            # 2. A raised hand, dismissed.
            await say("Maya", "Maybe agreeing is exactly what lonely people need.")
            await until(lambda m: m.get("type") == "state" and m.get("state") == "hand_raised")
            await asyncio.sleep(3)
            await ws.send(json.dumps({"type": "dismiss"}))
            await until(lambda m: m.get("type") == "state" and m.get("state") == "listening")
            await asyncio.sleep(2)
            # 3. A raised hand nobody calls on: it comes down by itself.
            await say("Leo", "Then nobody ever disagrees with them, Maya.")
            await until(lambda m: m.get("type") == "hand_raised_dropped", 30)
            await asyncio.sleep(2)
            # 4. A direct question, by name.
            await say("Maya", "Hey Kairos, where do our words go?")
            await until(lambda m: m.get("type") == "agent_utterance" and not m.get("filler"))
            await until(lambda m: m.get("type") == "state" and m.get("state") == "listening")
            await asyncio.sleep(1)
            await ws.send(json.dumps({"type": "end_eval"}))
            await until(lambda m: m.get("type") == "eval_status" and not m.get("on"))
        return brain, run
    finally:
        if brain:
            brain.stop()
        models.terminate()
        models.wait(5)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def report_picture(p, tmp: Path) -> None:
    brain, run = await recorded_run(tmp)
    html = tmp / "report.html"
    done = subprocess.run(
        ["node", "dist-server/scripts/sessionReport.js", run, "--html", str(html),
         "--prices", "stand-in-fast=0.40/2.00, stand-in-speech=4.00/20.00"],
        cwd=BRAIN_DIR, capture_output=True, text=True,
        env={**os.environ, "DATA_DIR": str(brain.data_dir), "KAIROS_EVAL_DIR": "", "KAIROS_MODEL_PRICES": ""})
    if done.returncode != 0:
        raise RuntimeError(f"the report failed:\n{done.stdout}{done.stderr}")
    browser = await p.chromium.launch(executable_path=chrome_path())
    try:
        page = await browser.new_page(viewport={"width": 920, "height": 900}, device_scale_factor=1.5)
        await page.goto(html.as_uri())
        await page.screenshot(path=str(OUT / "report.png"), full_page=True)
    finally:
        await browser.close()


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--only", choices=["face", "remote", "report"], action="append", help="make just these")
    args = parser.parse_args()
    if brain_unavailable():
        sys.exit(brain_unavailable())
    from playwright.async_api import async_playwright

    want = set(args.only or ["face", "remote", "report"])
    with tempfile.TemporaryDirectory(prefix="kairos-images-") as name:
        tmp = Path(name)
        async with async_playwright() as p:
            if "face" in want:
                (tmp / "page").mkdir()
                brain = KeylessBrain(free_port(), tmp / "page").start()  # only to serve the page
                try:
                    await face_pictures(p, brain.url, tmp)
                finally:
                    brain.stop()
            if "remote" in want:
                await remote_picture(p)
            if "report" in want:
                await report_picture(p, tmp)
    for path in sorted(OUT.glob("*.png")):
        print(f"{path.relative_to(REPO)}  {path.stat().st_size // 1024} KB")


if __name__ == "__main__":
    asyncio.run(main())
