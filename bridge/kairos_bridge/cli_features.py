"""Command-line options for the bridge's optional features.

Condition settings for the session, the phone remote, speech recognition and
voice tracking on this computer, the laptop's text-to-speech engine, and the
recording notice. With none of these options the bridge behaves as it always
has. `add_arguments` adds the options to the parser; `Features` turns them into
Bridge arguments and runs the remote beside the bridge.
"""

from __future__ import annotations

import argparse
import asyncio
from typing import Optional

from .bridge import RECORDING_NOTICE
from .tts import TTS_ENGINES, make_tts


def add_arguments(p: argparse.ArgumentParser) -> None:
    g = p.add_argument_group("condition (settings the brain uses for this session)")
    g.add_argument("--label", help="a name for this condition, kept with a recorded run")
    g.add_argument("--nod", action="store_true",
                   help="let Kairos acknowledge silently (a nod) instead of only passing or raising its hand")
    g.add_argument("--disclosure-policy", choices=("nonverbal", "off"),
                   help="nonverbal: never raise a hand to probe something personal someone shared; nod instead")
    g.add_argument("--timing-gate", action="store_true", help="enforce the minimum gap between contributions in code")
    g.add_argument("--min-gap", type=float, metavar="S", help="minimum seconds between contributions (brain default 90)")
    g.add_argument("--threshold", type=float, metavar="X", help="how sure Kairos must be to raise its hand (0 to 1)")
    g.add_argument("--language", metavar="CODE",
                   help="the language Kairos speaks (en, es, ...); also used by --asr whisper and --tts")
    g.add_argument("--balance", action="store_true",
                   help="tell Kairos how much each anonymous voice has spoken, so it can favour quieter ones")
    g.add_argument("--friction-moves", action="store_true", help="allow Kairos's experimental friction moves")

    g = p.add_argument_group("the brain")
    g.add_argument("--brain-token", metavar="TOKEN",
                   help="the brain's token, if it has one (default: KAIROS_TOKEN on this computer)")

    g = p.add_argument_group("phone remote")
    g.add_argument("--remote", type=int, metavar="PORT", help="serve a phone remote for the facilitator on PORT")
    g.add_argument("--remote-host", default="0.0.0.0",
                   help="address the remote listens on (default: every interface, so a phone can reach it)")
    g.add_argument("--remote-token", help="the remote's access token (default: random, or KAIROS_REMOTE_TOKEN)")

    g = p.add_argument_group("listening on this computer")
    g.add_argument("--asr", choices=("server", "whisper"), default="server",
                   help="server: stream audio to the brain (default); whisper: recognize speech here, send only text")
    g.add_argument("--whisper-model", metavar="NAME",
                   help="Whisper model size or folder (default base.en, or base for other languages)")
    g.add_argument("--vad", choices=("energy", "webrtc"), default="energy",
                   help="how speech is found for --asr whisper and --track-voices (webrtc needs webrtcvad)")
    g.add_argument("--track-voices", action="store_true",
                   help="tell the brain who is speaking (Voice 1, Voice 2, ...) from how voices sound")
    g.add_argument("--voice-threshold", type=float, default=1.3, metavar="X",
                   help="how different two voices must sound to get different labels (lower splits more)")

    g = p.add_argument_group("speaking")
    g.add_argument("--tts", choices=TTS_ENGINES, help="the laptop body's text-to-speech (default system)")
    g.add_argument("--tts-voice", metavar="VOICE", help="a system voice name, or a Piper .onnx model for --tts piper")
    g.add_argument("--recording-notice", default=RECORDING_NOTICE, metavar="TEXT",
                   help=f'said once when the brain starts recording (default "{RECORDING_NOTICE}")')
    g.add_argument("--no-recording-notice", action="store_true",
                   help="say nothing when recording starts (the body still shows it)")


