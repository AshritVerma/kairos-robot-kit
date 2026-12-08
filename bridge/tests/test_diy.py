"""The DIY body: its line protocol (the firmware's parser on the host and the Python
simulator, against the same vectors) and the `diy` adapter over TCP and serial."""

import asyncio
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from bodies_helpers import MockBrain, bind_any_async, wait_for

from kairos_bridge import Cue
from kairos_bridge.adapters.diy import DiyBody, DiyError, DiyLink
from kairos_bridge.diy_sim import DiySimulator, DiyState, handle_line, wrap_round

FIRMWARE = Path(__file__).resolve().parents[2] / "firmware" / "esp32-kairos"
VECTORS = FIRMWARE / "test" / "protocol_vectors.txt"


def vectors():
    for line in VECTORS.read_text().splitlines():
        if line and not line.startswith("#"):
            command, _, reply = line.partition(" => ")
            yield command, reply


def test_simulator_follows_the_protocol_vectors():
    state = DiyState()
    checked = 0
    for command, want in vectors():
        assert handle_line(command, state) == want, command
        checked += 1
    assert checked > 50


def test_simulator_edge_cases():
    state = DiyState()
    assert handle_line("", state) is None and handle_line(" \t ", state) is None
    assert handle_line("x" * 65, state) == "ERR line too long"
    assert handle_line("CUE hand\r", state) == "OK" and state.cue == "hand"
    assert handle_line("BRIGHT ²", state) == "ERR bad argument"
    assert wrap_round(-179.5) == 180 and wrap_round(0.5) == 1 and wrap_round(-0.5) == -1


@pytest.mark.skipif(not shutil.which("g++"), reason="needs g++ to build the firmware's host tests")
def test_firmware_protocol_on_the_host(tmp_path):
    exe = tmp_path / "protocol_test"
    build = subprocess.run(["g++", "-std=c++11", "-Wall", "-Wextra", "-Werror", "-o", str(exe),
                            str(FIRMWARE / "test" / "protocol_test.cpp")], capture_output=True, text=True)
    assert build.returncode == 0, build.stderr
    run = subprocess.run([str(exe), str(VECTORS)], capture_output=True, text=True, timeout=30)
    assert run.returncode == 0, run.stdout + run.stderr
    assert "ok:" in run.stdout


class FakeBridge:
    def __init__(self):
        self.actions: list[str] = []

    async def call_on(self):
        self.actions.append("call_on")

    async def dismiss(self):
        self.actions.append("dismiss")


@pytest.fixture
async def sim_tcp():
    sim = DiySimulator()
    server = await bind_any_async(lambda port: sim.serve_tcp("127.0.0.1", port))
    sim.port = server.sockets[0].getsockname()[1]
    yield sim
    await sim.close()


async def exercise(body: DiyBody, sim: DiySimulator) -> None:
    await body.connect()
    assert body.version == "OK KAIROS 1"
    await body.show(Cue.HAND_RAISED)
    assert sim.state.cue == "hand"
    await body.remind()
    await body.acknowledge()
    await body.look_at(-20.4)
    await body.show_recording(True)
    assert (sim.state.reminds, sim.state.nods, sim.state.look, sim.state.recording) == (1, 1, -20, True)
    await body.look_at(None)
    assert sim.state.look is None
    await body.show(Cue.SPEAKING)
    await body.close()
    assert (sim.state.cue, sim.state.recording, sim.state.look) == ("listening", False, None)
    assert sim.state.commands[:2] == ["hello", "cue listening"]


async def test_over_tcp(sim_tcp):
    await exercise(DiyBody(host="127.0.0.1", tcp_port=sim_tcp.port), sim_tcp)


@pytest.mark.skipif(os.name != "posix", reason="pseudo-terminals are POSIX")
async def test_over_serial():
    sim = DiySimulator()
    path = sim.open_pty()
    try:
        await exercise(DiyBody(serial=path), sim)
    finally:
        await sim.close()


async def test_the_button_calls_on_and_dismisses(sim_tcp):
    body = DiyBody(host="127.0.0.1", tcp_port=sim_tcp.port)
    bridge = FakeBridge()
    body.attach(bridge)
    await body.connect()
    await sim_tcp.press()
    await wait_for(lambda: bridge.actions == ["call_on"])
    await sim_tcp.press(long=True)
    await wait_for(lambda: bridge.actions == ["call_on", "dismiss"])
    await body.close()


async def test_refusals_and_silence_raise(sim_tcp):
    link = DiyLink(lambda event: None, timeout=0.5)
    await link.open_tcp("127.0.0.1", sim_tcp.port)
    with pytest.raises(DiyError, match="bad argument"):
        await link.command("CUE dancing")
    assert await link.command("STATE") == "OK cue=listening rec=0 look=rest bright=80"
    link.close()
    with pytest.raises(DiyError, match="not connected"):
        await link.command("HELLO")


async def test_unreachable_body_is_explained():
    body = DiyBody(host="127.0.0.1", tcp_port=8839, timeout=0.3)
    with pytest.raises(SystemExit, match="Can't reach the DIY body"):
        await body.connect()


def test_needs_a_place(monkeypatch):
    monkeypatch.delenv("KAIROS_DIY_HOST", raising=False)
    monkeypatch.delenv("KAIROS_DIY_SERIAL", raising=False)
    with pytest.raises(SystemExit):
        DiyBody()


async def test_command_line_end_to_end(sim_tcp, monkeypatch):
    """`python -m kairos_bridge --body diy --host ...` against a stand-in brain and the simulator."""
    from kairos_bridge import __main__ as cli

    async def quiet_mic(self):
        while True:
            await asyncio.sleep(0.05)
            yield bytes(1600)

    monkeypatch.setattr(DiyBody, "mic", quiet_mic)
    brain = await MockBrain().start()
    try:
        args = cli.parse_args(["--body", "diy", "--host", "127.0.0.1", "--opt", f"tcp_port={sim_tcp.port}",
                               "--brain", brain.url, "--seconds", "1.2"])
        run = asyncio.create_task(cli.main(args))
        await asyncio.wait_for(brain.connected.wait(), 3)
        await wait_for(lambda: "condition" in brain.types())
        assert [m for m in brain.received if m["type"] == "condition"][0]["body"] == "diy"
        await brain.send(type="ready")
        await brain.send(type="state", state="hand_raised")
        await wait_for(lambda: sim_tcp.state.cue == "hand")
        await sim_tcp.press()  # the body's button calls on Kairos
        await wait_for(lambda: "call_on" in brain.types())
        await wait_for(lambda: brain.binary > 0)  # the microphone streams
        await asyncio.wait_for(run, 5)
        assert sim_tcp.state.cue == "listening"  # put back to rest on quit
    finally:
        await brain.stop()


def test_simulator_command_line_needs_a_transport():
    run = subprocess.run([sys.executable, "-m", "kairos_bridge.diy_sim"], capture_output=True, text=True,
                         cwd=Path(__file__).resolve().parents[1], timeout=30)
    assert run.returncode == 2 and "--tcp" in run.stderr
