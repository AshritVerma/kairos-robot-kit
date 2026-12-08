"""A brain that goes by another name (its KAIROS_NAME): the bridge follows the name it gives in
`ready`, the phone remote and the rehearsal use it, and the pattern for it agrees with the
brain's, case by case (brain/test/name-cases.json, which the brain's own test reads too)."""

import asyncio
import json

import pytest
import websockets

from e2e_support import BRAIN_DIR, FALLBACK_LINE, PORT_BASE, KeylessBrain, brain_unavailable, chrome_path
from kairos_bridge import Bridge, Cue
from kairos_bridge.adapters.fake import FakeBody
from kairos_bridge.asr import FakeRecognizer
from kairos_bridge.bridge import (DEFAULT_NAME, name_alternatives, spoken_pattern, wake_word_for,
                                  wake_word_re)
from kairos_bridge.rehearse import SCENE, Rehearsal, brain_name, name_re_for, parse_script, scene_for
from kairos_bridge.remote import Remote
from synth import pcm, voice
from test_bridge import brain, started, stopped, wait_for  # noqa: F401 - brain is a fixture

CASES = BRAIN_DIR / "test" / "name-cases.json"


# ── The pattern ─────────────────────────────────────────────────────────


def test_a_spelling_as_speech_recognition_may_write_it():
    assert spoken_pattern("Unit 7") == r"Unit[\s-]*7" == spoken_pattern("Unit-7")
    assert spoken_pattern("Dr. Bot") == r"Dr\.[\s-]*Bot"  # signs in a name are taken literally
    assert spoken_pattern("O'Neil") == "O['’]Neil"  # an apostrophe straight or curly
    assert [spoken_pattern(s) for s in ("-", "...", "'", "")] == ["", "", "", ""]  # nothing anyone could say
    assert name_alternatives("Robin", ["robbin", "rob", "-"]) == "robbin|Robin|rob"  # longest first


@pytest.mark.skipif(not CASES.exists(), reason="the brain's tests are not here")
def test_the_bridge_and_the_brain_agree_on_who_a_line_opens_with():
    cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
    lines, wrong = 0, []
    for case in cases:
        pattern = wake_word_for(case["name"], case["heard_as"])
        for texts, want in ((case["opens"], True), (case["does_not"], False)):
            for text in texts:
                lines += 1
                if bool(pattern.match(text)) is not want:
                    wrong.append(f'{case["name"]} {case["heard_as"]}: "{text}" should {"" if want else "not "}open with it')
    assert lines > 50 and not wrong, wrong


def test_the_kits_own_name_keeps_its_own_spellings():
    kit = wake_word_re()
    assert kit.match("Hey, Kyros. Talk.") and kit.match("cairo's turn") and not kit.match("Robin, thoughts?")


# ── The bridge ──────────────────────────────────────────────────────────


async def test_the_bridge_follows_the_name_the_brain_gives(brain):
    body, log = FakeBody(), []
    bridge = Bridge(body, brain.url, log=log.append)
    task = asyncio.create_task(bridge.run())
    await asyncio.wait_for(brain.connected.wait(), 3)
    await wait_for(lambda: "condition" in brain.types())
    assert bridge.agent_name == DEFAULT_NAME and bridge.status()["name"] == "Kairos"

    await brain.send(type="ready", name="Robin", heard_as=["robyn", "robbin"])
    await wait_for(lambda: bridge.agent_name == "Robin")
    assert bridge.status()["name"] == "Robin"
    assert "[kairos] this brain's participant is called Robin" in log

    # "thinking" after a line that opens with its name means an answer is coming: the body shows it.
    await brain.send(type="utterance", speaker="Leo", text="hey robyn, what did the reading find?")
    await brain.send(type="state", state="thinking")
    await wait_for(lambda: body.cues[-1] == Cue.THINKING)
    await brain.send(type="agent_utterance", line_id=1, text="It found less than it claims.")
    await brain.send(type="state", state="listening")
    await wait_for(lambda: body.said == ["It found less than it claims."])
    await wait_for(lambda: body.cues[-1] == Cue.LISTENING)
    assert "  ROBIN: It found less than it claims." in log

    # The kit's name is an ordinary word to this brain, so no answer is expected after it.
    cues = len(body.cues)
    bridge.answer_expected_until = 0.0  # the earlier wake word no longer counts
    await brain.send(type="utterance", speaker="Leo", text="Hey Kairos, what did the reading find?")
    await brain.send(type="state", state="thinking")
    await asyncio.sleep(0.2)
    assert Cue.THINKING not in body.cues[cues:]
    await brain.send(type="state", state="listening")

    await brain.send(type="state", state="hand_raised")
    await brain.send(type="thread", hook="what counts as trust", angle="question", preview="…")
    await wait_for(lambda: any("Robin raises its hand: what counts as trust" in line for line in log))
    await bridge.call_on()
    assert "  (calling on Robin)" in log

    # A brain started again without a name of its own is Kairos again.
    await brain.send(type="ready")
    await wait_for(lambda: bridge.agent_name == "Kairos")
    assert bridge.wake_re.match("Hey Kairos, go ahead") and not bridge.wake_re.match("Robin, go ahead")
    await stopped(bridge, task)


