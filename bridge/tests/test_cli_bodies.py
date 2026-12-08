"""The command line for bodies and rooms: building bodies from --body/--multi/--opt, and
the microphone from --look-at doa, --mic-device and --mix-mic. Also look_at on the
laptop and Jibo bodies."""

import asyncio

import numpy as np
import pytest

from kairos_bridge.__main__ import parse_args
from kairos_bridge.adapters import make_body
from kairos_bridge.adapters.diy import DiyBody
from kairos_bridge.adapters.furhat import FurhatBody
from kairos_bridge.adapters.jibo import JiboBody, look_point
from kairos_bridge.adapters.laptop import LaptopBody
from kairos_bridge.adapters.misty import MistyBody
from kairos_bridge.cli_bodies import build_body, build_mic, parse_opts
from kairos_bridge.doa import DoaMic
from kairos_bridge.rooms import MultiBody


def test_new_flags_parse():
    args = parse_args(["--body", "misty", "--host", "10.0.0.5", "--opt", "hand=left", "--look-at", "doa",
                       "--mic-channels", "4", "--mic-spacing", "0.046", "--mic-geometry", "circular",
                       "--mix-mic", "BlackHole 2ch", "--mix-mic", "CABLE Output"])
    assert (args.body, args.opt, args.look_at, args.mic_channels, args.mic_spacing, args.mic_geometry) == \
        ("misty", ["hand=left"], "doa", 4, 0.046, "circular")
    assert args.mix_mic == ["BlackHole 2ch", "CABLE Output"]
    assert parse_args([]).look_at == "off" and parse_args([]).opt == []


def test_parse_opts_scopes():
    assert parse_opts(["host=1.2.3.4", "reachy-mini.speaker=laptop", "doa.flip=1", "output_device=BlackHole 16ch"]) \
        == {None: {"host": "1.2.3.4", "output_device": "BlackHole 16ch"}, "reachy-mini": {"speaker": "laptop"},
            "doa": {"flip": "1"}}
    with pytest.raises(SystemExit):
        parse_opts(["no-equals-sign"])


def test_one_body_with_options():
    body = build_body(parse_args(["--body", "diy", "--host", "127.0.0.1", "--opt", "tcp_port=8838"]))
    assert isinstance(body, DiyBody) and (body.host, body.tcp_port) == ("127.0.0.1", 8838)
    furhat = build_body(parse_args(["--body", "furhat", "--host", "h", "--opt", "mirror_gaze=yes",
                                    "--opt", "audio_port=8837"]))
    assert isinstance(furhat, FurhatBody) and furhat.mirror_gaze is True and furhat.audio_port == 8837


def test_several_bodies():
    body = build_body(parse_args(["--multi", "misty,furhat", "--host", "shared", "--opt", "furhat.host=f",
                                  "--opt", "furhat.voice=Alex", "--opt", "misty.hand=left"]))
    assert isinstance(body, MultiBody) and body.name == "misty+furhat"
    misty, furhat = body.bodies
    assert isinstance(misty, MistyBody) and body.voice is misty  # the first one listed speaks
    assert (misty.host, misty.hand, furhat.host, furhat.voice) == ("shared", "left", "f", "Alex")


@pytest.mark.parametrize("argv, message", [
    (["--body", "misty", "--host", "h", "--opt", "colour=red"], "No body here takes the option 'colour'"),
    (["--multi", "misty,laptop", "--host", "h", "--opt", "misty.colour=red"], "has no option 'colour'"),
    (["--body", "misty", "--host", "h", "--opt", "jibo.host=x"], "jibo isn't one of the bodies"),
    (["--body", "furhat", "--host", "h", "--opt", "mirror_gaze=maybe"], "takes yes or no"),
    (["--multi", "misty,toaster"], "Unknown body 'toaster'"),
])
def test_mistakes_are_explained(argv, message):
    with pytest.raises(SystemExit, match=message):
        build_body(parse_args(argv))


def test_look_at_wraps_the_body_to_know_when_kairos_talks():
    body = build_body(parse_args(["--body", "laptop", "--look-at", "doa", "--mic-spacing", "0.1"]))
    assert isinstance(body, MultiBody) and body.name == "laptop" and len(body.bodies) == 1
    assert body.description == LaptopBody.description and not body.talking


def test_make_body_converts_and_ignores_options():
    body = make_body("laptop", quiet="yes", host="ignored", description="ignored")
    assert isinstance(body, LaptopBody) and body.quiet is True
    nao = make_body("nao", host="n", port="9600", animated="0", awareness="off", led_groups="FaceLeds")
    assert (nao.url, nao.animated, nao.awareness, nao.led_groups) == ("tcp://n:9600", False, False, ["FaceLeds"])
    reachy = make_body("reachy-mini", look_height_m="0.3", speaker="laptop")
    assert reachy.look_height_m == 0.3


def test_list_devices(monkeypatch, capsys):
    import kairos_bridge.devices as devices
    monkeypatch.setattr(devices, "list_devices", lambda: "  0  BlackHole 2ch  (in 2, out 2, 48000 Hz)")
    with pytest.raises(SystemExit) as stop:
        build_body(parse_args(["--list-devices"]))
    assert stop.value.code == 0 and "BlackHole 2ch" in capsys.readouterr().out


