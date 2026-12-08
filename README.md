# Kairos robot kit

Kairos is an AI participant for live, in-person group discussion. It listens to the room, raises a "hand" when it judges that a question would sharpen the discussion, drafts while its hand is up, and speaks only when a person calls on it. This kit lets you put Kairos into any robot, or run it on a laptop with no robot at all.

```
 room mic ──► brain ──────────────────────────────► bridge ──► body
             speech-to-text, decides on every         cues:  listening / hand up /
             utterance whether to raise a hand,              thinking / speaking
             drafts, critiques, answers questions     lines: the robot's own voice
             (TypeScript, /ws/audio)                         or Kairos's voice
                                                      (Python, ~6 methods per robot)
```

- **`brain/`** decides when to speak and what to say. It is a Node server with one WebSocket per session (`/ws/audio`); the protocol is in [docs/protocol.md](docs/protocol.md).
- **`bridge/`** connects the brain to a body: it streams the body's microphone in, and turns what the brain sends into cues and speech. A body is a small Python class ([docs/adapters.md](docs/adapters.md)).
- Ready-made bodies: **laptop** (no robot: terminal cues, the computer's text-to-speech and microphone), **jibo** (Jibo, over its local MCP and audio ports), **ros2** (a template that maps everything onto plain ROS 2 topics), and **fake** (for tests).

## Quick start (no robot)

1. The brain (Node 20 or later):

   ```
   cd brain
   cp .env.example .env        # add ANTHROPIC_API_KEY and ASSEMBLYAI_API_KEY at least
   npm install && npm run build
   npm start                   # ws://127.0.0.1:8787/ws/audio
   ```

   Describe your course in `KAIROS_COURSE_CONTEXT`, and put your readings in `brain/Class Texts/` (see the README there). With no keys at all the brain still runs and answers with a fallback line, which is enough to try a body.

2. The bridge (Python 3.10 or later):

   ```
   pip install -e "bridge[laptop]"
   python -m kairos_bridge --body laptop
   ```

   Talk to the room. Say "Hey Kairos, ..." to ask it something, or press `c` and Enter to call on it when its hand is up. Keys: `c` call on, `d` dismiss, `r` say that again, `s` stop talking, `m` mute, `w`/`e` start/end the session, `t Name: words` type a line (needs `KAIROS_ALLOW_INJECT=1` in the brain), `q` quit.

## On a robot

```
python -m kairos_bridge --body jibo --host 192.168.1.42            # Jibo's own voice
python -m kairos_bridge --body jibo --host 192.168.1.42 --voice agent   # Kairos's voice (ELEVENLABS_API_KEY)
python -m kairos_bridge --body ros2 --mic laptop                    # any ROS 2 robot; see adapters/ros2.py
```

For another robot, subclass `Body` (implement `show(cue)` and `say(text)`, and `mic()` if it has a microphone) and run `Bridge(MyRobot(), url).run()`. [docs/adapters.md](docs/adapters.md) walks through it, with what each cue should look like.

## Design rules every body keeps

- **Only speak when called on.** The brain raises a hand; a person decides. The bridge never speaks on its own.
- **A sustained hand signal.** The hand-up cue should stay visible until Kairos is called on or lowers its hand (after 70 s by default), and re-signal gently when the brain sends a reminder.
- **Don't hear yourself.** The bridge sends silence instead of the microphone while the body talks, unless the body says its echo cancellation is good enough (`hears_itself = False`).
- **Say what you are.** Each body sends one sentence about itself (`Body.description`), which the brain uses when someone asks what Kairos is.

## Privacy

The brain keeps the transcript only for the running session and saves no audio. With `--record` it saves the transcript and its own decisions (never audio) so a session can be replayed with other settings; tell the room before you record. Speech goes to the speech-to-text service and the transcript to the language-model and embedding providers you configure.

## Tests

```
cd brain && npm install && npm test     # prompt and gating tests, then the WebSocket tests against a keyless brain
cd bridge && pip install -e ".[test]" && pytest
```

None of them needs an API key. `bridge/tests/test_live_brain.py` also runs the bridge end to end against a running brain when `KAIROS_LIVE_BRAIN` is set to its WebSocket URL.

## License

Released under the MIT License (see LICENSE).
