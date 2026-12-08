"""The ROS 2 body against fake `rclpy` and `std_msgs` modules: the topics it publishes
for each cue, line, nod and turn, the topics it listens to, and a session through the
whole bridge. It checks the template's wiring, not a ROS 2 installation or a robot."""

import asyncio
import math
import sys
import time
import types

import pytest
from bodies_helpers import MockBrain, wait_for

from kairos_bridge import Bridge, Cue
from kairos_bridge.adapters import make_body
from kairos_bridge.adapters.ros2 import Ros2Body


class FakeRos:
    """What the fake modules record: publishers and subscriptions by topic, and the calls to rclpy."""

    def __init__(self):
        self.publishers: dict[str, "FakePublisher"] = {}
        self.subscriptions: dict[str, tuple[type, object]] = {}
        self.events: list[str] = []  # init, spin, destroy_node, shutdown
        self.nodes: list[str] = []

    def published(self, topic: str) -> list:
        return [m.data if hasattr(m, "data") else None for m in self.publishers[topic].messages]

    def deliver(self, topic: str, message) -> None:
        """A message arriving on a topic the body subscribed to."""
        self.subscriptions[topic][1](message)


class FakePublisher:
    def __init__(self, kind):
        self.kind, self.messages = kind, []

    def publish(self, message):
        assert isinstance(message, self.kind), f"published a {type(message).__name__} on a {self.kind.__name__} topic"
        self.messages.append(message)


@pytest.fixture
def ros(monkeypatch):
    world = FakeRos()

    def message(name, has_data=True):
        def init(self, data=None):
            if has_data:
                self.data = data
        return type(name, (), {"__init__": init})

    msg = types.ModuleType("std_msgs.msg")
    msg.String, msg.Float32, msg.UInt8MultiArray = message("String"), message("Float32"), message("UInt8MultiArray")
    msg.Empty = message("Empty", has_data=False)
    std_msgs = types.ModuleType("std_msgs")
    std_msgs.msg = msg

    class Node:
        def __init__(self, name):
            world.nodes.append(name)

        def create_publisher(self, kind, topic, qos):
            world.publishers[topic] = FakePublisher(kind)
            return world.publishers[topic]

        def create_subscription(self, kind, topic, callback, qos):
            world.subscriptions[topic] = (kind, callback)

        def destroy_node(self):
            world.events.append("destroy_node")

    rclpy = types.ModuleType("rclpy")
    rclpy.init = lambda: world.events.append("init")
    rclpy.spin = lambda node: world.events.append("spin")
    rclpy.shutdown = lambda: world.events.append("shutdown")
    node_module = types.ModuleType("rclpy.node")
    node_module.Node = Node
    rclpy.node = node_module
    for name, module in (("rclpy", rclpy), ("rclpy.node", node_module), ("std_msgs", std_msgs), ("std_msgs.msg", msg)):
        monkeypatch.setitem(sys.modules, name, module)
    world.msg = msg
    return world


class FakeBridge:
    def __init__(self):
        self.actions: list[str] = []

    async def call_on(self):
        self.actions.append("call_on")

    async def dismiss(self):
        self.actions.append("dismiss")


async def connected(ros, **options) -> Ros2Body:
    body = Ros2Body(**options)
    await body.connect()
    return body


def test_without_ros_it_says_what_is_missing(monkeypatch):
    monkeypatch.setitem(sys.modules, "rclpy", None)  # importing it now fails
    with pytest.raises(SystemExit, match="needs rclpy and std_msgs"):
        Ros2Body()


async def test_its_topics(ros):
    await connected(ros)
    assert ros.events[:2] == ["init", "spin"] and ros.nodes == ["kairos_bridge"]
    kinds = {topic: pub.kind.__name__ for topic, pub in ros.publishers.items()}
    assert kinds == {"/kairos/cue": "String", "/kairos/say": "String", "/kairos/stop": "Empty",
                     "/kairos/gesture": "String", "/kairos/look_at": "Float32"}
    assert {topic: kind.__name__ for topic, (kind, _) in ros.subscriptions.items()} == {
        "/kairos/call_on": "Empty", "/kairos/dismiss": "Empty", "/kairos/speech_done": "Empty",
        "/kairos/audio": "UInt8MultiArray"}


async def test_the_command_line_options_set_the_prefix_the_rate_and_the_description(ros):
    body = make_body("ros2", ros_prefix="/table_robot/", ros_mic_rate="48000", description="you speak through a lamp")
    await body.connect()
    assert set(ros.publishers) == {f"/table_robot/{t}" for t in ("cue", "say", "stop", "gesture", "look_at")}
    assert body.mic_rate == 48000 and body.description == "you speak through a lamp"


async def test_each_cue_is_published_by_name(ros):
    body = await connected(ros)
    for cue in (Cue.HAND_RAISED, Cue.THINKING, Cue.SPEAKING, Cue.LISTENING):
        await body.show(cue)
    assert ros.published("/kairos/cue") == ["hand", "thinking", "speaking", "listening"]


