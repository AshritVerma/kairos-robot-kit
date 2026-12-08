"""Ready-made bodies. `make_body("laptop")`, `make_body("jibo", host=...)`, `make_body("ros2")`.

To add a robot, write a `Body` subclass (see body.py and docs/adapters.md) and
either pass it to `Bridge` yourself or register it here.
"""

from __future__ import annotations


def make_body(kind: str, **options):
    if kind == "laptop":
        from .laptop import LaptopBody
        return LaptopBody(quiet=options.get("quiet", False))
    if kind == "jibo":
        from .jibo import JiboBody
        return JiboBody(host=options.get("host"))
    if kind == "ros2":
        from .ros2 import Ros2Body
        return Ros2Body(prefix=options.get("ros_prefix", "/kairos"), mic_rate=options.get("ros_mic_rate", 16000),
                        description=options.get("description"))
    if kind == "fake":
        from .fake import FakeBody
        return FakeBody()
    raise SystemExit(f"Unknown body {kind!r}: use laptop, jibo, ros2 or fake.")


BODIES = ("laptop", "jibo", "ros2", "fake")
