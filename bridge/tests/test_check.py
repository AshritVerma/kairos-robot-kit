"""The body check (kairos_bridge.check): every step against stand-in bodies that behave well or
badly, a person's answers, the report, and the command itself against the DIY body's simulator
and on a terminal."""

import asyncio
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from bodies_helpers import bind_any_async

from kairos_bridge import Body, Cue
from kairos_bridge import check as check_module
from kairos_bridge.adapters import KINDS, body_class
from kairos_bridge.adapters.fake import FakeBody
from kairos_bridge.check import GENERIC, LONG_LINE, STEPS, Check, Terminal, chime, level, parse_args, scrub
from kairos_bridge.diy_sim import DiySimulator
from synth import pcm, voice

BRIDGE = Path(__file__).resolve().parents[1]
LINE = "Hi there."  # two words: a body that takes 0.4 s over it is speaking at a believable pace


class Robot(FakeBody):
    """A body that does everything properly: it takes time to speak, stops when told, turns, and has a button."""

    name = "robot"
    looks = {"hand": "its light is amber and its arm is up", "controls": "press the button on its back"}

    def __init__(self, speak_s: float = 0.4, **kw):
        super().__init__(speak_s=speak_s, **kw)
        self.shown: list[Cue] = []
        self.looked: list = []
        self.bridge = None
        self._stop = asyncio.Event()

    def attach(self, bridge) -> None:
        self.bridge = bridge
        self.events.append("attach")

    async def show(self, cue: Cue) -> None:
        self.shown.append(cue)
        await super().show(cue)

    async def _sound(self, seconds: float) -> None:
        self._stop = asyncio.Event()
        try:
            await asyncio.wait_for(self._stop.wait(), seconds)
        except asyncio.TimeoutError:
            pass

    async def say(self, text: str, on_start=None) -> None:
        if on_start:
            on_start(time.time())
        self.said.append(text)
        await self._sound(self.speak_s if text == LINE else 30.0)  # the long line runs until it is cut off

    async def play(self, pcm, rate: int, on_start=None) -> None:
        if on_start:
            on_start(time.time())
        data = b"".join(pcm)
        self.played.append(len(data))
        await self._sound(len(data) / (2 * rate))

    async def stop_speaking(self) -> None:
        self.events.append("stop_speaking")
        self._stop.set()

    async def look_at(self, azimuth_deg) -> None:
        self.looked.append(azimuth_deg)


def answers(*replies):
    """An `ask` that gives these answers in turn (then Enter), and keeps the questions."""
    queue, asked = list(replies), []

    def ask(prompt: str) -> str:
        asked.append(prompt.strip())
        reply = queue.pop(0) if queue else ""
        if isinstance(reply, BaseException):
            raise reply
        return reply

    ask.asked = asked
    return ask


def quick(body, **kw) -> tuple[Check, list[str]]:
    out: list[str] = []
    options = {"pause_s": 0, "line": LINE, "mic_seconds": 0.35, "stop_after_s": 0.15, "controls_wait_s": 0.3,
               "timeout_s": 2.0, "out": out.append, **kw}
    return Check(body, **options), out


def statuses(check: Check) -> dict[str, str]:
    return {name: check.steps[name].status for name in check.chosen}


# ── Every step ──────────────────────────────────────────────────────────


