"""Run the bridge from a terminal.

    python -m kairos_bridge --body laptop
    python -m kairos_bridge --body jibo --host 192.168.1.42
    python -m kairos_bridge --body ros2 --mic laptop

Keys: c call on Kairos, d dismiss, r say that again, s stop talking, m mute the
mic, w start the session, e end it, t type a line (brain needs
KAIROS_ALLOW_INJECT=1), q quit.

Optional features (cli_features.py): condition settings (--label, --nod, ...),
a phone remote (--remote PORT), speech recognition and voice tracking on this
computer (--asr whisper, --track-voices) and the laptop's voice (--tts).
"""

from __future__ import annotations

import argparse
import asyncio
import sys
import threading

from . import cli_features
from .adapters import BODIES
from .adapters.laptop import laptop_mic
from .bridge import DEFAULT_BRAIN_URL, Bridge
from .cli_bodies import add_body_args, build_body, build_mic
from .voice import AgentVoice

KEYS = ("Keys: c call on Kairos, d dismiss, r say that again, s stop talking, m mute, "
        "w start, e end, t type a line, q quit")


def parse_args(argv=None):
    p = argparse.ArgumentParser(prog="kairos-bridge", description="Put Kairos into a robot.")
    p.add_argument("--body", choices=BODIES, default="laptop", help="which body to use (default laptop)")
    p.add_argument("--brain", default=DEFAULT_BRAIN_URL, help=f"the brain's WebSocket (default {DEFAULT_BRAIN_URL})")
    p.add_argument("--host", help="the robot's name or IP address (jibo, misty, furhat, nao, pepper, reachy-mini, diy)")
    p.add_argument("--voice", choices=("robot", "agent"), default="robot",
                   help="the robot's own voice, or Kairos's synthesized voice (needs ELEVENLABS_API_KEY)")
    p.add_argument("--mic", choices=("body", "laptop"), default="body", help="whose microphone to use")
    p.add_argument("--record", action="store_true", help="have the brain record the session (transcript and decisions, no audio)")
    p.add_argument("--no-start", action="store_true", help="wait for w before starting the session")
    p.add_argument("--ros-prefix", default="/kairos", help="topic prefix for the ros2 body")
    p.add_argument("--ros-mic-rate", type=int, default=16000, help="sample rate of the ros2 audio topic")
    p.add_argument("--describe", help="one sentence about the body, for when someone asks what Kairos is")
    p.add_argument("--seconds", type=float, help="quit after this many seconds (for scripted tests)")
    cli_features.add_arguments(p)
    add_body_args(p)
    return p.parse_args(argv)


def start_key_reader(loop, keys: asyncio.Queue) -> None:
    def run():
        while True:
            line = sys.stdin.readline()
            if not line:
                loop.call_soon_threadsafe(keys.put_nowait, ("q", None))
                return
            key = line[:1].lower()
            text = line[1:].strip() or None
            loop.call_soon_threadsafe(keys.put_nowait, (key, text))
            if key == "q":
                return
    threading.Thread(target=run, daemon=True).start()


async def handle_keys(bridge: Bridge, keys: asyncio.Queue) -> None:
    while True:
        key, text = await keys.get()
        if key == "c":
            await bridge.call_on()
        elif key == "d":
            await bridge.dismiss()
        elif key == "r":
            await bridge.repeat()
        elif key == "s":
            await bridge.stop_talking()
        elif key == "m":
            bridge.set_muted(not bridge.muted)
            print(f"  (microphone {'muted' if bridge.muted else 'on'})")
        elif key == "w":
            await bridge.start_session()
        elif key == "e":
            await bridge.end_session()
        elif key == "t" and text:
            speaker, _, said = text.partition(":")
            await bridge.inject(said.strip() if said else text, speaker.strip() if said else "Student")
        elif key == "q":
            bridge.quit()
            return


async def main(args) -> None:
    body = build_body(args)
    if args.describe:
        body.description = args.describe
    voice = None
    if args.voice == "agent":
        voice = AgentVoice.from_env()
        if voice is None:
            print("[kairos] --voice agent needs ELEVENLABS_API_KEY; using the robot's own voice.")
        elif not body.can_play_audio:
            print(f"[kairos] the {body.name} body can't play audio; using its own voice.")
            voice = None
    mic = None
    if args.mic == "laptop":
        rate = body.mic_rate
        mic = lambda: laptop_mic(rate)  # noqa: E731
    mic = build_mic(args, body, mic)
    features = cli_features.Features(args, body)
    await features.prepare()
    bridge = Bridge(body, args.brain, voice=voice, mic=mic, record=args.record, **features.bridge_options())
    await features.start(bridge)
    runner = asyncio.create_task(bridge.run(start=not args.no_start))
    print(f"[kairos] {body.name} body, brain at {args.brain}. {KEYS}")
    if args.seconds:
        await asyncio.sleep(args.seconds)
        bridge.quit()
    else:
        keys: asyncio.Queue = asyncio.Queue()
        start_key_reader(asyncio.get_running_loop(), keys)
        await handle_keys(bridge, keys)
    await runner
    await features.stop()


def _cli() -> None:
    try:
        asyncio.run(main(parse_args()))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    _cli()
