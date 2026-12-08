"""Kairos on any ROS 2 robot (template).

The adapter turns Kairos's cues and lines into plain ROS 2 topics, so a robot
only needs a small node of its own that maps them onto its lights, gestures and
text-to-speech. Topics (under `--ros-prefix`, default /kairos):

  published by the bridge                 subscribed by the bridge
  cue      std_msgs/String  listening|      call_on      std_msgs/Empty  call on Kairos
                            thinking|hand|  dismiss      std_msgs/Empty  dismiss it
                            speaking        speech_done  std_msgs/Empty  the robot finished a line
  say      std_msgs/String  a line to say   audio        std_msgs/UInt8MultiArray  16-bit mono PCM
  stop     std_msgs/Empty   stop talking                 at --ros-mic-rate (optional; else use
  gesture  std_msgs/String  "nod"                        --mic laptop)
  look_at  std_msgs/Float32 direction to face in degrees (0 ahead, positive to
                            the robot's left; NaN = back to rest)

Untested on hardware: treat it as a starting point. Needs a ROS 2 install with
rclpy (source your ROS setup before running).
"""

from __future__ import annotations

import asyncio
import threading
import time

from ..body import Body, Cue

SAY_TIMEOUT_PER_WORD_S = 0.6  # if the robot never reports speech_done


class Ros2Body(Body):
    name = "ros2"
    description = "you speak through a robot in the room"
    has_own_voice = True
    looks = {  # what your own node receives; what the robot does with it is that node's
        "listening": 'your node gets "listening" on the cue topic',
        "thinking": 'your node gets "thinking" on the cue topic',
        "hand": 'your node gets "hand" on the cue topic',
        "speaking": 'your node gets "speaking" on the cue topic',
        "remind": 'your node gets "hand" on the cue topic again',
        "nod": 'your node gets "nod" on the gesture topic',
        "look": "your node gets the direction in degrees on the look_at topic (NaN for rest)",
        "voice": "your node gets the line on the say topic, and publishes speech_done when the robot has said it",
        "controls": "publish std_msgs/Empty on the call_on topic",
    }

    def __init__(self, prefix: str = "/kairos", mic_rate: int = 16000, description: str | None = None):
        try:
            import rclpy  # noqa: F401
            from std_msgs.msg import Empty, Float32, String, UInt8MultiArray  # noqa: F401
        except ImportError as e:
            raise SystemExit("The ROS 2 body needs rclpy and std_msgs: source your ROS 2 setup first.") from e
        self.prefix = prefix.rstrip("/")
        self.mic_rate = mic_rate
        if description:
            self.description = description
        self.bridge = None
        self._done = threading.Event()
        self._audio: asyncio.Queue[bytes] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def attach(self, bridge) -> None:
        self.bridge = bridge

    async def connect(self) -> None:
        import rclpy
        from rclpy.node import Node
        from std_msgs.msg import Empty, Float32, String, UInt8MultiArray

        self._loop = asyncio.get_running_loop()
        self._audio = asyncio.Queue()
        rclpy.init()
        node = self.node = Node("kairos_bridge")
        t = lambda name: f"{self.prefix}/{name}"  # noqa: E731
        self.pub_cue = node.create_publisher(String, t("cue"), 10)
        self.pub_say = node.create_publisher(String, t("say"), 10)
        self.pub_stop = node.create_publisher(Empty, t("stop"), 10)
        self.pub_gesture = node.create_publisher(String, t("gesture"), 10)
        self.pub_look = node.create_publisher(Float32, t("look_at"), 10)
        node.create_subscription(Empty, t("call_on"), lambda _m: self._control("call_on"), 10)
        node.create_subscription(Empty, t("dismiss"), lambda _m: self._control("dismiss"), 10)
        node.create_subscription(Empty, t("speech_done"), lambda _m: self._done.set(), 10)
        node.create_subscription(UInt8MultiArray, t("audio"),
                                 lambda m: self._loop.call_soon_threadsafe(self._audio.put_nowait, bytes(m.data)), 10)
        self._String, self._Empty, self._Float32 = String, Empty, Float32
        threading.Thread(target=rclpy.spin, args=(node,), daemon=True).start()

    async def close(self) -> None:
        import rclpy
        await self.show(Cue.LISTENING)
        self.node.destroy_node()
        rclpy.shutdown()

    def _control(self, what: str) -> None:
        if self.bridge is not None:
            asyncio.run_coroutine_threadsafe(getattr(self.bridge, what)(), self._loop)

    async def mic(self):
        while True:
            yield await self._audio.get()

    async def show(self, cue: Cue) -> None:
        self.pub_cue.publish(self._String(data=cue.value))

    async def say(self, text: str, on_start=None) -> None:
        self._done.clear()
        if on_start:
            on_start(time.time())
        self.pub_say.publish(self._String(data=text))
        timeout = 2.0 + SAY_TIMEOUT_PER_WORD_S * len(text.split())
        await asyncio.to_thread(self._done.wait, timeout)

    async def stop_speaking(self) -> None:
        self.pub_stop.publish(self._Empty())
        self._done.set()

    async def acknowledge(self) -> None:
        self.pub_gesture.publish(self._String(data="nod"))

    async def look_at(self, azimuth_deg) -> None:
        self.pub_look.publish(self._Float32(data=float("nan") if azimuth_deg is None else float(azimuth_deg)))
