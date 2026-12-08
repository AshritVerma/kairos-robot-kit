# Putting Kairos into your robot

A body is a Python class. The bridge does the rest: it holds the session with the brain, streams your microphone in, decides which cue to show, queues lines, tells the brain when each line started and ended, and handles call-on, dismiss and repeat.

## The smallest body

```python
import asyncio, time
from kairos_bridge import Body, Bridge, Cue

class MyRobot(Body):
    name = "myrobot"
    description = "you speak through MyRobot, a small robot on the seminar table"
    mic_rate = 16000

    async def connect(self):
        ...                                   # open your robot's SDK

    async def mic(self):                      # 16-bit mono PCM, ~100 ms chunks
        while True:
            yield await self.read_audio_chunk()

    async def show(self, cue):
        if cue == Cue.HAND_RAISED:
            ...                               # a sustained, visible signal
        elif cue == Cue.THINKING:
            ...
        elif cue == Cue.SPEAKING:
            ...
        else:                                 # Cue.LISTENING: at rest, attentive
            ...

    async def say(self, text, on_start=None):
        if on_start:
            on_start(time.time())             # when its sound starts, if you can tell
        await self.tts(text)                  # return once it has finished speaking

asyncio.run(Bridge(MyRobot(), "ws://127.0.0.1:8787/ws/audio").run())
```

No microphone on the robot? Leave out `mic()` and run with the laptop's: `Bridge(body, url, mic=lambda: laptop_mic(16000))` (from `kairos_bridge.adapters.laptop`), or `--mic laptop` on the command line.

## The cues

| Cue | When | Suggestions |
|---|---|---|
| `LISTENING` | Most of the time | At rest but attentive. Turning toward whoever is speaking helps people feel heard. |
| `HAND_RAISED` | Kairos has something to add and waits to be called on | Sustained and easy to see from across the table: a colored light, a raised arm, "I have a thought" on a screen. Keep it until the cue changes. `remind()` is called every 15 s while it stays up: blink or make a small move. |
| `THINKING` | Working on an answer someone asked for | A working signal, distinct from the hand. |
| `SPEAKING` | Saying a line | A speaking signal; gestures in time with speech if you have them. |

On Jibo: ring off, amber ring and "I have a thought", blue ring, teal ring.

## Optional methods

- `play(pcm, rate, on_start)`: play 16-bit mono PCM. Set `can_play_audio = True` and Kairos can speak in its synthesized voice on your robot (`--voice agent`, needs ELEVENLABS_API_KEY).
- `stop_speaking()`: cut off speech when someone dismisses Kairos.
- `remind()`: re-signal a raised hand (default: show the hand again).
- `acknowledge()`: a silent acknowledgment that takes no turn, such as a nod or a glance toward the speaker. The brain asks for it (`acknowledge`) when the session's condition offers it (`--nod`, or `--disclosure-policy nonverbal`), for example after someone shares something personal. Keep it short and quiet, and unlike the raised hand. Jibo nods; the laptop prints `( nods )`.
- `show_recording(on)`: show whether the session is being recorded (the transcript and Kairos's decisions, never audio): a small light, an icon, a line on a screen. The bridge calls it when the brain's `eval_status` turns recording on or off, and with `False` when the session ends. Default: nothing. The laptop prints it, Jibo shows "Transcript on" on his screen for a few seconds (not while his hand is up). The bridge also says "I'm keeping a transcript of this session, not audio." once per recorded run, in the body's voice (`--recording-notice TEXT` changes it, `--no-recording-notice` turns it off).
- `look_at(azimuth_deg)`: turn toward a direction: degrees from straight ahead, positive to the robot's left, `None` for the rest pose.
- `attach(bridge)`: keep the bridge if your robot has its own controls, such as a head-touch sensor that calls on Kairos: `await bridge.call_on()`.

Set `hears_itself = False` only if the robot's echo cancellation keeps its own voice out of its microphone; otherwise the bridge sends silence while it talks.

## Beyond the body

These work with any body and need nothing from it:

- A phone remote for the facilitator: `--remote PORT` ([remote.md](remote.md)).
- Speech recognition and telling voices apart on the bridge's computer: `--asr whisper`, `--track-voices` ([local-speech.md](local-speech.md)). A robot's microphone at any sample rate is resampled to 16 kHz for them.
- Condition settings for a study: `--label`, `--nod`, `--disclosure-policy`, `--timing-gate`, `--min-gap`, `--threshold`, `--language`, `--balance`, `--friction-moves` ([protocol.md](protocol.md#condition-settings)). In Python: `Bridge(body, url, settings={"label": "B", "acknowledge": True})`.
- No robot at all: the browser body ([browser-body.md](browser-body.md)).

## Testing a body without a brain

`bridge/tests/test_bridge.py` runs the bridge against a stand-in brain and checks the messages and cues. Copy one of its tests, swap `FakeBody` for your body (or a stub of its SDK), and you can check your cue mapping on a laptop. Then run against a real brain with no API keys (`KAIROS_ALLOW_INJECT=1 npm start` in `brain/`) and type lines with `t`.

## ROS 2

`adapters/ros2.py` publishes `cue`, `say`, `stop` and `gesture` topics and listens for `call_on`, `dismiss`, `speech_done` and `audio`. Your robot then needs only a small node that maps those onto its own lights, gestures and text-to-speech. It is a template, not yet tested on hardware.
