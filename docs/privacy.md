# Privacy

Kairos listens to people, so be clear with the room about what happens to their words, and record a session only with everyone's agreement.

## What the brain keeps

- **While a session runs**: the transcript, in memory only, for its decisions. No audio is saved.
- **Its log** (the terminal, or `docker compose logs`): lines it heard and said can appear there. Don't keep logs longer than you need them.
- **A recorded run** (only when a session starts with `"eval": true`, the bridge's `--record`): `data/eval-runs/<run>/events.jsonl` with the messages the session sent and received and Kairos's decisions, with their times, and `meta.json` with the settings. Audio is never stored, only how many bytes of it went by. Model use is kept as counts too: how many calls and tokens each model took. Replays ([../brain/README.md](../brain/README.md)) and reports ([reports.md](reports.md)) are made from these.

## Protecting people in recordings

Everything is cleaned before it is written to a run, so these protections hold for every file on disk:

- **Pseudonyms.** Speaker labels (from the speaker tagging, `set_speaker`, or a client's speech recognition) become P1, P2, ... in the order people first speak. The same label always gets the same pseudonym within a run. They replace the label wherever it is one (who said a line, who a raised hand responded to, the source of a quote, counts per speaker) and wherever a label that looks like a name turns up in text, also each name in a label of several words ("Maya Okafor" also catches "Okafor"). Generic labels such as "Student" or "Voice 2" get pseudonyms too but stay ordinary words in text.
- **Names you list.** `KAIROS_REDACT_NAMES=Noor,Dr. Moreau,Tom Lindqvist` turns these names, and each name in them, into `[name]` anywhere in a run: what people said, Kairos's lines and reasons, and the settings. The list itself is never written. Matching ignores case and goes by whole words, so a name that is also a common word ("May") is replaced wherever the word appears.
- **Text, or not.** `KAIROS_RECORD_TEXT=0` keeps only timing and decisions: who spoke when (as pseudonyms) and for how many words, when Kairos raised its hand, waited, was called on or dismissed, and how long its lines were, but nothing anyone said, nor Kairos's lines, hooks, reasons or quotes. Reports still work; replays need the text, so such a run can't be replayed.
- **A second pass.** Someone may be named before anyone is labelled with that name ("I agree with Leo", and only later is a speaker labelled Leo). When a run closes, its events are written again with every label it learned. Until then such a name is on disk as it was said, so list names you know in advance in `KAIROS_REDACT_NAMES`.

`meta.json` says how a run was written (`"privacy": {"speaker_labels": "pseudonyms", "names_redacted": true, "text_recorded": true}`). The pseudonyms aren't linked to the original labels anywhere on disk, so a run can't be turned back into names.

## What leaves the computer

| Setting | What is sent, and where |
|---|---|
| Speech recognition in the brain (default) | The room's audio, to AssemblyAI |
| `"asr":"client"` or `KAIROS_ASR=none` | No audio leaves the brain; the client sends text it recognized itself ([models.md](models.md)) |
| Language models (default) | Recent lines of the transcript and passages from the readings, to Anthropic |
| `KAIROS_LLM_PROVIDER=openai` | The same, to the server at `KAIROS_LLM_BASE_URL` (a server on this computer keeps it here) |
| Embeddings (default) | Recent lines and the readings' text, to OpenAI |
| `KAIROS_EMBED_BASE_URL` | The same, to that server |
| `ELEVENLABS_API_KEY` set | Kairos's own lines, to ElevenLabs, to turn into speech |

Keys are sent only to their own service: the OpenAI key never goes to another server. When someone asks Kairos where their words go, it answers from the setup it is running with.

## Who can reach the brain

- **Only this computer, by default.** The brain listens on 127.0.0.1 unless you set `KAIROS_HOST` ([setup.md](setup.md#who-can-reach-the-brain)).
- **No other website.** A page from another site, open in a browser on the same computer, is refused when it tries to start a session or call the brain.
- **A token for the network.** When a bridge or a phone on another device has to connect, set `KAIROS_TOKEN`: sessions and the `/api` routes then need it. It is never written to a recorded run or to the log.