def condition_settings(args: argparse.Namespace) -> dict:
    """The settings to send in `condition`: only the ones given on the command line."""
    if args.threshold is not None and not 0.0 <= args.threshold <= 1.0:
        raise SystemExit("--threshold must be between 0 and 1")
    if args.min_gap is not None and args.min_gap < 0:
        raise SystemExit("--min-gap can't be negative")
    settings: dict = {}
    if args.label:
        settings["label"] = args.label
    if args.nod:
        settings["acknowledge"] = True
    if args.disclosure_policy:
        settings["disclosure_policy"] = args.disclosure_policy
    if args.timing_gate:
        settings["timing_gate"] = True
    if args.min_gap is not None:
        settings["min_gap_s"] = args.min_gap
    if args.threshold is not None:
        settings["raise_threshold"] = args.threshold
    if args.language:
        settings["language"] = args.language
    if args.balance:
        settings["balance"] = True
    if args.friction_moves:
        settings["friction_moves"] = True
    return settings


class Features:
    def __init__(self, args: argparse.Namespace, body, log=print):
        self.args, self.body, self.log = args, body, log
        self.settings = condition_settings(args)
        self.recognizer = None
        self.voices = None
        self.vad = None
        self.remote = None
        try:
            if args.asr == "whisper":
                from .asr import WhisperRecognizer  # noqa: PLC0415 - optional

                self.recognizer = WhisperRecognizer(args.whisper_model, language=args.language)
            if args.track_voices:
                from .voices import VoiceTracker  # noqa: PLC0415 - optional

                self.voices = VoiceTracker(threshold=args.voice_threshold)
            if self.recognizer or self.voices:
                from .vad import make_vad  # noqa: PLC0415 - optional

                self.vad = make_vad(args.vad)
        except ImportError as e:
            extra = "whisper" if args.asr == "whisper" else "voices"
            hint = 'pip install "kairos-bridge[webrtcvad]"' if "webrtcvad" in str(e) else f'pip install "kairos-bridge[{extra}]"'
            raise SystemExit(f"[kairos] {e.name or e} is missing: {hint}") from e
        self._configure_tts()

    def _configure_tts(self) -> None:
        args = self.args
        if not (args.tts or args.tts_voice or args.language):
            return  # the body's own default, exactly as before
        if not hasattr(self.body, "tts"):
            if args.tts or args.tts_voice:
                self.log(f"[kairos] --tts applies to the laptop body; the {self.body.name} body uses its own voice.")
            return
        try:
            self.body.tts = make_tts(args.tts or "system", voice=args.tts_voice, language=args.language)
        except ValueError as e:
            raise SystemExit(f"[kairos] {e}") from e

    def bridge_options(self) -> dict:
        notice: Optional[str] = None if self.args.no_recording_notice else self.args.recording_notice
        return {"settings": self.settings, "recognizer": self.recognizer, "voices": self.voices, "vad": self.vad,
                "recording_notice": notice, "token": getattr(self.args, "brain_token", None)}

    async def prepare(self) -> None:
        """Load the speech model before the session, so a missing model shows up at once."""
        if self.recognizer is None:
            return
        name = getattr(self.recognizer, "model_name", self.recognizer.name)
        self.log(f"[kairos] loading the speech recognition model ({name}; the first time it is downloaded)…")
        try:
            await asyncio.to_thread(self.recognizer.load)
        except Exception as e:  # noqa: BLE001 - explain and stop
            raise SystemExit(f"[kairos] couldn't load the speech model {name}: {e}") from e

    async def start(self, bridge) -> None:
        if self.args.remote is None:
            return
        from .remote import Remote  # noqa: PLC0415

        self.remote = Remote(bridge, self.args.remote, self.args.remote_host, self.args.remote_token)
        try:
            await self.remote.start()
        except OSError as e:
            raise SystemExit(f"[kairos] can't serve the phone remote on port {self.args.remote}: {e}") from e
        self.log(f"[kairos] phone remote: {self.remote.url}  (open it on a phone on the same network)")

    async def stop(self) -> None:
        if self.remote is not None:
            await self.remote.stop()
