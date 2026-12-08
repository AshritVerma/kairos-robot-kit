"""Ready-made bodies. `make_body("laptop")`, `make_body("jibo", host=...)`,
`make_body("misty", host=...)`, `make_body("diy", serial="/dev/ttyUSB0")`, ...

A body's options are its constructor's keyword arguments (`body_options(kind)`);
on the command line they are `--opt key=value`. To add a robot, write a `Body`
subclass (see body.py and docs/adapters.md) and either pass it to `Bridge`
yourself or register it in KINDS.
"""

from __future__ import annotations

import importlib
import inspect

# kind -> (module in this package, class)
KINDS = {
    "laptop": ("laptop", "LaptopBody"),
    "jibo": ("jibo", "JiboBody"),
    "ros2": ("ros2", "Ros2Body"),
    "fake": ("fake", "FakeBody"),
    "misty": ("misty", "MistyBody"),
    "furhat": ("furhat", "FurhatBody"),
    "reachy-mini": ("reachy_mini", "ReachyMiniBody"),
    "nao": ("naoqi", "NaoBody"),
    "pepper": ("naoqi", "PepperBody"),
    "diy": ("diy", "DiyBody"),
}
BODIES = tuple(KINDS)
ALIASES = {"ros2": {"ros_prefix": "prefix", "ros_mic_rate": "mic_rate"}}  # command-line names


def body_class(kind: str):
    if kind not in KINDS:
        raise SystemExit(f"Unknown body {kind!r}: use {', '.join(BODIES)}.")
    module, name = KINDS[kind]
    return getattr(importlib.import_module(f".{module}", __name__), name)


def body_options(kind: str) -> dict[str, inspect.Parameter]:
    """The options a body takes: its constructor's keyword parameters."""
    params = inspect.signature(body_class(kind).__init__).parameters
    return {name: p for name, p in params.items()
            if name != "self" and p.kind in (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY)}


def convert(value, param: inspect.Parameter):
    """A command-line string as the type of the option's default (or its annotation)."""
    if not isinstance(value, str):
        return value
    default, hint = param.default, str(param.annotation)
    if isinstance(default, bool) or (default is None and "bool" in hint):
        word = value.strip().lower()
        if word in ("1", "true", "yes", "on"):
            return True
        if word in ("0", "false", "no", "off"):
            return False
        raise ValueError(f"{param.name} takes yes or no, not {value!r}")
    if isinstance(default, int) or (default is None and "int" in hint and "float" not in hint):
        return int(value)
    if isinstance(default, float) or (default is None and "float" in hint):
        return float(value)
    return value


def make_body(kind: str, **options):
    """Build a body by name. Options it doesn't take are left out (so one set of options
    can serve several bodies), None means "its default", and strings are converted to
    each option's type."""
    cls = body_class(kind)
    params = body_options(kind)
    aliases = ALIASES.get(kind, {})
    kwargs = {}
    for key, value in options.items():
        key = aliases.get(key, key)
        if value is not None and key in params:
            kwargs[key] = convert(value, params[key])
    return cls(**kwargs)
