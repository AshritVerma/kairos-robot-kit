"""Condition settings, the nod, gates, privacy cues, status for remotes, and listening on the bridge,
against the stand-in brain from test_bridge.py."""

import asyncio

import numpy as np
import pytest

from kairos_bridge import Bridge, Cue
from kairos_bridge.adapters.fake import FakeBody
from kairos_bridge.bridge import RECORDING_NOTICE
from synth import pcm, silence, turns
from test_bridge import brain, started, stopped, wait_for  # noqa: F401 - brain is a fixture

pytest.importorskip("numpy")


class Log(list):
    def __call__(self, line: str) -> None:
        self.append(line)

    def has(self, text: str) -> bool:
        return any(text in line for line in self)


async def test_without_new_options_the_session_starts_as_before(brain):
    bridge, task = await started(brain, FakeBody())
    assert set(brain.of("start")[0]) == {"type", "sample_rate", "client", "eval"}
    assert set(brain.of("condition")[0]) == {"type", "body", "voice", "body_description"}
    await stopped(bridge, task)


async def test_condition_settings_go_with_condition_and_the_ack_is_logged(brain):
    settings = {"label": "B", "acknowledge": True, "disclosure_policy": "nonverbal", "timing_gate": True,
                "min_gap_s": 45.0, "raise_threshold": 0.7, "language": "es", "balance": True,
                "friction_moves": True}
    log = Log()
    bridge = Bridge(FakeBody(), brain.url, log=log, settings=settings)
    task = asyncio.create_task(bridge.run())
    await wait_for(lambda: brain.of("condition"))
    cond = brain.of("condition")[0]
    assert {k: cond[k] for k in settings} == settings and cond["body"] == "fake"
    await brain.send(type="ready")
    await brain.send(type="condition_ack", settings={**settings, "min_gap_s": 45})
    await wait_for(lambda: log.has("condition: label=B, acknowledge=on, disclosure_policy=nonverbal"))
    assert bridge.condition_ack["min_gap_s"] == 45
    await stopped(bridge, task)


async def test_acknowledge_nods_without_a_turn_and_gates_are_logged(brain):
    body, log = FakeBody(), Log()
    bridge = Bridge(body, brain.url, log=log)
    task = asyncio.create_task(bridge.run())
    await wait_for(lambda: brain.of("condition"))
    await brain.send(type="ready")
    await brain.send(type="acknowledge", utterance_id="u7", reason="a personal story")
    await wait_for(lambda: "acknowledge" in body.events)
    assert log.has("Kairos nods: a personal story")
    await brain.send(type="gate", rule="min_gap", detail={"since_last_s": 31, "min_gap_s": 90})
    await wait_for(lambda: log.has('the min_gap rule kept Kairos\'s hand down {"since_last_s":31,"min_gap_s":90}'))
    assert body.cues == [Cue.LISTENING] and body.said == []  # no cue change, nothing said
    await stopped(bridge, task)


async def test_recording_is_shown_and_announced_once_per_run(brain):
    body = FakeBody()
    bridge, task = await started(brain, body)
    await brain.send(type="eval_status", on=True, run="2026-01-01_100000")
    await wait_for(lambda: body.said == [RECORDING_NOTICE])
    assert body.recording == [True]
    await brain.send(type="eval_status", on=True, run="2026-01-01_100000")  # e.g. after a reconnect
    await asyncio.sleep(0.2)
    assert body.said == [RECORDING_NOTICE] and body.recording == [True]
    await brain.send(type="eval_status", on=False, run=None)
    await wait_for(lambda: body.recording == [True, False])
    await brain.send(type="eval_status", on=True, run="2026-01-01_110000")  # a new run is announced again
    await wait_for(lambda: body.said == [RECORDING_NOTICE, RECORDING_NOTICE])
    assert brain.of("playback") == []  # the notice is the bridge's own line, not one of the brain's
    await stopped(bridge, task)
    assert body.recording[-1] is False  # shown off when the session ends


async def test_recording_notice_can_be_turned_off(brain):
    body = FakeBody()
    bridge, task = await started(brain, body, recording_notice=None)
    await brain.send(type="eval_status", on=True, run="2026-01-01_100000")
    await wait_for(lambda: body.recording == [True])
    await asyncio.sleep(0.2)
    assert body.said == []
    await stopped(bridge, task)


