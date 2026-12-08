"""Text-to-speech engines for the laptop body (tts.py), with stand-ins for the players and for Piper."""

import asyncio
import json
import math
import os
import shutil
import struct
import sys
import time

import pytest

from kairos_bridge import tts as tts_module
from kairos_bridge.adapters.laptop import LaptopBody, tts_command
from kairos_bridge.tts import PiperTts, PrintTts, Sink, SystemTts, Tts, make_tts, model_rate


def on(system, available):
    """Pretend to be on `system` with only the `available` commands installed."""
    return lambda mp: (mp.setattr(tts_module.platform, "system", lambda: system),
                       mp.setattr(tts_module.shutil, "which", lambda exe: f"/usr/bin/{exe}" if exe in available else None))


@pytest.mark.parametrize("system, available, kwargs, expected", [
    ("Darwin", {"say"}, {}, ["say", "Hello."]),
    ("Darwin", {"say"}, {"voice": "Samantha"}, ["say", "-v", "Samantha", "Hello."]),
    ("Linux", {"spd-say", "espeak"}, {}, ["spd-say", "--wait", "Hello."]),
    ("Linux", {"spd-say"}, {"language": "es"}, ["spd-say", "--wait", "-l", "es", "Hello."]),
    ("Linux", {"espeak-ng"}, {}, ["espeak-ng", "Hello."]),
    ("Linux", {"espeak"}, {"language": "es"}, ["espeak", "-v", "es", "Hello."]),
    ("Linux", set(), {}, None),
])
def test_system_voice_commands(monkeypatch, system, available, kwargs, expected):
    on(system, available)(monkeypatch)
    assert SystemTts(**kwargs).command("Hello.") == expected


def test_windows_speaks_through_sapi(monkeypatch):
    on("Windows", set())(monkeypatch)
    cmd = SystemTts(voice="Zira's").command("Hello.")
    assert cmd[0] == "powershell" and "SelectVoice('Zira''s')" in cmd[-1]


def test_the_laptop_speaks_as_before_by_default(monkeypatch):
    on("Linux", {"espeak"})(monkeypatch)
    body = LaptopBody(quiet=True)
    assert isinstance(body.tts, SystemTts) and body.tts.voice is None and body.tts.language is None
    assert tts_command("Hello.") == ["espeak", "Hello."]


async def test_without_any_voice_lines_are_printed(monkeypatch, capsys):
    on("Linux", set())(monkeypatch)
    started = []
    engine = SystemTts()
    engine._fallback.words_per_s = 1000
    await engine.say("Is that the only reading of it?", started.append)
    assert started and "[Kairos says] Is that the only reading of it?" in capsys.readouterr().out


async def test_print_engine_can_be_cut_off(capsys):
    engine = PrintTts(words_per_s=1.0)  # 7 words: 7 s unless stopped
    t0 = time.monotonic()
    task = asyncio.create_task(engine.say("This would take seven whole seconds to say."))
    await asyncio.sleep(0.1)
    await engine.stop()
    await asyncio.wait_for(task, 1)
    assert time.monotonic() - t0 < 1


class Recorded(Sink):
    def __init__(self, rate):
        self.rate, self.data, self.writes, self.closed, self.aborted = rate, b"", [], False, False

    async def write(self, data):
        self.writes.append(len(data))
        self.data += data

    async def close(self):
        self.closed = True

    async def abort(self):
        self.aborted = True


def fake_piper(tmp_path, seconds=0.5, rate=16000, slow=False):
    """A stand-in `piper` that writes a tone as raw PCM, like `piper --output-raw`."""
    script = tmp_path / "piper"
    samples = b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / rate)))
                       for i in range(int(seconds * rate)))
    (tmp_path / "tone.raw").write_bytes(samples)
    script.write_text(f"""#!{sys.executable}
import sys, time
args = sys.argv[1:]
assert args[args.index("--model") + 1].endswith(".onnx") and "--output-raw" in args
text = sys.stdin.read()
open({str(tmp_path / "said.txt")!r}, "w").write(text)
data = open({str(tmp_path / "tone.raw")!r}, "rb").read()
for i in range(0, len(data), 1001):  # odd pieces, as a pipe may deliver them
    sys.stdout.buffer.write(data[i:i + 1001]); sys.stdout.buffer.flush()
    {"time.sleep(0.2)" if slow else "pass"}
""")
    script.chmod(0o755)
    model = tmp_path / "en_US-test-low.onnx"
    model.write_bytes(b"")
    (tmp_path / "en_US-test-low.onnx.json").write_text(json.dumps({"audio": {"sample_rate": rate}}))
    return str(script), str(model), len(samples)


async def test_piper_streams_its_audio_to_the_player(tmp_path):
    piper, model, size = fake_piper(tmp_path)
    sinks, started = [], []
    engine = PiperTts(model, piper=piper, sink=lambda rate: sinks.append(Recorded(rate)) or sinks[-1])
    assert engine.rate == 16000
    await engine.say("What would real connection need here?", started.append)
    sink = sinks[0]
    assert (tmp_path / "said.txt").read_text().strip() == "What would real connection need here?"
    assert len(sink.data) == size and sink.closed and sink.rate == 16000
    assert all(n % 2 == 0 for n in sink.writes)  # whole samples only
    assert len(started) == 1


async def test_piper_can_be_cut_off(tmp_path):
    piper, model, _ = fake_piper(tmp_path, seconds=2.0, slow=True)
    sinks = []
    engine = PiperTts(model, piper=piper, sink=lambda rate: sinks.append(Recorded(rate)) or sinks[-1])
    task = asyncio.create_task(engine.say("A long line."))
    await asyncio.sleep(0.5)
    await engine.stop()
    await asyncio.wait_for(task, 2)
    assert sinks[0].aborted


def test_engines_by_name(tmp_path):
    assert isinstance(make_tts("system", voice="Samantha"), SystemTts)
    assert isinstance(make_tts("print"), PrintTts)
    model = tmp_path / "v.onnx"
    (tmp_path / "v.onnx.json").write_text('{"audio": {"sample_rate": 22050}}')
    assert make_tts("piper", voice=str(model)).rate == 22050 == model_rate(str(model))
    with pytest.raises(ValueError, match="needs a voice model"):
        make_tts("piper")
    with pytest.raises(ValueError, match="unknown"):
        make_tts("robotic")


async def test_the_laptop_body_speaks_through_its_engine():
    class Engine(Tts):
        def __init__(self):
            self.said, self.stopped = [], 0

        async def say(self, text, on_start=None):
            self.said.append(text)

        async def stop(self):
            self.stopped += 1

    engine = Engine()
    body = LaptopBody(quiet=True, tts=engine)
    await body.say("Hello.")
    await body.stop_speaking()
    assert engine.said == ["Hello."] and engine.stopped == 1


PIPER_MODEL = os.environ.get("KAIROS_TEST_PIPER_MODEL")


@pytest.mark.skipif(not (PIPER_MODEL and shutil.which("piper")), reason="set KAIROS_TEST_PIPER_MODEL and install piper")
async def test_real_piper_makes_audio():
    sinks = []
    engine = PiperTts(PIPER_MODEL, sink=lambda rate: sinks.append(Recorded(rate)) or sinks[-1])
    await engine.say("Hello, this is a test.")
    assert len(sinks[0].data) > engine.rate  # more than half a second of speech
