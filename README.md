# Kairos

**An AI that raises its hand.**

Kairos joins a live, in-person discussion as a participant, not an assistant. It listens to the whole room, and when it has a question worth asking, it raises its hand and waits. It drafts while it waits, so when someone calls on it, it speaks about a second later: one short question aimed at what the group just said. It never interrupts and never takes the floor on its own. When someone shares something personal, it can simply nod.

This kit puts Kairos into any body: a laptop, a phone's browser, a $35 ESP32 with a light ring and two servos, or a social robot (Jibo, Furhat, Misty, NAO and Pepper, Reachy Mini, or anything on ROS 2). The brain is the same in every one of them; a body is a small Python class.

Here is a real rehearsal: the discussion is invented and spoken by a Mac's voices, the brain runs on Claude, and Kairos speaks in its synthesized voice.

```
[0:22] ▶ Theo: But counterfeit money has an obvious victim. Who exactly is harmed when a chatbot sounds human?
[0:28]    heard  Student: But counterfeit money has an obvious victim. Who exactly is harmed when a chatbot sounds human?
[0:29] ▶ Maya: Everyone who relies on knowing who they're talking to. Trust is the victim.
[0:29]    Kairos raises its hand: who is harmed when a chatbot sounds human, versus counterfeit money's clear victim
[0:33]    (the facilitator calls on Kairos)
[0:34]    heard  Student: Everyone who relies on knowing who they are talking to trust is the victim.
[0:34]    KAIROS: Is the victim of one fake twenty that obvious, though? If it gets spent and nobody notices,
           who lost anything? Isn't counterfeiting a crime mostly because it makes everyone trust cash less,
           which sounds a lot like not trusting anything you read online?
   ...
[1:13] ▶ Jordan: Kairos, what does Lindqvist say about watermarks?
[1:17]    heard  Student: Kairos, what does lintvist say about watermarks?
[1:21]    KAIROS: Lindqvist says watermarks help but are easily stripped. [...]
```

In another rehearsal, a student told the room about a parent's illness. With the disclosure policy on, Kairos nodded as the story went on and never raised its hand.

## Why it works this way

- **The hand is the point.** A raised hand adds friction in the right place: people form their own view before they hear the AI's, and a person, not the agent, decides when it speaks. Kairos holds one thought at a time, and lowers its hand if nobody calls on it within 70 seconds.
- **Prompts shape what it says; code decides when.** We tuned Kairos's prompts over eight seminar sessions and then varied them one element at a time with simulated students. Changing the prompts reliably changed what it said. Rules about when to speak held only where the situation was easy to recognize: a 90-second gap that lived only in the prompt was broken in about half of the runs. So rules that depend on what code can observe can be enforced in code: one thread at a time, the hand timeout, the minimum gap, not raising a hand while one person holds the floor (given speaker labels), and a policy for personal stories. A confidence threshold is enforced in code too, but it rests on the model's own report of how sure it is, and in those runs it never held a hand back.
- **A body that listens.** Every question takes a turn, and so does every kind invitation to say more. A body can acknowledge someone without taking the floor: turn toward the speaker, nod, keep its light dark. Kairos's nod is an option the brain can choose, and the disclosure policy makes it the only response to a personal story.
- **Built to be studied.** Every setting can change per session, so conditions run side by side on one brain. Sessions can be recorded (text and decisions, never audio), turned into after-class reports, and replayed with other settings. Scripted scenes and simulated seminars test a change before it meets a real room.
- **Private by default.** No audio is ever stored. Recordings use pseudonyms, can redact names you list, or can keep no text at all. Speech recognition, language models and the voice can all run on your own computer. The brain answers only to its own computer unless you open it to the network, and can then ask for a token.

## Five minutes, no robot, no keys

```
cd brain && npm install && npm run build && KAIROS_ALLOW_INJECT=1 npm start     # Node 20+
```

In a second terminal (Python 3.10+):

```
pip install -e "bridge[laptop]"
python -m kairos_bridge --body laptop
```

Without API keys the brain passes on every line and answers with a fallback line, which is enough to see the plumbing. Type `t Maya: Kairos, what do you think?` and Enter, and Kairos answers. The other keys: `c` calls on Kairos when its hand is up, `d` dismisses it, `r` says the last line again, `s` stops it talking, `m` mutes the microphone, `w`/`e` start and end the session, `q` quits.

