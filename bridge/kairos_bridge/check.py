"""Check a body without a brain.

    kairos-check --body furhat --host 192.168.1.20
    kairos-check --body nao --host nao.local --opt hand=left --report nao.txt
    kairos-check --body diy --opt serial=/dev/ttyUSB0 --only hand,nod,look
    kairos-check --body laptop --yes        # ask nothing; say what the body accepted

(or `python -m kairos_bridge.check`). It walks one body through everything the
bridge will ask of it, a step at a time: each cue, a reminder, a line in its own
voice, cutting a line off, a chime along the path Kairos's synthesized voice
takes, a nod, a turn each way, the recording sign, its microphone and its own
button. Before each step it says what to look for on that body, and after it
asks whether that happened. It needs no brain, API key or discussion, so a robot
can be checked as soon as it is on the network.

It ends with a short report: what you confirmed, what you didn't see, what the
body refused (with its error), and what the check measured itself (how long a
line took, whether it stopped when told to, what the microphone picked up). The
report leaves out addresses and names, so it can be passed on as it is.

From Python, for a body of your own:

    from kairos_bridge.check import Check
    check = Check(MyRobot())          # ask=None: run every step, ask nothing
    await check.run()
    print(check.report())
"""

from __future__ import annotations

import argparse
import asyncio
import inspect
import math
import platform
import re
import signal
import socket
import statistics
import subprocess
import sys
import threading
import time
from array import array
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable, Optional, Union

from .adapters import BODIES
from .body import Body, Cue
from .cli_bodies import build_body, parse_opts

#: The steps, in the order they run.
STEPS = ("connect", "listening", "thinking", "hand", "remind", "speaking", "say", "stop", "play", "nod", "look",
         "recording", "mic", "controls", "close")
TITLES = {
    "connect": "Connecting",
    "listening": "Listening: its resting look",
    "thinking": "Thinking: working on an answer someone asked for",
    "hand": "Hand up: it has something to add, and waits",
    "remind": "A reminder that the hand is still up",
    "speaking": "Speaking: the look it has while it talks",
    "say": "A line in its own voice",
    "stop": "Cutting a line off",
    "play": "A chime through its speaker, the way Kairos's synthesized voice would come",
    "nod": "A silent nod",
    "look": "Turning toward a speaker",
    "recording": "The sign that the session is recorded",
    "mic": "Its microphone",
    "controls": "Its own control for calling on it",
    "close": "Back to rest",
}
#: What to look for when a body doesn't say (Body.looks).
GENERIC = {
    "listening": "nothing lit and nothing raised",
    "thinking": "a signal that it is working (blue, on the kit's bodies)",
    "hand": "a signal that stays up and can be seen across the room (amber, with something raised, on the kit's bodies)",
    "speaking": "a signal that it is speaking (teal, on the kit's bodies)",
    "remind": "the hand-up signal again, a little more noticeable",
    "nod": "a short, quiet nod",
    "look": "it turns that way",
    "recording": "something that shows the session is recorded, then that it is not",
    "voice": "its voice",
    "controls": "use the body's own control for calling on it",
}
LINE = "Hello. This is a test of my voice. Can you hear me?"
LONG_LINE = ("I am going to keep talking so that you can tell whether I stop when I am told to. "
             "One, two, three, four, five, six, seven, eight, nine, ten, eleven, twelve.")
STOP_AFTER_S = 1.5  # how far into the long line it is cut off
STOP_SLOW_S = 2.0  # say() should be back this soon after stop_speaking()
MIC_FIRST_S = 5.0  # a microphone that has sent nothing by now isn't going to
WORDS_PER_S = 2.6  # about how fast a robot speaks
CHIME_RATE = 16000
LOOK_DEG = 40.0
#: Options whose values name a place or a person rather than a setting; the report says only that they are set.
PRIVATE_OPTIONS = {"host", "serial", "pubsub_url", "audio_host", "listen_url", "output_device", "description"}
#: Results a person should look into (the command then exits with 1).
PROBLEMS = ("failed", "no")
WORDS = {"ok": "ok", "ran": "accepted", "no": "NOT SEEN", "failed": "FAILED",
         "warn": "look at this", "absent": "not on this body", "skipped": "skipped"}