async def test_every_step_runs_in_order_and_the_body_is_left_at_rest():
    body = Robot(mic_audio=pcm(voice("A", 1.0, seed=3)), mic_pace=0.1)
    check, out = quick(body)
    steps = await check.run()
    assert [s.name for s in steps] == list(STEPS)
    assert statuses(check) == {
        "connect": "ok", "listening": "ran", "thinking": "ran", "hand": "ran", "remind": "ran", "speaking": "ran",
        "say": "ran", "stop": "ran", "play": "ran", "nod": "ran", "look": "ran", "recording": "ran", "mic": "ran",
        "controls": "skipped", "close": "ok"}, check.report()
    assert body.events[:2] == ["attach", "connect"] and body.events[-1] == "close"  # attached before it connects
    assert body.shown[:5] == [Cue.LISTENING, Cue.THINKING, Cue.HAND_RAISED, Cue.SPEAKING, Cue.LISTENING]
    assert "remind" in body.events and "acknowledge" in body.events
    assert body.said == [LINE, LONG_LINE] and body.events.count("stop_speaking") == 1
    assert body.played == [len(chime())]
    assert body.looked == [40.0, -40.0, None]
    assert body.recording == [True, False]
    assert not check.problems
    assert check.steps["say"].detail == "2 words in 0.4 s"
    assert check.steps["stop"].detail.startswith("say() came back 0.0 s after stop_speaking()")
    assert "loudest -" in check.steps["mic"].detail and "16 kHz" in check.steps["mic"].detail
    assert check.steps["controls"].detail == "needs someone to press it"
    text = "\n".join(out)
    assert "[1/15] Connecting" in text and "[15/15] Back to rest" in text and "✓ at rest" in text
    assert "Look for: its light is amber and its arm is up." in text  # the body's own words
    assert f"Look for: {GENERIC['thinking']}." in text  # and the general ones where it has none
    assert "to ITS left" in text and "→ recording on" in text


async def test_what_a_plain_body_lacks_is_said_not_failed():
    class Plain(Body):  # only what a body must have
        name = "plain"
        has_own_voice = False

        async def show(self, cue):
            pass

    check, _ = quick(Plain())
    await check.run()
    got = statuses(check)
    assert {got[s] for s in ("say", "stop", "play", "nod", "look", "recording", "mic", "controls")} == {"absent"}
    assert got["remind"] == "ran" and not check.problems  # the default reminder shows the hand again
    report = check.report()
    assert "no voice of its own: run the bridge with --voice agent" in report
    assert "described:  no" in report and "not on this body: the body has no such thing" in report


# ── A person's answers ──────────────────────────────────────────────────


async def test_a_person_confirms_denies_repeats_or_cannot_tell():
    body = Robot()
    ask = answers("y", "", "a", "yes", "n", "nothing moved", "u", "maybe", "y")
    check, out = quick(body, ask=ask, only=["listening", "thinking", "hand", "remind", "speaking", "say"])
    await check.run()
    assert statuses(check) == {"connect": "ok", "listening": "ok", "thinking": "ok", "hand": "ok", "remind": "no",
                               "speaking": "ran", "say": "ok", "close": "ok"}
    assert body.shown.count(Cue.HAND_RAISED) == 2  # "a": the step ran again
    assert check.steps["remind"].note == "nothing moved" and check.steps["speaking"].note == "couldn't tell"
    assert [s.name for s in check.problems] == ["remind"]
    assert any("y: yes   n: no   a: do it again" in line for line in out)  # "maybe" isn't an answer
    assert ask.asked[0].startswith("Did you see that? [Y]es / [n]o / [a]gain / [u]nsure")
    assert "Did you hear the whole line?" in ask.asked[-1]
    report = check.report()
    assert "NOT SEEN          remind     they said: 'nothing moved'" in report
    assert "a person answered after each step" in report
    assert "8 steps: 6 ok, 1 NOT SEEN, 1 accepted." in report


async def test_when_the_answers_run_out_the_check_finishes_without_asking():
    body = Robot()
    check, out = quick(body, ask=answers("y", EOFError()), only=["listening", "thinking", "hand"])
    await check.run()
    assert statuses(check) == {"connect": "ok", "listening": "ok", "thinking": "ran", "hand": "ran", "close": "ok"}
    assert any("no more answers" in line for line in out) and body.events[-1] == "close"


# ── What a body refuses ─────────────────────────────────────────────────