async def test_a_name_that_is_no_name_leaves_the_default(brain):
    bridge, task = await started(brain, FakeBody())
    for name in ("-", "...", "   ", 7):
        await brain.send(type="ready", name=name, heard_as=["..."])
        await asyncio.sleep(0.05)
        assert bridge.agent_name == "Kairos" and bridge.wake_re.match("Kairos, go ahead")
        assert not bridge.wake_re.match("... and then she left") and not bridge.wake_re.match("anything at all")
    await brain.send(type="ready", name="Robin", heard_as="robyn")  # not a list: ignored, letter by letter too
    await wait_for(lambda: bridge.agent_name == "Robin")
    assert bridge.wake_re.match("Robin?") and not bridge.wake_re.match("robyn?") and not bridge.wake_re.match("r u there")
    await stopped(bridge, task)


# ── The phone remote ────────────────────────────────────────────────────


async def test_the_remote_says_who_to_call_on(brain):
    playwright = pytest.importorskip("playwright.async_api")
    bridge, task = await started(brain, FakeBody())
    remote = Remote(bridge, port=0, host="127.0.0.1", log=lambda _s: None)
    await remote.start()
    try:
        async with websockets.connect(f"ws://127.0.0.1:{remote.port}/ws?t={remote.token}") as ws:
            first = json.loads(await asyncio.wait_for(ws.recv(), 3))
            assert first["type"] == "status" and first["status"]["name"] == "Kairos"
            await brain.send(type="ready", name="Robin")
            while True:
                msg = json.loads(await asyncio.wait_for(ws.recv(), 3))
                if msg["type"] == "status" and msg["status"]["name"] == "Robin":
                    break
        async with playwright.async_playwright() as p:
            try:
                browser = await p.chromium.launch(executable_path=chrome_path())
            except Exception as e:  # noqa: BLE001
                pytest.skip(f"can't start Chrome: {e}")
            try:
                page = await (await browser.new_context(**p.devices["Pixel 7"])).new_page()
                await page.goto(remote.url)
                await page.wait_for_function("document.querySelector('#call_on').textContent === 'Call on Robin'")
                await brain.send(type="ready")
                await page.wait_for_function("document.querySelector('#call_on').textContent === 'Call on Kairos'")
            finally:
                await browser.close()
    finally:
        await remote.stop()
        await stopped(bridge, task)


# ── The rehearsal ───────────────────────────────────────────────────────


def test_a_script_addresses_the_participant_by_its_name():
    robin = name_re_for("Robin", ["robyn"])
    script = parse_script("Maya: Kairos said that last week.\nJordan: What do you think, Robyn?\nTheo: Robinson disagrees.\n", robin)
    assert [t.asks_kairos for t in script.turns] == [False, True, False]
    assert name_re_for("Kairos") is name_re_for("") is name_re_for("...")  # no name of its own: the kit's spellings
    assert [t.asks_kairos for t in parse_script("Jordan: Kyros, what do you think?\n").turns] == [True]


def test_the_built_in_scene_uses_the_name():
    assert scene_for("Kairos") == SCENE == scene_for("")
    scene = scene_for("Robin")
    assert "Kairos" not in scene and "Jordan: Robin, " in scene
    spoken = [t for t in parse_script(scene, name_re_for("Robin")).turns if t.text]
    assert spoken[-1].asks_kairos and not any(t.asks_kairos for t in spoken[:-1])


@pytest.mark.skipif(bool(brain_unavailable()), reason=brain_unavailable() or "")
async def test_a_rehearsal_with_a_brain_that_goes_by_another_name(tmp_path):
    brain = KeylessBrain(PORT_BASE + 5, tmp_path, env={"KAIROS_NAME": "Robin", "KAIROS_NAME_HEARD_AS": "robyn"}).start()
    out: list[str] = []
    try:
        name, heard_as = await asyncio.to_thread(brain_name, brain.ws_url)
        assert (name, heard_as) == ("Robin", ["robyn"])
        script = parse_script(
            "Maya: We should start with the reading.\n"
            "Theo: Kairos is what the kit calls it.\n"
            "Jordan: Robyn, what does the reading say about trust?\n", name_re_for(name, heard_as))
        assert [t.asks_kairos for t in script.turns] == [False, False, True]
        seconds = [1.6, 1.4, 1.8]

        def synth(text: str, speaker: int) -> bytes:
            return pcm(voice("ABC"[speaker], seconds[speaker], seed=speaker + 1))

        rehearsal = Rehearsal(script, brain.ws_url, synth=synth,
                              recognizer=FakeRecognizer([t.text for t in script.turns]),
                              pace=0.2, call_on_after=0.5, quiet_s=8.0, tail_s=60.0, out=out.append)
        result = await rehearsal.run()
    finally:
        brain.stop()
    assert result.ok, (result.problems, out, brain.log()[-3000:])
    assert rehearsal.name == "Robin"
    answers = result.of("kairos")
    assert [a.text for a in answers] == [FALLBACK_LINE] and answers[0].at > result.of("played")[-1].at
    assert any("ROBIN:" in line for line in out) and not any("KAIROS:" in line for line in out)
    assert "1 line from Robin" in rehearsal.summary()
    assert "[Name] The participant is called Robin (also heard as: robyn)." in brain.log()


def test_a_brain_that_cannot_be_asked_is_kairos():
    assert brain_name("ws://127.0.0.1:9/ws/audio") == ("Kairos", [])
