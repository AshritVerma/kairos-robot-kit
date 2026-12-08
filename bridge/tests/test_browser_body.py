"""The browser body (brain/public/) in headless Chrome against a keyless brain.

Chrome's fake microphone plays a 440 Hz tone; a tap between the page and the
brain checks the frames the page sends (16 kHz, 16-bit mono, 100 ms) and the
messages, and the brain's recorded run checks what arrived. speechSynthesis is
stubbed to record what the page says.
"""

import asyncio
import json
from urllib.parse import quote

import numpy as np
import pytest

from e2e_support import (BRAIN_DIR, FALLBACK_LINE, PORT_BASE, SPEECH_STUB, KeylessBrain, Tap, brain_unavailable,
                         chrome_path, eventually, mp3_tone, write_tone_wav)

playwright = pytest.importorskip("playwright.async_api")
pytestmark = pytest.mark.skipif(bool(brain_unavailable()), reason=brain_unavailable() or "")

NOTICE = "I'm keeping a transcript of this session, not audio."


@pytest.fixture(scope="module")
def brain(tmp_path_factory):
    b = KeylessBrain(PORT_BASE + 1, tmp_path_factory.mktemp("brain")).start()
    yield b
    b.stop()


@pytest.fixture
async def chrome(tmp_path):
    wav = write_tone_wav(tmp_path / "tone.wav")
    async with playwright.async_playwright() as p:
        try:
            browser = await p.chromium.launch(executable_path=chrome_path(), args=[
                "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
                f"--use-file-for-fake-audio-capture={wav}", "--autoplay-policy=no-user-gesture-required"])
        except Exception as e:  # noqa: BLE001
            pytest.skip(f"can't start Chrome: {e}")
        yield browser
        await browser.close()


async def page_with_stub(browser, errors):
    page = await browser.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    await page.add_init_script(SPEECH_STUB)
    return page


async def body(page, expr):
    return await page.evaluate(f"window.kairosBody.{expr}")


async def test_browser_body_end_to_end(brain, chrome):
    tap = await Tap(brain.ws_url).start(PORT_BASE + 2)
    errors: list[str] = []
    try:
        page = await page_with_stub(chrome, errors)
        await page.goto(f"{brain.url}/?ws={tap.url}&record=1&label=browser-e2e&nod=1&min_gap=45")
        await page.click("#btn-session")
        await page.wait_for_function("window.kairosBody.session === 'running'", timeout=10000)

        # Start and condition, as the protocol says.
        start = tap.sent("start")[0]
        assert start["client"] == "browser" and start["sample_rate"] == 16000 and start["eval"] is True
        cond = tap.sent("condition")[0]
        assert cond["body"] == "browser" and cond["voice"] == "browser" and cond["body_description"]
        assert cond["label"] == "browser-e2e" and cond["acknowledge"] is True and cond["min_gap_s"] == 45

        # Recording: the badge shows and the notice is said once.
        await page.wait_for_selector("#rec-badge:not([hidden])", timeout=5000)
        await eventually(lambda: page.evaluate("window.__speech.includes(%r)" % NOTICE))

        # The microphone: 100 ms frames of 16 kHz 16-bit PCM carrying the tone, silent while Kairos talks.
        await eventually(lambda: len(tap.up_binary) >= 25, timeout=10)
        assert {len(f) for f in tap.up_binary} == {3200}
        pcm = np.frombuffer(b"".join(tap.up_binary), dtype="<i2").astype(np.float64)
        frames = pcm.reshape(-1, 1600)
        loud = frames[np.sqrt(np.mean(frames ** 2, axis=1)) > 300]
        assert len(loud) >= 10, "the tone never came through"
        spectrum = np.abs(np.fft.rfft(loud[-10:].ravel() * np.hanning(16000)))
        assert abs(np.argmax(spectrum[1:]) + 1 - 440) <= 8  # 1 Hz bins over one second at 16 kHz
        assert await body(page, "sent.silent") > 0  # zeros went out while the notice was said

        # A typed line drives the brain's state; with nobody asking, no thinking cue.
        await page.fill("#type-text", "Maya: I think trust needs time to build.")
        await page.press("#type-text", "Enter")
        await page.wait_for_selector("#transcript li:has-text('I think trust needs time to build.')", timeout=5000)
        await eventually(lambda: page.evaluate(
            "(() => { const s = kairosBody.history.filter(h => h[0] === 'state').map(h => h[1]);"
            " const i = s.lastIndexOf('thinking'); return i >= 0 && s.slice(i).includes('listening'); })()"))
        assert "thinking" not in [c for k, c in await body(page, "history") if k == "cue"]

        # Calling on Kairos: thinking, then the fallback line on screen and through speechSynthesis.
        await page.click("#btn-call")
        await eventually(lambda: tap.sent("call_on"))
        await page.wait_for_function(f"document.querySelector('#caption').textContent === {FALLBACK_LINE!r}",
                                     timeout=15000)
        await eventually(lambda: page.evaluate("window.__speech.includes(%r)" % FALLBACK_LINE))
        await eventually(lambda: [p["state"] for p in tap.sent("playback")] == ["start", "end"])
        line_id = next(m["line_id"] for m in tap.down_json if m.get("type") == "agent_utterance")
        assert all(p["line_id"] == line_id and p["voice"] == "browser" for p in tap.sent("playback"))
        await page.wait_for_function("window.kairosBody.cue === 'listening'")
        cues = [c for k, c in await body(page, "history") if k == "cue"]
        assert cues[-3:] == ["thinking", "speaking", "listening"]

        # Muted: nothing goes out. Unmuted: it streams again.
        await page.click("#btn-mute")
        await asyncio.sleep(0.3)
        n = len(tap.up_binary)
        await asyncio.sleep(0.6)
        assert len(tap.up_binary) == n
        await page.click("#btn-mute")
        await eventually(lambda: len(tap.up_binary) > n + 2)

        # Ending the session closes the recorded run; the brain counted the audio it got.
        await page.click("#btn-session")
        await eventually(lambda: any(e["type"] == "_audio_in" for e in brain.eval_events()))
        events = brain.eval_events()
        audio = [e["msg"] for e in events if e["type"] == "_audio_in"]
        assert sum(a["bytes"] for a in audio) > 30000 and {a["rate"] for a in audio} == {16000}
        assert [e["msg"]["state"] for e in events if e["type"] == "playback"] == ["start", "end"]
        assert any(e["type"] == "end_eval" for e in events)
        assert "session start (client=browser, sr=16000" in brain.log()
        assert errors == []
    finally:
        await tap.stop()