async def test_a_line_waits_for_the_robot_to_say_it_is_done(ros):
    body = await connected(ros)
    started: list[float] = []
    t0 = time.time()
    saying = asyncio.create_task(body.say("Who decides what counts as harm?", on_start=started.append))
    await wait_for(lambda: ros.published("/kairos/say") == ["Who decides what counts as harm?"])
    await asyncio.sleep(0.2)
    assert not saying.done() and len(started) == 1  # still waiting for the robot
    ros.deliver("/kairos/speech_done", ros.msg.Empty())
    await asyncio.wait_for(saying, 2)
    assert time.time() - t0 < 2.0  # well before the fallback wait (2 s and 0.6 s a word)


async def test_stopping_publishes_stop_and_ends_the_line(ros):
    body = await connected(ros)
    saying = asyncio.create_task(body.say("A line that gets cut off."))
    await wait_for(lambda: ros.published("/kairos/say"))
    await body.stop_speaking()
    await asyncio.wait_for(saying, 2)
    assert len(ros.publishers["/kairos/stop"].messages) == 1


async def test_a_robot_that_never_reports_back_is_not_waited_for_forever(ros):
    body = await connected(ros)
    t0 = time.time()
    await body.say("Hm?")  # one word: 2 s and 0.6 s
    assert 2.4 <= time.time() - t0 < 4.0


async def test_a_nod_and_a_turn(ros):
    body = await connected(ros)
    await body.acknowledge()
    await body.look_at(-35)
    await body.look_at(None)
    assert ros.published("/kairos/gesture") == ["nod"]
    looks = ros.published("/kairos/look_at")
    assert looks[0] == -35.0 and math.isnan(looks[1])  # NaN: back to rest


async def test_the_robots_own_controls_reach_the_bridge(ros):
    body = await connected(ros)
    bridge = FakeBridge()
    body.attach(bridge)
    ros.deliver("/kairos/call_on", ros.msg.Empty())
    await wait_for(lambda: bridge.actions == ["call_on"])
    ros.deliver("/kairos/dismiss", ros.msg.Empty())
    await wait_for(lambda: bridge.actions == ["call_on", "dismiss"])


async def test_a_control_message_before_the_bridge_is_attached_is_ignored(ros):
    await connected(ros)
    ros.deliver("/kairos/call_on", ros.msg.Empty())  # nothing to call on yet: no error


async def test_the_audio_topic_is_its_microphone(ros):
    body = await connected(ros, mic_rate=16000)
    heard: list[bytes] = []

    async def listen():
        async for chunk in body.mic():
            heard.append(chunk)
    task = asyncio.create_task(listen())
    for i in (1, 2, 3):
        ros.deliver("/kairos/audio", ros.msg.UInt8MultiArray(data=[i] * 320))  # a list of bytes, as ROS delivers it
    await wait_for(lambda: len(heard) == 3)
    task.cancel()
    assert heard == [bytes([i]) * 320 for i in (1, 2, 3)]


async def test_closing_rests_the_robot_and_shuts_ros_down(ros):
    body = await connected(ros)
    await body.show(Cue.SPEAKING)
    await body.close()
    assert ros.published("/kairos/cue")[-1] == "listening" and ros.events[-2:] == ["destroy_node", "shutdown"]


async def test_a_session_on_ros2_through_the_bridge(ros):
    brain = await MockBrain().start()
    body = Ros2Body()
    bridge = Bridge(body, brain.url, log=lambda _s: None)
    run = asyncio.create_task(bridge.run())
    try:
        await asyncio.wait_for(brain.connected.wait(), 3)
        await wait_for(lambda: "condition" in brain.types())
        assert next(m for m in brain.received if m["type"] == "condition")["body"] == "ros2"
        await brain.send(type="ready")
        ros.deliver("/kairos/audio", ros.msg.UInt8MultiArray(data=[0] * 3200))
        await wait_for(lambda: brain.binary > 0)  # the audio topic reaches the brain

        await brain.send(type="state", state="hand_raised")
        await wait_for(lambda: ros.published("/kairos/cue")[-1:] == ["hand"])
        ros.deliver("/kairos/call_on", ros.msg.Empty())  # a button on the robot
        await wait_for(lambda: "call_on" in brain.types())

        await brain.send(type="state", state="speaking")
        await brain.send(type="agent_utterance", line_id=1, text="What would change your mind?")
        await wait_for(lambda: ros.published("/kairos/say") == ["What would change your mind?"])
        assert ros.published("/kairos/cue")[-1] == "speaking"
        ros.deliver("/kairos/speech_done", ros.msg.Empty())
        await wait_for(lambda: [m["state"] for m in brain.received if m["type"] == "playback"] == ["start", "end"])

        await brain.send(type="acknowledge", utterance_id="u4", reason="a personal story")
        await wait_for(lambda: ros.published("/kairos/gesture") == ["nod"])
    finally:
        bridge.quit()
        await asyncio.wait_for(run, 5)
        await brain.stop()
    assert ros.published("/kairos/cue")[-1] == "listening" and ros.events[-1] == "shutdown"
