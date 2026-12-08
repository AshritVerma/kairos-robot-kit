"""Speech recognition on the bridge (asr.py): the pipeline with a fake recognizer, the Whisper adapter
with a stand-in model, and the real Whisper model when one is available (KAIROS_TEST_WHISPER_MODEL)."""

import asyncio
import os
import sys
import threading
import types

import numpy as np
import pytest

pytest.importorskip("numpy")

from kairos_bridge.asr import FakeRecognizer, LocalRecognition, Recognizer, WhisperRecognizer  # noqa: E402
from kairos_bridge.vad import EnergyVad, Segmenter  # noqa: E402
from synth import chunks, flite, has_flite, pcm, silence, turns, voice  # noqa: E402


async def recognize(x: np.ndarray, recognizer: Recognizer, **kw):
    sent, log = [], []

    async def send(msg):
        sent.append(msg)

    recognition = LocalRecognition(recognizer, send, log=log.append, **kw)
    worker = asyncio.create_task(recognition.run())
    seg = Segmenter(EnergyVad(), [recognition])
    for c in chunks(x):
        seg.feed(c)
    seg.end()
    await asyncio.wait_for(recognition.queue.join(), 60)
    worker.cancel()
    return sent, log, recognition


async def test_each_segment_becomes_one_utterance():
    recognizer = FakeRecognizer(fn=lambda pcm_, rate: f"{len(pcm_) / 2 / rate:.1f} seconds")
    sent, log, _ = await recognize(turns(("A", 2.0), ("B", 1.2)), recognizer)
    assert [m["type"] for m in sent] == ["utterance", "utterance"]
    first, second = sent
    # Each segment's audio: the speech, a little from before it, and at most 0.3 s of the quiet after.
    assert 2.0 <= float(first["text"].split()[0]) <= 2.6 and 1.2 <= float(second["text"].split()[0]) <= 1.8
    assert first["end_ms"] <= second["start_ms"] and "speaker" not in first
    assert log == []


async def test_the_speaker_label_goes_with_the_utterance():
    labels = iter(["Voice 1", "Voice 2"])
    sent, _, _ = await recognize(turns(("A", 1.5), ("B", 1.5)), FakeRecognizer(["one", "two"]),
                                 speaker=lambda: next(labels))
    assert [(m["text"], m["speaker"]) for m in sent] == [("one", "Voice 1"), ("two", "Voice 2")]


async def test_blank_text_and_tiny_segments_send_nothing():
    x = np.concatenate([silence(1.0), voice("A", 0.2), silence(1.0), voice("B", 1.5), silence(1.0)])
    recognizer = FakeRecognizer(["   "])  # the 1.5 s segment is recognized as nothing
    sent, _, _ = await recognize(x, recognizer)
    assert sent == [] and len(recognizer.heard) == 1  # the 0.2 s blip never reached the recognizer


async def test_recognition_falls_behind_gracefully():
    release = threading.Event()

    class Slow(FakeRecognizer):
        def transcribe(self, pcm_, rate):
            release.wait(5)
            return super().transcribe(pcm_, rate)

    sent, log = [], []

    async def send(msg):
        sent.append(msg)

    recognition = LocalRecognition(Slow(fallback="line"), send, log=log.append, max_backlog=2)
    worker = asyncio.create_task(recognition.run())
    seg = Segmenter(EnergyVad(), [recognition])
    for c in chunks(turns(*[("A", 1.0)] * 6)):
        seg.feed(c)
        await asyncio.sleep(0)  # as the microphone would: the worker takes the first segment
    seg.end()
    assert sum("falling behind" in line for line in log) == 3
    release.set()
    await asyncio.wait_for(recognition.queue.join(), 5)
    worker.cancel()
    assert len(sent) == 3  # the one being transcribed and the two queued; the rest were skipped


async def test_a_recognizer_that_cannot_load_is_reported():
    class Broken(Recognizer):
        def load(self):
            raise RuntimeError("no model here")

    log = []
    recognition = LocalRecognition(Broken(), lambda m: None, log=log.append)
    await asyncio.wait_for(recognition.run(), 2)
    assert log == ["[kairos] local speech recognition is off: no model here"]


