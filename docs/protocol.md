# The brain's session protocol

One WebSocket per session at `/ws/audio`, carrying JSON text frames and binary audio frames. The bridge in `bridge/` and the browser body (`brain/public/`, [browser-body.md](browser-body.md)) speak it for you; this page is for writing a client in another language.

## Connecting

A brain started with `KAIROS_TOKEN` opens a session only for a client that sends the token: `ws://host:8787/ws/audio?token=...`, or an `Authorization: Bearer ...` header on the connection request. Without it the brain answers the request with HTTP 401 instead of opening the socket. A browser page served by another website gets HTTP 403 unless its origin is in the brain's `KAIROS_ALLOWED_ORIGINS` ([setup.md](setup.md#who-can-reach-the-brain)). The `/api` routes take the token the same way.

## Client → brain

| Message | Meaning |
|---|---|
| `{"type":"start","sample_rate":16000,"client":"bridge"}` | Start a session. Optional `"eval":true` records it (transcript and decisions, never audio; see [privacy.md](privacy.md)), `"eval_run":"…"` continues a recorded run. `"asr":"client"` (default `"server"`) means the client recognizes speech itself: the brain opens no speech-recognition stream and takes `utterance` messages instead of audio. |
| binary frames | The room's microphone: 16-bit little-endian mono PCM at `sample_rate`. Send silence (zeros) rather than nothing while the body talks, so the transcript's clock stays in step. Not needed with `"asr":"client"`. |
| `{"type":"utterance","text":"…","speaker":"Voice 2","start_ms":0,"end_ms":1200}` | A finished line from the client's own speech recognition (`--asr whisper`, [local-speech.md](local-speech.md)); accepted only when the session started with `"asr":"client"` (others get an `error`), and handled like a line the brain recognized. `speaker` is optional (default: the current speaker label); times are milliseconds since the client started listening. |
| `{"type":"set_speaker","label":"Voice 2"}` | Who is speaking now, as an anonymous label; later lines get it until it changes. The bridge's `--track-voices` sends it when the voice changes. |
| `{"type":"condition","body":"jibo","voice":"robot","body_description":"you speak through …"}` | What Kairos speaks through, and in whose voice (`robot` for the body's own text-to-speech, `elevenlabs` for Kairos's synthesized voice, `browser` for the browser's). `body_description` is one sentence the brain uses when asked what Kairos is. Optional per-session settings: `label`, `acknowledge`, `disclosure_policy`, `timing_gate`, `min_gap_s`, `raise_threshold`, `language`, `balance`, `friction_moves` ([conditions.md](conditions.md)); one left out keeps its value, `null` restores the default. The brain answers with `condition_ack`. |
| `{"type":"call_on"}` | A person called on Kairos (a button, a key). Saying "Hey Kairos, …" works too (or the name the brain goes by, see `ready`); the brain hears that itself. |
| `{"type":"dismiss"}` | Lower the hand / drop the current thought. |
| `{"type":"repeat"}` | Say the last line again (no model call). |
| `{"type":"playback","state":"start|end|stopped","line_id":3,"voice":"robot","client_t":…}` | When the body actually started, finished or was cut off saying a line (for recorded runs). |
| `{"type":"set_eval","on":true}` / `{"type":"end_eval"}` | Start or stop recording mid-session; close the recorded run. |
| `{"type":"stop"}` | Soft stop. |
| `{"type":"_inject_utterance","text":"…","speaker":"Leo"}` | Testing only: add a line to the transcript as if someone said it. The brain must run with `KAIROS_ALLOW_INJECT=1`. |
| `{"type":"_inject_decision","decision":{"action":"raise","confidence":0.9,…}}` | Testing only: the next sense-making decision is this JSON, as the model would write it (read and confidence-gated like the model's), so a brain without keys can raise, nod and meet the condition rules. Needs `KAIROS_ALLOW_INJECT=1`. |

## Brain → client

| Message | Meaning |
|---|---|
| `{"type":"ready","name":"Kairos"}` | The session is running. `name` is what the participant is called: Kairos, or the brain's `KAIROS_NAME` ([setup.md](setup.md#calling-it-something-else)). With a name of its own, `"heard_as":["robyn","robbin"]` lists the other spellings that count as the name (`KAIROS_NAME_HEARD_AS`). A client uses them for what it shows ("Call on Robin") and, if it wants to show a thinking cue after the wake word, to know which lines open with the name; the brain alone decides when it answers. |
| `{"type":"state","state":"idle|listening|thinking|hand_raised|speaking"}` | What Kairos is doing. `thinking` also happens while it weighs a thought on its own; the bridge shows a thinking cue only after a call-on or the wake word. |
| `{"type":"utterance","speaker":"Student","text":"…","start_ms":0,"end_ms":1200}` | A finalized line of the room's transcript. |
| `{"type":"thread","hook":"…","angle":"challenge|surface|question|connect","preview":"…"}` | Kairos raised its hand, with what it wants to raise. With the friction moves on, `angle` can also be `invite` or `counter`. |
| `{"type":"condition_ack","settings":{"label":null,"acknowledge":false,…}}` | The answer to every `condition`: all nine per-session settings in force ([conditions.md](conditions.md)). |
| `{"type":"acknowledge","utterance_id":"u12","reason":"…"}` | A silent acknowledgment: turn toward whoever said that line and nod. No hand goes up and no turn is taken. Ignore it if the body can't nod. |
| `{"type":"gate","rule":"min_gap|floor|disclosure","detail":{…}}` | Informational: a condition rule held back what sense-making decided (`detail.action`). `min_gap` and `floor` kept a hand down (the timing gate); `disclosure` turned a decision about a personal disclosure into a nod, which follows as `acknowledge`. |
| `{"type":"hand_raised_reminder"}` | The hand is still up; re-signal gently. |
| `{"type":"hand_raised_dropped"}` | Kairos lowered its hand (nobody called on it). |
| `{"type":"agent_utterance","text":"…","line_id":3}` | A line for the body to say, numbered per session. `"filler":true` marks a short filler ("Let's see.") said while an answer is prepared; `"repeat":true` a line said again. Lines may contain quote markup `<<q src="…">>…<</q>>`; strip it before speaking. |
| `{"type":"eval_status","on":true,"run":"…"}` | Whether the session is being recorded. Bodies show it (`show_recording`), and the bridge and the browser body say a short notice once per recorded run. |
| `{"type":"speaker","label":"…"}` | The speaker label now in effect, after `set_speaker`. |
| `{"type":"session_reset"}` | The brain reset the session. |
| `{"type":"error","message":"…"}` | Something went wrong. |
| `speech_start`, binary MP3, `speech_end` | Kairos's own synthesized audio, sent only when the brain has an ElevenLabs key, right after the line's `agent_utterance`. The browser body plays it; bridges that speak through a robot can ignore it (and the brain can run without that key). |

## Condition settings

Optional keys in `condition`, for comparing conditions in a study. Leave a key out for the brain's default.

| Key | Bridge flag | Browser body | Meaning |
|---|---|---|---|
| `label` | `--label NAME` | `label=NAME` | A name for the condition, kept with a recorded run. |
| `acknowledge` | `--nod` | `nod=1` | Offer the silent nod (`acknowledge`). |
| `disclosure_policy` | `--disclosure-policy nonverbal` | `disclosure=nonverbal` | `nonverbal`: never raise a hand to probe something personal someone shared; acknowledge it instead (implies `acknowledge`). An anecdote offered as evidence stays fair to question. `off`: no special rule. |
| `timing_gate` | `--timing-gate` | `timing_gate=1` | Enforce the minimum gap between contributions in code. |
| `min_gap_s` | `--min-gap S` | `min_gap=S` | That gap in seconds (default 90). |
| `raise_threshold` | `--threshold X` | `threshold=X` | How sure Kairos must be to raise its hand, 0 to 1. |
| `language` | `--language CODE` | `lang=CODE` | The language Kairos speaks (BCP-47: `en`, `es`, ...). |
| `balance` | `--balance` | `balance=1` | Tell the decision model how much each anonymous voice has spoken, so it can favour quieter ones. |
| `friction_moves` | `--friction-moves` | `friction=1` | Allow Kairos's experimental friction moves. |

Without any of these flags the bridge sends `condition` exactly as before. It logs `condition_ack`, nods on `acknowledge` and logs `gate`.
