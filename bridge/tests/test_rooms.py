"""Several bodies and hybrid rooms: MultiBody, mixing microphones, resampling, sound
devices (through a fake sounddevice) and the laptop's voice on a chosen device."""

import asyncio
import io
import sys
import threading
import types
import wave

import numpy as np
import pytest
from bodies_helpers import MockBrain, RecordingBody, wait_for

from kairos_bridge import Bridge, Cue
from kairos_bridge.pcm import Resampler, array_to_pcm, pcm_to_array, resample_pcm
from kairos_bridge.rooms import MicSource, MultiBody, mix_mics

# ── MultiBody ────────────────────────────────────────────────────────────


async def test_multibody_mirrors_and_speaks_through_one():
    a, b = RecordingBody("jibo"), RecordingBody("misty", mic=True, mic_rate=24000)
    multi = MultiBody([a, b], voice=0)
    assert multi.name == "jibo+misty"
    assert multi.description.startswith("you speak through jibo") and "misty" in multi.description
    assert multi.mic_body is b and multi.mic_rate == 24000  # the voice body has no mic, misty does
    await multi.connect()
    await multi.show(Cue.HAND_RAISED)
    await multi.remind()
    await multi.acknowledge()
    await multi.look_at(25.0)
    await multi.show_recording(True)
    for body in (a, b):
        assert body.calls[1:] == [("show", (Cue.HAND_RAISED,)), ("remind", ()), ("acknowledge", ()),
                                  ("look_at", (25.0,)), ("show_recording", (True,))]
    await multi.say("Who decides?")
    await multi.play([bytes(480)], 24000)
    await multi.stop_speaking()
    assert a.said == ["Who decides?"] and b.said == []
    assert a.names()[-2:] == ["play", "stop_speaking"] and "play" not in b.names()
    assert multi.cue == Cue.HAND_RAISED and not multi.talking


async def test_one_broken_body_does_not_stop_the_others():
    class Broken(RecordingBody):
        async def show(self, cue):
            raise RuntimeError("unplugged")

    logged = []
    good = RecordingBody("good")
    multi = MultiBody([Broken("broken"), good], log=logged.append)
    await multi.show(Cue.THINKING)
    assert good.calls == [("show", (Cue.THINKING,))]
    assert logged == ["[broken] show failed: unplugged"]


async def test_multibody_in_a_session():
    """The bridge with two bodies: both show the cues, one speaks, the session sees one body."""
    brain = await MockBrain().start()
    voice, other = RecordingBody("voice", mic=True), RecordingBody("other")
    multi = MultiBody([voice, other], voice=0)
    bridge = Bridge(multi, brain.url, log=lambda _s: None)
    task = asyncio.create_task(bridge.run())
    try:
        await asyncio.wait_for(brain.connected.wait(), 3)
        await wait_for(lambda: "condition" in brain.types())
        assert [m for m in brain.received if m["type"] == "condition"][0]["body"] == "voice+other"
        await brain.send(type="ready")
        await brain.send(type="state", state="hand_raised")
        await wait_for(lambda: ("show", (Cue.HAND_RAISED,)) in other.calls)
        await bridge.call_on()
        await brain.send(type="state", state="thinking")
        await brain.send(type="agent_utterance", line_id=1, text="What would count as evidence?")
        await wait_for(lambda: voice.said)
        await wait_for(lambda: multi.cue == Cue.LISTENING and not multi.talking)
        assert voice.said == ["What would count as evidence?"] and other.said == []
        shown = [args[0] for name, args in other.calls if name == "show"]
        assert shown == [Cue.LISTENING, Cue.HAND_RAISED, Cue.THINKING, Cue.SPEAKING, Cue.LISTENING]
        await wait_for(lambda: brain.binary > 0)  # the voice body's microphone streams
    finally:
        bridge.quit()
        await asyncio.wait_for(task, 3)
        await brain.stop()


# ── Mixing and resampling ────────────────────────────────────────────────


def tone(freq, rate, seconds, amp=0.3):
    t = np.arange(int(rate * seconds)) / rate
    return amp * np.sin(2 * np.pi * freq * t)


def amplitude(x, freq, rate):
    t = np.arange(len(x)) / rate
    basis = np.stack([np.sin(2 * np.pi * freq * t), np.cos(2 * np.pi * freq * t)], axis=1)
    coef, *_ = np.linalg.lstsq(basis, x, rcond=None)
    return float(np.hypot(*coef))


async def stream(pcm: bytes, rate: int, chunk_ms: int = 100, pause: float = 0.0):
    step = rate * chunk_ms // 1000 * 2
    for i in range(0, len(pcm), step):
        yield pcm[i:i + step]
        await asyncio.sleep(pause)


