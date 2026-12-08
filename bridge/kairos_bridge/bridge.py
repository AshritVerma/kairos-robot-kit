"""The bridge between Kairos's brain and any body.

It streams the body's microphone into a brain session (`/ws/audio`) and acts on
what the brain sends back: the body shows when Kairos has its hand up or is
working on an answer, and says Kairos's lines, in its own voice or in Kairos's
synthesized voice.

    bridge = Bridge(MyRobot(), "ws://127.0.0.1:8787/ws/audio")
    await bridge.run()          # until bridge.quit()

Controls (from a button, a key, a web page, a ROS topic...): `call_on()`,
`dismiss()`, `repeat()`, `stop_talking()`, `start_session()`, `end_session()`.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from typing import Awaitable, Callable, Optional

import websockets

from .body import Body, Cue

DEFAULT_BRAIN_URL = os.environ.get("KAIROS_WS_URL", "ws://127.0.0.1:8787/ws/audio")
MIC_GAP_S = 0.5  # the mic stays paused this long after the body stops talking, to cover room echo
ANSWER_WINDOW_S = 6.0  # `thinking` this soon after a call-on or the wake word means an answer is coming
RECONNECT_S = 2.0

# Must match _NAME_ALTS in the brain's server/wakeWord.ts, which decides when Kairos answers.
NAME_ALTS = r"kairos|kai[\s-]*ros+|ky[\s-]*ros+|kyros|kiros|kyr[ou]s|karos|keros|cairo'?s?|chi[\s-]*ros|chiros"
QUOTE_MARKUP_RE = re.compile(r"<<q\b[^>]*>>|<</q>>", re.IGNORECASE)


def wake_word_re(name_alts: str = NAME_ALTS) -> re.Pattern:
    return re.compile(rf"^\s*(?:(?:hey|ok|hi)[\s,!.?-]*(?:there[\s,!.?-]*)?)?(?:{name_alts})\b", re.IGNORECASE)


def clean_for_speech(text: str) -> str:
    """What a text-to-speech engine can say aloud: no quote markup, Markdown or tags."""
    text = QUOTE_MARKUP_RE.sub("", text)
    text = text.replace("*", "").replace("`", "").replace("&", " and ")
    text = text.replace("<", " ").replace(">", " ")
    return " ".join(text.split())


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
    ):
        """`voice`: an AgentVoice to speak in Kairos's synthesized voice through
        `body.play` (None: the body's own voice). `mic`: an async iterator factory
        for another microphone (None: `body.mic()`)."""
        self.body = body
        self.brain_url = brain_url
        self.voice = voice if (voice is not None and body.can_play_audio) else None
        self.mic_source = mic
        self.record = record
        self.listen_while_talking = listen_while_talking and body.hears_itself is False
        self.wake_re = wake_word_re(name_alts)
        self.log = log

        self.ws = None
        self.session_wanted = False
        self.session_state = "stopped"  # connecting, running, reconnecting
        self.recording = {"on": False, "run": None}
        self.muted = False
        self.tasks: set[asyncio.Task] = set()
        self.session_task: Optional[asyncio.Task] = None
        self._quit = asyncio.Event()
        self.on_message: Optional[Callable[[dict], Awaitable[None] | None]] = None  # extra hook for UIs

        # Speech and cues
        self.lines: asyncio.Queue[tuple[str, bool | None, int | None]] = asyncio.Queue()
        self.talking = False
        self.playing: Optional[tuple[int, str]] = None  # (line_id, voice) once the body's sound starts
        self.speech_epoch = 0
        self.hand_raised = False
        self.answering = False
        self.answer_expected_until = 0.0
        self.last_state: Optional[str] = None
        self.cue: Optional[Cue] = None
        self.cue_epoch = 0
        self.cue_lock = asyncio.Lock()
        self.last_line_filler = True
        self.warned_audio = False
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

    # ── Session with the brain ──────────────────────────────────────────

    async def start_session(self) -> None:
        if self.session_wanted:
            return
        self.session_wanted = True
        self.recording = {"on": False, "run": None}
        self.session_task = self.spawn(self._run_session())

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
        self.session_state = "stopped"
        self.log("[kairos] session ended")

    def condition(self) -> dict:
        msg = {"type": "condition", "body": self.body.name, "voice": "elevenlabs" if self.voice else "robot"}
        if self.body.description:
            msg["body_description"] = self.body.description
        return msg

    async def _run_session(self) -> None:
        reached = False
        while self.session_wanted:
            self.session_state = "reconnecting" if reached else "connecting"
            try:
                async with websockets.connect(self.brain_url, max_size=None, open_timeout=5) as ws:
                    start = {"type": "start", "sample_rate": self.body.mic_rate, "client": "bridge", "eval": self.record}
                    if self.record and self.recording["run"]:
                        start["eval_run"] = self.recording["run"]
                    await ws.send(json.dumps(start))
                    await ws.send(json.dumps(self.condition()))
                    self.ws, reached = ws, True
                    async for raw in ws:
                        if isinstance(raw, bytes):
                            self._on_audio()
                        else:
                            await self._on_message(json.loads(raw))
                message = "the brain closed the session; starting a new one"
            except (OSError, websockets.exceptions.WebSocketException) as e:
                message = (f"lost the brain ({type(e).__name__}); reconnecting" if reached else
                           f"can't reach the brain at {self.brain_url} ({type(e).__name__}); is it running?")
            finally:
                self.ws = None
            self.hand_raised = self.answering = False
            await self.stop_talking()
            if not self.session_wanted:
                return
            self.session_state = "reconnecting"
            self.log(f"[kairos] {message}")
            await asyncio.sleep(RECONNECT_S)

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
        elif kind == "eval_status":
            self.recording = {"on": bool(msg.get("on")), "run": msg.get("run") or self.recording["run"]}
        elif kind == "utterance":
            text = msg.get("text", "")
            self.log(f"  {msg.get('speaker') or 'Someone'}: {text}")
            if self.wake_re.match(text):
                self._expect_answer()
        elif kind == "state":
            self._on_state(msg.get("state"))
        elif kind == "thread":
            self.log(f"  (Kairos raises its hand: {msg.get('hook') or msg.get('preview') or ''})")
        elif kind == "hand_raised_reminder":
            if self.cue == Cue.HAND_RAISED:
                self.spawn(self._call(self.body.remind))
        elif kind == "hand_raised_dropped":
            self.log("  (Kairos lowers its hand)")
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

    def _on_audio(self) -> None:
        if not self.last_line_filler and not self.warned_audio:
            self.warned_audio = True
            self.log("[kairos] the brain is sending MP3 for its lines (it has an ElevenLabs key); the bridge "
                     "ignores it. Unset ELEVENLABS_API_KEY in the brain to stop paying for audio nobody hears.")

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
        self.log(f"  KAIROS{tag}: {text}")
        self.hand_raised = False
        if not filler:
            self.answering = False
        if text:
            self.lines.put_nowait((text, filler, msg.get("line_id")))

    async def _speak_lines(self) -> None:
        while True:
            line, filler, line_id = await self.lines.get()
            epoch = self.speech_epoch
            self.talking = True
            self._set_cue(Cue.SPEAKING)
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

    # ── Microphone ──────────────────────────────────────────────────────

    async def _pump_mic(self) -> None:
        try:
            source = self.mic_source() if self.mic_source else self.body.mic()
        except NotImplementedError:
            self.log("[kairos] this body has no microphone; run with --mic laptop or pass mic=")
            return
        async for chunk in source:
            if self.ws is None or self.muted:
                continue
            if self.talking and not self.listen_while_talking:
                chunk = bytes(len(chunk))  # silence keeps the brain's transcript clock in step
            try:
                await self.ws.send(chunk)
            except websockets.exceptions.ConnectionClosed:
                pass  # _run_session reconnects

    # ── Controls ────────────────────────────────────────────────────────

    async def call_on(self) -> None:
        self.log("  (calling on Kairos)")
        self._expect_answer()
        await self.send({"type": "call_on"})

    async def dismiss(self) -> None:
        self.log("  (dismissing Kairos)")
        self.hand_raised = self.answering = False
        await self.stop_talking()
        await self.send({"type": "dismiss"})

    async def repeat(self) -> None:
        await self.send({"type": "repeat"})

    def set_muted(self, muted: bool) -> None:
        self.muted = muted

    async def set_recording(self, on: bool) -> None:
        self.record = on
        msg = {"type": "set_eval", "on": on}
        if on and self.recording["run"]:
            msg["eval_run"] = self.recording["run"]
        await self.send(msg)

    async def inject(self, text: str, speaker: str = "Student") -> None:
        """Add a line to the transcript as if someone said it (the brain needs KAIROS_ALLOW_INJECT=1)."""
        await self.send({"type": "_inject_utterance", "text": text, "speaker": speaker})
