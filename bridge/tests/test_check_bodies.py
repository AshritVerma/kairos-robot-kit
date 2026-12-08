"""The body check (kairos_bridge.check) on each of the kit's robot bodies, against the stand-ins
their own tests use: every step goes through the real adapter, nothing fails, what a body lacks
is reported as lacking, and each robot got the commands the steps stand for."""

import asyncio

import pytest
from bodies_helpers import PORTS
from test_furhat import FakeFurhat
from test_jibo import FakeJibo, body_for
from test_misty import FakeMisty
from test_naoqi import qi  # noqa: F401 - a fixture
from test_reachy_mini import sdk  # noqa: F401 - a fixture
from test_ros2 import ros  # noqa: F401 - a fixture

from kairos_bridge.adapters.furhat import FurhatBody
from kairos_bridge.adapters.laptop import LaptopBody
from kairos_bridge.adapters.misty import MistyBody
from kairos_bridge.adapters.naoqi import NaoBody, PepperBody
from kairos_bridge.adapters.reachy_mini import ReachyMiniBody
from kairos_bridge.adapters.ros2 import Ros2Body
from kairos_bridge.check import Check
from kairos_bridge.tts import PrintTts
from synth import pcm, voice

LINE = "Hi there."


async def checked(body, **kw) -> tuple[Check, str]:
    out: list[str] = []
    options = {"pause_s": 0, "line": LINE, "mic_seconds": 0.3, "stop_after_s": 0.1, "timeout_s": 10.0,
               "controls_wait_s": 3.0, "out": out.append, **kw}
    check = Check(body, **options)
    await check.run()
    return check, "\n".join(out)


def by_status(check: Check, status: str) -> set[str]:
    return {name for name in check.chosen if check.steps[name].status == status}


def nothing_failed(check: Check) -> None:
    assert not by_status(check, "failed") and not by_status(check, "no"), check.report()
    assert check.steps["connect"].status == "ok" and check.steps["close"].status == "ok"


def answered_at_once(check: Check) -> None:
    """A stand-in "says" a line in no time. On a robot that would mean say() doesn't wait for the
    sound, which is what the check reports; and a line that is already over can't be cut off."""
    assert check.steps["say"].status == "warn" and "say() came back before a robot could have said it" in check.steps["say"].detail
    assert check.steps["stop"].status == "warn" and "nothing to cut off" in check.steps["stop"].detail


async def test_furhat():
    fake = FakeFurhat()
    try:
        body = FurhatBody(host="127.0.0.1", port=fake.http.port, audio_host="127.0.0.1",
                          audio_port=next(p for p in PORTS if p != fake.http.port))
        check, out = await checked(body, options={"host": "127.0.0.1"})
    finally:
        fake.http.close()
    nothing_failed(check)
    assert by_status(check, "absent") == {"recording", "mic", "controls"}
    assert "Look for: its LED ring is amber and it raises its brows." in out
    leds = [(q["red"], q["green"], q["blue"]) for q, _ in fake.http.calls("/furhat/led")]
    assert ("255", "140", "0") in leds and ("0", "38", "153") in leds and ("0", "153", "128") in leds  # amber, blue, teal
    assert leds[-1] == ("0", "0", "0")  # left at rest
    assert {q["name"] for q, _ in fake.http.calls("/furhat/gesture")} == {"GazeAway", "BrowRaise", "Nod"}
    said = [q for q, _ in fake.http.calls("/furhat/say")]
    assert said[0]["text"] == LINE and "url" in said[-1] and len(fake.fetched) == 1  # its voice, then the chime as a WAV
    answered_at_once(check)
    looked = [q for q, _ in fake.http.calls("/furhat/attend")]
    assert [q.get("location", q.get("user")) for q in looked] == ["0.96,0.00,1.15", "-0.96,0.00,1.15", "closest"]
    assert "127.0.0.1" not in check.report()


async def test_misty():
    fake = await FakeMisty().start()
    try:
        body = MistyBody(host="127.0.0.1", port=fake.http.port, pubsub_url=fake.ws_url)
        check, out = await checked(body)
    finally:
        await fake.stop()
    nothing_failed(check)
    assert by_status(check, "absent") == {"recording", "mic", "controls"}
    assert 'its screen says "I have a thought"' in out
    assert [body["Text"] for _, body in fake.http.calls("/api/tts/speak")][0] == LINE
    assert fake.http.calls("/api/tts/stop") and fake.http.calls("/api/audio")  # cut off; the chime uploaded
    yaws = [body["Yaw"] for _, body in fake.http.calls("/api/head")]
    assert 40.0 in yaws and -40.0 in yaws and yaws[-1] == 0.0
    assert check.steps["say"].status == "ran" and check.steps["stop"].status == "ran"  # it waits for Misty's events


async def test_jibo():
    fake = FakeJibo()
    try:
        check, out = await checked(body_for(fake), skip=["mic"])  # his microphone has a test of its own
    finally:
        await fake.stop()
    nothing_failed(check)
    assert by_status(check, "absent") == {"controls"}
    assert "Look for: his light ring is blue and he makes a small thinking movement." in out
    tools = fake.tools()
    assert {"speak", "lookat"} <= set(tools), tools
    assert LINE in [a["text"] for a in fake.of("speak")]
    answered_at_once(check)
    shown = [a.get("text") for name, a in fake.calls if "text" in a and name != "speak"]
    assert "I have a thought" in shown and "Transcript on\n(no audio)" in shown and "Transcript off" in shown
    assert len(fake.plays) == 1  # the chime went to his speaker
    assert check.steps["play"].status == "ran" and check.steps["recording"].status == "ran"


