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

## Checking a body without a brain

`kairos-check` walks one body through everything the bridge will ask of it, a step at a time. It needs no brain, no API key and no discussion, so it is the first thing to run once a robot is on the network:

```
kairos-check --body furhat --host 192.168.1.20
kairos-check --body nao --host nao.local --opt hand=left --report nao.txt
kairos-check --body diy --opt serial=/dev/ttyUSB0 --only hand,nod,look
```

(`python -m kairos_bridge.check` is the same command, and it takes the bridge's `--body`, `--host` and `--opt`.) Before each step it says what to look for on that body, such as "its LED ring is amber and it raises its brows". After the step you answer `y`, `n`, `a` (do it again) or `u` (couldn't tell). The whole check takes a couple of minutes. The robot lights up, moves a little and makes sound, so give it room.

| Step | What happens |
|---|---|
| `connect` | The connection opens, as it would for the bridge. |
| `listening`, `thinking`, `hand`, `speaking` | Each cue is shown. |
| `remind` | The reminder that the hand is still up. |
| `say` | A line in the robot's own voice. The check times it: a `say()` that returns before the line could have been spoken would have the bridge open the microphone on the robot's own voice. |
| `stop` | A long line is started and cut off, and the check measures how soon `say()` returns. |
| `play` | Two soft notes through `play()`, the way Kairos's synthesized voice arrives (`--voice agent`). |
| `nod`, `look` | The silent nod, then a turn to its left, to its right and back. |
| `recording` | The recording sign comes on, then goes off. |
| `mic` | Its microphone is listened to for three seconds: how much audio came, in what size pieces, and how loud. |
| `controls` | The check waits for you to use the body's own control: the DIY body's button, a ROS 2 `call_on` message. |
| `close` | The body goes back to rest. This also happens if you stop the check with Ctrl-C. |

A step the body has no method for is reported as "not on this body", not as a failure. `--yes` asks nothing and reports what the body accepted, `--only` and `--skip` choose steps (`--skip say,stop,play` for a quiet check), `--pause` sets how long each cue is held, and `--report FILE` saves the report. The command exits with 1 if a step failed or wasn't seen.

The report at the end looks like this one, from the DIY body's simulator:

```
=== kairos-check report ===
kit:        kairos-bridge 0.1.0
body:       diy (DiyBody), options: serial=<set>
described:  yes
computer:   Linux 6.8.0, Python 3.13.18
date:       2026-12-08
asked:      a person answered after each step

ok                connect    0.0 s; it answers 'OK KAIROS 1'
ok                hand
ok                remind
NOT SEEN          nod        they said: 'the ring dimmed but the head stayed still: no nod servo fitted yet'
ok                look
ok                recording
ok                controls   the call-on arrived after 0.8 s
ok                close

8 steps: 7 ok, 1 NOT SEEN.
  ok: it worked (a person saw or heard it, where there is something to see or hear)
  NOT SEEN: the body took the command, and the person did not see or hear it happen
```

A report leaves out addresses, device names and anything else that names you or your network, so it can be passed on as it is. If you check one of the kit's bodies on its robot, that report is the note asked for under [Ready-made bodies](#ready-made-bodies).

For a body of your own, give the class a `looks` dictionary and the check describes each step in your words (keys: `listening`, `thinking`, `hand`, `speaking`, `remind`, `nod`, `look`, `recording`, `voice`, and `controls` for what to press):

```python
class MyRobot(Body):
    looks = {"hand": "its chest light is amber and its arm is up", "nod": "its head dips"}
```

From Python, `await Check(MyRobot()).run()` runs the same steps without asking (`from kairos_bridge.check import Check`), and `.report()` gives the text.

To test your cue mapping in code, `bridge/tests/test_bridge.py` runs the bridge against a stand-in brain and checks the messages and cues. Copy one of its tests, swap `FakeBody` for your body (or a stub of its SDK), and you can check it on a laptop. Then run against a real brain with no API keys (`KAIROS_ALLOW_INJECT=1 npm start` in `brain/`) and type lines with `t`.

## ROS 2

`adapters/ros2.py` publishes `cue`, `say`, `stop`, `gesture` and `look_at` (std_msgs/Float32, degrees, NaN for rest) topics and listens for `call_on`, `dismiss`, `speech_done` and `audio`. Your robot then needs only a small node that maps those onto its own lights, gestures and text-to-speech. It is a template, not yet tested on hardware; `bridge/tests/test_ros2.py` checks its topics against fake ROS modules.

## Ready-made bodies