async def test_a_refusal_is_reported_and_the_rest_still_runs():
    class Broken(Robot):
        async def acknowledge(self):
            raise RuntimeError("/furhat/gesture: HTTP 404 from http://example.org:54321/furhat/gesture (192.168.1.20)")

        async def show_recording(self, on):
            await asyncio.sleep(60)

    body = Broken()
    check, out = quick(body, timeout_s=0.2, options={"host": "192.168.1.20"})
    await check.run()
    got = statuses(check)
    assert got["nod"] == "failed" and got["recording"] == "failed" and got["look"] == "ran" and got["close"] == "ok"
    assert [s.name for s in check.problems] == ["nod", "recording"]
    assert any("✗ acknowledge(): RuntimeError: /furhat/gesture: HTTP 404" in line for line in out)
    report = check.report()
    assert ("FAILED            nod        acknowledge(): RuntimeError: /furhat/gesture: HTTP 404 from "
            "http://<host>:54321/furhat/gesture (<hidden>)") in report
    assert "FAILED            recording  show_recording(True): no answer within 0 s" in report
    assert "192.168" not in report and "example.org" not in report and "host=<set>" in report
    assert "FAILED: the body refused the command or never answered" in report


async def test_a_body_that_cannot_be_reached():
    class Away(Robot):
        async def connect(self):
            raise SystemExit("Can't reach Furhat's Remote API at ws://10.0.0.7:54321 (timed out). Is the Remote API "
                             "skill running?")

    body = Away()
    check, out = quick(body)
    await check.run()
    got = statuses(check)
    assert got["connect"] == "failed" and set(got.values()) == {"failed", "skipped"}
    assert "close" not in body.events and body.shown == []  # nothing is asked of a body that isn't there
    report = check.report()
    assert "Is the Remote API skill running?" in report and "10.0.0.7" not in report and "ws://<host>:54321" in report
    assert "listening  it never connected" in report


async def test_a_body_that_ends_the_program_mid_check_only_fails_that_step():
    class Quits(Robot):  # the kit's adapters stop the bridge with SystemExit; here, wherever a step runs in a task
        async def say(self, text, on_start=None):
            raise SystemExit("Lost the connection to the robot.")

        async def mic(self):
            raise SystemExit("Its microphone needs the robot's SDK.")
            yield b""  # pragma: no cover

    body = Quits()
    check, _ = quick(body, only=["say", "stop", "mic", "nod"])
    await check.run()
    got = statuses(check)
    assert (got["say"], got["stop"], got["mic"], got["nod"], got["close"]) == ("failed", "failed", "failed", "ran", "ok")
    assert check.steps["say"].detail == "say(): Lost the connection to the robot."
    assert check.steps["stop"].detail == "say(): Lost the connection to the robot."
    assert check.steps["mic"].detail == "mic(): Its microphone needs the robot's SDK."
    assert body.events[-1] == "close"


# ── What the check measures itself ──────────────────────────────────────


async def test_a_line_that_comes_back_at_once_or_without_on_start_is_flagged():
    class Hasty(Robot):
        async def say(self, text, on_start=None):
            self.said.append(text)  # no on_start, and back before anyone could have said it

    check, out = quick(Hasty(), only=["say"], line="Hello. This is a test of my voice. Can you hear me?")
    await check.run()
    step = check.steps["say"]
    assert step.status == "warn" and step.detail.startswith("12 words in 0.0 s; say() came back before a robot could")
    assert "on_start was never called" in step.detail and not check.problems

    heard, _ = quick(Hasty(), only=["say"], ask=answers("y"))
    await heard.run()
    assert heard.steps["say"].status == "warn"  # hearing it doesn't clear what the check found
    unheard, _ = quick(Hasty(), only=["say"], ask=answers("n", "silence"))
    await unheard.run()
    assert unheard.steps["say"].status == "no" and unheard.steps["say"].note == "silence"


async def test_sound_that_comes_back_before_it_could_have_played_is_flagged():
    check, _ = quick(FakeBody(speak_s=0.0), only=["play"])
    await check.run()
    assert check.steps["play"].status == "warn" and "play() came back before the sound could have ended" in check.steps["play"].detail
    steady, _ = quick(Robot(), only=["play"])
    await steady.run()
    assert steady.steps["play"].status == "ran" and steady.steps["play"].detail == "0.9 s of sound in 0.9 s"