async def test_browser_body_without_a_microphone(brain, chrome):
    """No microphone (an insecure page on a phone, say): the page says why, and typing still works."""
    errors: list[str] = []
    page = await page_with_stub(chrome, errors)
    await page.add_init_script("Object.defineProperty(navigator, 'mediaDevices', { get: () => undefined });")
    await page.goto(f"{brain.url}/?voice=browser")
    await page.click("#btn-session")
    await page.wait_for_function("window.kairosBody.session === 'running'", timeout=10000)
    await page.wait_for_function("document.querySelector('#note').textContent.includes('microphone')")
    assert await body(page, "mic") is None
    await page.fill("#type-text", "Leo: Is that the only reading of it?")
    await page.press("#type-text", "Enter")
    await page.wait_for_selector("#transcript li:has-text('Is that the only reading of it?')", timeout=5000)
    await page.click("#btn-session")
    assert errors == []


async def test_browser_body_plays_kairos_voice_nods_and_shows_the_hand(brain, chrome, tmp_path):
    """What a brain with a voice key and the newer events would send, injected between brain and page."""
    mp3 = mp3_tone(tmp_path / "line.mp3")
    if not mp3:
        pytest.skip("ffmpeg can't make an MP3 here")
    tap = await Tap(brain.ws_url).start(PORT_BASE + 2)
    errors: list[str] = []
    try:
        page = await page_with_stub(chrome, errors)
        await page.goto(f"{brain.url}/?ws={tap.url}")
        await page.click("#btn-session")
        await page.wait_for_function("window.kairosBody.session === 'running'", timeout=10000)

        await tap.to_client({"type": "condition_ack", "settings": {"label": "B", "acknowledge": True}})
        await page.wait_for_function("document.querySelector('footer').textContent.includes('label=B, acknowledge=on')")

        await tap.to_client({"type": "acknowledge", "utterance_id": "u3", "reason": "a personal story"})
        await page.wait_for_function("document.querySelector('#face').classList.contains('nod')")
        await page.wait_for_selector("#transcript li.event:has-text('Kairos nods: a personal story')")
        await tap.to_client({"type": "gate", "rule": "min_gap", "detail": {"since_last_s": 20}})
        await page.wait_for_selector("#transcript li.event:has-text(\"the min_gap rule kept Kairos's hand down\")")

        await tap.to_client({"type": "state", "state": "hand_raised"})
        await tap.to_client({"type": "thread", "hook": "what counts as evidence", "angle": "challenge", "preview": ""})
        await page.wait_for_function("window.kairosBody.cue === 'hand'")
        assert await page.get_attribute("#btn-call", "class") == "primary ready"
        assert "what counts as evidence" in await page.inner_text("#caption")
        await tap.to_client({"type": "hand_raised_reminder", "count": 1, "total": 4})
        await page.wait_for_function("document.querySelector('#face').classList.contains('remind')")

        # Kairos's own voice: the line, then its MP3 in pieces.
        await tap.to_client({"type": "state", "state": "speaking"})
        await tap.to_client({"type": "agent_utterance", "text": "What would count as evidence here?", "line_id": 41})
        await tap.to_client({"type": "speech_start"})
        for i in range(0, len(mp3), 1024):
            await tap.to_client(mp3[i:i + 1024])
        await tap.to_client({"type": "speech_end"})
        await eventually(lambda: [(p["state"], p["line_id"], p["voice"]) for p in tap.sent("playback")]
                         == [("start", 41, "elevenlabs"), ("end", 41, "elevenlabs")], timeout=10)
        assert tap.sent("condition")[-1]["voice"] == "elevenlabs"  # the page says whose voice it speaks in
        assert "What would count as evidence here?" not in await page.evaluate("window.__speech")
        assert await body(page, "hand") is False
        await page.click("#btn-session")
        assert errors == []
    finally:
        await tap.stop()


