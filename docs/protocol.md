# The brain's session protocol

One WebSocket per session at `/ws/audio`, carrying JSON text frames and binary audio frames. The bridge in `bridge/` speaks it for you; this page is for writing a client in another language.

## Client → brain

| Message | Meaning |
|---|---|
| `{"type":"start","sample_rate":16000,"client":"bridge"}` | Start a session. Optional `"eval":true` records it (transcript and decisions, never audio; see [privacy.md](privacy.md)), `"eval_run":"…"` continues a recorded run. `"asr":"client"` says the client recognizes speech itself: the brain opens no speech-recognition stream and takes `utterance` messages instead (default `"server"`). |
| binary frames | The room's microphone: 16-bit little-endian mono PCM at `sample_rate`. Send silence (zeros) rather than nothing while the body talks, so the transcript's clock stays in step. |
| `{"type":"condition","body":"jibo","voice":"robot","body_description":"you speak through …"}` | What Kairos speaks through, and in whose voice (`robot` for the body's own text-to-speech, `elevenlabs` for Kairos's synthesized voice). `body_description` is one sentence the brain uses when asked what Kairos is. |
| `{"type":"call_on"}` | A person called on Kairos (a button, a key). Saying "Hey Kairos, …" works too; the brain hears that itself. |
| `{"type":"dismiss"}` | Lower the hand / drop the current thought. |
| `{"type":"repeat"}` | Say the last line again (no model call). |
| `{"type":"playback","state":"start|end|stopped","line_id":3,"voice":"robot","client_t":…}` | When the body actually started, finished or was cut off saying a line (for recorded runs). |
| `{"type":"set_eval","on":true}` / `{"type":"end_eval"}` | Start or stop recording mid-session; close the recorded run. |
| `{"type":"stop"}` | Soft stop. |
| `{"type":"utterance","text":"…","speaker":"Voice 2","start_ms":0,"end_ms":1200}` | A finalized line from the client's own speech recognition, for sessions started with `"asr":"client"` (others get an `error`). It takes the same path as a line the brain recognized. `speaker` is optional (the current label from `set_speaker` otherwise); the brain times the line by its own clock when it arrives and keeps the length from `start_ms`/`end_ms`. See [models.md](models.md). |
| `{"type":"_inject_utterance","text":"…","speaker":"Leo"}` | Testing only: add a line to the transcript as if someone said it. The brain must run with `KAIROS_ALLOW_INJECT=1`. |

## Brain → client

| Message | Meaning |
|---|---|
| `{"type":"ready"}` | The session is running. |
| `{"type":"state","state":"idle|listening|thinking|hand_raised|speaking"}` | What Kairos is doing. `thinking` also happens while it weighs a thought on its own; the bridge shows a thinking cue only after a call-on or the wake word. |
| `{"type":"utterance","speaker":"Student","text":"…","start_ms":0,"end_ms":1200}` | A finalized line of the room's transcript. |
| `{"type":"thread","hook":"…","angle":"challenge|surface|question|connect","preview":"…"}` | Kairos raised its hand, with what it wants to raise. |
| `{"type":"hand_raised_reminder"}` | The hand is still up; re-signal gently. |
| `{"type":"hand_raised_dropped"}` | Kairos lowered its hand (nobody called on it). |
| `{"type":"agent_utterance","text":"…","line_id":3}` | A line for the body to say, numbered per session. `"filler":true` marks a short filler ("Let's see.") said while an answer is prepared; `"repeat":true` a line said again. Lines may contain quote markup `<<q src="…">>…<</q>>`; strip it before speaking. |
| `{"type":"eval_status","on":true,"run":"…"}` | Whether the session is being recorded. |
| `{"type":"session_reset"}` | The brain reset the session. |
| `{"type":"error","message":"…"}` | Something went wrong. |
| `speech_start`, binary MP3, `speech_end` | Kairos's own synthesized audio, sent only when the brain has an ElevenLabs key. Bridges that speak through a robot can ignore it (and the brain can run without that key). |