async def test_cutting_a_line_off(monkeypatch):
    class Deaf(Robot):  # hears "stop" and carries on a while
        async def stop_speaking(self):
            self.events.append("stop_speaking")
            asyncio.get_running_loop().call_later(0.4, self._stop.set)

    monkeypatch.setattr(check_module, "STOP_SLOW_S", 0.2)
    slow, _ = quick(Deaf(), only=["stop"])
    await slow.run()
    assert slow.steps["stop"].status == "warn"
    assert "say() came back 0.4 s after stop_speaking(): until it does, the bridge can't start the next line" in slow.steps["stop"].detail

    class Stuck(Robot):  # never stops
        async def stop_speaking(self):
            self.events.append("stop_speaking")

    stuck, _ = quick(Stuck(), only=["stop"], timeout_s=0.3)
    await stuck.run()
    assert stuck.steps["stop"].status == "failed" and "still running 0 s after stop_speaking()" in stuck.steps["stop"].detail

    short, out = quick(FakeBody(speak_s=0.01), only=["stop"], ask=answers("y"))
    await short.run()  # the line was over before it could be cut: nothing to ask about
    assert short.steps["stop"].status == "warn" and "nothing to cut off" in short.steps["stop"].detail
    assert not any("Did it stop" in q for q in short.ask.asked)

    class Unstoppable(FakeBody):
        stop_speaking = Body.stop_speaking

    never, _ = quick(Unstoppable(), only=["stop"])
    await never.run()
    assert never.steps["stop"].status == "absent" and "a line always runs to its end" in never.steps["stop"].detail


async def test_the_microphone(monkeypatch):
    loud, _ = quick(Robot(mic_audio=pcm(voice("B", 1.0, seed=5))), only=["mic"], ask=answers())
    await loud.run()
    assert loud.steps["mic"].status == "ok" and "in pieces of about 100 ms" in loud.steps["mic"].detail

    silent, out = quick(Robot(), only=["mic"])
    await silent.run()
    assert silent.steps["mic"].status == "warn" and "only silence arrived: is it muted?" in silent.steps["mic"].detail
    assert any("Say a few words toward it" in line for line in out)

    slow, _ = quick(Robot(mic_pace=0.25), only=["mic"], mic_seconds=0.6)  # 100 ms of audio every 250 ms
    await slow.run()
    assert slow.steps["mic"].status == "warn" and "that is not real time: is mic_rate (16000)" in slow.steps["mic"].detail

    class Mute(Robot):
        async def mic(self):
            await asyncio.sleep(60)
            yield b""

    monkeypatch.setattr(check_module, "MIC_FIRST_S", 0.3)
    mute, _ = quick(Mute(), only=["mic"], mic_seconds=0.2)
    await mute.run()
    assert mute.steps["mic"].status == "failed" and mute.steps["mic"].detail == "mic(): no audio arrived in 0.3 s"

    class NoDriver(Robot):
        async def mic(self):
            raise NotImplementedError("the laptop microphone needs `pip install sounddevice` (and PortAudio)")
            yield b""  # pragma: no cover

    missing, _ = quick(NoDriver(), only=["mic"])
    await missing.run()
    assert missing.steps["mic"].status == "absent" and "pip install sounddevice" in missing.steps["mic"].detail

    class Unplugged(Robot):
        async def mic(self):
            raise OSError("device unplugged")
            yield b""  # pragma: no cover

    gone, _ = quick(Unplugged(), only=["mic"])
    await gone.run()
    assert gone.steps["mic"].status == "failed" and gone.steps["mic"].detail == "mic(): OSError: device unplugged"


async def test_its_own_button():
    body = Robot()
    check, out = quick(body, only=["controls"], ask=answers(), controls_wait_s=3.0)

    async def press():
        while body.bridge is None or not any("Now press the button on its back" in line for line in out):
            await asyncio.sleep(0.01)
        await body.bridge.call_on()

    presser = asyncio.create_task(press())
    await check.run()
    await presser
    assert check.steps["controls"].status == "ok" and "the call-on arrived after" in check.steps["controls"].detail

    nobody, _ = quick(Robot(), only=["controls"], ask=answers())
    await nobody.run()
    assert nobody.steps["controls"].status == "no" and nobody.steps["controls"].detail == "no call-on arrived in 0.3 s"
    assert [s.name for s in nobody.problems] == ["controls"]


