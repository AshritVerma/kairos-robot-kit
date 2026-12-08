"""The rehearsal (kairos_bridge.rehearse): scripts, audio helpers, and a rehearsal against the keyless brain.

The end-to-end test plays synthetic voices (tests/synth.py) through the rehearsal's
room into the real brain, recognized here by a FakeRecognizer that knows the
script, five times faster than speaking pace.
"""

import wave
from array import array

import pytest

from e2e_support import PORT_BASE, KeylessBrain, brain_unavailable
from kairos_bridge.asr import FakeRecognizer
from kairos_bridge.rehearse import SCENE, Rehearsal, parse_script, read_wav, resample
from synth import pcm, voice


def test_scripts_have_speakers_pauses_context_and_questions_for_kairos():
    script = parse_script(
        "# a comment\n"
        "Context: A reading argues X.\n"
        "Maya: First line.\n"
        "\n"
        "...\n"
        "a line with no name\n"
        "Far too many words in this name: kept whole\n"
        "Jordan: Kairos, what do you think?\n"
    )
    assert script.context == "A reading argues X."
    assert [(t.speaker, t.text, t.pause_s) for t in script.turns] == [
        ("Maya", "First line.", 0.0),
        ("", "", 3.0),
        ("Student", "a line with no name", 0.0),
        ("Student", "Far too many words in this name: kept whole", 0.0),
        ("Jordan", "Kairos, what do you think?", 0.0),
    ]
    assert [t.asks_kairos for t in script.turns] == [False, False, False, False, True]


def test_the_built_in_scene_has_context_and_ends_with_a_question():
    script = parse_script(SCENE)
    assert "Forged Persons" in script.context
    spoken = [t for t in script.turns if t.text]
    assert len(spoken) >= 5 and spoken[-1].asks_kairos and not any(t.asks_kairos for t in spoken[:-1])


def test_wav_files_are_read_as_mono_16k(tmp_path):
    path = tmp_path / "stereo.wav"
    frames = array("h", [1000, 3000] * 2205)  # 0.1 s of stereo at 22.05 kHz
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(22050)
        w.writeframes(frames.tobytes())
    out = array("h")
    out.frombytes(read_wav(path))
    assert len(out) == 1600 and set(out) == {2000}


def test_resampling_keeps_a_ramp_a_ramp():
    ramp = array("h", range(0, 1000, 10))
    up = resample(ramp, 100, 200)
    assert len(up) == 200 and up[0] == 0 and up[2] == 10 and up[1] == 5
    assert list(resample(ramp, 100, 50)) == list(range(0, 1000, 20))


@pytest.mark.skipif(bool(brain_unavailable()), reason=brain_unavailable() or "")
async def test_a_rehearsal_is_heard_and_the_question_to_kairos_is_answered(tmp_path):
    script = parse_script(
        "Maya: We should start with the reading.\n"
        "Theo: I disagree with that.\n"
        "Jordan: Kairos, what does the reading say about trust?\n"
    )
    seconds = [1.6, 1.4, 1.8]
    voices = "ABC"

    def synth(text: str, speaker: int) -> bytes:
        return pcm(voice(voices[speaker], seconds[speaker], seed=speaker + 1))

    brain = KeylessBrain(PORT_BASE + 7, tmp_path).start()
    out: list[str] = []
    try:
        rehearsal = Rehearsal(script, brain.ws_url, synth=synth,
                              recognizer=FakeRecognizer([t.text for t in script.turns]),
                              pace=0.2, call_on_after=0.5, quiet_s=8.0, tail_s=60.0, out=out.append)
        result = await rehearsal.run()
    finally:
        brain.stop()
    assert result.ok, (result.problems, out, brain.log()[-3000:])
    assert [m.text for m in result.of("played")] == [t.text for t in script.turns]
    assert [m.text for m in result.of("heard")] == [t.text for t in script.turns]
    asked = result.of("played")[-1].at
    answers = result.of("kairos")
    assert answers and answers[0].at > asked  # the keyless brain answers with its fallback line
    assert rehearsal.body.said and not rehearsal.body.played  # its own voice: no synthesized audio
    assert any("▶ Jordan: Kairos" in line for line in out) and any("KAIROS:" in line for line in out)
    assert "3 lines played, 3 heard" in rehearsal.summary()
