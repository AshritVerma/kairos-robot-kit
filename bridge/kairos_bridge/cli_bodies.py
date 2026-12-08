"""Command-line options for bodies and rooms, used by `python -m kairos_bridge`.

    --body misty --host 192.168.1.20
    --body diy --opt serial=/dev/ttyUSB0
    --multi furhat,diy --opt furhat.host=192.168.1.20 --opt diy.host=192.168.1.30   (the first one speaks)
    --look-at doa --mic-channels 2 --mic-spacing 0.1                                 (turn toward the speaker)
    --mix-mic "BlackHole 2ch"                                                        (hear a video call too)
    --body laptop --opt output_device="BlackHole 16ch"                               (speak into the call)

`--opt KEY=VALUE` sets an option of the body (see `adapters.body_options`);
`KIND.KEY=VALUE` sets it for one body of `--multi`; `doa.KEY=VALUE` tunes the
speaker tracking (`DoaMic`'s arguments, e.g. doa.flip=1, doa.min_interval_s=2);
`mix.gains=1,0.7` sets the loudness of each mixed microphone.
"""

from __future__ import annotations

import inspect
from typing import Callable, Optional

from .adapters import BODIES, body_options, convert, make_body
from .rooms import MultiBody, has_mic

DOA_FIXED = {"self", "source", "channels", "spacing_m", "on_azimuth", "rate", "geometry", "positions", "paused", "log"}


def add_body_args(parser) -> None:
    g = parser.add_argument_group("bodies and rooms (see docs/adapters.md and docs/rooms.md)")
    g.add_argument("--opt", action="append", default=[], metavar="KEY=VALUE",
                   help="a body option, e.g. serial=/dev/ttyUSB0; KIND.KEY=VALUE for one body of --multi, "
                        "doa.KEY=VALUE for --look-at doa (repeatable)")
    g.add_argument("--multi", metavar="KIND,KIND", help="several bodies at once; the first one listed speaks")
    g.add_argument("--look-at", choices=("off", "doa"), default="off",
                   help="turn toward whoever is speaking; doa: from a microphone array's direction of arrival")
    g.add_argument("--mic-channels", type=int, default=2, help="channels of the microphone array (default 2)")
    g.add_argument("--mic-spacing", type=float, metavar="METERS", help="distance between neighbouring microphones")
    g.add_argument("--mic-geometry", choices=("linear", "circular"), default="linear",
                   help="a row of microphones (channel 0 at the robot's left) or a ring (default linear)")
    g.add_argument("--mic-device", metavar="DEVICE", help="the room microphone: a sound device's name or number")
    g.add_argument("--mix-mic", action="append", default=[], metavar="DEVICE",
                   help="also hear this input device, e.g. a video call's audio through BlackHole, VB-Cable or a "
                        "PulseAudio monitor (repeatable)")
    g.add_argument("--list-devices", action="store_true", help="list sound devices and exit")


def parse_opts(items) -> dict[Optional[str], dict[str, str]]:
    """{scope: {key: value}} from KEY=VALUE and SCOPE.KEY=VALUE strings (scope None: every body)."""
    scoped: dict[Optional[str], dict[str, str]] = {}
    for item in items or []:
        key, sep, value = item.partition("=")
        key = key.strip()
        if not sep or not key:
            raise SystemExit(f"--opt takes KEY=VALUE, not {item!r}")
        scope, dot, name = key.partition(".")
        if dot:
            scoped.setdefault(scope, {})[name] = value
        else:
            scoped.setdefault(None, {})[key] = value
    return scoped


def _kinds(args) -> list[str]:
    multi = getattr(args, "multi", None)
    kinds = [k.strip() for k in multi.split(",") if k.strip()] if multi else [args.body]
    for kind in kinds:
        if kind not in BODIES:
            raise SystemExit(f"Unknown body {kind!r}: use {', '.join(BODIES)}.")
    return kinds


def _check_opts(opts: dict, kinds: list[str]) -> None:
    takes = {kind: body_options(kind) for kind in kinds}
    for key in opts.get(None, {}):
        if not any(key in options for options in takes.values()):
            listing = "; ".join(f"{kind}: {', '.join(options) or 'none'}" for kind, options in takes.items())
            raise SystemExit(f"No body here takes the option {key!r}. Options: {listing}")
    for scope, values in opts.items():
        if scope in (None, "doa", "mix"):
            continue
        if scope not in takes:
            raise SystemExit(f"--opt {scope}.…: {scope} isn't one of the bodies ({', '.join(kinds)})")
        for key in values:
            if key not in takes[scope]:
                raise SystemExit(f"The {scope} body has no option {key!r}; it takes: {', '.join(takes[scope])}")