async def test_an_interrupted_check_still_puts_the_body_back():
    body = Robot()

    def interrupt(prompt):
        raise KeyboardInterrupt

    check, _ = quick(body, ask=interrupt, only=["hand"])
    with pytest.raises(KeyboardInterrupt):
        await check.run()
    assert body.shown[-1] == Cue.HAND_RAISED and body.events[-1] == "close"


# ── Choosing steps, the report, the helpers ─────────────────────────────


async def test_only_and_skip_choose_the_steps():
    check, _ = quick(Robot(), only=["hand", "nod"])
    assert check.chosen == ["connect", "hand", "nod", "close"]  # it always connects, and always goes back to rest
    quiet, _ = quick(Robot(), skip=["say", "stop", "play"])
    await quiet.run()
    assert quiet.body.said == [] and quiet.body.played == []
    report = quiet.report()
    assert "\naccepted          hand" in report and "say " not in report and "12 steps:" in report


async def test_the_report_names_no_address_and_no_one():
    class Chatty(Robot):
        async def acknowledge(self):
            raise RuntimeError(f"can't open {Path.home()}/models/voice.onnx on robot.local (192.168.4.21)")

    check, _ = quick(Chatty(), only=["nod"], options={
        "host": "robot.local", "mirror_gaze": "1", "serial": "/dev/cu.usbserial-0001", "voice": "Bianca",
        "output_device": "Sam's AirPods", "pubsub_url": "ws://10.1.2.3/pubsub"})
    await check.run()
    report = check.report()
    assert "options: host=<set>, mirror_gaze=1, serial=<set>, voice=Bianca, output_device=<set>, pubsub_url=<set>" in report
    for private in ("robot.local", "192.168.4.21", str(Path.home()), "AirPods", "10.1.2.3", "usbserial"):
        assert private not in report, private
    assert "can't open ~/models/voice.onnx on <hidden> (<address>)" in report
    assert report.splitlines()[0] == "=== kairos-check report ===" and "kit:        kairos-bridge" in report
    assert "computer:   " in report and "Python " in report


def test_scrubbing_and_levels():
    assert scrub("Can't reach Misty at http://misty.example.com:8080/api (refused)") == "Can't reach Misty at http://<host>:8080/api (refused)"
    assert scrub("tcp://192.168.1.9:9559 and 10.0.0.1\n again") == "tcp://<host>:9559 and <address> again"
    assert scrub("nao.local said no", private=("nao.local",)) == "<hidden> said no"
    assert scrub("version 1.2.3 of 4") == "version 1.2.3 of 4"  # not an address
    notes = chime()
    peak, rms = level(notes)
    assert len(notes) == 2 * int(16000 * (0.28 + 0.5) + 1600) and 8000 < peak <= 9000 and 3000 < rms < 7000
    assert level(b"") == (0, 0.0) and level(bytes(3200)) == (0, 0.0)


def test_every_body_describes_steps_the_check_has():
    for kind in KINDS:
        looks = body_class(kind).looks
        assert set(looks) <= set(GENERIC), (kind, set(looks) - set(GENERIC))
        assert all(isinstance(text, str) and text and not text.endswith(".") for text in looks.values()), kind
    for kind in ("laptop", "jibo", "furhat", "misty", "nao", "pepper", "reachy-mini", "diy", "ros2"):
        assert {"listening", "thinking", "hand", "speaking", "remind", "nod", "look", "voice"} <= set(body_class(kind).looks), kind


def test_the_command_line_options():
    args = parse_args(["--body", "misty", "--host", "192.168.1.20", "--opt", "hand=left", "--only", "hand, nod", "--skip", "say"])
    assert (args.body, args.host, args.opt, args.only, args.skip, args.yes) == ("misty", "192.168.1.20", ["hand=left"], ["hand", "nod"], ["say"], False)
    with pytest.raises(SystemExit):
        parse_args(["--only", "wave"])


