"""Resampling and finding speech in the microphone stream (audio.py, vad.py)."""

import numpy as np
import pytest

pytest.importorskip("numpy")

from kairos_bridge.audio import Resampler, dominant_frequency, float_to_pcm, pcm_to_float  # noqa: E402
from kairos_bridge.listening import Listening  # noqa: E402
from kairos_bridge.vad import FRAME_MS, EnergyVad, Segmenter, make_vad  # noqa: E402
from synth import chunks, flite, has_flite, pcm, silence, turns, voice  # noqa: E402


def sine(freq: float, seconds: float, rate: int, level: float = 0.5) -> np.ndarray:
    return (level * np.sin(2 * np.pi * freq * np.arange(int(seconds * rate)) / rate)).astype(np.float32)


class Segments:
    """A segment listener that writes down what it hears."""

    def __init__(self):
        self.starts, self.ends, self.frames = [], [], 0

    def on_start(self, start_ms):
        self.starts.append(start_ms)

    def on_frame(self, frame, voiced):
        assert len(frame) == 480
        self.frames += 1

    def on_end(self, start_ms, end_ms, voiced_ms):
        self.ends.append((start_ms, end_ms, voiced_ms))


def segment(x: np.ndarray, **kw) -> Segments:
    rec = Segments()
    seg = Segmenter(EnergyVad(), [rec], **kw)
    for c in chunks(x):
        seg.feed(c)
    seg.end()
    return rec


@pytest.mark.parametrize("rate", [8000, 16000, 24000, 44100, 48000])
def test_resampling_keeps_pitch_and_duration_in_any_chunking(rate):
    x = sine(1000, 2.0, rate)
    whole = Resampler(rate).process(x)
    r = Resampler(rate)
    pieces = np.concatenate([r.process(c) for c in np.array_split(x, 37)])  # uneven chunks
    assert abs(len(pieces) - 32000) <= 2
    assert np.allclose(pieces, whole[:len(pieces)], atol=1e-4)
    assert abs(dominant_frequency(pieces[2000:], 16000) - 1000) < 3


def test_downsampling_filters_what_would_fold_into_the_speech_band():
    x = sine(11000, 1.0, 24000)  # would alias to 5 kHz
    out = Resampler(24000).process(x)
    assert np.sqrt(np.mean(out[500:] ** 2)) < 0.03 * np.sqrt(np.mean(x ** 2))


def test_pcm_round_trip():
    x = sine(440, 0.1, 16000)
    assert np.allclose(pcm_to_float(float_to_pcm(x)), x, atol=1e-4)


def test_each_turn_is_one_segment():
    rec = segment(turns(("A", 2.0), ("B", 1.2)))  # 1.0 s quiet, 2.0 s, 0.9 s quiet, 1.2 s, 0.9 s quiet
    assert len(rec.starts) == len(rec.ends) == 2
    (s1, e1, v1), (s2, e2, v2) = rec.ends
    assert 700 <= s1 <= 1000 and abs(e1 - 3000) <= 90 and abs(v1 - 2000) <= 150
    assert 3600 <= s2 <= 3900 and abs(e2 - 5100) <= 90 and abs(v2 - 1200) <= 150


def test_a_click_is_not_speech():
    rec = segment(np.concatenate([silence(1.0), voice("A", 0.03), silence(1.0)]))
    assert rec.ends == []


def test_a_long_turn_is_cut_and_continues():
    rec = segment(np.concatenate([silence(0.5), voice("A", 7.0), silence(1.0)]), max_ms=3000)
    assert len(rec.ends) == 3
    assert all(end - start <= 3000 + FRAME_MS for start, end, _ in rec.ends)
    assert rec.ends[1][0] == rec.ends[0][1]  # the next part starts where the cut was


def test_end_closes_a_segment_that_is_still_open():
    rec = Segments()
    seg = Segmenter(EnergyVad(), [rec])
    for c in chunks(np.concatenate([silence(0.5), voice("B", 1.5)])):
        seg.feed(c)
    assert rec.starts and not rec.ends
    seg.end()
    assert len(rec.ends) == 1


def test_energy_vad_learns_the_room():
    rng = np.random.default_rng(3)
    noisy_room = (0.02 * rng.standard_normal(16000 * 3)).astype(np.float32)  # steady fan noise, about -34 dBFS
    vad = EnergyVad()
    frames = noisy_room.reshape(-1, 480)
    flags = [vad.is_speech(f) for f in frames]
    assert not any(flags[-50:])  # after a few seconds the noise is background
    loud = voice("A", 1.0, level=0.5)[:480 * 20].reshape(-1, 480) + frames[:20]
    assert sum(vad.is_speech(f) for f in loud) >= 15


@pytest.mark.skipif(not has_flite(), reason="ffmpeg with flite is not available")
def test_segments_in_real_synthetic_speech():
    x = np.concatenate([silence(0.8), flite("I think the reading says trust takes time"), silence(1.0),
                        flite("But is that what the evidence shows", "rms"), silence(1.0)])
    assert len(segment(x).ends) == 2


def test_webrtc_vad_if_installed():
    pytest.importorskip("webrtcvad")
    rec = Segments()
    seg = Segmenter(make_vad("webrtc"), [rec])
    x = flite("I think the reading says trust takes time") if has_flite() else voice("A", 2.0)
    for c in chunks(np.concatenate([silence(0.8), x, silence(1.0)])):
        seg.feed(c)
    seg.end()
    assert len(rec.ends) >= 1


def test_listening_resamples_a_robots_microphone():
    rec = Segments()
    listening = Listening(24000, tracker=rec)
    x = turns(("A", 1.5))  # at 16 kHz; play it as a 24 kHz robot microphone would deliver it
    x24 = np.interp(np.arange(int(len(x) * 1.5)) / 1.5, np.arange(len(x)), x).astype(np.float32)
    for c in chunks(x24, 2400):
        listening.feed(pcm(c))
    listening.cut()
    assert len(rec.ends) == 1 and abs(rec.ends[0][1] - 2500) <= 120
    listening.restart()
    assert listening.segmenter.now_ms == 0