| Body | `--body` | Reaches the robot through | Speaks with | Hears with |
|---|---|---|---|---|
| Laptop | `laptop` | | the system voice, or Kairos's voice | the laptop's microphone |
| Jibo | `jibo` | `--host`: his MCP tools and audio ports | his voice, or Kairos's | his microphone |
| ROS 2 | `ros2` | topics (a template) | your node | the `audio` topic, or the laptop |
| Misty II | `misty` | `--host`: REST API and event WebSocket | Misty's voice, or Kairos's (uploaded WAV) | the laptop |
| Furhat | `furhat` | `--host`: the Remote API skill (port 54321) | Furhat's voice, or Kairos's (lip-synced) | the laptop |
| Reachy Mini | `reachy-mini` | the robot's Python SDK and daemon; `--host` for the Wireless | the robot's speaker, or the laptop | the laptop, or `robot_mic=1` |
| NAO, Pepper | `nao`, `pepper` | `--host`: NAOqi with the `qi` SDK | ALAnimatedSpeech (with gestures), or Kairos's voice | the laptop, or `robot_mic=1` |
| DIY ESP32 | `diy` | `--opt serial=/dev/ttyUSB0`, or `--host` over Wi-Fi | the laptop | the laptop |

Bodies that can't stream their own microphone use the laptop's automatically. Optional SDKs are extras: `pip install "kairos-bridge[reachy-mini]"`, `[naoqi]`, `[diy]` (pyserial, needed on Windows), `[rooms]` (numpy and sounddevice, for `--look-at`, `--mix-mic` and output devices).

A body's options are its constructor's keyword arguments, given as `--opt key=value` (`--opt hand=left`, `--opt volume=70`):

| Body | Options |
|---|---|
| `laptop` | `quiet`, `output_device` (a sound device for Kairos's voice, see rooms.md) |
| `jibo` | `host`, `mirror_gaze`, `mcp_port` (9010), `audio_port` (3838) |
| `misty` | `host`, `port` (80), `hand` (right or left), `volume` (0-100), `pubsub_url`, `timeout` |
| `furhat` | `host`, `port` (54321), `voice`, `mirror_gaze`, `audio_host`, `audio_port`, `timeout` |
| `reachy-mini` | `host`, `port` (8000), `speaker` (robot or laptop), `robot_mic`, `hand`, `look_height_m`, `output_device`, `media_backend` |
| `nao`, `pepper` | `host`, `port` (9559), `animated`, `language`, `volume` (0-100), `hand`, `led_groups`, `robot_mic`, `awareness`, `listen_url` |
| `diy` | `serial` or `host`, `tcp_port` (7777), `baud`, `output_device`, `timeout` |

Notes:

- Misty II: its API records audio to files rather than streaming it, so Kairos listens through the laptop. A line counts as finished when Misty reports `TextToSpeechComplete`; without the event WebSocket the bridge waits about as long as the line takes.
- Furhat: start the Remote API skill on the robot first. For Kairos's synthesized voice the bridge serves each line as a WAV file that Furhat fetches, so Furhat must be able to reach this computer (`audio_port` fixes the port for a firewall rule). Gaze locations are taken as x to Furhat's left, y up, z ahead; `--opt mirror_gaze=1` flips x if it looks the wrong way (Jibo has the same option).
- Reachy Mini: the antennas carry the cues (one swings out like a raised hand). Playing through the robot's speaker needs the SDK's media support (GStreamer when the robot is remote); without it the bridge speaks through the laptop and says so.
- NAO and Pepper: the `qi` package talks to NAOqi 2.8 and later. Their autonomous life turns the head toward sounds on its own; with `--look-at doa`, add `--opt awareness=0`. The microphone (`robot_mic=1`) and Kairos's voice go through ALAudioDevice; the robot must be able to connect back to this computer for the microphone. The ROS 2 route works too: run the naoqi_driver2 package with `--body ros2` and a small node that publishes Kairos's `say` on the driver's speech topic, turns `look_at` degrees into a HeadYaw angle, and passes the driver's audio to `audio`.
- DIY: see diy-body.md (parts, wiring, flashing, the line protocol, and a simulator to try it without hardware).

Jibo has run Kairos in informal tabletop tests during development. The other robot bodies have not been tested on hardware yet. Every body, Jibo included, is tested against a stand-in that checks the calls each cue, line, nod and turn makes: a stand-in for Jibo's MCP tools, speaker and microphone, a stub HTTP and WebSocket server for Misty and Furhat, fake `reachy_mini`, `qi` and `rclpy` modules, and the DIY simulator over TCP and a pseudo-terminal. If you run one of them on its robot, a note on what worked and what didn't is welcome: `kairos-check` ([above](#checking-a-body-without-a-brain)) writes one in a couple of minutes.

## Turning, nodding and the recording light

- `look_at(azimuth_deg)`: turn toward a direction, in degrees: 0 straight ahead, positive to the robot's left, None back to rest. `--look-at doa` calls it from a microphone array's estimate of where the voice comes from (rooms.md). Jibo turns his head, Misty and NAO/Pepper turn the head, Furhat attends a point, Reachy Mini points its head (and turns its body when needed), the DIY body turns its pan servo and lights an LED on that side, the laptop prints the direction, ROS 2 publishes it.
- `acknowledge()`: a silent nod; every robot body nods (Jibo and NAO/Pepper with an animation or head move, the DIY body with its tilt servo).
- `show_recording(on)`: the DIY body lights a red LED while the session is recorded.

To run several bodies at once (`--multi`), or to bring in people on a video call, see rooms.md.