# ── The Whisper adapter ─────────────────────────────────────────────────────


class StandInModel:
    """Looks like faster_whisper.WhisperModel to WhisperRecognizer."""

    made: list = []

    def __init__(self, name, **kw):
        self.name, self.kw, self.calls = name, kw, []
        StandInModel.made.append(self)

    def transcribe(self, audio, **kw):
        self.calls.append((audio, kw))
        seg = types.SimpleNamespace
        return iter([seg(text=" Hello there.", no_speech_prob=0.1, avg_logprob=-0.3),
                     seg(text=" Thank you.", no_speech_prob=0.9, avg_logprob=-1.5),  # noise heard as words
                     seg(text=" [Music]", no_speech_prob=0.2, avg_logprob=-0.5),
                     seg(text=" Is that right?", no_speech_prob=0.2, avg_logprob=-0.4)]), None


@pytest.fixture
def stand_in_whisper(monkeypatch):
    StandInModel.made = []
    monkeypatch.setitem(sys.modules, "faster_whisper", types.SimpleNamespace(WhisperModel=StandInModel))


def test_whisper_adapter_passes_audio_and_drops_what_isnt_speech(stand_in_whisper):
    r = WhisperRecognizer("tiny.en", cpu_threads=2)
    text = r.transcribe(pcm(voice("A", 1.0)), 16000)
    assert text == "Hello there. Is that right?"
    model = StandInModel.made[0]
    assert model.name == "tiny.en" and model.kw["cpu_threads"] == 2 and model.kw["compute_type"] == "int8"
    audio, kw = model.calls[0]
    assert audio.dtype == np.float32 and len(audio) == 16000 and np.abs(audio).max() <= 1.0
    assert kw["language"] == "en" and kw["beam_size"] == 1 and kw["vad_filter"] is False


def test_whisper_adapter_resamples_other_rates(stand_in_whisper):
    r = WhisperRecognizer("tiny.en")
    x24 = np.interp(np.arange(24000) / 1.5, np.arange(16000), voice("B", 1.0)).astype(np.float32)
    r.transcribe(pcm(x24), 24000)
    assert abs(len(StandInModel.made[0].calls[0][0]) - 16000) <= 2


def test_whisper_model_and_language_defaults(monkeypatch):
    monkeypatch.delenv("KAIROS_WHISPER_MODEL", raising=False)
    assert (WhisperRecognizer().model_name, WhisperRecognizer().language) == ("base.en", "en")
    assert (WhisperRecognizer(language="es").model_name, WhisperRecognizer(language="es").language) == ("base", "es")
    assert WhisperRecognizer(language="pt-BR").language == "pt"
    assert WhisperRecognizer("/models/my-whisper").language is None  # a folder: let Whisper detect it
    monkeypatch.setenv("KAIROS_WHISPER_MODEL", "small.en")
    assert WhisperRecognizer().model_name == "small.en"


def test_whisper_without_the_package_says_how_to_install(monkeypatch):
    monkeypatch.setitem(sys.modules, "faster_whisper", None)
    with pytest.raises(RuntimeError, match=r'pip install "kairos-bridge\[whisper\]"'):
        WhisperRecognizer("tiny.en").load()


MODEL = os.environ.get("KAIROS_TEST_WHISPER_MODEL")


@pytest.mark.skipif(not MODEL, reason="set KAIROS_TEST_WHISPER_MODEL to a Whisper model name or folder")
@pytest.mark.skipif(not has_flite(), reason="ffmpeg with flite is not available")
async def test_whisper_recognizes_real_speech():
    pytest.importorskip("faster_whisper")
    x = np.concatenate([silence(1.0), flite("I think the reading says trust takes time."), silence(1.0)])
    sent, log, _ = await recognize(x, WhisperRecognizer(MODEL, cpu_threads=1))
    assert log == [] and len(sent) == 1
    assert "trust takes time" in sent[0]["text"].lower()