@pytest.mark.parametrize("cls", [NaoBody, PepperBody])
async def test_nao_and_pepper(qi, cls):  # noqa: F811 - the fixture
    body = cls(host="192.168.1.50")
    check, out = await checked(body, options={"host": "192.168.1.50"})
    nothing_failed(check)
    assert by_status(check, "absent") == {"recording", "mic", "controls"}
    session = body.session
    assert session.of("ALAnimatedSpeech", "say")[0][0] == LINE
    answered_at_once(check)
    assert session.of("ALMotion", "angleInterpolation")  # the nod
    yaws = [round(args[1], 2) for args in session.of("ALMotion", "setAngles") if args[0] == "HeadYaw"]
    assert yaws[-3:] == [0.7, -0.7, 0.0]
    assert session.of("ALAudioDevice", "sendRemoteBufferToOutput")  # the chime
    assert "192.168.1.50" not in check.report() and f"body:       {body.name} ({cls.__name__}), options: host=<set>" in check.report()


async def test_reachy_mini(sdk, monkeypatch):  # noqa: F811 - the fixture
    async def render(text):  # the laptop's voice, rendered for the robot's speaker
        return pcm(voice("A", 0.5, seed=2)), 16000

    monkeypatch.setattr("kairos_bridge.speech_render.render", render)
    body = ReachyMiniBody()
    check, out = await checked(body)
    nothing_failed(check)
    assert by_status(check, "absent") == {"recording", "mic", "controls"}
    assert "Look for: one antenna swings out like a raised hand and the other stays upright." in out
    mini = sdk.instances[-1]
    assert sum(1 for call in mini.calls if call[0] == "look_at_world") >= 5  # rest, left, right, rest, and a nod
    assert len(mini.media.pushed) > 5  # its line and the chime, through the robot's speaker
    assert check.steps["say"].status == "ran" and check.steps["play"].status == "ran"


async def test_reachy_mini_says_whether_it_can_play_audio(sdk):  # noqa: F811 - the fixture
    assert ReachyMiniBody().can_play_audio is True  # the robot's own speaker
    through_laptop = ReachyMiniBody(speaker="laptop")
    assert through_laptop.can_play_audio is LaptopBody(quiet=True).can_play_audio  # then it is the laptop's to say


async def test_ros2(ros):  # noqa: F811 - the fixture
    body = Ros2Body()
    out: list[str] = []
    check = Check(body, ask=lambda prompt: "y", pause_s=0, line=LINE, mic_seconds=0.3, stop_after_s=0.1,
                  timeout_s=10.0, controls_wait_s=5.0, out=out.append)

    async def the_robots_node():
        """What a robot's own node would do: say the line and report back, publish audio, and call on it."""
        said = 0
        tone = pcm(voice("B", 0.1, seed=4))
        while True:
            await asyncio.sleep(0.05)
            if "/kairos/say" not in ros.publishers:
                continue
            ros.deliver("/kairos/audio", ros.msg.UInt8MultiArray(data=tone[:1600]))
            lines = ros.published("/kairos/say")
            if len(lines) > said and lines[-1] == LINE:
                said = len(lines)
                asyncio.get_running_loop().call_later(0.35, ros.deliver, "/kairos/speech_done", ros.msg.Empty())
            if any("publish std_msgs/Empty on the call_on topic" in line for line in out):
                ros.deliver("/kairos/call_on", ros.msg.Empty())

    node = asyncio.create_task(the_robots_node())
    try:
        await check.run()
    finally:
        node.cancel()
    nothing_failed(check)
    assert by_status(check, "absent") == {"play", "recording"}  # the template has no audio out and no recording sign
    assert by_status(check, "ok") >= {"listening", "thinking", "hand", "say", "stop", "nod", "look", "controls"}
    assert ros.published("/kairos/cue")[:4] == ["listening", "thinking", "hand", "hand"]  # the reminder shows the hand again
    assert ros.published("/kairos/gesture") == ["nod"]
    looks = ros.published("/kairos/look_at")
    assert looks[:2] == [40.0, -40.0] and looks[2] != looks[2]  # NaN: back to rest
    assert ros.published("/kairos/stop") == [None] and "shutdown" in ros.events
    assert "the call-on arrived after" in check.steps["controls"].detail
    assert 'Look for: your node gets "hand" on the cue topic.' in "\n".join(out)


async def test_the_laptop(capsys):
    body = LaptopBody(tts=PrintTts(words_per_s=6.0))
    check, out = await checked(body, skip=["mic", "play"])  # no sound, and nobody's microphone, in a test
    nothing_failed(check)
    assert by_status(check, "absent") == {"controls"}
    printed = capsys.readouterr().out
    for shown in ("( listening )", "( thinking… )", "[ ✋ I have a thought ]", "( speaking )", "( nods )",
                  "( looking 40° to the left )", "( looking 40° to the right )", "( looking straight ahead )",
                  "recording the transcript, no audio", "( not recording )", f"[Kairos says] {LINE}"):
        assert shown in printed, shown
    assert 'Look for: this terminal prints "[ ✋ I have a thought ]".' in out
    assert check.steps["stop"].detail.startswith("say() came back 0.0 s after stop_speaking()")