async def test_status_and_watchers_follow_what_kairos_does(brain):
    body = FakeBody()
    bridge, task = await started(brain, body, settings={"label": "A"})
    changes = []
    bridge.watch(lambda: changes.append(1))
    await wait_for(lambda: bridge.status()["session"] == "running")
    await brain.send(type="state", state="hand_raised")
    await brain.send(type="thread", hook="whether trust can be designed", angle="question", preview="…")
    await wait_for(lambda: bridge.status()["hand"])
    status = bridge.status()
    assert status["cue"] == "hand" and status["hook"] == "whether trust can be designed" and status["label"] == "A"
    bridge.set_muted(True)
    assert bridge.status()["muted"] is True
    await brain.send(type="eval_status", on=True, run="r1")
    await wait_for(lambda: bridge.status()["recording"])
    await brain.send(type="agent_utterance", line_id=1, text="Could trust be designed at all?")
    await wait_for(lambda: bridge.status()["last_line"] == "Could trust be designed at all?")
    assert changes, "watchers were never called"
    count = len(changes)
    bridge.unwatch(changes.append)  # not the registered function: nothing happens
    await stopped(bridge, task)
    assert len(changes) > count


# ── Listening on this computer ─────────────────────────────────────────────


async def test_local_recognition_sends_text_instead_of_audio(brain):
    from kairos_bridge.asr import FakeRecognizer

    audio = turns(("A", 1.6), ("B", 1.4), lead=1.5)
    body = FakeBody(mic_audio=pcm(audio), mic_pace=0.02)
    recognizer = FakeRecognizer(["We should start with the reading.", "I disagree with that."])
    bridge, task = await started(brain, body, recognizer=recognizer)
    assert brain.of("start")[0]["asr"] == "client"
    await wait_for(lambda: len(brain.of("utterance")) == 2, timeout=8)
    first, second = brain.of("utterance")
    assert [first["text"], second["text"]] == ["We should start with the reading.", "I disagree with that."]
    assert "speaker" not in first  # no voice tracking: the brain uses its current label
    assert 1300 <= first["start_ms"] < first["end_ms"] <= 3200 < second["start_ms"] < second["end_ms"] <= 6000
    assert brain.binary == 0  # no audio left the bridge
    assert recognizer.loaded and all(1.2 < s < 2.5 for s in recognizer.heard)
    await stopped(bridge, task)


async def test_voice_tracking_sends_set_speaker_when_the_voice_changes(brain):
    from kairos_bridge.voices import VoiceTracker

    audio = turns(("A", 2.0), ("A", 1.6), ("B", 2.0), ("A", 1.6), ("C", 1.8), lead=1.5)
    body = FakeBody(mic_audio=pcm(audio), mic_pace=0.02)
    tracker = VoiceTracker()
    bridge, task = await started(brain, body, voices=tracker)
    await wait_for(lambda: len(tracker.labels) == 5, timeout=8)
    assert tracker.labels == ["Voice 1", "Voice 1", "Voice 2", "Voice 1", "Voice 3"]
    await wait_for(lambda: len(brain.of("set_speaker")) == 4)
    assert [m["label"] for m in brain.of("set_speaker")] == ["Voice 1", "Voice 2", "Voice 1", "Voice 3"]
    assert brain.binary > 0  # recognition is still the brain's: audio keeps streaming
    assert bridge.status()["speaker"] == "Voice 3"
    await stopped(bridge, task)


async def test_recognized_lines_carry_the_voice_that_said_them(brain):
    from kairos_bridge.asr import FakeRecognizer
    from kairos_bridge.voices import VoiceTracker

    audio = turns(("B", 1.8), ("A", 1.8), ("B", 1.5), lead=1.5)
    body = FakeBody(mic_audio=pcm(audio), mic_pace=0.02)
    bridge, task = await started(brain, body, recognizer=FakeRecognizer(["one", "two", "three"]),
                                 voices=VoiceTracker())
    await wait_for(lambda: len(brain.of("utterance")) == 3, timeout=8)
    assert [(u["text"], u["speaker"]) for u in brain.of("utterance")] == [
        ("one", "Voice 1"), ("two", "Voice 2"), ("three", "Voice 1")]
    await stopped(bridge, task)


async def test_the_body_talking_is_not_heard_by_local_recognition(brain):
    """While the body talks the bridge listens to silence, so its own voice isn't transcribed."""
    from kairos_bridge.asr import FakeRecognizer

    audio = np.concatenate([silence(1.0), turns(("A", 3.0), lead=0.0)])
    body = FakeBody(speak_s=6.0, mic_audio=pcm(audio), mic_pace=0.05)
    recognizer = FakeRecognizer(fallback="something")
    bridge, task = await started(brain, body, recognizer=recognizer)
    await brain.send(type="agent_utterance", line_id=1, text="Let me say something long while you talk.")
    await wait_for(lambda: body.said)
    await asyncio.sleep(2.5)
    assert brain.of("utterance") == [] and recognizer.heard == []
    await stopped(bridge, task)