async def test_the_page_sends_the_brains_token_and_a_page_from_another_site_is_refused(brain, chrome, tmp_path):
    """A brain with KAIROS_TOKEN: its own page gets in with `token=` in its address, not without it; and a
    page served by another site (here, the first brain) is refused even when it has the token."""
    token = "page token & more"
    token_brain = KeylessBrain(PORT_BASE + 9, tmp_path, env={"KAIROS_TOKEN": token}).start()
    errors: list[str] = []
    try:
        own = await page_with_stub(chrome, errors)
        await own.goto(f"{token_brain.url}/?token={quote(token)}")
        await own.click("#btn-session")
        await own.wait_for_function("window.kairosBody.session === 'running'", timeout=10000)
        assert token not in await own.inner_text("body")
        await own.click("#btn-session")

        bare = await page_with_stub(chrome, errors)
        await bare.goto(f"{token_brain.url}/")
        await bare.click("#btn-session")
        await bare.wait_for_function("document.getElementById('note').textContent.includes('add token=')", timeout=10000)
        assert await body(bare, "session") != "running"
        await bare.click("#btn-session")

        other_site = await page_with_stub(chrome, errors)
        await other_site.goto(f"{brain.url}/?ws={quote(token_brain.ws_url)}&token={quote(token)}")
        await other_site.click("#btn-session")
        await other_site.wait_for_function(
            "document.getElementById('note').textContent.includes('Check the token')", timeout=10000)
        assert await body(other_site, "session") != "running"
        await eventually(lambda: f"refused a connection (403): origin {brain.url}" in token_brain.log())
        assert "refused a connection (401)" in token_brain.log() and token not in token_brain.log()
        assert errors == []
    finally:
        token_brain.stop()