async def test_mix_a_room_and_a_call():
    room = array_to_pcm(tone(440, 16000, 2.0))
    call = array_to_pcm(tone(1000, 48000, 2.0))  # a video call's audio at 48 kHz, in 20 ms pieces
    heard = {"room": 0.0, "call": 0.0}  # seconds delivered: the two keep pace, as real devices do

    async def room_mic():
        async for chunk in stream(room, 16000):
            while heard["call"] < heard["room"] + 0.1:
                await asyncio.sleep(0.001)
            heard["room"] += 0.1
            yield chunk

    async def call_audio():
        async for chunk in stream(call, 48000, chunk_ms=20):
            while heard["call"] > heard["room"] + 0.2:
                await asyncio.sleep(0.001)
            yield chunk
            heard["call"] += 0.02

    out = b"".join([c async for c in mix_mics(MicSource(room_mic(), 16000), MicSource(call_audio(), 48000),
                                              rate=16000)])
    x = pcm_to_array(out)[:, 0]
    assert len(x) == 32000  # timed by the room microphone
    assert amplitude(x[8000:], 440, 16000) == pytest.approx(0.3, abs=0.02)
    assert amplitude(x[8000:], 1000, 16000) == pytest.approx(0.3, abs=0.03)


async def test_mix_keeps_going_when_an_input_stops():
    async def broken():
        yield array_to_pcm(tone(1000, 16000, 0.1))
        raise OSError("device unplugged")

    logged = []
    room = array_to_pcm(tone(440, 16000, 1.0))
    out = b"".join([c async for c in mix_mics(stream(room, 16000, pause=0.005), (broken(), 16000),
                                              gains=[0.5], log=logged.append)])
    x = pcm_to_array(out)[:, 0]
    assert len(x) == 16000 and logged == ["[mix] input 2 stopped: device unplugged"]
    assert amplitude(x[4000:], 440, 16000) == pytest.approx(0.15, abs=0.01)  # gains apply


async def test_mix_does_not_build_up_delay():
    room = array_to_pcm(tone(440, 16000, 0.5))
    burst = array_to_pcm(tone(1000, 16000, 3.0))  # a source that delivered far ahead of real time
    out = b"".join([c async for c in mix_mics(stream(room, 16000, pause=0.01), (stream(burst, 16000), 16000),
                                              max_lag_ms=200)])
    assert len(out) == 16000  # half a second, as the room's microphone set the pace


def test_resampler_keeps_speech_and_drops_aliases():
    for in_rate, out_rate in ((48000, 16000), (44100, 16000), (16000, 24000), (22050, 16000)):
        r = Resampler(in_rate, out_rate)
        x = tone(800, in_rate, 1.0)
        y = np.concatenate([r.process(x[i:i + 777]) for i in range(0, len(x), 777)])  # any chunk size
        assert abs(len(y) - out_rate) <= 1
        assert amplitude(y[2000:], 800, out_rate) == pytest.approx(0.3, abs=0.01)
    y = Resampler(48000, 16000).process(tone(12000, 48000, 1.0))  # above 8 kHz: would fold to 4 kHz
    assert amplitude(y[1000:], 4000, 16000) < 0.001


def test_resampler_is_independent_of_chunking():
    x = tone(500, 48000, 0.5) + tone(3000, 48000, 0.5)
    whole = Resampler(48000, 16000).process(x)
    r = Resampler(48000, 16000)
    pieces = np.concatenate([r.process(x[i:i + 333]) for i in range(0, len(x), 333)])
    assert np.allclose(whole, pieces, atol=1e-6)
    stereo = Resampler(48000, 16000, channels=2).process(np.stack([x, -x], axis=1))
    assert stereo.shape[1] == 2 and np.allclose(stereo[:, 0], -stereo[:, 1])


def test_resample_pcm_lines_up():
    pcm = array_to_pcm(tone(300, 24000, 0.5))
    out = pcm_to_array(resample_pcm(pcm, 24000, 16000))[:, 0]
    assert len(out) == 8000
    assert np.max(np.abs(out[200:-200] - tone(300, 16000, 0.5)[200:-200])) < 0.002


# ── Sound devices, through a fake sounddevice ────────────────────────────


class FakeSoundDevice(types.ModuleType):
    """Two devices: 0 "MacBook Microphone" (1 in, 48 kHz) and 1 "BlackHole 2ch" (2 in, 2 out, 48 kHz)."""

    DEVICES = [
        {"name": "MacBook Microphone", "max_input_channels": 1, "max_output_channels": 0, "default_samplerate": 48000.0},
        {"name": "BlackHole 2ch", "max_input_channels": 2, "max_output_channels": 2, "default_samplerate": 48000.0},
    ]

    def __init__(self):
        super().__init__("sounddevice")
        self.opened: list[dict] = []
        self.written: list[bytes] = []
        self.only_rate = 48000  # the devices refuse other rates

    def query_devices(self, device=None, kind=None):
        return self.DEVICES if device is None else self.DEVICES[device]

    def _check(self, device=None, channels=1, dtype=None, samplerate=None):
        if samplerate != self.only_rate:
            raise ValueError("Invalid sample rate")

    check_input_settings = check_output_settings = _check

    def RawInputStream(self, device=None, samplerate=None, channels=1, dtype=None, blocksize=None, callback=None):  # noqa: N802
        fake = self
        fake.opened.append({"device": device, "rate": samplerate, "channels": channels, "kind": "input"})

        class Stream:
            def __enter__(self):
                def run():
                    data = (np.tile(np.arange(channels, dtype="<i2") * 1000 + 100, blocksize)).tobytes()
                    for _ in range(5):
                        callback(data, blocksize, None, None)
                self.thread = threading.Thread(target=run)
                self.thread.start()
                return self

            def __exit__(self, *exc):
                self.thread.join()
        return Stream()

    def RawOutputStream(self, device=None, samplerate=None, channels=1, dtype=None):  # noqa: N802
        fake = self
        fake.opened.append({"device": device, "rate": samplerate, "channels": channels, "kind": "output"})

        class Stream:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                pass

            def write(self, data):
                fake.written.append(bytes(data))

            def abort(self):
                fake.written.append(b"<abort>")
        return Stream()