# ── The command ─────────────────────────────────────────────────────────


def run_check(*args, **kw):
    return subprocess.run([sys.executable, "-m", "kairos_bridge.check", *args], cwd=BRIDGE, capture_output=True,
                          text=True, timeout=90, **kw)


async def test_the_command_checks_the_diy_body(tmp_path):
    sim = DiySimulator()
    server = await bind_any_async(lambda port: sim.serve_tcp("127.0.0.1", port))
    port = server.sockets[0].getsockname()[1]
    report = tmp_path / "diy.txt"
    try:
        done = await asyncio.to_thread(
            run_check, "--body", "diy", "--host", "127.0.0.1", "--opt", f"tcp_port={port}", "--yes", "--pause", "0",
            "--skip", "say,stop,play,mic", "--report", str(report))
    finally:
        await sim.close()
    assert done.returncode == 0, done.stdout + done.stderr
    seen = sim.state.commands
    for command in ("hello", "cue thinking", "cue hand", "remind", "cue speaking", "nod", "look 40", "look -40",
                    "look rest", "rec 1", "rec 0"):
        assert command in seen, (command, seen)
    assert seen.index("cue hand") < seen.index("remind") < seen.index("nod") < seen.index("look 40") < seen.index("rec 1")
    assert (sim.state.cue, sim.state.recording, sim.state.look) == ("listening", False, None)  # left at rest
    text = report.read_text()
    assert "body:       diy (DiyBody), options: host=<set>, tcp_port=" in text and "127.0.0.1" not in text
    assert "ok                connect" in text and "it answers 'OK KAIROS 1'" in text
    assert "accepted          recording" in text and "skipped           controls   needs someone to press it" in text
    assert "Look for: the ring is amber and the flag is up." in done.stdout
    assert "no terminal to ask at" not in done.stdout and "The report holds no addresses or names" in done.stdout


def test_the_command_fails_when_the_body_is_not_there():
    done = run_check("--body", "diy", "--host", "127.0.0.1", "--opt", "tcp_port=9", "--yes", "--pause", "0")
    assert done.returncode == 1
    assert "✗ connect(): Can't reach the DIY body at 127.0.0.1:9" in done.stdout
    assert "FAILED            connect    connect(): Can't reach the DIY body at <hidden>:9" in done.stdout
    assert "listening  it never connected" in done.stdout
    assert "To look into: connect (FAILED)" in done.stdout


