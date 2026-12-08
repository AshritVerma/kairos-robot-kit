# Kairos brain

The part of Kairos that decides when to speak and what to say. It is a Node server: each discussion session is one WebSocket at `/ws/audio` that carries the room's audio in and Kairos's state and lines out ([../docs/protocol.md](../docs/protocol.md)). A body connects to it through the bridge in `../bridge`.

## What happens in a session

1. **Listening.** The room's audio streams to AssemblyAI's real-time speech recognition, which returns finalized utterances. Kairos's own name and the readings' authors are passed as key terms so they are spelled right.
2. **Sense-making.** After each utterance a fast model reads the recent transcript and decides whether Kairos has something worth adding: pass, raise a hand, or update or replace the thought it already holds. It raises its hand only above a confidence threshold (`KAIROS_RAISE_THRESHOLD`, default 0.65).
3. **Drafting.** While the hand is up, the speech model drafts the contribution, using passages from the readings (embedded with OpenAI) and, if you have them, moments from past sessions. A quick critic checks the draft against the persona's rules and can send it back once.
4. **Speaking only when called on.** A person calls on Kairos (a button or key in the bridge, or by saying "Hey Kairos"). A classifier then decides whether they want Kairos's own thought or an answer to a direct question, and Kairos says the line. Unanswered, the hand is re-signalled every 15 s and lowered after 70 s.
5. **Keeping in character.** After each contribution a heuristic auditor checks the recent ones for drift (longer, more jargon, fewer questions) and raises the threshold a little when it finds it.

Model choices are in `server/models.ts` (each can be overridden from the environment); the persona and every prompt are in `server/prompts.ts`.

## Run it

```
cp .env.example .env      # ANTHROPIC_API_KEY to think, ASSEMBLYAI_API_KEY to hear, OPENAI_API_KEY for the readings
npm install
npm run build
npm start                 # http://127.0.0.1:8787, WebSocket at /ws/audio
```

`npm run dev` runs from source and restarts on changes. `docker build -t kairos-brain . && docker run --env-file .env -p 127.0.0.1:8787:8787 kairos-brain` runs it in a container.

Only this computer can reach it unless you set `KAIROS_HOST=0.0.0.0`; set `KAIROS_TOKEN` with it, and clients then send that token ([../docs/setup.md](../docs/setup.md#who-can-reach-the-brain)).

Without any keys the server still starts: it hears nothing and answers with a fallback line, which is enough to test a body end to end (set `KAIROS_ALLOW_INJECT=1` to type lines into the transcript).

## Your course

- `KAIROS_COURSE_CONTEXT` (or `POST /api/session/context` with `{"course_context": "..."}`): a few sentences on the course, which Kairos reads before each decision.
- `KAIROS_NAME` (optional): what people call it in your room, if not Kairos, with `KAIROS_NAME_HEARD_AS` for other ways speech recognition writes that name. It answers to that name, uses it for itself and tells its clients ([../docs/setup.md](../docs/setup.md#calling-it-something-else)).
- `Class Texts/`: the readings, named `Author Year - Title`, as PDFs or as plain-text (`.txt`) or Markdown (`.md`) files. Build the passage index once with `npm run seed:class-texts`, or upload readings while the server runs (`POST /api/readings/upload`, one file in the field `file`). Six invented sample readings are in [../eval/readings](../eval/readings).
- `Class Transcripts/` (optional): transcripts of your own past sessions, then `npm run seed:class-transcripts` and `npm run seed:moments`. Only use transcripts you have permission to use.

## HTTP endpoints

| Endpoint | What it does |
|---|---|
| `GET /api/health` | Liveness check |
| `GET /api/session`, `POST /api/reset` | The current session's state, with the `name` the participant goes by; reset it |
| `GET`/`POST /api/session/context` | Read or set the course description |
| `GET /api/session/drift-config` | The raise threshold and the auditor's settings |
| `GET /api/readings`, `POST /api/readings/upload`, `DELETE /api/readings/:id` | Manage readings |
| `GET /api/rag/status`, `GET /api/rag/sources`, `POST /api/rag/ingest`, `POST /api/rag/delete-source` | The passage index |

Every endpoint but `/api/health` needs the token when `KAIROS_TOKEN` is set (`Authorization: Bearer ...`, or `?token=...`), and none answers a page from another website (`server/access.ts`).

Older REST endpoints from the web prototype stay off unless `KAIROS_ENABLE_LEGACY_REST=1`.

## Recording and replaying sessions

A client that starts a session with `"eval": true` (the bridge's `--record`) has the session recorded under `data/eval-runs/`: everything the session received and sent, with timings, but never audio. Tell the room before you record.

```
npm run eval:replay -- <run> [--speed 2] [--env KAIROS_RAISE_THRESHOLD=0.6]   # replay it through a fresh Kairos
npm run eval:compare -- <runA> <runB>                                        # what each Kairos did, side by side
```

A replay types what people said back in at the pace they said it, so a change to the prompts or settings can be judged against a real session. The fresh Kairos goes by the name the session was recorded under (`KAIROS_NAME`), so the lines that called on it still do.

## Tests

```
npm test        # builds, then runs the prompt and gating tests and, against a keyless brain it starts, the WebSocket tests (no API keys needed)
```

`test/snapshots/prompts.snapshot.txt` holds every prompt as built; after changing a prompt on purpose, run `npm run test:snapshot:update`.
