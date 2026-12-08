# The browser body

A phone's or a laptop's browser can be Kairos's body: no robot, no Python, nothing to install but the brain. The brain serves the page itself (`brain/public/`).

![The face in its four cues: listening, hand up ("I have a thought"), thinking and speaking](images/face-cues.png)

<img src="images/browser-body.png" width="300" alt="The whole page on a phone with the hand up: session and microphone at the top, the face, the buttons with Call on Kairos lit, the box for typing a line, and the transcript">

The lines in these pictures are scripted, from the kit's invented scenes ([images/README.md](images/README.md)).

## Open it

1. Run the brain (see the top-level README). With no API keys it still runs: it passes on everything and answers with a fallback line, which is enough to try the page.
2. On the same computer, open `http://127.0.0.1:8787/`, press **Start session** and allow the microphone.

### On a phone

Browsers give a page the microphone only on `https://` or on `localhost`. The brain's address on your network (`http://<laptop-ip>:8787/`) is neither, so pick one:

- **Android with a USB cable:** `adb reverse tcp:8787 tcp:8787`, then open `http://localhost:8787/` on the phone.
- **Any phone:** put HTTPS in front of the brain, for example a reverse proxy with a local certificate that the phone trusts (`caddy reverse-proxy --from <laptop-ip>:8443 --to 127.0.0.1:8787`), or deploy the brain behind HTTPS.
- **Android Chrome, for a quick try only:** in `chrome://flags`, enable "Insecure origins treated as secure" for `http://<laptop-ip>:8787`. The brain must then listen on the network: start it with `KAIROS_HOST=0.0.0.0` and a `KAIROS_TOKEN`, and open `http://<laptop-ip>:8787/?token=...` ([setup.md](setup.md#who-can-reach-the-brain)).

The first two keep the brain on its own computer, so they need no other setting.

Without a microphone the page still connects. It says why it has no microphone, and the buttons and the typing box work. Keep the page in front with the screen on: phones may stop the microphone in the background.

## What it does

- **Listens.** An AudioWorklet (`pcm-worklet.js`) low-passes and resamples the microphone (usually 44.1 or 48 kHz) to 16 kHz, 16-bit mono PCM, and the page sends it in 100 ms frames. While Kairos talks, and for half a second after, it sends silence instead, so Kairos doesn't hear itself. Echo cancellation and automatic gain are on; noise suppression is off, since it can hurt speech recognition.
- **Shows the four cues on a face.** Listening: grey ring, breathing. Hand up: amber ring, a raised hand and "I have a thought"; the ring pulses when the brain sends a reminder. Thinking: blue ring, eyes up, dots; shown only after a call-on or the wake word, as the bridge does. Speaking: teal ring, moving mouth. A nod when the brain sends `acknowledge`. A red "Recording transcript (no audio)" badge while the session is recorded.
- **Speaks** each line with the browser's `speechSynthesis`, a sentence at a time. If the brain sends its own audio (`speech_start`, MP3 frames, `speech_end`, when it has an ElevenLabs key), the page plays that instead and sends `condition` again with voice `elevenlabs`. Every line's start and end (or cut-off) goes back as `playback`.
- **Buttons:** Start/End session, Call on Kairos, Dismiss, Say again, Stop talking, Mute mic. On a laptop the keys c, d, r, s and m do the same. If the brain goes by another name (`KAIROS_NAME`, [setup.md](setup.md#calling-it-something-else)), the page uses it: the button reads **Call on Robin**, and so do its title and its notes.
- **Typing:** the box adds a line to the transcript as if someone said it; "Maya: I think..." sets the speaker. It needs `KAIROS_ALLOW_INJECT=1` in the brain; otherwise the page says so.
- **Recording notice:** when the brain starts recording a run, the page says "I'm keeping a transcript of this session, not audio." once.

## Options in the address

| Option | Meaning |
|---|---|
| `ws=ws://host:8787/ws/audio` | Use another brain (default: the one that served the page). That brain must list this page's site in its `KAIROS_ALLOWED_ORIGINS`. |
| `token=TOKEN` | The brain's `KAIROS_TOKEN`, if it has one. The page sends it when it connects and doesn't show it. |
| `record=1` | Record the session (transcript and decisions, never audio). |
| `voice=browser` | Always the browser's voice, even if the brain sends audio. |
| `notice=0`, `notice=TEXT` | No recording notice, or a different one. |
| `label=NAME`, `nod=1`, `disclosure=nonverbal`, `timing_gate=1`, `min_gap=S`, `threshold=X`, `lang=CODE`, `balance=1`, `friction=1` | Condition settings, sent with `condition` (the same as the bridge's flags; see [protocol.md](protocol.md)). `lang` also picks a speechSynthesis voice for that language if the device has one. |

For example `http://127.0.0.1:8787/?record=1&label=B&nod=1`.

The page sends `start` with `"client":"browser"` and `"sample_rate":16000`, then `condition` with `"body":"browser"`, `"voice":"browser"` and one sentence about itself.

## Limits

- Kairos's own voice (MP3) plays once a line has fully arrived, so it starts a second or two later than the browser's voice.
- `speechSynthesis` voices differ from device to device.
- One page is one session. Two pages open on the same brain are two separate Kairos sessions.

## Tests

`bridge/tests/test_browser_body.py` runs the page in headless Chrome against a keyless brain (Playwright; build the brain first). Chrome's fake microphone plays a 440 Hz tone, and a proxy between the page and the brain checks the frames (3200 bytes, 16 kHz, the tone at 440 Hz, silence while Kairos talks, nothing while muted). The test types a line and checks the brain's state follows it, calls on Kairos and checks the fallback line on screen and in a stubbed `speechSynthesis`, checks the playback reports, and reads the brain's recorded run to check that the audio arrived. A second test removes the microphone and checks the page still works. Another starts a brain with a token: the brain's own page gets a session with `token=` in its address and not without it, and a page served by a different site is refused even with the token.