async def test_browser_body_follows_the_brains_name(chrome, tmp_path):
    """A brain that goes by another name (KAIROS_NAME): the page calls it that and expects an answer after
    that name, not after "Kairos"; and the page agrees with the brain, case by case, on which lines open
    with a name (brain/test/name-cases.json, which the brain's and the bridge's tests read too)."""
    named = KeylessBrain(PORT_BASE + 5, tmp_path, env={"KAIROS_NAME": "Robin", "KAIROS_NAME_HEARD_AS": "robyn"}).start()
    tap = await Tap(named.ws_url).start(PORT_BASE + 6)
    errors: list[str] = []
    try:
        # Opened on the brain itself, the page asks its name at once, before any session.
        direct = await page_with_stub(chrome, errors)
        await direct.goto(f"{named.url}/")
        await direct.wait_for_function("document.title === 'Robin'", timeout=10000)
        assert await direct.inner_text("#btn-call") == "Call on Robin" and await body(direct, "session") == "stopped"
        await direct.close()

        # Pointed at another address (here, the tap), it learns the name when the session starts.
        page = await page_with_stub(chrome, errors)
        await page.goto(f"{named.url}/?ws={tap.url}")
        assert await page.title() == "Kairos" and await page.inner_text("#btn-call") == "Call on Kairos"  # not asked yet
        await page.click("#btn-session")
        await page.wait_for_function("window.kairosBody.name === 'Robin'", timeout=10000)
        assert next(m for m in tap.down_json if m["type"] == "ready") == {"type": "ready", "name": "Robin", "heard_as": ["robyn"]}
        assert await page.title() == "Robin" and await page.inner_text("#btn-call") == "Call on Robin"
        await page.wait_for_function("document.querySelector('#face').getAttribute('aria-label') === 'Robin: Listening'")

        # A line that opens with its name, as speech recognition might write it: thinking, then its answer under its name.
        await page.fill("#type-text", "Leo: hey robyn, what do you make of that?")
        await page.press("#type-text", "Enter")
        await page.wait_for_function(f"document.querySelector('#caption').textContent === {FALLBACK_LINE!r}", timeout=15000)
        await page.wait_for_function("window.kairosBody.cue === 'listening'")
        assert [c for k, c in await body(page, "history") if k == "cue"][-3:] == ["thinking", "speaking", "listening"]
        own = await page.inner_text("#transcript li.kairos")
        assert own.startswith("Robin:") and FALLBACK_LINE in own

        # "Kairos" is an ordinary word to this brain: no answer, and no thinking cue.
        lines = len([m for m in tap.down_json if m["type"] == "agent_utterance"])
        cues = len(await body(page, "history"))
        await page.fill("#type-text", "Leo: Hey Kairos, what do you make of that?")
        await page.press("#type-text", "Enter")
        await page.wait_for_selector("#transcript li:has-text('Hey Kairos, what do you make of that?')", timeout=5000)
        await asyncio.sleep(1.5)
        assert len([m for m in tap.down_json if m["type"] == "agent_utterance"]) == lines
        assert "thinking" not in [c for k, c in (await body(page, "history"))[cues:] if k == "cue"]

        # What the page writes about it uses the name.
        await tap.to_client({"type": "acknowledge", "utterance_id": "u9", "reason": "a personal story"})
        await page.wait_for_selector("#transcript li.event:has-text('Robin nods: a personal story')")
        await page.click("#btn-call")
        await page.wait_for_selector("#transcript li.event:has-text('calling on Robin')")
        await page.wait_for_function("window.kairosBody.cue === 'listening'", timeout=15000)

        # The shared cases: for each name, the page and the brain agree on which lines open with it.
        cases = json.loads((BRAIN_DIR / "test" / "name-cases.json").read_text(encoding="utf-8"))["cases"]
        checked, wrong = 0, []
        for i, case in enumerate(cases):
            await tap.to_client({"type": "ready", "name": case["name"], "heard_as": case["heard_as"]})
            await tap.to_client({"type": "condition_ack", "settings": {"label": f"case-{i}"}})  # in order: the name is in
            await page.wait_for_function(f"window.kairosBody.conditionAck && window.kairosBody.conditionAck.label === 'case-{i}'")
            assert await body(page, "name") == case["name"]
            texts = case["opens"] + case["does_not"]
            got = await page.evaluate("(texts) => texts.map((t) => window.kairosBody.opensWithName(t))", texts)
            want = [True] * len(case["opens"]) + [False] * len(case["does_not"])
            checked += len(texts)
            wrong += [f'{case["name"]} {case["heard_as"]}: "{t}" gave {g}' for t, g, w in zip(texts, got, want) if g is not w]
        assert checked > 50 and not wrong, wrong

        # No name, or one that is no name: it is Kairos again, with the kit's own spellings.
        for nameless in ({"type": "ready"}, {"type": "ready", "name": "...", "heard_as": ["-"]}, {"type": "ready", "name": 7}):
            await tap.to_client({"type": "ready", "name": "Robin"})
            await tap.to_client(nameless)
            await page.wait_for_function("window.kairosBody.name === 'Kairos' && document.title === 'Kairos'")
            assert await page.inner_text("#btn-call") == "Call on Kairos"
            assert await page.evaluate("['Hey, Kyros. Talk.', 'Robin, go ahead', '... and then', 'anything at all']"
                                       ".map((t) => window.kairosBody.opensWithName(t))") == [True, False, False, False]
        await page.click("#btn-session")
        assert errors == []
    finally:
        await tap.stop()
        named.stop()