#: What each result means, for whoever reads a report cold.
MEANS = {
    "ok": "it worked (a person saw or heard it, where there is something to see or hear)",
    "accepted": "the body took the command; nobody confirmed what it did",
    "NOT SEEN": "the body took the command, and the person did not see or hear it happen",
    "FAILED": "the body refused the command or never answered",
    "look at this": "it worked, and the check found something worth a look",
    "not on this body": "the body has no such thing",
    "skipped": "not run",
}

Ask = Callable[[str], Union[str, Awaitable[str]]]
NOTHING_TO_ASK = "nothing to ask"


@dataclass
class Step:
    """One step's result. `status`: ok (a person confirmed it), ran (the body accepted it; nobody
    was asked, or they couldn't tell), no (it ran, and the person didn't see it), failed (the body
    refused or didn't answer), warn (it worked, with something to look at), absent (this body has
    no such thing) or skipped."""

    name: str
    status: str = "skipped"
    detail: str = ""  # what the check measured, or the error
    note: str = ""  # what the person said happened


class _GaveUp(Exception):
    """A body ended the program: the kit's adapters raise SystemExit with a sentence saying why."""


async def _no_exit(awaitable):
    """`awaitable`, with a SystemExit from the body turned into an ordinary error. Inside a task
    (where older Pythons run anything given a time limit) a SystemExit would end the whole check."""
    try:
        return await awaitable
    except SystemExit as e:
        raise _GaveUp(str(e) or "the body gave up") from None


class _Listener:
    """Stands in for the Bridge a body is attached to: notes when the body's own controls are used."""

    def __init__(self):
        self.called_on = asyncio.Event()
        self.dismissed = asyncio.Event()

    async def call_on(self) -> None:
        self.called_on.set()

    async def dismiss(self) -> None:
        self.dismissed.set()


def overrides(body: Body, method: str) -> bool:
    """Whether this body does something of its own for an optional method (the base class does nothing)."""
    return getattr(type(body), method, None) is not getattr(Body, method)