def build_body(args):
    """The body (or bodies) the command line asks for. With --look-at doa the body is
    wrapped in a MultiBody, which tells the speaker tracking when Kairos is talking."""
    if getattr(args, "list_devices", False):
        from .devices import list_devices
        try:
            print(list_devices())
        except RuntimeError as e:
            raise SystemExit(str(e)) from e
        raise SystemExit(0)
    kinds = _kinds(args)
    opts = parse_opts(getattr(args, "opt", []))
    _check_opts(opts, kinds)
    common = {"host": getattr(args, "host", None), "ros_prefix": getattr(args, "ros_prefix", None),
              "ros_mic_rate": getattr(args, "ros_mic_rate", None), "description": getattr(args, "describe", None)}
    bodies = []
    for kind in kinds:
        options = {**common, **opts.get(None, {}), **opts.get(kind, {})}
        try:
            bodies.append(make_body(kind, **options))
        except ValueError as e:
            raise SystemExit(f"--opt for the {kind} body: {e}") from e
    if len(bodies) == 1 and getattr(args, "look_at", "off") != "doa":
        return bodies[0]
    return MultiBody(bodies, voice=0)


def _doa_options(values: dict[str, str]) -> dict:
    from .doa import DoaMic
    params = {name: p for name, p in inspect.signature(DoaMic.__init__).parameters.items() if name not in DOA_FIXED}
    out = {}
    for key, value in values.items():
        if key not in params:
            raise SystemExit(f"--opt doa.{key}: no such setting; choose from {', '.join(params)}")
        out[key] = value if key == "mic_channels" else convert(value, params[key])
    return out


def _mix_options(values: dict[str, str]) -> dict:
    out = {}
    for key, value in values.items():
        if key == "gains":
            out["gains"] = [float(g) for g in value.split(",") if g.strip()]
        elif key == "max_lag_ms":
            out["max_lag_ms"] = int(value)
        else:
            raise SystemExit(f"--opt mix.{key}: no such setting; choose from gains, max_lag_ms")
    return out


def build_mic(args, body, mic: Optional[Callable] = None) -> Optional[Callable]:
    """The microphone for the Bridge: a function returning a stream, or None for the
    body's own. `mic` is the one already chosen (--mic laptop). Bodies without a
    microphone get the laptop's; --mic-device picks another device; --look-at doa
    records several channels and turns the body toward the speaker; --mix-mic adds
    other inputs."""
    look = getattr(args, "look_at", "off") == "doa"
    device = getattr(args, "mic_device", None)
    mixes = list(getattr(args, "mix_mic", None) or [])
    rate = body.mic_rate
    if mic is None and not look and not device and not has_mic(body):
        from .adapters.laptop import laptop_mic
        print(f"[kairos] the {body.name} body has no microphone of its own; using the laptop's")
        mic = lambda: laptop_mic(rate)  # noqa: E731
    if not (look or device or mixes):
        return mic
    opts = parse_opts(getattr(args, "opt", []))
    if look:
        doa_options = _doa_options(opts.get("doa", {}))
        if args.mic_channels < 2:
            raise SystemExit("--look-at doa needs a microphone with two or more channels (--mic-channels)")
        if not args.mic_spacing:
            raise SystemExit("--look-at doa needs --mic-spacing: the distance between neighbouring microphones "
                             "in meters")
        paused = (lambda: body.talking) if isinstance(body, MultiBody) else None
    mix_options = _mix_options(opts.get("mix", {}))

    def room():
        if look:
            from .devices import device_input
            from .doa import DoaMic
            source = device_input(device, rate=rate, channels=args.mic_channels)
            return DoaMic(source, args.mic_channels, args.mic_spacing, body.look_at, rate=rate,
                          geometry=args.mic_geometry, paused=paused, **doa_options)
        if device:
            from .devices import device_mic
            return device_mic(device, rate)
        return mic() if mic else body.mic()

    if not mixes:
        return room

    def mixed():
        from .devices import device_mic
        from .rooms import MicSource, mix_mics
        inputs = [MicSource(device_mic(name, rate), rate) for name in mixes]
        return mix_mics(MicSource(room(), rate), *inputs, rate=rate, **mix_options)

    return mixed
