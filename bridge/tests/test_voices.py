"""Telling voices apart (voices.py): features, online clustering, labels sent on changes, no audio kept."""

import numpy as np
import pytest

pytest.importorskip("numpy")

from kairos_bridge.vad import EnergyVad, Segmenter  # noqa: E402
from kairos_bridge.voices import FrameFeatures, SegmentStats, VoiceTracker, voice_distance  # noqa: E402
from synth import VOICES, chunks, flite, has_flite, silence, turns, voice  # noqa: E402


def track(x: np.ndarray, tracker: VoiceTracker) -> list[str]:
    """Run audio through the segmenter into the tracker; return the labels it announced."""
    announced = []
    tracker.on_label = announced.append
    seg = Segmenter(EnergyVad(), [tracker])
    for c in chunks(x):
        seg.feed(c)
    seg.end()
    return announced


def segment_vector(x: np.ndarray):
    features, stats = FrameFeatures(), SegmentStats()
    for frame in x[: len(x) // 480 * 480].reshape(-1, 480):
        stats.add(*features(frame))
    return stats.vector()


def test_pitch_is_estimated():
    for name in ("A", "B", "C"):
        _, log_f0 = segment_vector(voice(name, 1.5))
        assert abs(2 ** log_f0 / VOICES[name]["f0"] - 1) < 0.05


def test_the_same_voice_is_close_and_different_voices_are_far():
    a1, a2, b = segment_vector(voice("A", 2.0, seed=1)), segment_vector(voice("A", 1.5, seed=2)), \
        segment_vector(voice("B", 2.0, seed=3))
    same, different = voice_distance(*a1, *a2), voice_distance(*a1, *b)
    assert same < 0.5 < 3 < different


def test_a_quieter_voice_is_still_the_same_voice():
    """20 dB quieter (farther from the microphone) over the same room noise: same voice, not a new one."""
    loud, quiet = segment_vector(voice("C", 2.0, level=0.5)), segment_vector(voice("C", 2.0, level=0.05))
    other = segment_vector(voice("A", 2.0, level=0.5))
    assert voice_distance(*loud, *quiet) < 0.7 * VoiceTracker().threshold < voice_distance(*loud, *other)


def test_turns_get_consistent_anonymous_labels_sent_only_on_change():
    tracker = VoiceTracker()
    sent = track(turns(("A", 2.0), ("B", 2.0), ("B", 1.5), ("A", 1.6), ("C", 1.8), ("B", 1.5)), tracker)
    assert tracker.labels == ["Voice 1", "Voice 2", "Voice 2", "Voice 1", "Voice 3", "Voice 2"]
    assert sent == ["Voice 1", "Voice 2", "Voice 1", "Voice 3", "Voice 2"]
    assert [v.label for v in tracker.voices] == ["Voice 1", "Voice 2", "Voice 3"]


def test_the_label_is_known_early_in_a_turn():
    """The label goes out about a second into a turn, before the turn (and its transcript line) ends."""
    tracker, when = VoiceTracker(), []
    seg = Segmenter(EnergyVad(), [tracker])
    tracker.on_label = lambda label: when.append((label, seg.now_ms))
    for c in chunks(turns(("A", 3.0), ("B", 3.0))):  # A from 1.0 to 4.0 s, B from 4.9 to 7.9 s
        seg.feed(c)
    assert [label for label, _ in when] == ["Voice 1", "Voice 2"]
    assert 1500 < when[0][1] < 2500 and 5400 < when[1][1] < 6400


def test_a_short_sound_never_starts_a_voice():
    tracker = VoiceTracker()
    sent = track(np.concatenate([turns(("A", 2.0)), voice("B", 0.5), silence(1.0)]), tracker)
    assert sent == ["Voice 1"] and len(tracker.voices) == 1


def test_no_more_voices_than_allowed():
    tracker = VoiceTracker(max_voices=2)
    track(turns(("A", 2.0), ("B", 2.0), ("C", 2.0)), tracker)
    assert len(tracker.voices) == 2 and tracker.labels[2] in ("Voice 1", "Voice 2")


def test_no_audio_is_kept():
    """However long the voices talk, the tracker holds a few numbers per voice, never samples."""
    tracker = VoiceTracker()
    seg = Segmenter(EnergyVad(), [tracker], max_ms=60000)
    for c in chunks(np.concatenate([silence(0.5), voice("A", 20.0)])):
        seg.feed(c)
    assert tracker._stats is not None and tracker._stats.n > 600  # still inside the 20 s segment

    def sizes(obj, seen=()):
        for name, value in vars(obj).items():
            if name == "features":  # constant tables (filterbank, window), not audio
                continue
            if isinstance(value, np.ndarray):
                yield value.size
            elif isinstance(value, (list, tuple)):
                yield len(value)
                for item in value:
                    if hasattr(item, "__dict__"):
                        yield from sizes(item)
            elif hasattr(value, "__dict__") and not callable(value):
                yield from sizes(value)

    assert max(sizes(tracker)) <= 16


@pytest.mark.skipif(not has_flite(), reason="ffmpeg with flite is not available")
def test_real_synthetic_voices_are_told_apart():
    lines = ["I think the reading says trust takes time", "But is that really what the evidence shows",
             "We should look at how people stay motivated", "Maybe the argument depends on the context",
             "Could you say more about that point"]
    order = [("slt", 0), ("rms", 1), ("slt", 2), ("awb", 3), ("rms", 4), ("kal16", 0), ("slt", 1)]
    parts = [silence(1.0)]
    for name, i in order:
        parts += [flite(lines[i], name), silence(0.9)]
    tracker = VoiceTracker()
    sent = track(np.concatenate(parts), tracker)
    assert tracker.labels == ["Voice 1", "Voice 2", "Voice 1", "Voice 3", "Voice 2", "Voice 4", "Voice 1"]
    assert sent == tracker.labels  # every turn changed voice
