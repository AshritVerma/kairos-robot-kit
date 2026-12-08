"""What a robot has to do to host Kairos.

Kairos's brain decides when to raise its hand and what to say. A body only has
to show four cues, say lines, and (usually) hand over its microphone. Subclass
`Body`, implement `show` and `say`, and pass it to `Bridge`. Everything else is
optional and has a sensible default.

    class MyRobot(Body):
        name = "myrobot"
        description = "you speak through MyRobot, a small robot on the table"

        async def show(self, cue):          # lights, screen, pose
            ...
        async def say(self, text, on_start=None):  # the robot's own text-to-speech
            if on_start:
                on_start(time.time())
            ...                              # return when the robot has finished speaking
"""

from __future__ import annotations

import time
from enum import Enum
from typing import AsyncIterator, Callable, Iterable, Optional

OnStart = Optional[Callable[[float], None]]


class Cue(str, Enum):
    """What the body should be showing. Only one is active at a time."""

    LISTENING = "listening"  # resting: following the discussion, nothing to add
    THINKING = "thinking"  # working on an answer someone asked for
    HAND_RAISED = "hand"  # has something to add and is waiting to be called on
    SPEAKING = "speaking"  # saying a line


class Body:
    """Base class for a robot (or screen, or laptop) that Kairos speaks through.

    Required: `show` and, if `has_own_voice`, `say`.
    Optional: `mic` (else run the bridge with another microphone), `play` (for
    the agent's synthesized voice), `stop_speaking`, `remind`, `acknowledge`,
    `look_at`, `show_recording`, `connect`, `close`.

    `kairos-check --body ...` (check.py) walks a body through all of these without a
    brain, one step at a time, so you can see that each one does what it should.
    """

    #: Short name sent to the brain (it appears in recorded runs).
    name: str = "robot"
    #: One sentence the brain can use when someone asks what Kairos is, written
    #: to follow "In this session ...", e.g. "you speak through Pepper, a
    #: humanoid robot in the room: you hear through its microphones".
    description: Optional[str] = None
    #: Sample rate of the 16-bit mono PCM that `mic()` yields.
    mic_rate: int = 16000
    #: The body can say text with its own text-to-speech.
    has_own_voice: bool = True
    #: The body can play raw PCM, so Kairos can use a synthesized voice instead.
    can_play_audio: bool = False
    #: Whether its microphone is echo-cancelled well enough to keep listening while it talks.
    hears_itself: bool = True
    #: What a person should see or hear at each step of `kairos-check` (check.py), a few
    #: words each, as in "its light ring is amber". Keys: "listening", "thinking", "hand",
    #: "speaking", "remind", "nod", "look", "recording", "voice", and "controls" (what to
    #: press to call on it). The check words any step left out in general terms.
    looks: dict = {}

    # ── Lifecycle ───────────────────────────────────────────────────────
    def attach(self, bridge) -> None:
        """Called by the Bridge it belongs to. Keep `bridge` if the robot has its
        own controls (a button, a touch sensor, a topic) that should call on Kairos
        (`await bridge.call_on()`) or dismiss it (`await bridge.dismiss()`)."""

    async def connect(self) -> None:
        """Open connections to the robot. Called once before the session starts."""

    async def close(self) -> None:
        """Put the robot back to rest and close connections."""
        await self.show(Cue.LISTENING)

    # ── Input ───────────────────────────────────────────────────────────
    def mic(self) -> AsyncIterator[bytes]:
        """Yield 16-bit little-endian mono PCM at `mic_rate`, in chunks of about
        50-200 ms, until cancelled. Raise NotImplementedError if the body has no
        microphone of its own (the bridge then uses `--mic laptop`)."""
        raise NotImplementedError

    # ── Output ──────────────────────────────────────────────────────────
    async def show(self, cue: Cue) -> None:  # pragma: no cover - abstract
        """Show a cue. Keep it quick; slow animations should run in the background.
        Suggested mapping: LISTENING = at rest; HAND_RAISED = a sustained, visible
        signal (a light, a raised arm, "I have a thought" on a screen); THINKING =
        a working signal; SPEAKING = a speaking signal."""
        raise NotImplementedError

    async def remind(self) -> None:
        """The hand has been up for a while: re-signal gently (blink, small move)."""
        await self.show(Cue.HAND_RAISED)

    async def say(self, text: str, on_start: OnStart = None) -> None:
        """Say `text` in the robot's own voice and return when it has finished.
        Call `on_start(time.time())` when its sound starts (or when it got the line,
        if the robot can't tell)."""
        raise NotImplementedError

    async def play(self, pcm: Iterable[bytes], rate: int, on_start: OnStart = None) -> None:
        """Play 16-bit mono PCM at `rate` (only if `can_play_audio`). `pcm` yields
        frames at roughly real-time pace. Return when playback has finished."""
        raise NotImplementedError

    async def stop_speaking(self) -> None:
        """Cut off whatever the robot is saying or playing."""

    async def acknowledge(self) -> None:
        """A silent acknowledgment that takes no turn: a nod, a glance toward the
        speaker. The brain asks for it (an `acknowledge` message) when the
        session's condition offers it (`--nod`), for example after someone shares
        something personal. Keep it short and quiet; it must not look like a
        raised hand."""

    async def look_at(self, azimuth_deg: Optional[float]) -> None:
        """Turn toward a direction, if the body can: degrees from straight ahead,
        positive to the robot's left, negative to its right. None means the rest
        pose (straight ahead)."""

    # ── Privacy ─────────────────────────────────────────────────────────
    async def show_recording(self, on: bool) -> None:
        """Show whether the session is being recorded (the transcript and Kairos's
        decisions, never audio): a small light, an icon or a line on a screen.
        Called when recording starts (`on=True`) and when it stops."""


def now() -> float:
    return time.time()
