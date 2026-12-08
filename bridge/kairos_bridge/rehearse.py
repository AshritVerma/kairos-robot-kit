"""Rehearse a session without a room.

A scripted discussion is spoken by this computer's text-to-speech and played
into the brain through a fake body's microphone, at speaking pace, the way a
microphone in the room would hear it. When Kairos raises its hand, the
rehearsal calls on it a few seconds later, as a facilitator would, and the
speakers wait while Kairos talks. It prints a timeline of what was played, what
the brain heard and what Kairos did.

    python -m kairos_bridge.rehearse                     # the built-in scene
    python -m kairos_bridge.rehearse --show-scene         # print it, to copy and edit
    python -m kairos_bridge.rehearse --script scene.txt --voice agent --nod
    python -m kairos_bridge.rehearse --asr whisper        # recognize speech here, not on the brain

A script has one turn per line, "Name: what they say". A line of "..." is a
longer pause, "Context: ..." lines tell the brain what the readings argue (for
this rehearsal only), and lines starting with # are comments.

Speech recognition runs on the brain (it needs ASSEMBLYAI_API_KEY) unless you
pass --asr whisper. --voice agent speaks Kairos's lines in its synthesized
voice (ELEVENLABS_API_KEY here). The rehearsal exits with 1 if the brain heard
nothing, or if a line that asked Kairos something by name went unanswered.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import wave
from array import array
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import urlparse

from . import cli_features
from .adapters.fake import FakeBody
from .bridge import DEFAULT_BRAIN_URL, DEFAULT_NAME, NAME_ALTS, NAME_END, Bridge, name_alternatives
from .voice import AgentVoice

RATE = 16000  # the fake body's microphone
CHUNK = RATE // 10 * 2  # 100 ms of 16-bit audio
LEAD_S = 1.0  # quiet before the first line
PAUSE_S = 3.0  # a "..." line
HOLD_AFTER_S = 1.0  # the room waits this long after Kairos stops talking
WORDS_PER_S = 2.6  # how fast the body's own voice speaks

SCENE = """\
# An invented seminar about an invented reading. One turn per line, "Name: what they say";
# "..." is a longer pause; "Context:" lines tell the brain what the readings argue.
Context: Lindqvist, "Forged Persons" (invented for this rehearsal): building an AI that passes as a human should be a crime, as making counterfeit money is, because fake people erode the trust that communication depends on; watermarks help but are easily stripped.
Instructor: Let's start with Lindqvist. She argues that building an AI that passes as a person should be a crime, the way counterfeiting money is.
Maya: I find that convincing. If I can't tell whether I'm talking to a person, I stop trusting anything I read online.
Theo: But counterfeit money has an obvious victim. Who exactly is harmed when a chatbot sounds human?
Maya: Everyone who relies on knowing who they're talking to. Trust is the victim.
Theo: That still seems too abstract to send someone to prison for.
...
Jordan: Kairos, what does Lindqvist say about watermarks?
"""

NAME_RE = re.compile(rf"\b(?:{NAME_ALTS})\b", re.I)


def name_re_for(name: str, heard_as=()) -> re.Pattern:
    """Finds the participant's name in a line: the default spellings, or a name of the
    brain's own (its KAIROS_NAME) with the spellings it is also heard as."""
    if not name_alternatives(name) or name.lower() == DEFAULT_NAME.lower():
        return NAME_RE
    return re.compile(rf"(?<![^\W_])(?:{name_alternatives(name, heard_as)}){NAME_END}", re.I)


def scene_for(name: str) -> str:
    """The built-in scene, addressed to the participant by the name it goes by."""
    return SCENE if not name or name.lower() == DEFAULT_NAME.lower() else SCENE.replace(DEFAULT_NAME, name)


# ── Scripts ─────────────────────────────────────────────────────────────


@dataclass
class Turn:
    speaker: str
    text: str
    pause_s: float = 0.0  # a pause instead of speech
    name_re: re.Pattern = field(default=NAME_RE, repr=False, compare=False)  # how the participant is named

    @property
    def asks_kairos(self) -> bool:
        return bool(self.text) and bool(self.name_re.search(self.text))


