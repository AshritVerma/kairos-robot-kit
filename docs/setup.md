# Setting up the brain

Two steps: `npm run setup` writes the brain's settings and builds the reading index, then the brain runs either with Node or in Docker.

## The setup wizard

```
cd brain
npm run setup
```

It needs only Node (20 or later), not `npm install`. It asks, one step at a time:

1. Language models: Anthropic with a key, or an OpenAI-compatible server (its URL, key and model). See [models.md](models.md).
2. Speech recognition: AssemblyAI in the brain, or none (the bridge or another client recognizes speech itself).
3. Finding passages in the readings: OpenAI, an OpenAI-compatible server, or not now.
4. An ElevenLabs key for Kairos's own voice (optional), and your course in a sentence or two.
5. A folder of readings to copy into `Class Texts/`.

Press Enter to keep what is in brackets; keys are typed without showing. It writes `brain/.env` from `.env.example` (readable by you only), or updates the `.env` you have and keeps everything else in it, so you can run it again to change one thing. It copies the PDFs from your folder, leaving out other files and never overwriting a different file of the same name, and warns about any reading not named `Author Year - Title.pdf` (Kairos shows that name as the reading's label and takes the authors from it). Then, if embeddings are configured and there are readings, it builds the reading index, running `npm install` and `npm run build` first if needed. At the end it lists what it did, what it skipped and why (no embeddings configured, no readings yet, no language model, nothing to recognize speech), and anything to check.

Without questions, for scripts:

```
npm run setup -- --yes --provider openai --base-url http://localhost:11434/v1 --model llama3.1:8b \
  --embed-base-url http://localhost:11434/v1 --embed-model nomic-embed-text --asr none \
  --course "A graduate seminar on friendship and technology" --readings ~/readings
```

| Option | Sets |
|---|---|
| `--yes` | Ask nothing: use the options, then the current `.env` (also when there is no terminal) |
| `--provider anthropic\|openai` | `KAIROS_LLM_PROVIDER` |
| `--anthropic-key` | `ANTHROPIC_API_KEY` |
| `--base-url`, `--llm-key` | `KAIROS_LLM_BASE_URL`, `KAIROS_LLM_API_KEY` |
| `--model`, `--fast-model`, `--speech-model` | `KAIROS_LLM_MODEL`, `ANTHROPIC_CHECK_MODEL`, `KAIROS_DRAFTING_MODEL` |
| `--asr assemblyai\|none`, `--assemblyai-key` | `KAIROS_ASR`, `ASSEMBLYAI_API_KEY` |
| `--openai-key` | `OPENAI_API_KEY` (OpenAI embeddings) |
| `--embed-base-url`, `--embed-model`, `--embed-key` | `KAIROS_EMBED_BASE_URL`, `KAIROS_EMBED_MODEL`, `KAIROS_EMBED_API_KEY` |
| `--elevenlabs-key` | `ELEVENLABS_API_KEY` |
| `--course "…"` | `KAIROS_COURSE_CONTEXT` |
| `--readings FOLDER` | Copies the PDFs in it into `Class Texts/` |
| `--no-index`, `--no-install` | Don't build the reading index; don't run `npm install` |

The index lives in `brain/server/seeds/`; git ignores it, since it holds passages of your readings. After adding readings later, run `npm run seed:class-texts` (or the wizard again).

## Running it with Node

```
cd brain
npm start          # http://127.0.0.1:8787, WebSocket at /ws/audio
```

(`npm run setup` has installed and built it if it built the index; otherwise `npm install && npm run build` first.)

## Running it with Docker Compose

From the repository root, after `npm run setup` (or copying `brain/.env.example` to `brain/.env` and filling it in):

```
docker compose up -d --build
docker compose ps                 # "healthy" once /api/health answers
docker compose logs -f brain
docker compose down               # stop; recorded runs and the index stay
```

What `docker-compose.yml` sets up:

- One service, `brain`, built from `brain/Dockerfile`, with its settings from `brain/.env` and a healthcheck on `/api/health` every 30 s. It restarts unless you stop it.
- It listens on 127.0.0.1:8787, so only this computer can reach it. To let a robot elsewhere on the network connect, set `KAIROS_BIND=0.0.0.0` (and `KAIROS_PORT` for another port) in your shell or in a `.env` file next to `docker-compose.yml`. The brain has no login of its own, so only do this on a network you trust.
- A volume, `kairos-data`, mounted at `/data`: recorded runs (`/data/eval-runs`) and readings uploaded while it runs.
- Your folders, mounted from `brain/`: `Class Texts` and `Class Transcripts` (read-only) and `server/seeds` (the prebuilt index). Readings added to `Class Texts` are picked up at the next start; build their index on this computer with `npm run seed:class-texts` so the brain doesn't embed them at every start.
- `host.docker.internal` reaches this computer from inside the container, for a model server such as Ollama running here: use it in `KAIROS_LLM_BASE_URL` and `KAIROS_EMBED_BASE_URL` instead of `localhost`.

Reports of recorded runs, from inside the container:

```
docker compose exec -u node brain node dist-server/scripts/sessionReport.js <run> --html /data/report.html
docker compose cp brain:/data/report.html .
```

Then connect a body as usual: `python -m kairos_bridge --body laptop` (its default brain is `ws://127.0.0.1:8787/ws/audio`).
