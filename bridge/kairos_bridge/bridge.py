"""The bridge between Kairos's brain and any body.

It streams the body's microphone into a brain session (`/ws/audio`) and acts on
what the brain sends back: the body shows when Kairos has its hand up or is
working on an answer, and says Kairos's lines, in its own voice or in Kairos's
synthesized voice.

    bridge = Bridge(MyRobot(), "ws://127.0.0.1:8787/ws/audio")
    await bridge.run()          # until bridge.quit()

Controls (from a button, a key, a web page, a ROS topic...): `call_on()`,
`dismiss()`, `repeat()`, `stop_talking()`, `set_muted()`, `start_session()`,
`end_session()`. `status()` says what Kairos is doing; `watch(fn)` calls `fn()`
whenever that may have changed (the phone remote uses both).

Optional, on the bridge's own computer: speech recognition (`recognizer=`, the
session then sends text instead of audio), telling voices apart (`voices=`),
and per-session condition settings (`settings=`).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from typing import Awaitable, Callable, Optional
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import websockets

from .body import Body, Cue

DEFAULT_BRAIN_URL = os.environ.get("KAIROS_WS_URL", "ws://127.0.0.1:8787/ws/audio")
MIC_GAP_S = 0.5  # the mic stays paused this long after the body stops talking, to cover room echo
ANSWER_WINDOW_S = 6.0  # `thinking` this soon after a call-on or the wake word means an answer is coming
RECONNECT_S = 2.0
RECORDING_NOTICE = "I'm keeping a transcript of this session, not audio."

# What the participant is called unless the brain says otherwise (its KAIROS_NAME).
DEFAULT_NAME = "Kairos"
# Must match _DEFAULT_NAME_ALTS in the brain's server/wakeWord.ts, which decides when Kairos answers.
NAME_ALTS = r"kairos|kai[\s-]*ros+|ky[\s-]*ros+|kyros|kiros|kyr[ou]s|karos|keros|cairo'?s?|chi[\s-]*ros|chiros"
QUOTE_MARKUP_RE = re.compile(r"<<q\b[^>]*>>|<</q>>", re.IGNORECASE)


# A name of your own ends where no letter or digit follows. (A word boundary would not do: it
# only fits names that end in a letter or digit, and "Dr." ends in a full stop.)
NAME_END = r"(?![^\W_])"


def wake_word_re(name_alts: str = NAME_ALTS, end: str = r"\b") -> re.Pattern:
    """Matches an utterance that opens with the name. `end` is what must follow the name:
    a word boundary for the default spellings, NAME_END for a name of your own."""
    return re.compile(rf"^\s*(?:(?:hey|ok|hi)[\s,!.?-]*(?:there[\s,!.?-]*)?)?(?:{name_alts}){end}", re.IGNORECASE)


def spoken_pattern(spelling: str) -> str:
    """One spelling of a name as speech recognition may write it: its words in order, with
    or without spaces or hyphens between them. The same rule as the brain's (agentName.ts).
    A spelling with no letter or digit is nothing anyone could say, and gives ''."""
    if not any(ch.isalnum() for ch in spelling):
        return ""
    parts = (re.escape(part).replace("'", "['\u2019]") for part in re.split(r"[\s-]+", spelling) if part)
    return r"[\s-]*".join(parts)  # an apostrophe may be straight or curly


def name_alternatives(name: str, heard_as=()) -> str:
    """Alternatives for a name and its other spellings, longest first."""
    patterns = [p for p in (spoken_pattern(s) for s in (name, *heard_as)) if p]
    return "|".join(sorted(patterns, key=len, reverse=True))


def wake_word_for(name: str, heard_as=()) -> re.Pattern:
    """Matches an utterance that opens with a name of the brain's own (its KAIROS_NAME) or one
    of the spellings it is also heard as. The brain decides when it answers (wakeWord.ts);
    this only tells the bridge an answer is coming, so the body can look like it is thinking."""
    return wake_word_re(name_alternatives(name, heard_as), end=NAME_END)


def with_token(url: str, token: Optional[str]) -> str:
    """`url` with `token=...` added to its query, unless it has none to add or already carries one."""
    if not token:
        return url
    parts = urlsplit(url)
    query = parse_qsl(parts.query, keep_blank_values=True)
    if any(key == "token" for key, _ in query):
        return url
    return urlunsplit(parts._replace(query=urlencode([*query, ("token", token)])))


def refused_status(error: Exception) -> Optional[int]:
    """The HTTP status a brain answered with instead of opening the session, if it did."""
    response = getattr(error, "response", None)
    return getattr(response, "status_code", None) or getattr(error, "status_code", None)


def clean_for_speech(text: str) -> str:
    """What a text-to-speech engine can say aloud: no quote markup, Markdown or tags."""
    text = QUOTE_MARKUP_RE.sub("", text)
    text = text.replace("*", "").replace("`", "").replace("&", " and ")
    text = text.replace("<", " ").replace(">", " ")
    return " ".join(text.split())


def describe_settings(settings: dict) -> str:
    """One line for the log: `label=B, acknowledge=on, min_gap_s=45`."""
    parts = []
    for key, value in settings.items():
        if isinstance(value, bool):
            value = "on" if value else "off"
        parts.append(f"{key}={value}")
    return ", ".join(parts) or "defaults"


class Bridge:
    def __init__(
        self,
        body: Body,
        brain_url: str = DEFAULT_BRAIN_URL,
        *,
        voice=None,
        mic=None,
        record: bool = False,
        listen_while_talking: bool = False,
        name_alts: str = NAME_ALTS,
        log: Callable[[str], None] = print,
        settings: Optional[dict] = None,
        recognizer=None,
        voices=None,
        vad=None,
        recording_notice: Optional[str] = RECORDING_NOTICE,
        token: Optional[str] = None,
    ):
        """`voice`: an AgentVoice to speak in Kairos's synthesized voice through
        `body.play` (None: the body's own voice). `mic`: an async iterator factory
        for another microphone (None: `body.mic()`).

        `settings`: condition settings sent to the brain with `condition`
        (label, acknowledge, disclosure_policy, timing_gate, min_gap_s,
        raise_threshold, language, balance, friction_moves); None sends none.
        `recognizer`: an asr.Recognizer to recognize speech here; the session
        then starts with `"asr": "client"` and sends `utterance` messages
        instead of audio. `voices`: a voices.VoiceTracker that labels who is
        speaking ("Voice 1", ...) and sends `set_speaker` when it changes.
        `vad`: the voice-activity detector for both (vad.EnergyVad by default).
        `recording_notice`: said once when the brain starts recording a run
        (None or "" to stay silent); the body's `show_recording` is called either way.
        `token`: the brain's KAIROS_TOKEN, if it has one (default: this computer's
        KAIROS_TOKEN). It is sent with the connection and kept out of the log."""
        self.body = body
        self.brain_url = brain_url
        self.token = (token if token is not None else os.environ.get("KAIROS_TOKEN", "")).strip() or None
        self.voice = voice if (voice is not None and body.can_play_audio) else None
        self.mic_source = mic
        self.record = record
        self.listen_while_talking = listen_while_talking and body.hears_itself is False
        self._default_wake_re = wake_word_re(name_alts)
        self.wake_re = self._default_wake_re
        self.agent_name = DEFAULT_NAME  # the brain says in `ready` if it goes by another
        self.log = log
        self.settings = {k: v for k, v in (settings or {}).items() if v is not None}
        self.recording_notice = recording_notice or None

        self.ws = None
        self.session_wanted = False
        self.session_state = "stopped"  # connecting, running, reconnecting
        self.recording = {"on": False, "run": None}
        self.recording_shown = False
        self.announced_runs: set[str] = set()
        self.muted = False
        self.tasks: set[asyncio.Task] = set()
        self.session_task: Optional[asyncio.Task] = None
        self._quit = asyncio.Event()
        self.on_message: Optional[Callable[[dict], Awaitable[None] | None]] = None  # extra hook for UIs
        self.watchers: list[Callable[[], None]] = []
        self.condition_ack: Optional[dict] = None

        # Speech and cues
        self.lines: asyncio.Queue[tuple[str, bool | None, int | None]] = asyncio.Queue()
        self.talking = False
        self.playing: Optional[tuple[int, str]] = None  # (line_id, voice) once the body's sound starts
        self.speech_epoch = 0
        self.hand_raised = False
        self.hook: Optional[str] = None  # what Kairos raised its hand about
        self.answering = False
        self.answer_expected_until = 0.0
        self.last_state: Optional[str] = None
        self.last_line: Optional[str] = None
        self.cue: Optional[Cue] = None
        self.cue_epoch = 0
        self.cue_lock = asyncio.Lock()
        self.last_line_filler = True
        self.warned_audio = False

        # Listening on this computer: voice tracking and speech recognition
        self.asr = "client" if recognizer is not None else "server"
        self.voices = voices
        self.speaker: Optional[str] = None  # the voice label last sent with set_speaker
        self.recognition = None
        self.listening = None
        if recognizer is not None or voices is not None:
            from .listening import Listening  # noqa: PLC0415 - needs numpy, only when used

            if voices is not None:
                voices.on_label = self._on_voice
            if recognizer is not None:
                from .asr import LocalRecognition  # noqa: PLC0415

                self.recognition = LocalRecognition(
                    recognizer, self.send, log=log, speaker=lambda: voices.segment_label if voices else None)
            self.listening = Listening(body.mic_rate, tracker=voices, recognition=self.recognition, vad=vad)
        body.attach(self)

    # ── Running ─────────────────────────────────────────────────────────

    def spawn(self, coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    async def run(self, start: bool = True) -> None:
        """Connect the body, start the session (unless start=False) and run until quit()."""
        await self.body.connect()
        await self._show(Cue.LISTENING)
        self.spawn(self._speak_lines())
        self.spawn(self._pump_mic())
        if self.recognition is not None:
            self.spawn(self.recognition.run())
        if start:
            await self.start_session()
        try:
            await self._quit.wait()
        finally:
            await self.end_session()
            for task in list(self.tasks):
                task.cancel()
            await self.body.close()

    def quit(self) -> None:
        self._quit.set()

    # ── Watching (for remotes and other UIs) ────────────────────────────

    def watch(self, fn: Callable[[], None]) -> None:
        """Call `fn()` (no arguments, on the event loop) whenever `status()` may have changed."""
        self.watchers.append(fn)

    def unwatch(self, fn: Callable[[], None]) -> None:
        if fn in self.watchers:
            self.watchers.remove(fn)

    def _changed(self) -> None:
        for fn in list(self.watchers):
            try:
                fn()
            except Exception as e:  # noqa: BLE001 - a broken UI shouldn't stop the bridge
                self.log(f"[kairos] a status watcher failed: {e}")

    def status(self) -> dict:
        """What Kairos is doing, for a remote or a dashboard."""
        return {
            "name": self.agent_name,
            "session": self.session_state,
            "state": self.last_state,
            "cue": self.cue.value if self.cue else None,
            "hand": self.hand_raised,
            "hook": self.hook if self.hand_raised else None,
            "talking": self.talking,
            "recording": bool(self.recording["on"]),
            "muted": self.muted,
            "speaker": self.speaker,
            "last_line": self.last_line,
            "label": self.settings.get("label"),
            "asr": self.asr,
            "body": self.body.name,
        }

    # ── Session with the brain ──────────────────────────────────────────

    async def start_session(self) -> None:
        if self.session_wanted:
            return
        self.session_wanted = True
        self.recording = {"on": False, "run": None}
        self.session_task = self.spawn(self._run_session())
        self._changed()

    async def end_session(self) -> None:
        if not self.session_wanted:
            return
        self.session_wanted = False
        if self.ws is not None:
            if self.recording["on"]:
                if self.playing:
                    await self._report_playback("stopped")
                await self.send({"type": "end_eval"})
            await self.ws.close()
        if self.session_task:
            self.session_task.cancel()
        self.hand_raised = self.answering = False
        await self.stop_talking()
        if self.listening is not None:
            self.listening.cut()
        await self._show_recording(False, wait=True)
        self.session_state = "stopped"
        self.log("[kairos] session ended")
        self._changed()

    def condition(self) -> dict:
        msg = {"type": "condition", "body": self.body.name, "voice": "elevenlabs" if self.voice else "robot"}
        if self.body.description:
            msg["body_description"] = self.body.description
        msg.update(self.settings)
        return msg

    def start_message(self) -> dict:
        start = {"type": "start", "sample_rate": self.body.mic_rate, "client": "bridge", "eval": self.record}
        if self.record and self.recording["run"]:
            start["eval_run"] = self.recording["run"]
        if self.asr == "client":
            start["asr"] = "client"
        return start

    async def _run_session(self) -> None:
        reached = False
        while self.session_wanted:
            self.session_state = "reconnecting" if reached else "connecting"
            self._changed()
            message = ""
            try:
                async with websockets.connect(with_token(self.brain_url, self.token), max_size=None,
                                              open_timeout=5) as ws:
                    await ws.send(json.dumps(self.start_message()))
                    await ws.send(json.dumps(self.condition()))
                    if self.listening is not None:
                        self.listening.restart()
                    if self.speaker:
                        await ws.send(json.dumps({"type": "set_speaker", "label": self.speaker}))
                    self.ws, reached = ws, True
                    async for raw in ws:
                        if isinstance(raw, bytes):
                            self._on_audio()
                        else:
                            await self._on_message(json.loads(raw))
                message = "the brain closed the session; starting a new one"
            except (OSError, websockets.exceptions.WebSocketException) as e:
                status = refused_status(e)
                if status == 401:
                    # A wrong or missing token won't come right by trying again.
                    self.session_wanted = False
                    self.session_state = "stopped"
                    self._changed()
                    self.log(f"[kairos] the brain at {self.brain_url} needs its token: "
                             + ("the one given isn't it" if self.token else "pass --brain-token, or set KAIROS_TOKEN here")
                             + " (the brain's KAIROS_TOKEN). Not retrying.")
                elif status:
                    message = f"the brain at {self.brain_url} refused the session (HTTP {status}); trying again"
                else:
                    message = (f"lost the brain ({type(e).__name__}); reconnecting" if reached else
                               f"can't reach the brain at {self.brain_url} ({type(e).__name__}); is it running?")
            finally:
                self.ws = None
            self.hand_raised = self.answering = False
            await self.stop_talking()
            if not self.session_wanted:
                return
            self.session_state = "reconnecting"
            self._changed()
            self.log(f"[kairos] {message}")
            await asyncio.sleep(RECONNECT_S)

    def _follow_name(self, ready: dict) -> None:
        """Listen for the name the brain goes by (its KAIROS_NAME), which it gives in `ready`."""
        name, heard_as = ready.get("name"), ready.get("heard_as")
        name = " ".join(name.split())[:30] if isinstance(name, str) else ""
        heard_as = [s for s in heard_as if isinstance(s, str)][:12] if isinstance(heard_as, list) else []
        if not spoken_pattern(name) or name.lower() == DEFAULT_NAME.lower():
            name, wake_re = DEFAULT_NAME, self._default_wake_re
        else:
            wake_re = wake_word_for(name, heard_as)
        if name != self.agent_name:
            self.log(f"[kairos] this brain's participant is called {name}")
        self.agent_name, self.wake_re = name, wake_re
        self._changed()

    async def send(self, msg: dict) -> bool:
        if self.ws is None:
            return False
        try:
            await self.ws.send(json.dumps(msg))
            return True
        except websockets.exceptions.ConnectionClosed:
            return False

    async def _on_message(self, msg: dict) -> None:
        kind = msg.get("type")
        if kind == "ready":
            self.session_state = "running"
            self.log("[kairos] session started")
            self._follow_name(msg)
        elif kind == "eval_status":
            await self._on_eval_status(msg)
        elif kind == "condition_ack":
            self.condition_ack = msg.get("settings") if isinstance(msg.get("settings"), dict) else {}
            self.log(f"[kairos] condition: {describe_settings(self.condition_ack)}")
        elif kind == "utterance":
            text = msg.get("text", "")
            self.log(f"  {msg.get('speaker') or 'Someone'}: {text}")
            if self.wake_re.match(text):
                self._expect_answer()
        elif kind == "state":
            self._on_state(msg.get("state"))
        elif kind == "thread":
            self.hook = msg.get("hook") or msg.get("preview") or None
            self.log(f"  ({self.agent_name} raises its hand: {msg.get('hook') or msg.get('preview') or ''})")
        elif kind == "hand_raised_reminder":
            if self.cue == Cue.HAND_RAISED:
                self.spawn(self._call(self.body.remind))
        elif kind == "hand_raised_dropped":
            self.log(f"  ({self.agent_name} lowers its hand)")
        elif kind == "acknowledge":
            reason = msg.get("reason")
            self.log(f"  ({self.agent_name} nods{': ' + str(reason) if reason else ''})")
            self.spawn(self._call(self.body.acknowledge))
        elif kind == "gate":
            detail = msg.get("detail")
            detail = f" {json.dumps(detail, separators=(',', ':'))}" if detail else ""
            self.log(f"  (the {msg.get('rule') or '?'} rule kept {self.agent_name}'s hand down{detail})")
        elif kind == "agent_utterance":
            self._on_line(msg)
        elif kind == "session_reset":
            self.hand_raised = self.answering = False
            await self.stop_talking()
        elif kind == "error":
            self.log(f"[kairos] brain error: {msg.get('message')}")
        if self.on_message:
            result = self.on_message(msg)
            if asyncio.iscoroutine(result):
                await result
        self._changed()

    def _on_audio(self) -> None:
        if not self.last_line_filler and not self.warned_audio:
            self.warned_audio = True
            self.log("[kairos] the brain is sending MP3 for its lines (it has an ElevenLabs key); the bridge "
                     "ignores it. Unset ELEVENLABS_API_KEY in the brain to stop paying for audio nobody hears.")

    # ── Privacy ─────────────────────────────────────────────────────────

    async def _on_eval_status(self, msg: dict) -> None:
        on = bool(msg.get("on"))
        self.recording = {"on": on, "run": msg.get("run") or self.recording["run"]}
        await self._show_recording(on)
        run = str(self.recording["run"] or "")
        if on and self.recording_notice and run not in self.announced_runs:
            self.announced_runs.add(run)  # once per recorded run, not again after a reconnect
            self.lines.put_nowait((self.recording_notice, None, None))

    async def _show_recording(self, on: bool, wait: bool = False) -> None:
        if on == self.recording_shown:
            return
        self.recording_shown = on
        self.log("  (recording the transcript, no audio)" if on else "  (not recording)")
        if wait:
            await self._call(self.body.show_recording, on)
        else:
            self.spawn(self._call(self.body.show_recording, on))

    # ── Cues ────────────────────────────────────────────────────────────

    def _expect_answer(self) -> None:
        self.answer_expected_until = time.monotonic() + ANSWER_WINDOW_S
        if self.last_state == "thinking":
            self._start_answer()

    def _start_answer(self) -> None:
        if time.monotonic() >= self.answer_expected_until:
            return
        self.answering = True
        self.hand_raised = False  # it was called on, so the hand comes down while it works
        self.answer_expected_until = 0.0
        if not self.talking:
            self._set_cue(self._resting_cue())

    def _on_state(self, state: Optional[str]) -> None:
        self.last_state = state
        if state == "hand_raised":
            self.hand_raised = True
        elif state == "thinking":
            self._start_answer()
        elif state in ("listening", "idle"):
            self.hand_raised = self.answering = False
        if not self.talking:
            self._set_cue(self._resting_cue())

    def _resting_cue(self) -> Cue:
        return Cue.HAND_RAISED if self.hand_raised else Cue.THINKING if self.answering else Cue.LISTENING

    def _set_cue(self, cue: Cue) -> None:
        if cue == self.cue:
            return
        self.cue = cue
        self.cue_epoch += 1
        self.spawn(self._apply_cue(cue, self.cue_epoch))
        self._changed()

    async def _apply_cue(self, cue: Cue, epoch: int) -> None:
        async with self.cue_lock:  # cues reach the body in the order they were set
            if epoch == self.cue_epoch:
                await self._show(cue)

    async def _show(self, cue: Cue) -> None:
        self.cue = cue
        await self._call(self.body.show, cue)

    async def _call(self, fn, *args):
        try:
            return await fn(*args)
        except Exception as e:  # noqa: BLE001 - a failed cue or gesture shouldn't end the session
            self.log(f"[body] {getattr(fn, '__name__', fn)} failed: {e}")

    # ── Speech ──────────────────────────────────────────────────────────

    def _on_line(self, msg: dict) -> None:
        text = clean_for_speech(msg.get("text", ""))
        filler = bool(msg.get("filler"))
        self.last_line_filler = filler
        tag = " (filler)" if filler else " (again)" if msg.get("repeat") else ""
        self.log(f"  {self.agent_name.upper()}{tag}: {text}")
        self.hand_raised = False
        if not filler:
            self.answering = False
            self.last_line = text or self.last_line
        if text:
            self.lines.put_nowait((text, filler, msg.get("line_id")))

    async def _speak_lines(self) -> None:
        while True:
            line, filler, line_id = await self.lines.get()
            epoch = self.speech_epoch
            self.talking = True
            self._set_cue(Cue.SPEAKING)
            self._changed()
            loop = asyncio.get_running_loop()
            voice_name = "elevenlabs" if self.voice else "robot"

            def on_start(at: float, line_id=line_id, epoch=epoch, voice_name=voice_name):
                loop.call_soon_threadsafe(self._line_started, line_id, voice_name, at, epoch)

            try:
                if self.voice:
                    await self.voice.speak(self.body, line, on_start)
                else:
                    await self.body.say(line, on_start)
            except Exception as e:  # noqa: BLE001 - one lost line shouldn't stop the next
                self.log(f"[body] couldn't say a line: {e}")
            if epoch != self.speech_epoch:
                continue
            if self.playing:
                await self._report_playback("end")
            if not self.lines.empty():
                continue
            await asyncio.sleep(MIC_GAP_S)
            if epoch == self.speech_epoch and self.lines.empty():
                self.talking = False
                self._set_cue(self._resting_cue())
                self._changed()

    def _line_started(self, line_id: Optional[int], voice: str, at: float, epoch: int) -> None:
        if line_id is None or epoch != self.speech_epoch:
            return
        self.playing = (line_id, voice)
        self.spawn(self._report_playback("start", at))

    async def _report_playback(self, state: str, at: Optional[float] = None) -> None:
        """Tell the brain when the body started, finished or was cut off saying a line (recorded runs)."""
        if not self.playing:
            return
        line_id, voice = self.playing
        if state != "start":
            self.playing = None
        await self.send({"type": "playback", "state": state, "line_id": line_id, "voice": voice,
                         "client_t": round((at or time.time()) * 1000)})

    async def stop_talking(self) -> None:
        self.speech_epoch += 1
        while not self.lines.empty():
            self.lines.get_nowait()
        if self.playing:
            await self._report_playback("stopped")
        if self.talking:
            await self._call(self.body.stop_speaking)
            self.talking = False
        self._set_cue(self._resting_cue())
        self._changed()

    # ── Microphone ──────────────────────────────────────────────────────

    async def _pump_mic(self) -> None:
        try:
            source = self.mic_source() if self.mic_source else self.body.mic()
            await self._stream_mic(source)
        except NotImplementedError as e:
            if str(e):
                self.log(f"[kairos] no microphone: {e}")
            else:
                self.log("[kairos] this body has no microphone; run with --mic laptop or pass mic=")

    async def _stream_mic(self, source) -> None:
        async for chunk in source:
            if self.ws is None or self.muted:
                continue
            if self.talking and not self.listen_while_talking:
                chunk = bytes(len(chunk))  # silence keeps the brain's transcript clock in step
            if self.listening is not None:
                try:
                    self.listening.feed(chunk)
                except Exception as e:  # noqa: BLE001 - keep streaming even if local listening breaks
                    self.log(f"[kairos] local listening failed: {e}")
                    self.listening = None
            if self.asr == "client":
                continue  # recognized here: the brain gets text, not audio
            try:
                await self.ws.send(chunk)
            except websockets.exceptions.ConnectionClosed:
                pass  # _run_session reconnects

    def _on_voice(self, label: str) -> None:
        """The voice tracker heard a different voice: tell the brain who is speaking now."""
        self.speaker = label
        self.log(f"  ({label} is speaking)")
        self.spawn(self.send({"type": "set_speaker", "label": label}))
        self._changed()

    # ── Controls ────────────────────────────────────────────────────────

    async def call_on(self) -> None:
        self.log(f"  (calling on {self.agent_name})")
        self._expect_answer()
        await self.send({"type": "call_on"})

    async def dismiss(self) -> None:
        self.log(f"  (dismissing {self.agent_name})")
        self.hand_raised = self.answering = False
        await self.stop_talking()
        await self.send({"type": "dismiss"})

    async def repeat(self) -> None:
        await self.send({"type": "repeat"})

    def set_muted(self, muted: bool) -> None:
        self.muted = muted
        if muted and self.listening is not None:
            self.listening.cut()
        self._changed()

    async def set_recording(self, on: bool) -> None:
        self.record = on
        msg = {"type": "set_eval", "on": on}
        if on and self.recording["run"]:
            msg["eval_run"] = self.recording["run"]
        await self.send(msg)

    async def inject(self, text: str, speaker: str = "Student") -> None:
        """Add a line to the transcript as if someone said it (the brain needs KAIROS_ALLOW_INJECT=1)."""
        await self.send({"type": "_inject_utterance", "text": text, "speaker": speaker})