@pytest.fixture
def sd(monkeypatch):
    fake = FakeSoundDevice()
    monkeypatch.setitem(sys.modules, "sounddevice", fake)
    return fake


def test_find_devices_by_name_or_number(sd):
    from kairos_bridge.devices import find_device, list_devices
    assert find_device("blackhole", "output") == 1
    assert find_device("1", "input") == 1
    assert find_device(None) is None
    with pytest.raises(ValueError, match="no output device"):
        find_device("MacBook", "output")
    assert "BlackHole 2ch" in list_devices()


async def test_device_input_resamples_when_the_device_insists(sd):
    from kairos_bridge.devices import device_input, device_mic
    got = []
    async for chunk in device_input("MacBook", rate=16000, channels=1):
        got.append(chunk)
        if len(got) == 5:
            break
    assert sd.opened[-1] == {"device": 0, "rate": 48000, "channels": 1, "kind": "input"}
    total = sum(len(c) for c in got) // 2
    assert abs(total - 5 * 4800 / 3) < 60  # 48 kHz blocks of 100 ms, delivered at 16 kHz
    mono = []
    async for chunk in device_mic("BlackHole", rate=48000):
        mono.append(np.frombuffer(chunk, "<i2"))
        if len(mono) == 2:
            break
    assert sd.opened[-1]["channels"] == 2 and set(np.concatenate(mono)) == {600}  # (100 + 1100) / 2


async def test_laptop_voice_on_a_chosen_device(sd, monkeypatch):
    from kairos_bridge.adapters.laptop import LaptopBody
    body = LaptopBody(quiet=True, output_device="BlackHole")
    started = []
    await body.play([bytes(4800)] * 2, 24000, on_start=started.append)  # 0.2 s at 24 kHz
    assert sd.opened[-1] == {"device": 1, "rate": 48000, "channels": 1, "kind": "output"}
    assert abs(sum(len(w) for w in sd.written) // 2 - 9600) < 100 and started  # resampled to 48 kHz

    import kairos_bridge.speech_render as tts

    async def fake_render(text):
        return bytes(2 * 2205), 22050

    monkeypatch.setattr(tts, "render", fake_render)
    sd.written.clear()
    await body.say("Into the call.")
    assert abs(sum(len(w) for w in sd.written) // 2 - 4800) < 100


async def test_device_output_stops(sd):
    from kairos_bridge.devices import DeviceOutput
    out = DeviceOutput("BlackHole")
    out.stop()
    out._stop.set()
    await asyncio.to_thread(out._play_blocking, [bytes(9600)] * 3, 48000, out._stop, None)
    assert sd.written == [b"<abort>"]


# ── The system voice, rendered ───────────────────────────────────────────


def test_render_commands(monkeypatch):
    import kairos_bridge.speech_render as tts
    monkeypatch.setattr(tts.platform, "system", lambda: "Linux")
    monkeypatch.setattr(tts.shutil, "which", lambda exe: "/usr/bin/espeak-ng" if exe == "espeak-ng" else None)
    assert tts.render_command("Hi", "/tmp/x.wav") == ["espeak-ng", "-w", "/tmp/x.wav", "Hi"]
    monkeypatch.setattr(tts.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(tts.shutil, "which", lambda exe: "/usr/bin/say")
    assert tts.render_command("Hi", "/tmp/x.wav")[:3] == ["say", "-o", "/tmp/x.wav"]
    monkeypatch.setattr(tts.platform, "system", lambda: "Windows")
    command = tts.render_command("Hi", "C:\\Temp\\it's.wav")
    assert command[0] == "powershell" and "'C:\\Temp\\it''s.wav'" in command[-1]


def test_parse_wav_mixes_stereo_down():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(22050)
        w.writeframes(np.array([100, 300] * 50, dtype="<i2").tobytes())
    from kairos_bridge.speech_render import parse_wav
    pcm, rate = parse_wav(buf.getvalue())
    assert rate == 22050 and set(np.frombuffer(pcm, "<i2")) == {200}