Or skip Python and open `http://127.0.0.1:8787/` in a browser: the page is a body too, with a face that shows each cue ([docs/browser-body.md](docs/browser-body.md)).

![The browser body's face in its four cues: listening with a grey ring, hand up with an amber ring and a raised hand, thinking with a blue ring, speaking with a teal ring](docs/images/face-cues.png)

The lines in the picture are scripted, from the kit's invented scenes; [docs/images](docs/images/README.md) says how each picture was made.

## Tutorial

### 1. Give the brain its models and your readings

```
cd brain
npm run setup
```

The wizard asks for a language model (Anthropic, or any OpenAI-compatible server such as Ollama, LM Studio or vLLM), speech recognition (AssemblyAI in the brain, or none if the bridge recognizes speech itself), embeddings for the readings, an optional voice, and a sentence about your course. It copies your readings (PDFs, or text or Markdown files, named `Author Year - Title`) into `brain/Class Texts/` and builds the index Kairos searches when it drafts. With no readings of your own yet, `npm run setup -- --readings ../eval/readings` loads six short invented ones ([eval/readings](eval/readings)). Then `npm start`, or `docker compose up -d --build` from the top folder ([docs/setup.md](docs/setup.md), [docs/models.md](docs/models.md)).

By default the fast model (deciding on every line, the critic) is Claude Haiku 5.5, the speech model (everything Kairos says) Claude Opus 5.5, and the reading summaries Claude Sonnet 5.5.

### 2. Rehearse without a room

```
kairos-rehearse                                  # the built-in scene; or python -m kairos_bridge.rehearse
kairos-rehearse --show-scene > scene.txt         # copy it, edit it, play your own
kairos-rehearse --script scene.txt --voice agent --nod --record
```

A rehearsal speaks a scripted discussion with your computer's own voices (`say` on macOS, espeak-ng on Linux) and plays it into the brain through a fake body's microphone, at speaking pace, exactly as a microphone in the room would. When Kairos raises its hand, the rehearsal calls on it as a facilitator would, and everyone waits while it talks. You get the timeline above, and it exits with an error if the brain heard nothing or a question put to Kairos went unanswered. It is the quickest end-to-end check of your keys, your readings and your settings: speech recognition (in the brain, or with `--asr whisper` here), the language models, the voice. `--save-audio DIR` keeps what was said as WAV files.

A script is one turn per line (`Maya: I find that convincing.`), with `...` for a longer pause and `Context:` lines that tell the brain what the readings argue, for that rehearsal only.

### 3. Run a real session

```
python -m kairos_bridge --body laptop --remote 8790 --record
```

Put the laptop where Kairos would sit. `--remote 8790` prints a link for the facilitator's phone: a big **Call on Kairos** button that lights up when the hand is up, and what Kairos is doing ([docs/remote.md](docs/remote.md)). People can also call on it by name ("Kairos, go ahead"), or by the name your robot already has: set `KAIROS_NAME` ([docs/setup.md](docs/setup.md#calling-it-something-else)). `--record` keeps the transcript and Kairos's decisions (never audio) for a report, and Kairos says so to the room once.

<img src="docs/images/remote.png" width="280" alt="The phone remote while Kairos's hand is up: a Recording transcript badge, Hand up with what it wants to raise, a lit Call on Kairos button, then Dismiss, Say again, Stop talking, Mute mic and End session">

To keep speech on this computer, add `--asr whisper` (pip install -e "bridge[whisper]"): the bridge recognizes speech with Whisper and sends the brain only text ([docs/local-speech.md](docs/local-speech.md)). `--track-voices` labels anonymous voices (Voice 1, Voice 2, ...) so Kairos can tell who said what, and `--balance` lets it favour the quieter ones.

### 4. Put it in a robot

```
python -m kairos_bridge --body jibo --host 192.168.1.42 --voice agent
python -m kairos_bridge --body furhat --host 192.168.1.50
python -m kairos_bridge --body pepper --host 192.168.1.60 --opt robot_mic=1
python -m kairos_bridge --body diy --opt serial=/dev/ttyUSB0
python -m kairos_bridge --body ros2 --mic laptop
```

| Body | `--body` | Notes |
|---|---|---|
| Laptop | `laptop` | the system voice or Kairos's; can speak into a video call |
| Browser | (open the brain's page) | any phone or laptop; a face for each cue ([browser-body.md](docs/browser-body.md)) |
| Jibo | `jibo` | light ring and screen for the cues, head turns, nods; his voice or Kairos's |
| Furhat | `furhat` | its Remote API; gaze, nods, lip-synced voice |
| Misty II | `misty` | REST and WebSocket APIs; arm up for the hand |
| NAO, Pepper | `nao`, `pepper` | NAOqi through the `qi` SDK; animated speech |
| Reachy Mini | `reachy-mini` | the antennas carry the cues; head turns |
| DIY | `diy` | an ESP32, a NeoPixel ring and two servos, about $35 ([diy-body.md](docs/diy-body.md)); a simulator if you have no board yet |
| ROS 2 | `ros2` | a template that maps everything onto plain topics |

Every body keeps the same rules: it shows a sustained hand until it is called on, it never speaks on its own, it doesn't hear itself talk, and it says what it is when asked. With a microphone array, `--look-at doa` turns the robot toward whoever is speaking; `--multi jibo,diy` drives several bodies at once; `--mix-mic` lets Kairos hear a video call alongside the room ([docs/rooms.md](docs/rooms.md)).

Jibo has run Kairos in informal tabletop tests during development. The other robot bodies are tested against stand-ins for each robot's API, not yet on hardware; reports from people with the robots are welcome. One command makes such a report. It walks a body through every cue, its voice, a nod, a turn each way, the recording sign and its microphone, without a brain, and asks after each step whether you saw it:

```
kairos-check --body furhat --host 192.168.1.50      # or python -m kairos_bridge.check
```

The report it prints leaves out addresses and names ([docs/adapters.md](docs/adapters.md#checking-a-body-without-a-brain)).

### 5. Write a body for your own robot

```python
import asyncio
from kairos_bridge import Body, Bridge, Cue

LIGHT = {Cue.LISTENING: "off", Cue.HAND_RAISED: "amber", Cue.THINKING: "blue", Cue.SPEAKING: "teal"}

class MyRobot(Body):
    name = "myrobot"
    description = "you speak through MyRobot, a small robot on the table"

    async def show(self, cue):                # the hand stays up until Kairos is called on
        await my_robot.set_light(LIGHT[cue])  # your robot's own SDK

    async def say(self, text, on_start=None):
        await my_robot.speak(text)            # return once it has finished speaking

    # Optional: mic() for its microphone (or run with the laptop's), acknowledge() to nod,
    # look_at(degrees) to turn toward a speaker, remind() for a hand that has waited a while,
    # show_recording(on) for a recording light.

asyncio.run(Bridge(MyRobot(), "ws://127.0.0.1:8787/ws/audio").run())
```

[docs/adapters.md](docs/adapters.md) walks through it: what each cue should look like, the optional methods, and how to check a body without a brain (`kairos-check` runs on your own class too). The brain's side is one WebSocket per session ([docs/protocol.md](docs/protocol.md)), so a body can also be written in any language that speaks WebSocket, as the browser body is.

### 6. Tune it for your room

Each session can run under its own condition. Set it on the bridge's command line, or send it in the `condition` message:

| Flag | Setting | What it does |
|---|---|---|
| `--threshold 0.7` | `raise_threshold` | how sure Kairos must be to raise its hand |
| `--nod` | `acknowledge` | a silent nod becomes one of its options |
| `--disclosure-policy nonverbal` | `disclosure_policy` | a personal story only ever gets a nod, never a question; enforced in code |
| `--timing-gate --min-gap 120` | `timing_gate`, `min_gap_s` | the gap between its contributions, and no raised hand while one labelled speaker holds the floor; both enforced in code |
| `--friction-moves` | `friction_moves` | adds the *invite* and *counter* moves (ask after a story; voice the strongest objection when everyone agrees) |
| `--balance` | `balance` | it sees how much each voice has spoken |
| `--language es` | `language` | it listens and speaks in another language |
| `--label B` | `label` | a name for the condition, kept with recordings |

The brain answers with the settings in force, and keeps them with every recorded run ([docs/conditions.md](docs/conditions.md)).

### 7. After class: reports and replays

```
cd brain
npm run report                                         # the recorded runs
npm run report -- 2026-12-08_025204 --html class.html  # what Kairos did, hand by hand
npm run eval:replay -- 2026-12-08_025204 --env KAIROS_RAISE_THRESHOLD=0.75
```

A report shows the settings, a summary (contributions, hands raised and what came of them, how long people waited to call on it, nods, rules that held its hand down), what the session used (model calls and tokens, and a cost estimate at prices you give it) and a timeline ([docs/reports.md](docs/reports.md)). A replay types the session back into a fresh brain at the pace it was said, so you can see what a change to the prompts or the settings would have done in your own room. What a recording keeps, and how to keep less, is in [docs/privacy.md](docs/privacy.md).

### 8. Test a change before it meets a room

```
REPS=3 CONDS="A E P" eval/run-all.sh                  # scripted scenes under three conditions
node eval/simulate/seminar.mjs --port 8860 --topic confidant --turns 30 --condition P
```

`eval/` holds 14 invented scenes built from situations that come up in seminars (a disagreement about a reading, logistics, a student thinking aloud, a personal story, a quick consensus, a misattributed argument, a direct question), the conditions, a runner that plays them into a brain at speaking pace, and a scorer that prints what Kairos did in each ([docs/evaluation.md](docs/evaluation.md)). `eval/simulate/` lets a language model play a whole room of students for thirty turns.

## What you could do with it

- **Seminars and reading groups.** The use it was built for: a participant that has read everything, asks the question nobody asked, and stays out of the way otherwise.
- **Studio critiques, journal clubs, design reviews.** With the counter move, Kairos voices the strongest objection when a room agrees too fast; with readings indexed, it connects what is said to the papers or the brief.
- **Deliberation and town halls.** `--balance` and `--track-voices` let it notice who hasn't spoken; the disclosure policy keeps it from cross-examining someone's story.
- **Language classes.** `--language es` and a Whisper model in that language give students a conversation partner that waits its turn.
- **Hybrid rooms.** Kairos can hear a video call through `--mix-mic` and speak into it through a virtual audio device ([docs/rooms.md](docs/rooms.md)).
- **Human-robot interaction research.** Hold the brain fixed and vary the body: a laptop, a face in a browser, Jibo, Furhat, a DIY robot. Or hold the body fixed and vary the policy: nod or invite or silence, prompt rules or code rules, thresholds, timing. Every condition is a setting, every session can be recorded, reported and replayed, and the scripted scenes and simulated seminars give you a baseline before you recruit anyone.
- **Fully local deployments.** A local model through an OpenAI-compatible server (Ollama, LM Studio, vLLM), local embeddings, Whisper on the bridge and Piper or the system voice: nothing leaves the building ([docs/models.md](docs/models.md)).

## How it fits together

```
 room mic ──► brain ──────────────────────────────► bridge ──► body
             speech-to-text, decides on every         cues:  listening / hand up /
             utterance whether to raise a hand,              thinking / speaking
             drafts, critiques, answers questions     lines: the robot's own voice
             (TypeScript, /ws/audio)                         or Kairos's voice
                                                      (Python, a few methods per robot)
```

| Folder | What is in it |
|---|---|
| `brain/` | The Node server: sense-making on every line, drafting, the critic, conditions and gates, the reading index, recording, reports, replays, the browser body (`public/`) and the setup wizard ([brain/README.md](brain/README.md)) |
| `bridge/` | The Python bridge and its bodies, the phone remote, local speech recognition and voice tracking, rooms, and the rehearsal ([bridge/README.md](bridge/README.md)) |
| `eval/` | Scripted scenes, six invented sample readings, conditions, the runner and scorer, simulated seminars |
| `firmware/` | The DIY body's ESP32 firmware |
| `docs/` | One guide per topic, linked above |
| `scripts/` | The anonymity check and its pre-commit hook |

## Tests

```
cd brain && npm install && npm test        # prompts, gates and conditions, then end-to-end tests against a keyless brain
cd bridge && pip install -e ".[test]" && pytest
bash eval/test.sh
```

None of them needs an API key, and `.github/workflows/ci.yml` runs all of them, with the anonymity check, on every push. With a brain running, `KAIROS_LIVE_BRAIN=ws://127.0.0.1:8787/ws/audio pytest bridge/tests/test_live_brain.py` checks the bridge against it, and a rehearsal checks everything with real speech.

## Sharing it for double-blind review

`scripts/anon_check.py` looks through the repository for what would identify you: e-mail addresses, home-directory paths, keys, links to documents and accounts, and the names you list in a file kept outside the repository. `scripts/install-hooks.sh ~/private/terms.txt` runs it before every commit.

## License

Released under the MIT License (see LICENSE).