@dataclass
class Script:
    turns: list[Turn]
    context: str = ""


def parse_script(text: str, name_re: re.Pattern = NAME_RE) -> Script:
    """`name_re` finds the participant's name in a line (`name_re_for`), which marks the line as
    a question put to it."""
    turns: list[Turn] = []
    context: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line in ("...", "…"):
            turns.append(Turn("", "", PAUSE_S))
            continue
        name, sep, said = line.partition(":")
        name, said = name.strip(), said.strip()
        if sep and said and 0 < len(name.split()) <= 3:
            if name.lower() == "context":
                context.append(said)
            else:
                turns.append(Turn(name, said, name_re=name_re))
        else:
            turns.append(Turn("Student", line, name_re=name_re))
    return Script(turns, " ".join(context))


# ── Audio ───────────────────────────────────────────────────────────────


def silence(seconds: float) -> bytes:
    return bytes(int(seconds * RATE) * 2)


def resample(samples: array, src: int, dst: int) -> array:
    """Linear interpolation: plenty for speech on its way to a recognizer."""
    n = int(len(samples) * dst / src)
    out = array("h", bytes(2 * n))
    step = src / dst
    last = len(samples) - 1
    for i in range(n):
        x = i * step
        j = int(x)
        a = samples[j]
        b = samples[j + 1] if j < last else a
        out[i] = int(a + (b - a) * (x - j))
    return out