# ── Microphones ──────────────────────────────────────────────────────────

async def fake_stream(channels=1, chunks=3, value=1000, rate=16000):
    for _ in range(chunks):
        await asyncio.sleep(0)
        yield np.full(rate // 10 * channels, value, dtype="<i2").tobytes()


def test_a_body_without_a_microphone_gets_the_laptops(monkeypatch):
    import kairos_bridge.adapters.laptop as laptop
    monkeypatch.setattr(laptop, "laptop_mic", lambda rate: ("laptop mic", rate))
    body = build_body(parse_args(["--body", "furhat", "--host", "h"]))
    mic = build_mic(parse_args(["--body", "furhat"]), body)
    assert mic() == ("laptop mic", 16000)
    diy = build_body(parse_args(["--body", "diy", "--host", "h"]))
    assert build_mic(parse_args([]), diy) is None  # it has one (the laptop's, through the body)


async def test_look_at_doa_builds_a_speaker_tracker(monkeypatch):
    import kairos_bridge.devices as devices
    opened = {}

    def device_input(device=None, rate=16000, channels=1, block_ms=100):
        opened.update(device=device, rate=rate, channels=channels)
        return fake_stream(channels)

    monkeypatch.setattr(devices, "device_input", device_input)
    argv = ["--body", "laptop", "--look-at", "doa", "--mic-channels", "4", "--mic-spacing", "0.046",
            "--mic-geometry", "circular", "--mic-device", "ReSpeaker", "--opt", "doa.flip=1",
            "--opt", "doa.min_interval_s=2.5", "--opt", "doa.mic_channels=0,1,2,3"]
    args = parse_args(argv)
    body = build_body(args)
    mic = build_mic(args, body)()
    assert isinstance(mic, DoaMic)
    assert opened == {"device": "ReSpeaker", "rate": 16000, "channels": 4}
    assert mic.flip is True and mic.tracker.min_interval_s == 2.5 and mic.mic_channels == [0, 1, 2, 3]
    assert mic.on_azimuth == body.look_at and mic.paused() is False
    chunks = [c async for c in mic]
    assert len(chunks) == 3 and set(np.frombuffer(chunks[0], "<i2")) == {1000}


@pytest.mark.parametrize("extra, message", [
    ([], "--mic-spacing"),
    (["--mic-spacing", "0.1", "--opt", "doa.wobble=1"], "no such setting"),
    (["--mic-spacing", "0.1", "--mic-channels", "1"], "two or more channels"),
])
def test_look_at_doa_mistakes(extra, message):
    args = parse_args(["--body", "laptop", "--look-at", "doa", *extra])
    with pytest.raises(SystemExit, match=message):
        build_mic(args, build_body(args))


async def test_mix_mic_adds_a_call(monkeypatch):
    import kairos_bridge.devices as devices
    monkeypatch.setattr(devices, "device_mic", lambda name, rate: fake_stream(value=500, chunks=10))
    args = parse_args(["--body", "laptop", "--mix-mic", "BlackHole 2ch", "--opt", "mix.gains=1,0.5"])
    room = build_mic(args, build_body(args), mic=lambda: fake_stream(value=1000))
    chunks = [c async for c in room()]
    assert len(chunks) == 3  # timed by the room's microphone
    assert set(np.frombuffer(chunks[-1], "<i2")) == {1250}  # 1000 + 0.5 * 500
    with pytest.raises(SystemExit, match="mix.loudness"):
        bad = parse_args(["--body", "laptop", "--mix-mic", "x", "--opt", "mix.loudness=2"])
        build_mic(bad, build_body(bad))


async def test_mic_device_replaces_the_room_mic(monkeypatch):
    import kairos_bridge.devices as devices
    monkeypatch.setattr(devices, "device_mic", lambda name, rate: ("device", name, rate))
    args = parse_args(["--body", "laptop", "--mic-device", "USB Audio"])
    assert build_mic(args, build_body(args))() == ("device", "USB Audio", 16000)


# ── look_at on the existing bodies ───────────────────────────────────────

async def test_laptop_prints_where_it_looks(capsys):
    body = LaptopBody()
    await body.look_at(30)
    await body.look_at(-12.4)
    await body.look_at(None)
    assert capsys.readouterr().out.splitlines() == ["( looking 30° to the left )", "( looking 12° to the right )",
                                                    "( looking straight ahead )"]


async def test_jibo_turns_with_its_lookat_tool():
    assert look_point(None) == (0.0, 0.2, 0.5)  # the tool's own resting point
    assert look_point(90) == (0.5, 0.2, 0.0) and look_point(90, mirror=True) == (-0.5, 0.2, 0.0)

    class Client:
        def __init__(self):
            self.looks = []

        def look(self, x=0.0, y=0.2, z=0.5):
            self.looks.append((x, y, z))

    body = JiboBody(host="jibo-test")
    body.jibo = Client()
    await body.look_at(-30)
    assert body.jibo.looks == [(-0.25, 0.2, 0.433)]