def chime(rate: int = CHIME_RATE) -> bytes:
    """Two soft notes, 16-bit mono PCM: enough to hear that the speaker plays what it is sent."""
    out = array("h")
    for hz, seconds in ((659.3, 0.28), (880.0, 0.5)):
        n = int(rate * seconds)
        for i in range(n):
            fade = min(1.0, i / (0.02 * rate), (n - i) / (0.12 * rate))
            out.append(int(9000 * fade * math.sin(2 * math.pi * hz * i / rate)))
    out.extend([0] * (rate // 10))
    if sys.byteorder == "big":
        out.byteswap()
    return out.tobytes()


def level(pcm: bytes) -> tuple[int, float]:
    """(peak, rms) of 16-bit little-endian mono PCM, in sample units."""
    samples = array("h")
    samples.frombytes(pcm[: len(pcm) // 2 * 2])
    if sys.byteorder == "big":
        samples.byteswap()
    if not samples:
        return 0, 0.0
    return max(abs(s) for s in samples), math.sqrt(sum(s * s for s in samples) / len(samples))


def dbfs(value: float) -> str:
    return "silence" if value < 1 else f"{20 * math.log10(value / 32768):.0f} dBFS"


def scrub(text: str, private: tuple[str, ...] = ()) -> str:
    """`text` without addresses or this computer's and user's names, for a report that gets passed on."""
    home = str(Path.home())
    for value, word in [*((p, "<hidden>") for p in private), (home, "~"), (socket.gethostname(), "<this computer>")]:
        if value and len(value) > 2:
            text = text.replace(value, word)
    text = re.sub(r"\b(\w+://)[^/\s:'\")]+", r"\1<host>", text)  # the host in a URL, whatever the scheme
    text = re.sub(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", "<address>", text)
    return re.sub(r"\s+", " ", text).strip()


def computer() -> str:
    """The operating system and Python, without the computer's name."""
    system = platform.system()
    if system == "Darwin":
        system = f"macOS {platform.mac_ver()[0]}".strip()
    elif system:
        system = f"{system} {platform.release()}".strip()
    return f"{system or 'unknown system'}, Python {platform.python_version()}"


def kit_version() -> str:
    """The package's version, with the commit when it runs from a checkout."""
    try:
        from importlib.metadata import version
        name = f"kairos-bridge {version('kairos-bridge')}"
    except Exception:  # noqa: BLE001 - not installed: run from the source folder
        name = "kairos-bridge (from source)"
    here = Path(__file__).resolve()

    def git(*args: str) -> str:
        try:
            done = subprocess.run(["git", *args], cwd=here.parent, timeout=3, capture_output=True, text=True)
            return done.stdout.strip()
        except (OSError, subprocess.SubprocessError):
            return ""

    top = git("rev-parse", "--show-toplevel")  # the kit's own checkout, not a project this happens to be installed inside
    if not top or (Path(top) / "bridge" / "kairos_bridge" / "check.py").resolve() != here:
        return name
    commit = git("rev-parse", "--short", "HEAD")
    return f"{name} (commit {commit})" if re.fullmatch(r"[0-9a-f]{6,40}", commit) else name


class Check:
    """Walks `body` through the steps. `ask(prompt)` returns what the person typed (a function or
    a coroutine function); with ask=None every step runs and nobody is asked. `out` prints a line."""

    def __init__(self, body: Body, *, ask: Optional[Ask] = None, out: Callable[[str], None] = print,
                 pause_s: float = 2.5, line: str = LINE, only=None, skip=(), mic_seconds: float = 3.0,
                 controls_wait_s: float = 15.0, timeout_s: float = 30.0, stop_after_s: float = STOP_AFTER_S,
                 options: Optional[dict] = None):
        self.body, self.ask, self.out = body, ask, out
        self.pause_s, self.line, self.mic_seconds = pause_s, line, mic_seconds
        self.controls_wait_s, self.timeout_s, self.stop_after_s = controls_wait_s, timeout_s, stop_after_s
        self.options = dict(options or {})
        chosen = [s for s in STEPS if (not only or s in only) and s not in skip]
        if chosen and "connect" not in chosen:
            chosen.insert(0, "connect")  # nothing runs on a body that isn't connected
        if chosen and "close" not in chosen:
            chosen.append("close")  # and it always goes back to rest
        self.chosen = chosen
        self.steps = {name: Step(name) for name in STEPS}
        self.asked = ask is not None
        self.listener = _Listener()
        self.cue: Optional[Cue] = None
        self.connected = False
        self.started: Optional[float] = None

    # ── Talking with the person ─────────────────────────────────────────

    def _looks(self, key: str) -> str:
        return (getattr(self.body, "looks", None) or {}).get(key) or GENERIC[key]

    async def _ask(self, prompt: str) -> str:
        try:
            answer = self.ask(prompt)
            return (await answer if inspect.isawaitable(answer) else answer) or ""
        except EOFError:
            self.ask = None
            self.out("    (no more answers: finishing without asking)")
            return ""

    async def _confirm(self, step: Step, question: str) -> str:
        """What the person says: ok, no, again, or ran (couldn't tell, or nobody to ask)."""
        while self.ask is not None:
            answer = (await self._ask(f"    {question} [Y]es / [n]o / [a]gain / [u]nsure: ")).strip().lower()
            if self.ask is None:
                break
            if answer in ("", "y", "yes"):
                return "ok"
            if answer in ("n", "no"):
                step.note = (await self._ask("    What happened instead? (Enter to leave it out) ")).strip()
                return "no"
            if answer in ("a", "again"):
                return "again"
            if answer in ("u", "unsure", "s", "skip", "?"):
                step.note = "couldn't tell"
                return "ran"
            self.out("    y: yes   n: no   a: do it again   u: couldn't tell")
        return "ran"

    async def _hold(self, seconds: Optional[float] = None) -> None:
        await asyncio.sleep(self.pause_s if seconds is None else seconds)

    # ── Calling the body ────────────────────────────────────────────────

    async def _call(self, step: Step, what: str, awaitable, timeout: Optional[float] = None) -> bool:
        """One call on the body. False, with the step marked failed, if it raised or never answered."""
        limit = timeout or self.timeout_s
        try:
            await asyncio.wait_for(_no_exit(awaitable), limit)
            return True
        except asyncio.TimeoutError:
            problem = f"no answer within {limit:.0f} s"
        except _GaveUp as e:  # the adapters stop the bridge this way, with a sentence saying why
            problem = str(e)
        except Exception as e:  # noqa: BLE001 - whatever the robot's API raised is the finding
            problem = f"{type(e).__name__}: {e}"
        step.status, step.detail = "failed", f"{what}: {problem}"
        self.out(f"    ✗ {what}: {problem}")
        return False

    async def _show(self, step: Step, cue: Cue) -> bool:
        if not await self._call(step, f"show({cue.value})", self.body.show(cue)):
            return False
        self.cue = cue
        return True

    async def _judged(self, step: Step, expect: str, action: Callable[[Step], Awaitable[object]],
                      question: str = "Did you see that?") -> None:
        """A step a person judges: say what to expect, do it, ask; again if they ask for it.
        `action` returns False if the body failed (the step is then marked), NOTHING_TO_ASK if
        it settled the step itself, anything else to have the person asked."""
        while True:
            self.out(f"    {expect}")
            step.status, step.detail, step.note = "skipped", "", ""
            done = await action(step)
            if done is False or done is NOTHING_TO_ASK:
                return
            answer = await self._confirm(step, question)
            if answer != "again":
                if step.status != "warn" or answer == "no":  # what the check found stays, unless it wasn't seen at all
                    step.status = answer
                return

    def _look_for(self, key: str) -> str:
        return f"Look for: {self._looks(key)}."

    # ── The steps ───────────────────────────────────────────────────────

    async def _connect(self, step: Step) -> None:
        self.body.attach(self.listener)
        t0 = time.monotonic()
        if await self._call(step, "connect()", self.body.connect()):
            self.connected = True
            step.status, step.detail = "ok", f"{time.monotonic() - t0:.1f} s"
            version = getattr(self.body, "version", None)
            if isinstance(version, str) and version:
                step.detail += f"; it answers {scrub(version)!r}"

    def _cue_step(self, cue: Cue, key: str):
        async def run(step: Step) -> None:
            async def action(step: Step) -> bool:
                if not await self._show(step, cue):
                    return False
                await self._hold()
                return True
            await self._judged(step, self._look_for(key), action)
        return run

    async def _remind(self, step: Step) -> None:
        async def action(step: Step) -> bool:
            if self.cue != Cue.HAND_RAISED and not await self._show(step, Cue.HAND_RAISED):
                return False
            await self._hold(min(self.pause_s, 1.0))
            if not await self._call(step, "remind()", self.body.remind()):
                return False
            await self._hold()
            return True
        await self._judged(step, self._look_for("remind"), action)

    async def _timed_say(self, step: Step, text: str) -> Optional[tuple[float, bool]]:
        """Say `text`; (seconds it took, whether on_start was called), or None if it failed."""
        started: list[float] = []
        t0 = time.monotonic()
        expected = len(text.split()) / WORDS_PER_S
        saying = self.body.say(text, started.append)
        if not await self._call(step, "say()", saying, timeout=self.timeout_s + 3 * expected):
            return None
        return time.monotonic() - t0, bool(started)

    async def _say(self, step: Step) -> None:
        if not self.body.has_own_voice:
            step.status, step.detail = "absent", "no voice of its own: run the bridge with --voice agent"
            return

        async def action(step: Step) -> bool:
            self.out(f'    It says: "{self.line}"')
            if self.cue != Cue.SPEAKING and not await self._show(step, Cue.SPEAKING):
                return False
            timed = await self._timed_say(step, self.line)
            if timed is None:
                return False
            seconds, on_start = timed
            words = len(self.line.split())
            step.detail = f"{words} words in {seconds:.1f} s"
            problems = []
            if seconds < max(0.3, 0.25 * words / WORDS_PER_S):
                problems.append("say() came back before a robot could have said it: if it was still talking, the bridge "
                                "would open the microphone on its own voice. say() should return when the sound ends")
            if not on_start:
                problems.append("on_start was never called, so recorded runs won't know when its lines began")
            if problems:
                step.status, step.detail = "warn", f"{step.detail}; {'; '.join(problems)}"
                self.out(f"    ! {'; '.join(problems)}")
            return await self._show(step, Cue.LISTENING)
        await self._judged(step, f"Listen for: {self._looks('voice')}.", action, question="Did you hear the whole line?")

    async def _stop(self, step: Step) -> None:
        if not self.body.has_own_voice or not overrides(self.body, "stop_speaking"):
            step.status, step.detail = "absent", "it can't be cut off: a line always runs to its end"
            return

        async def action(step: Step):
            started: list[float] = []
            talking = asyncio.ensure_future(_no_exit(self.body.say(LONG_LINE, started.append)))
            done, _ = await asyncio.wait({talking}, timeout=self.stop_after_s)
            if done:
                if talking.exception() is not None:
                    return await self._call(step, "say()", talking)
                step.status, step.detail = "warn", (f"the long line was over within {self.stop_after_s:g} s, so there "
                                                     "was nothing to cut off")
                self.out(f"    ! {step.detail}")
                return NOTHING_TO_ASK
            t0 = time.monotonic()
            if not await self._call(step, "stop_speaking()", self.body.stop_speaking()):
                talking.cancel()
                return False
            done, _ = await asyncio.wait({talking}, timeout=self.timeout_s)
            after = time.monotonic() - t0
            if not done:
                talking.cancel()
                step.status, step.detail = "failed", f"say() was still running {after:.0f} s after stop_speaking()"
                self.out(f"    ✗ {step.detail}")
                return False
            if talking.exception() is not None:
                return await self._call(step, "say()", talking)
            step.detail = f"say() came back {after:.1f} s after stop_speaking()"
            if after > STOP_SLOW_S:
                step.status = "warn"
                step.detail += ": until it does, the bridge can't start the next line"
                self.out(f"    ! {step.detail}")
            return True
        await self._judged(step, f"It starts a long line and is told to stop after {self.stop_after_s:g} s. Listen for: "
                                 "it falls silent in the middle of the sentence.", action,
                           question="Did it stop in the middle of the line?")

    async def _play(self, step: Step) -> None:
        if not self.body.can_play_audio:
            step.status, step.detail = "absent", "it can't play audio, so --voice agent isn't for this body"
            return

        async def action(step: Step) -> bool:
            from .voice import frames
            pcm = chime()
            length = len(pcm) / (2 * CHIME_RATE)
            started: list[float] = []
            t0 = time.monotonic()
            if not await self._call(step, "play()", self.body.play(frames(pcm), CHIME_RATE, started.append),
                                    timeout=self.timeout_s + 3 * length):
                return False
            seconds = time.monotonic() - t0
            step.detail = f"{length:.1f} s of sound in {seconds:.1f} s"
            problems = []
            if seconds < 0.5 * length:
                problems.append("play() came back before the sound could have ended: the bridge would open the "
                                "microphone while it is still playing. play() should return when the sound ends")
            if not started:
                problems.append("on_start was never called, so recorded runs won't know when its lines began")
            if problems:
                step.status, step.detail = "warn", f"{step.detail}; {'; '.join(problems)}"
                self.out(f"    ! {'; '.join(problems)}")
            return True
        await self._judged(step, "Listen for: two soft notes, from the speaker its voice comes from.", action,
                           question="Did you hear two notes?")

    async def _nod(self, step: Step) -> None:
        if not overrides(self.body, "acknowledge"):
            step.status, step.detail = "absent", "it has no nod: --nod and the disclosure policy will show nothing on it"
            return

        async def action(step: Step) -> bool:
            if self.cue != Cue.LISTENING and not await self._show(step, Cue.LISTENING):
                return False
            if not await self._call(step, "acknowledge()", self.body.acknowledge()):
                return False
            await self._hold()
            return True
        await self._judged(step, self._look_for("nod"), action)

    async def _look(self, step: Step) -> None:
        if not overrides(self.body, "look_at"):
            step.status, step.detail = "absent", "it can't turn: --look-at will do nothing on it"
            return

        async def action(step: Step) -> bool:
            turns = ((LOOK_DEG, "to ITS left (your right, if it faces you)"),
                     (-LOOK_DEG, "to ITS right (your left, if it faces you)"), (None, "back to the middle"))
            for degrees, where in turns:
                self.out(f"    → {where}")
                if not await self._call(step, f"look_at({degrees})", self.body.look_at(degrees)):
                    return False
                await self._hold(max(1.0, self.pause_s * 0.6) if self.pause_s else 0)
            return True
        await self._judged(step, self._look_for("look"), action,
                           question="Did it turn to its left, then its right, then back?")

    async def _recording(self, step: Step) -> None:
        if not overrides(self.body, "show_recording"):
            step.status, step.detail = "absent", ("nothing on it shows recording: the bridge still says so aloud "
                                                   "once when a recorded session starts")
            return

        async def action(step: Step) -> bool:
            if self.cue != Cue.LISTENING and not await self._show(step, Cue.LISTENING):
                return False
            for on in (True, False):
                self.out(f"    → recording {'on' if on else 'off'}")
                if not await self._call(step, f"show_recording({on})", self.body.show_recording(on)):
                    return False
                await self._hold()
            return True
        await self._judged(step, self._look_for("recording"), action, question="Did the sign come on, then go off?")

    async def _mic(self, step: Step) -> None:
        try:
            source = self.body.mic()
        except NotImplementedError:
            source = None
        if source is None:
            step.status, step.detail = "absent", "no microphone of its own: the bridge listens through this computer's"
            return
        rate, wanted = self.body.mic_rate, self.mic_seconds
        self.out(f"    Say a few words toward it for {wanted:g} seconds, starting now…")
        chunks: list[bytes] = []
        stream = source.__aiter__()
        t0 = time.monotonic()
        problem = ""
        try:
            while time.monotonic() - t0 < wanted:
                left = max(0.05, wanted - (time.monotonic() - t0)) if chunks else max(MIC_FIRST_S, wanted)
                chunks.append(await asyncio.wait_for(_no_exit(stream.__anext__()), left))
        except asyncio.TimeoutError:
            if not chunks:
                problem = f"no audio arrived in {max(MIC_FIRST_S, wanted):g} s"
        except StopAsyncIteration:
            if not chunks:
                problem = "its microphone ended without sending anything"
        except NotImplementedError as e:  # raised on first use, e.g. sounddevice isn't installed
            step.status = "absent"
            step.detail = scrub(str(e)) or "no microphone of its own: the bridge listens through this computer's"
            return
        except _GaveUp as e:
            problem = str(e)
        except Exception as e:  # noqa: BLE001 - whatever the robot's API raised is the finding
            problem = f"{type(e).__name__}: {e}"
        finally:
            elapsed = time.monotonic() - t0
            close = getattr(stream, "aclose", None)
            if close is not None:
                try:
                    await asyncio.wait_for(close(), 5)
                except Exception:  # noqa: BLE001 - closing a microphone that already failed
                    pass
        if problem:
            step.status, step.detail = "failed", f"mic(): {problem}"
            self.out(f"    ✗ mic(): {problem}")
            return
        pcm = b"".join(chunks)
        heard = len(pcm) / (2 * rate)
        peak, rms = level(pcm)
        typical_ms = statistics.median(len(c) for c in chunks) / (2 * rate) * 1000
        step.detail = (f"{heard:.1f} s of {rate / 1000:g} kHz audio in {elapsed:.1f} s, in pieces of about "
                       f"{typical_ms:.0f} ms; loudest {dbfs(peak)}, average {dbfs(rms)}")
        notes = []
        if not 0.7 <= heard / max(elapsed, 0.1) <= 1.3:
            notes.append(f"that is not real time: is mic_rate ({rate}) what it really sends?")
        if peak == 0:
            notes.append("only silence arrived: is it muted?")
        elif peak < 100:  # about -50 dBFS
            notes.append("very quiet: nobody spoke, or it barely hears the room")
        elif peak >= 32700:
            notes.append("it clips: turn its microphone down if you can")
        if typical_ms > 400:
            notes.append("long pieces: 50 to 200 ms keeps the transcript in step")
        self.out(f"    {step.detail}")
        if notes:
            step.status, step.detail = "warn", f"{step.detail}; {'; '.join(notes)}"
            self.out(f"    ! {'; '.join(notes)}")
        else:
            step.status = "ok" if self.asked else "ran"

    async def _controls(self, step: Step) -> None:
        if not overrides(self.body, "attach"):
            step.status, step.detail = "absent", "no control of its own: call on it from the keyboard or the phone remote"
            return
        if self.ask is None:
            step.detail = "needs someone to press it"
            return
        self.listener.called_on.clear()
        self.out(f"    Now {self._looks('controls')} (waiting up to {self.controls_wait_s:g} s)…")
        t0 = time.monotonic()
        try:
            await asyncio.wait_for(self.listener.called_on.wait(), self.controls_wait_s)
        except asyncio.TimeoutError:
            step.status, step.detail = "no", f"no call-on arrived in {self.controls_wait_s:g} s"
            self.out(f"    ✗ {step.detail}")
            return
        step.status, step.detail = "ok", f"the call-on arrived after {time.monotonic() - t0:.1f} s"
        self.out(f"    ✓ {step.detail}")

    async def _close(self, step: Step) -> None:
        if await self._call(step, "close()", self.body.close()):
            step.status = "ok"

    # ── Running ─────────────────────────────────────────────────────────

    async def run(self) -> list[Step]:
        """Run the chosen steps and return every step's result. The body is put back to rest even
        if the check is interrupted."""
        runners = {
            "connect": self._connect, "listening": self._cue_step(Cue.LISTENING, "listening"),
            "thinking": self._cue_step(Cue.THINKING, "thinking"), "hand": self._cue_step(Cue.HAND_RAISED, "hand"),
            "remind": self._remind, "speaking": self._cue_step(Cue.SPEAKING, "speaking"), "say": self._say,
            "stop": self._stop, "play": self._play, "nod": self._nod, "look": self._look,
            "recording": self._recording, "mic": self._mic, "controls": self._controls, "close": self._close,
        }
        self.started = time.time()
        closed = False
        try:
            for n, name in enumerate(self.chosen, 1):
                step = self.steps[name]
                self.out(f"\n[{n}/{len(self.chosen)}] {TITLES[name]}")
                if name != "connect" and not self.connected:
                    step.detail = "it never connected"
                    continue
                await runners[name](step)
                closed = closed or name == "close"
                if name == "connect" and step.status == "ok":
                    self.out(f"    ✓ connected in {step.detail}")
                elif name == "close" and step.status == "ok":
                    self.out("    ✓ at rest")
                elif step.status == "ran" and name != "mic":
                    self.out("    · the body accepted it" + (f" ({step.note})" if step.note else ""))
                elif step.status == "absent":
                    self.out(f"    – not on this body: {step.detail}")
                elif step.status == "skipped" and step.detail:
                    self.out(f"    – skipped: {step.detail}")
        finally:
            if self.connected and not closed:  # interrupted: don't leave an arm up or a line running
                try:
                    await asyncio.wait_for(self.body.close(), 10)
                except BaseException:  # noqa: BLE001 - already on the way out
                    pass
        return list(self.steps.values())

    @property
    def problems(self) -> list[Step]:
        return [s for s in self.steps.values() if s.status in PROBLEMS]

    def report(self) -> str:
        """The results as plain text, without addresses or names."""
        private = tuple(str(v) for k, v in self.options.items() if k in PRIVATE_OPTIONS and v)
        shown = []
        for key, value in self.options.items():
            hidden = key in PRIVATE_OPTIONS or re.search(r"[/\\@:]", str(value)) is not None
            shown.append(f"{key}=<set>" if hidden else f"{key}={value}")
        when = time.strftime("%Y-%m-%d", time.localtime(self.started or time.time()))
        lines = [
            "=== kairos-check report ===",
            f"kit:        {kit_version()}",
            f"body:       {self.body.name} ({type(self.body).__name__})"
            + (f", options: {', '.join(shown)}" if shown else ""),
            "described:  " + ("yes" if self.body.description else
                              "no: the brain can't say what it speaks through (set Body.description)"),
            f"computer:   {computer()}",
            f"date:       {when}",
            "asked:      " + ("a person answered after each step" if self.asked else "nobody: every step was only run"),
            "",
        ]
        for name in STEPS:
            step = self.steps[name]
            if name not in self.chosen:
                continue
            text = scrub(step.detail, private)
            if step.note:
                text = f"{text + '; ' if text else ''}they said: {scrub(step.note, private)!r}"
            lines.append(f"{WORDS[step.status]:<18}{name:<11}{text}".rstrip())
        counts: dict[str, int] = {}
        for name in self.chosen:
            word = WORDS[self.steps[name].status]
            counts[word] = counts.get(word, 0) + 1
        lines += ["", f"{len(self.chosen)} steps: " + ", ".join(f"{n} {word}" for word, n in counts.items()) + "."]
        lines += [f"  {word}: {MEANS[word]}" for word in counts]
        return "\n".join(lines)


# ── Command line ────────────────────────────────────────────────────────


class Terminal:
    """Questions on this terminal. Lines are read on a daemon thread, so Ctrl-C still ends the check."""

    def __init__(self):
        self.loop = asyncio.get_running_loop()
        self.lines: asyncio.Queue[Optional[str]] = asyncio.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        try:
            for line in sys.stdin:
                self.loop.call_soon_threadsafe(self.lines.put_nowait, line)
        except (OSError, ValueError):  # the terminal went away (a closed window, a dropped connection)
            pass
        except RuntimeError:  # the check is over
            return
        try:
            self.loop.call_soon_threadsafe(self.lines.put_nowait, None)  # no more answers
        except RuntimeError:
            pass

    async def ask(self, prompt: str) -> str:
        while not self.lines.empty():  # typed before the question was asked
            if self.lines.get_nowait() is None:
                raise EOFError
        print(prompt, end="", flush=True)
        line = await self.lines.get()
        if line is None:
            print()
            raise EOFError
        return line.rstrip("\r\n")


def stop_on_signals(running: "asyncio.Future") -> None:
    """Have a request to end the program (a closed terminal, `kill`) stop the check as Ctrl-C does,
    so that the body is still put back to rest. Where the system can't do that, nothing changes."""
    loop = asyncio.get_running_loop()
    for name in ("SIGTERM", "SIGHUP"):
        number = getattr(signal, name, None)
        if number is not None:
            try:
                loop.add_signal_handler(number, running.cancel)
            except (NotImplementedError, RuntimeError, ValueError):  # Windows, or not the main thread
                pass


def parse_args(argv=None):
    p = argparse.ArgumentParser(
        prog="kairos-check",
        description="Check a body without a brain: every cue, its voice, a nod, a turn, the recording sign, its "
                    "microphone and its own button, one step at a time, with a short report at the end.")
    p.add_argument("--body", choices=BODIES, default="laptop", help="which body to check (default laptop)")
    p.add_argument("--host", help="the robot's name or IP address")
    p.add_argument("--opt", action="append", default=[], metavar="KEY=VALUE",
                   help="a body option, as for the bridge, e.g. serial=/dev/ttyUSB0 or mirror_gaze=1 (repeatable)")
    p.add_argument("--ros-prefix", default="/kairos", help="topic prefix for the ros2 body")
    p.add_argument("--ros-mic-rate", type=int, default=16000, help="sample rate of the ros2 audio topic")
    p.add_argument("-y", "--yes", action="store_true",
                   help="ask nothing: run every step and report what the body accepted")
    p.add_argument("--only", metavar="STEPS", help=f"only these steps, comma-separated: {', '.join(STEPS)}")
    p.add_argument("--skip", metavar="STEPS", help="leave these steps out, e.g. --skip say,stop,play for a quiet check")
    p.add_argument("--pause", type=float, default=2.5, metavar="SECONDS", help="how long each cue is held (default 2.5)")
    p.add_argument("--line", default=LINE, help="the line it says")
    p.add_argument("--mic-seconds", type=float, default=3.0, metavar="SECONDS",
                   help="how long its microphone is listened to (default 3)")
    p.add_argument("--report", metavar="FILE", help="also write the report to this file")
    args = p.parse_args(argv)
    for flag in ("only", "skip"):
        names = [s.strip() for s in (getattr(args, flag) or "").split(",") if s.strip()]
        unknown = [s for s in names if s not in STEPS]
        if unknown:
            p.error(f"--{flag}: no step called {', '.join(unknown)}; the steps are {', '.join(STEPS)}")
        setattr(args, flag, names)
    return args


async def main(args) -> int:
    body = build_body(args)
    options = {**({"host": args.host} if args.host else {}), **parse_opts(args.opt).get(None, {})}
    asking = not args.yes and sys.stdin.isatty()
    if not args.yes and not asking:
        print("[check] no terminal to ask at: running every step without asking (as with --yes)")
    terminal = Terminal() if asking else None
    check = Check(body, ask=terminal.ask if terminal else None, pause_s=max(0.0, args.pause), line=args.line,
                  only=args.only, skip=args.skip, mic_seconds=max(0.5, args.mic_seconds), options=options)
    print(f"[check] the {body.name} body, {len(check.chosen)} steps. It will light up, move a little and make sound:"
          " give it room.")
    if terminal:
        try:
            await terminal.ask("[check] Press Enter to start (Ctrl-C stops it at any time) ")
        except EOFError:
            check.ask = None
    running = asyncio.ensure_future(check.run())
    stop_on_signals(running)
    try:
        await running
    except asyncio.CancelledError:  # told to stop: run() has already put the body back to rest
        print(f"\n[check] stopped; the body is back at rest. What it got through:\n\n{check.report()}\n")
        return 130
    report = check.report()
    print(f"\n{report}\n")
    if args.report:
        Path(args.report).write_text(report + "\n", encoding="utf-8")
        print(f"[check] report written to {args.report}")
    if check.problems:
        print("[check] To look into: " + ", ".join(f"{s.name} ({WORDS[s.status]})" for s in check.problems)
              + ". docs/adapters.md has each body's set-up and options.")
    print("[check] The report holds no addresses or names. Reports from people with the robots are welcome: "
          "paste it into an issue on the kit's repository.")
    return 1 if check.problems else 0


def _cli() -> None:
    try:
        raise SystemExit(asyncio.run(main(parse_args())))
    except KeyboardInterrupt:
        print("\n[check] stopped")
        raise SystemExit(130) from None


if __name__ == "__main__":
    _cli()