def read_wav(path, rate: int = RATE) -> bytes:
    """A 16-bit WAV file as mono 16-bit PCM at `rate`."""
    with wave.open(str(path), "rb") as w:
        channels, width, src_rate = w.getnchannels(), w.getsampwidth(), w.getframerate()
        data = w.readframes(w.getnframes())
    if width != 2:
        raise ValueError(f"{path}: expected 16-bit audio, got {8 * width}-bit")
    samples = array("h")
    samples.frombytes(data)
    if sys.byteorder == "big":
        samples.byteswap()
    if channels > 1:
        samples = array("h", (sum(samples[i:i + channels]) // channels for i in range(0, len(samples), channels)))
    if src_rate != rate:
        samples = resample(samples, src_rate, rate)
    if sys.byteorder == "big":
        samples.byteswap()
    return samples.tobytes()


def write_wav(path, pcm: bytes, rate: int) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)


MAC_VOICES = ("Samantha", "Daniel", "Karen", "Moira", "Tessa", "Rishi", "Fred", "Alex")
ESPEAK_VOICES = ("en-us+f3", "en-gb+m3", "en-us+m7", "en-gb+f4", "en-us+m1", "en-gb+f2")


class SystemSpeech:
    """Speaks a line with this computer's text-to-speech, as 16 kHz PCM: `say` on macOS, espeak-ng elsewhere.
    Each speaker gets a different voice where several are installed."""

    def __init__(self) -> None:
        self.engine: Optional[str] = None
        self.voices: list[str] = []
        if sys.platform == "darwin" and shutil.which("say"):
            self.engine, self.voices = "say", self._mac_voices()
        else:
            for exe in ("espeak-ng", "espeak"):
                if shutil.which(exe):
                    self.engine, self.voices = exe, list(ESPEAK_VOICES)
                    break
        if self.engine is None:
            raise RuntimeError("no text-to-speech found: macOS has `say`; on Linux, install espeak-ng")

    @staticmethod
    def _mac_voices() -> list[str]:
        try:
            out = subprocess.run(["say", "-v", "?"], capture_output=True, text=True, timeout=10).stdout
        except (OSError, subprocess.SubprocessError):
            return []
        english = [m.group(1).strip() for m in (re.match(r"^(.+?)\s{2,}en[_-][A-Z]{2}\b", line)
                                                 for line in out.splitlines()) if m]
        return [v for v in MAC_VOICES if v in english] or english[:6]

    def __call__(self, text: str, speaker: int) -> bytes:
        with tempfile.TemporaryDirectory() as d:
            src, out = Path(d) / "line.txt", Path(d) / "line.wav"
            src.write_text(text, encoding="utf-8")
            voice = ["-v", self.voices[speaker % len(self.voices)]] if self.voices else []
            if self.engine == "say":
                cmd = ["say", *voice, "-o", str(out), f"--data-format=LEI16@{RATE}", "-f", str(src)]
            else:
                cmd = [self.engine, *voice, "-w", str(out), "-f", str(src)]
            subprocess.run(cmd, check=True, capture_output=True, timeout=120)
            return read_wav(out)


# ── The body ────────────────────────────────────────────────────────────


class RehearsalBody(FakeBody):
    """The fake body, speaking at a person's pace: its own voice takes as long as the words
    would, synthesized audio as long as it lasts (both scaled by `pace`)."""

    name = "rehearsal"
    description = "a rehearsal: a scripted discussion played in through a fake body"

    def __init__(self, pace: float = 1.0, keep_audio: bool = False):
        super().__init__()
        self.pace = pace
        self.keep_audio = keep_audio
        self.audio: list[tuple[int, bytes]] = []  # (rate, pcm) of each synthesized line, for --save-audio
        self.seconds_spoken = 0.0
        self._cut = asyncio.Event()

    async def _hold(self, seconds: float) -> None:
        self.seconds_spoken += seconds
        self._cut.clear()
        try:
            await asyncio.wait_for(self._cut.wait(), seconds * self.pace)
        except asyncio.TimeoutError:
            pass

    async def say(self, text: str, on_start=None) -> None:
        if on_start:
            on_start(time.time())
        self.said.append(text)
        await self._hold(max(1.0, len(text.split()) / WORDS_PER_S))

    async def play(self, pcm, rate: int, on_start=None) -> None:
        if on_start:
            on_start(time.time())
        data = b"".join(pcm)
        self.played.append(len(data))
        if self.keep_audio:
            self.audio.append((rate, data))
        await self._hold(len(data) / 2 / rate)

    async def stop_speaking(self) -> None:
        self.events.append("stop_speaking")
        self._cut.set()


# ── The rehearsal ───────────────────────────────────────────────────────


@dataclass
class Moment:
    at: float  # seconds since the session started
    kind: str  # played, heard, hand, lowered, nod, gate, call_on, kairos, filler
    text: str = ""


@dataclass
class Result:
    moments: list[Moment] = field(default_factory=list)
    problems: list[str] = field(default_factory=list)
    seconds: float = 0.0

    def of(self, kind: str) -> list[Moment]:
        return [m for m in self.moments if m.kind == kind]

    @property
    def ok(self) -> bool:
        return not self.problems


def course_context_url(brain_url: str) -> str:
    u = urlparse(brain_url)
    scheme = "https" if u.scheme == "wss" else "http"
    return f"{scheme}://{u.netloc}/api/session/context"


def brain_name(brain_url: str, token: Optional[str] = None) -> tuple[str, list[str]]:
    """What the brain's participant is called and how else it is heard (`GET /api/session`);
    the default name if the brain can't be asked."""
    u = urlparse(brain_url)
    scheme = "https" if u.scheme == "wss" else "http"
    try:
        session = _http_json(f"{scheme}://{u.netloc}/api/session", token=token)
    except (OSError, urllib.error.URLError, ValueError):
        return DEFAULT_NAME, []
    name, heard_as = session.get("name"), session.get("heard_as")
    name = (" ".join(name.split()) if isinstance(name, str) else "") or DEFAULT_NAME
    return name, [s for s in heard_as if isinstance(s, str)] if isinstance(heard_as, list) else []


def _http_json(url: str, body: Optional[dict] = None, token: Optional[str] = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    headers = {"content-type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, method="POST" if body is not None else "GET", headers=headers)
    with urllib.request.urlopen(req, timeout=5) as r:  # noqa: S310 - the brain's own address
        return json.loads(r.read().decode() or "{}")


class Rehearsal:
    def __init__(self, script: Script, brain_url: str = DEFAULT_BRAIN_URL, *,
                 synth: Optional[Callable[[str, int], bytes]] = None, voice=None, recognizer=None, vad=None,
                 voices=None, settings: Optional[dict] = None, record: bool = False,
                 recording_notice: Optional[str] = None, call_on_after: float = 3.0, gap_s: float = 1.0,
                 pace: float = 1.0, wait_for_kairos: bool = True, quiet_s: float = 10.0, tail_s: float = 60.0,
                 connect_s: float = 20.0, send_context: bool = True, keep_audio: bool = False,
                 on_bridge=None, out: Optional[Callable[[str], None]] = None, token: Optional[str] = None):
        """`synth(text, speaker_number)` returns 16 kHz 16-bit PCM for a line (default: SystemSpeech).
        `pace` scales every wait (0.2 plays five times faster; for tests with a local recognizer).
        `on_bridge`: an async function called with the Bridge once it exists (a phone remote, say).
        `token`: the brain's KAIROS_TOKEN, if it has one (default: this computer's KAIROS_TOKEN)."""
        self.script, self.brain_url = script, brain_url
        self.token = (token if token is not None else os.environ.get("KAIROS_TOKEN", "")).strip() or None
        self.synth = synth
        self.voice, self.recognizer, self.vad, self.voices = voice, recognizer, vad, voices
        self.settings, self.record, self.recording_notice = settings or {}, record, recording_notice
        self.call_on_after, self.gap_s, self.pace = call_on_after, gap_s, pace
        self.wait_for_kairos, self.quiet_s, self.tail_s, self.connect_s = wait_for_kairos, quiet_s, tail_s, connect_s
        self.send_context = send_context
        self.out = out or (lambda line: print(line, flush=True))  # flushed, so a log file follows along
        self.body = RehearsalBody(pace=pace, keep_audio=keep_audio)
        self.result = Result()
        self.pcm = b""
        self.lines: list[tuple[int, int, int]] = []  # (start byte, end byte, turn index) of each spoken turn
        self.script_done = asyncio.Event()
        self.bridge: Optional[Bridge] = None
        self.t0: Optional[float] = None
        self.pos = 0  # where the room is in the script's audio
        self.on_bridge = on_bridge

    # Audio for the whole script, and where each turn starts and ends in it.
    def prepare(self) -> None:
        synth = self.synth or SystemSpeech()
        speakers: dict[str, int] = {}
        pcm = bytearray(silence(LEAD_S))
        for i, turn in enumerate(self.script.turns):
            if turn.pause_s:
                pcm += silence(turn.pause_s)
                continue
            audio = synth(turn.text, speakers.setdefault(turn.speaker, len(speakers)))
            audio = audio[: len(audio) // 2 * 2]
            self.lines.append((len(pcm), len(pcm) + len(audio), i))
            pcm += audio + silence(self.gap_s)
        self.pcm = bytes(pcm)

    @property
    def now(self) -> float:
        return 0.0 if self.t0 is None else (time.monotonic() - self.t0) / self.pace

    def note(self, kind: str, text: str = "", show: Optional[str] = None) -> None:
        self.result.moments.append(Moment(self.now, kind, text))
        if show is not None:
            m, s = divmod(int(self.now), 60)
            self.out(f"[{m}:{s:02d}] {show}")

    @property
    def name(self) -> str:
        """What the brain's participant is called (known once the session is running)."""
        return self.bridge.agent_name if self.bridge else DEFAULT_NAME

    def _log(self, line: str) -> None:
        if line.startswith("["):  # the bridge's status and errors; the timeline covers the rest
            self.note("log", line, line)

    async def _on_message(self, msg: dict) -> None:
        kind = msg.get("type")
        if kind == "utterance":
            who = msg.get("speaker")
            self.note("heard", msg.get("text", ""), f"   heard  {who + ': ' if who else ''}{msg.get('text', '')}")
        elif kind == "thread":
            hook = msg.get("hook") or msg.get("preview") or ""
            self.note("hand", hook, f"   {self.name} raises its hand{': ' + hook if hook else ''}")
        elif kind == "hand_raised_dropped":
            self.note("lowered", "", f"   {self.name} lowers its hand")
        elif kind == "acknowledge":
            self.note("nod", str(msg.get("reason") or ""), f"   {self.name} nods")
        elif kind == "gate":
            self.note("gate", str(msg.get("rule") or ""), f"   the {msg.get('rule') or '?'} rule kept the hand down")
        elif kind == "eval_status" and msg.get("on") and self.recording_notice and not self.result.of("notice"):
            self.note("notice", self.recording_notice, f"   {self.name.upper()} (recording notice): {self.recording_notice}")
        elif kind == "agent_utterance":
            text = msg.get("text", "")
            if msg.get("filler"):
                self.note("filler", text, f"   {self.name.upper()} (filler): {text}")
            else:
                self.note("kairos", text, f"   {self.name.upper()}: {text}")

    def _turn_at(self, pos: int) -> Optional[tuple[int, int, int]]:
        for line in self.lines:
            if line[0] <= pos < line[1]:
                return line
        return None

    async def _mic(self):
        """The room: the script at speaking pace, waiting whenever Kairos talks. A line that Kairos
        talks over is said again from its start once Kairos has finished."""
        pos, nxt, held_until = 0, 0, 0.0
        bridge = self.bridge
        while True:
            await asyncio.sleep(0.1 * self.pace)
            if bridge is None or bridge.session_state != "running" or self.t0 is None:
                yield bytes(CHUNK)
                continue
            if self.wait_for_kairos and (bridge.talking or bridge.answering):
                held_until = time.monotonic() + HOLD_AFTER_S * self.pace
                line = self._turn_at(pos)
                if line is not None and pos > line[0]:
                    pos = self.pos = line[0]  # cut off mid-line: the speaker starts it again
                    nxt = min(nxt, next(k for k, ln in enumerate(self.lines) if ln is line))
                yield bytes(CHUNK)
                continue
            if time.monotonic() < held_until:
                yield bytes(CHUNK)
                continue
            if pos >= len(self.pcm):
                self.script_done.set()
                yield bytes(CHUNK)
                continue
            while nxt < len(self.lines) and self.lines[nxt][0] <= pos:
                turn = self.script.turns[self.lines[nxt][2]]
                self.note("played", turn.text, f"▶ {turn.speaker}: {turn.text}")
                nxt += 1
            chunk = self.pcm[pos:pos + CHUNK]
            pos += CHUNK
            self.pos = pos
            yield chunk + bytes(CHUNK - len(chunk))

    def _set_context(self) -> Optional[dict]:
        """Give the brain the script's context; returns what to put back afterwards."""
        if not (self.send_context and self.script.context):
            return None
        url = course_context_url(self.brain_url)
        try:
            before = _http_json(url, token=self.token)
            _http_json(url, {"course_context": self.script.context}, self.token)
        except (OSError, urllib.error.URLError, ValueError) as e:
            self.out(f"[rehearse] couldn't give the brain the script's context ({e}); going on without it")
            return None
        self.out("[rehearse] gave the brain the script's context for this rehearsal")
        return before

    def _restore_context(self, before: Optional[dict]) -> None:
        if before is None:
            return
        previous = before.get("course_context", "") if before.get("override_active") else ""
        try:
            _http_json(course_context_url(self.brain_url), {"course_context": previous}, self.token)
        except (OSError, urllib.error.URLError, ValueError) as e:
            self.out(f"[rehearse] couldn't put the brain's course context back ({e})")

    def _quiet(self) -> bool:
        b = self.bridge
        return not (b.hand_raised or b.talking or b.answering or b.last_state == "thinking")

    async def run(self) -> Result:
        if not self.pcm:
            self.prepare()
        context_before = await asyncio.to_thread(self._set_context)
        self.bridge = Bridge(self.body, self.brain_url, voice=self.voice, mic=self._mic, record=self.record,
                             log=self._log, settings=self.settings, recognizer=self.recognizer, voices=self.voices,
                             vad=self.vad, recording_notice=self.recording_notice, token=self.token)
        self.bridge.on_message = self._on_message
        if self.on_bridge is not None:
            await self.on_bridge(self.bridge)
        runner = asyncio.create_task(self.bridge.run())
        try:
            await self._play()
        finally:
            self.bridge.quit()
            try:
                await asyncio.wait_for(runner, 10)
            except (asyncio.TimeoutError, Exception):  # noqa: BLE001 - finishing up either way
                runner.cancel()
            await asyncio.to_thread(self._restore_context, context_before)
        self._check()
        return self.result

    async def _play(self) -> None:
        bridge = self.bridge
        deadline = time.monotonic() + self.connect_s
        while bridge.session_state != "running":
            if time.monotonic() > deadline:
                self.result.problems.append(f"the brain at {self.brain_url} didn't start a session "
                                            f"within {self.connect_s:.0f} s; is it running?")
                return
            await asyncio.sleep(0.05)
        self.t0 = time.monotonic()
        hand_since: Optional[float] = None
        called_at: Optional[float] = None
        quiet_since: Optional[float] = None
        done_at: Optional[float] = None
        while True:
            await asyncio.sleep(0.1 * self.pace)
            now = self.now
            if not bridge.hand_raised:
                hand_since = called_at = None
            elif not (bridge.answering or bridge.talking):
                hand_since = now if hand_since is None else hand_since
                waited = now - hand_since >= self.call_on_after >= 0
                again = called_at is None or now - called_at >= max(10.0, self.call_on_after)
                if waited and again and not self._speaking():
                    self.note("call_on", "", f"   (the facilitator calls on {self.name})")
                    called_at = now
                    await bridge.call_on()
            if not self.script_done.is_set():
                continue
            done_at = now if done_at is None else done_at
            if self._quiet():
                quiet_since = now if quiet_since is None else quiet_since
                if now - quiet_since >= self.quiet_s:
                    break
            else:
                quiet_since = None
            if now - done_at >= self.tail_s:
                break
        self.result.seconds = self.now

    def _speaking(self) -> bool:
        """Whether a scripted line is being spoken (the facilitator waits for its end)."""
        return not self.script_done.is_set() and self._turn_at(max(0, self.pos - 1)) is not None

    def _check(self) -> None:
        r = self.result
        if r.problems:
            return
        if not r.of("heard"):
            r.problems.append("the brain heard nothing: speech recognition isn't working (ASSEMBLYAI_API_KEY on "
                              "the brain, or --asr whisper here)")
        answers = r.of("kairos")
        played = r.of("played")
        for turn in (t for t in self.script.turns if t.asks_kairos):
            when = next((m.at for m in played if m.text == turn.text), None)
            if when is None:
                r.problems.append(f"the rehearsal ended before this line was played: {turn.text}")
            elif not any(a.at > when for a in answers):
                r.problems.append(f"{self.name} never answered: {turn.speaker}: {turn.text}")

    def summary(self) -> str:
        r = self.result

        def n(count: int, what: str, plural: str = "") -> str:
            return f"{count} {what if count == 1 else plural or what + 's'}"

        parts = [f"{n(len(r.of('played')), 'line')} played, {len(r.of('heard'))} heard",
                 n(len(r.of("hand")), "raised hand"), n(len(r.of("call_on")), "call-on"), n(len(r.of("nod")), "nod"),
                 n(len(r.of("kairos")), "line") + f" from {self.name}"]
        if self.body.played:
            parts.append(f"{self.body.seconds_spoken:.1f} s of synthesized voice")
        lines = [f"[rehearse] {', '.join(parts)}, in {r.seconds:.0f} s."]
        lines += [f"[rehearse] problem: {p}" for p in r.problems]
        return "\n".join(lines)

    def save_audio(self, folder) -> list[Path]:
        folder = Path(folder)
        folder.mkdir(parents=True, exist_ok=True)
        written = [folder / "script.wav"]
        write_wav(written[0], self.pcm, RATE)
        for n, (rate, pcm) in enumerate(self.body.audio, 1):
            path = folder / f"kairos-{n:02d}.wav"
            write_wav(path, pcm, rate)
            written.append(path)
        return written


# ── Command line ────────────────────────────────────────────────────────


def parse_args(argv=None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="kairos-rehearse", description="Rehearse a session without a room: a scripted "
                                "discussion, spoken by this computer, played into the brain.")
    p.add_argument("--script", metavar="FILE", help="the script to play (default: the built-in scene)")
    p.add_argument("--show-scene", action="store_true", help="print the built-in scene and quit")
    p.add_argument("--brain", default=DEFAULT_BRAIN_URL, help=f"the brain's WebSocket (default {DEFAULT_BRAIN_URL})")
    p.add_argument("--voice", choices=("robot", "agent"), default="robot",
                   help="Kairos speaks as text (robot) or in its synthesized voice (needs ELEVENLABS_API_KEY)")
    p.add_argument("--record", action="store_true", help="have the brain record the session, for a report")
    p.add_argument("--call-on-after", type=float, default=3.0, metavar="S",
                   help="seconds a raised hand waits before the facilitator calls on Kairos (negative: never)")
    p.add_argument("--gap", type=float, default=1.0, metavar="S", help="silence between turns (default 1)")
    p.add_argument("--no-wait", action="store_true", help="keep talking while Kairos talks (it hears none of it)")
    p.add_argument("--quiet", type=float, default=10.0, metavar="S",
                   help="after the script, stop once nothing has happened for this long (default 10)")
    p.add_argument("--tail", type=float, default=60.0, metavar="S",
                   help="after the script, stop after this long at most (default 60)")
    p.add_argument("--no-context", action="store_true", help="don't give the brain the script's Context lines")
    p.add_argument("--save-audio", metavar="DIR", help="write the script's audio and Kairos's lines as WAV files")
    cli_features.add_arguments(p)
    return p.parse_args(argv)


async def main(args: argparse.Namespace) -> int:
    if args.show_scene:
        print(SCENE, end="")
        return 0
    token = (args.brain_token or os.environ.get("KAIROS_TOKEN", "")).strip() or None
    name, heard_as = await asyncio.to_thread(brain_name, args.brain, token)
    if name != DEFAULT_NAME:
        print(f"[rehearse] this brain's participant is called {name}"
              + ("" if args.script else "; the built-in scene addresses it by that name"))
    script = parse_script(Path(args.script).read_text(encoding="utf-8") if args.script else scene_for(name),
                          name_re_for(name, heard_as))
    if not any(t.text for t in script.turns):
        print("[rehearse] the script has no lines")
        return 2
    voice = None
    if args.voice == "agent":
        voice = AgentVoice.from_env()
        if voice is None:
            print("[rehearse] --voice agent needs ELEVENLABS_API_KEY; Kairos will speak as text.")
    features = cli_features.Features(args, FakeBody())
    await features.prepare()
    options = features.bridge_options()
    rehearsal = Rehearsal(script, args.brain, voice=voice, recognizer=options["recognizer"], vad=options["vad"],
                          voices=options["voices"], settings=options["settings"], record=args.record,
                          recording_notice=options["recording_notice"], call_on_after=args.call_on_after,
                          gap_s=args.gap, wait_for_kairos=not args.no_wait, quiet_s=args.quiet,
                          tail_s=args.tail, send_context=not args.no_context, keep_audio=bool(args.save_audio),
                          on_bridge=features.start, token=options["token"])
    print(f"[rehearse] speaking {sum(1 for t in script.turns if t.text)} lines with this computer's voice…")
    try:
        await asyncio.to_thread(rehearsal.prepare)
    except (RuntimeError, subprocess.SubprocessError, OSError, ValueError) as e:
        print(f"[rehearse] couldn't synthesize the script: {e}")
        return 2
    print(f"[rehearse] {len(rehearsal.pcm) / 2 / RATE:.0f} s of speech; brain at {args.brain}")
    try:
        await rehearsal.run()
    finally:
        await features.stop()
    print(rehearsal.summary())
    if args.save_audio:
        written = rehearsal.save_audio(args.save_audio)
        print(f"[rehearse] wrote {len(written)} WAV file(s) to {args.save_audio}")
    return 0 if rehearsal.result.ok else 1


def _cli() -> None:
    try:
        sys.exit(asyncio.run(main(parse_args())))
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == "__main__":
    _cli()