@pytest.mark.skipif(os.name != "posix", reason="pseudo-terminals are POSIX")
def test_the_command_asks_on_a_terminal():
    import pty
    import select

    def on_terminal(replies: list[tuple[str, bytes]], *args):
        """Run the command on a pseudo-terminal, typing each reply when its question shows."""
        master, slave = pty.openpty()
        proc = subprocess.Popen([sys.executable, "-m", "kairos_bridge.check", *args], cwd=BRIDGE, stdin=slave,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        os.close(slave)
        out, pending, deadline = "", list(replies), time.monotonic() + 60
        try:
            while time.monotonic() < deadline:
                ready, _, _ = select.select([proc.stdout], [], [], 0.2)
                if ready:
                    data = os.read(proc.stdout.fileno(), 4096)
                    if not data:
                        break
                    out += data.decode()
                if pending and pending[0][0] in out:
                    os.write(master, pending.pop(0)[1])
            proc.wait(timeout=10)
        finally:
            proc.kill()
            os.close(master)
        return proc.returncode, out

    start = ("Press Enter to start", b"\n")
    code, out = on_terminal([start, ("Did you see that?", b"y\n")], "--body", "fake", "--only", "hand", "--pause", "0")
    assert code == 0, out
    assert "Did you see that? [Y]es / [n]o / [a]gain / [u]nsure:" in out
    assert "ok                hand" in out and "a person answered after each step" in out

    code, out = on_terminal([start, ("Did you see that?", b"n\n"), ("What happened instead?", b"the ring stayed dark\n")],
                            "--body", "fake", "--only", "hand", "--pause", "0")
    assert code == 1, out
    assert "NOT SEEN          hand       they said: 'the ring stayed dark'" in out and "To look into: hand (NOT SEEN)" in out


@pytest.mark.skipif(os.name != "posix", reason="pseudo-terminals and signals are POSIX")
async def test_a_check_that_loses_its_terminal_or_is_told_to_end_still_puts_the_body_back():
    import pty
    import select
    import signal

    class OnTerminal:
        """The command checking the DIY simulator's hand, on a pseudo-terminal, up to its first question."""

        async def start(self):
            self.sim = DiySimulator()
            server = await bind_any_async(lambda port: self.sim.serve_tcp("127.0.0.1", port))
            self.master, slave = pty.openpty()
            self.proc = subprocess.Popen(
                [sys.executable, "-m", "kairos_bridge.check", "--body", "diy", "--host", "127.0.0.1", "--opt",
                 f"tcp_port={server.sockets[0].getsockname()[1]}", "--only", "hand", "--pause", "0"],
                cwd=BRIDGE, stdin=slave, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            os.close(slave)
            self.out = ""
            await self.until("Press Enter to start")
            os.write(self.master, b"\n")
            await self.until("Did you see that?")  # the hand is up, and it waits for an answer
            assert self.sim.state.cue == "hand"
            return self

        async def until(self, text: str) -> None:
            deadline = time.monotonic() + 30
            while text not in self.out:
                assert time.monotonic() < deadline, f"never saw {text!r} in: {self.out}"
                ready, _, _ = await asyncio.to_thread(select.select, [self.proc.stdout], [], [], 0.2)
                if ready:
                    self.out += os.read(self.proc.stdout.fileno(), 4096).decode()

        async def end(self) -> str:
            rest, _ = await asyncio.to_thread(self.proc.communicate, None, 30)
            return self.out + rest.decode()

        async def close(self) -> None:
            self.proc.kill()
            if self.master is not None:
                os.close(self.master)
            await self.sim.close()

    # The terminal goes away (a closed window, a dropped connection): no answer will come, so it finishes.
    run = await OnTerminal().start()
    try:
        os.close(run.master)
        run.master = None
        out = await run.end()
        assert run.proc.returncode == 0 and "no more answers" in out and "accepted          hand" in out, out
        assert (run.sim.state.cue, run.sim.state.commands[-1]) == ("listening", "look rest")  # back at rest
    finally:
        await run.close()

    # Told to end while the hand is up (`kill`, a closed session): it stops as Ctrl-C would.
    run = await OnTerminal().start()
    try:
        run.proc.send_signal(signal.SIGTERM)
        out = await run.end()
        assert run.proc.returncode == 130 and "stopped; the body is back at rest" in out, out
        assert "=== kairos-check report ===" in out and "ok                connect" in out
        assert (run.sim.state.cue, run.sim.state.commands[-1]) == ("listening", "look rest")
    finally:
        await run.close()


@pytest.mark.skipif(os.name != "posix", reason="uses a pipe as the terminal")
async def test_a_key_pressed_before_the_question_is_not_an_answer(monkeypatch, capsys):
    read_end, write_end = os.pipe()
    monkeypatch.setattr(sys, "stdin", os.fdopen(read_end))
    terminal = Terminal()
    os.write(write_end, b"\n\n")  # impatient Enters while a step is still running
    await asyncio.sleep(0.2)
    asking = asyncio.create_task(terminal.ask("Did you see that? "))
    await asyncio.sleep(0.2)
    assert not asking.done()  # they answered nothing
    os.write(write_end, b"n\r\n")
    assert await asyncio.wait_for(asking, 3) == "n"
    os.close(write_end)  # the terminal goes away: no more answers
    with pytest.raises(EOFError):
        await asyncio.wait_for(terminal.ask("And this? "), 3)
    assert "Did you see that? " in capsys.readouterr().out
