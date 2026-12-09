# kairos-bridge

The robot side of Kairos, an AI discussion participant that raises its hand and speaks only when called on. The bridge holds a session with Kairos's brain, streams a microphone in, and turns what the brain sends back into what a body shows and says. A body is a small Python class.

```
pip install -e "bridge[laptop]"            # from the repository's top folder; Python 3.10+
python -m kairos_bridge --body laptop      # the brain is at ws://127.0.0.1:8787/ws/audio by default
```

Start the brain first (the repository's top-level README; it runs without API keys). If the brain was started with a token, pass `--brain-token`, or set `KAIROS_TOKEN` here ([docs/setup.md](../docs/setup.md#who-can-reach-the-brain)). If the brain goes by another name (`KAIROS_NAME`), the bridge hears it from the brain and follows; there is nothing to set here.

## Bodies

| `--body` | What it is | Extra to install |
|---|---|---|
| `laptop` | this computer's microphone and voice | `[laptop]` |
| `jibo` | Jibo, through his MCP tools and audio ports | |
| `furhat` | Furhat, through its Remote API | |
| `misty` | Misty II, through its REST and WebSocket APIs | |
| `nao`, `pepper` | NAO and Pepper, through NAOqi | `[naoqi]` |
| `reachy-mini` | Reachy Mini, through its SDK | `[reachy-mini]` |
| `diy` | an ESP32 with a light ring and two servos ([docs/diy-body.md](../docs/diy-body.md)), or its simulator | `[diy]` on Windows |
| `ros2` | a template that maps everything onto ROS 2 topics | a ROS 2 install |
| `fake` | only records what it is asked to do; for tests and dry runs | |

Jibo has run Kairos in informal tabletop tests during development. The other robot bodies have not been on hardware yet; all of them, Jibo included, are tested against stand-ins for each robot's API. To write a body for another robot, subclass `Body` and give it `show(cue)` and `say(text)`: [docs/adapters.md](../docs/adapters.md).

```python
import asyncio
from kairos_bridge import Body, Bridge, Cue

class MyRobot(Body):
    name = "myrobot"
    description = "you speak through MyRobot, a small robot on the table"

    async def show(self, cue):      # Cue.LISTENING, HAND_RAISED, THINKING or SPEAKING
        ...

    async def say(self, text, on_start=None):
        ...                         # return once it has finished speaking

asyncio.run(Bridge(MyRobot(), "ws://127.0.0.1:8787/ws/audio").run())
```

## What else is in the package

| | |
|---|---|
| `kairos-check` | Walks one body through every cue, its voice, a nod, a turn, the recording sign, its microphone and its own button, without a brain, and prints a short report: the first thing to run on a robot (`python -m kairos_bridge.check`, [docs/adapters.md](../docs/adapters.md#checking-a-body-without-a-brain)) |
| `kairos-rehearse` | Plays a scripted discussion into the brain with this computer's voices and reports what Kairos did: a full check without a room (`python -m kairos_bridge.rehearse`) |
| `--remote PORT` | A page for the facilitator's phone: call on Kairos, dismiss it, see what it is doing ([docs/remote.md](../docs/remote.md)) |
| `--asr whisper`, `--track-voices`, `--tts` | Speech recognition, telling voices apart and text-to-speech on this computer; extras `[whisper]`, `[voices]`, `[piper]`, `[webrtcvad]` ([docs/local-speech.md](../docs/local-speech.md)) |
| `--multi`, `--look-at doa`, `--mix-mic` | Several bodies at once, turning toward whoever speaks, and people on a video call; extra `[rooms]` ([docs/rooms.md](../docs/rooms.md)) |
| `--label`, `--nod`, `--disclosure-policy`, `--timing-gate`, ... | The session's condition settings ([docs/conditions.md](../docs/conditions.md)) |
| `python -m kairos_bridge.diy_sim` | A stand-in for the DIY body's firmware, over TCP or a serial device |

`python -m kairos_bridge --help` lists every option.

## Tests

```
pip install -e "bridge[test]" && pytest bridge/tests
```

No robot and no API key is needed. Some tests start the real brain without keys and are skipped until it is built (`cd brain && npm ci && npm run build`); the tests of the browser body and the phone remote also need Playwright and Chrome, a Whisper test needs a model, and a Piper test needs a voice. `pytest -rs` says what was skipped and why.
