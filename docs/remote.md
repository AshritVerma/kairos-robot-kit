# Phone remote for the facilitator

With a robot in the room, the facilitator needs a way to call on Kairos that isn't a laptop keyboard. `--remote PORT` serves a small page from the bridge for any phone on the same network.

```
python -m kairos_bridge --body jibo --host 192.168.1.42 --remote 8790
[kairos] phone remote: http://<laptop-ip>:8790/?t=Xq3...  (open it on a phone on the same network)
```

Open the printed link on the phone (send it to yourself, or type it once and bookmark it).

<img src="images/remote.png" width="300" alt="The remote on a phone while the hand is up: a Recording transcript badge, Hand up with what Kairos wants to raise, a lit Call on Kairos button, the other buttons, and the session's status">

## What it shows

- What Kairos is doing, large and colored: Listening, Hand up (with what it wants to raise), Thinking, Speaking.
- "Recording transcript" while the brain records the session; whether the microphone is muted; the session state; the anonymous voice speaking now (with `--track-voices`); the condition label; Kairos's last line.
- Buttons: **Call on Kairos** (lit when the hand is up; it reads the brain's own name if it has one, `KAIROS_NAME`), Dismiss, Say again, Stop talking, Mute/Unmute mic, End/Start session (ending asks first).

Any number of phones can be open at once; they all see the same status.

## Access

- The link carries a random token (`?t=...`); the page and its WebSocket refuse anyone without it. A new token is made at every start; `--remote-token TOKEN` or `KAIROS_REMOTE_TOKEN` keeps one fixed, for a bookmark.
- It listens on every interface so a phone can reach it (`--remote-host 127.0.0.1` keeps it on this computer). It is plain HTTP: anyone on the network who sees the link can control Kairos, so use it on a network you trust. The page needs no microphone, so HTTP is enough.

## For other remotes

The page talks to the bridge over one WebSocket, `ws://<bridge>:PORT/ws?t=TOKEN`:

| Direction | Message |
|---|---|
| remote → bridge | `{"action":"call_on"}`, or `dismiss`, `repeat`, `stop` (stop talking), `mute`, `unmute`, `start`, `end` |
| bridge → remote | `{"type":"status","status":{...}}` on connect and on every change |
| bridge → remote | `{"type":"error","message":"..."}` for an unknown action |

`status` is `Bridge.status()`: `name` (what the participant is called, from the brain), `session` (stopped, connecting, running, reconnecting), `state` (the brain's), `cue` (listening, hand, thinking, speaking), `hand`, `hook`, `talking`, `recording`, `muted`, `speaker`, `last_line`, `label`, `asr`, `body`. In Python, `Bridge.watch(fn)` calls `fn()` whenever it may have changed; `kairos_bridge.remote.Remote(bridge, port)` is the server itself.

## Tests

`bridge/tests/test_remote.py`: the token (page and WebSocket), every action against the stand-in brain, status pushed to two remotes at once, the page on a phone-sized Chrome (tap Call on, see the hand and the recording badge, mute, end the session), and `python -m kairos_bridge --body fake --remote PORT` against a keyless brain: the printed link works and a call-on from it reaches the brain, whose answer shows up as the last line.
