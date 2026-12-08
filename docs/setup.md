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
5. A folder of readings to copy into `Class Texts/`: PDFs, or plain-text (`.txt`) or Markdown (`.md`) files, named `Author Year - Title`.

Press Enter to keep what is in brackets; keys are typed without showing. It writes `brain/.env` from `.env.example` (readable by you only), or updates the `.env` you have and keeps everything else in it, so you can run it again to change one thing. It copies the readings from your folder, leaving out other files and never overwriting a different file of the same name. Every PDF is a reading, and it warns about any not named `Author Year - Title.pdf` (Kairos shows that name as the reading's label and takes the authors from it). A text or Markdown file is a reading only when it is named that way, so notes and READMEs in the folder are left out. To try Kairos before you have readings of your own, point it at the kit's six invented ones: `--readings ../eval/readings`. Then, if embeddings are configured and there are readings, it builds the reading index, running `npm install` and `npm run build` first if needed. At the end it lists what it did, what it skipped and why (no embeddings configured, no readings yet, no language model, nothing to recognize speech), and anything to check.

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
| `--name NAME`, `--heard-as "A, B"` | `KAIROS_NAME`, `KAIROS_NAME_HEARD_AS` (see [Calling it something else](#calling-it-something-else)) |
| `--readings FOLDER` | Copies the readings in it into `Class Texts/` |
| `--no-index`, `--no-install` | Don't build the reading index; don't run `npm install` |

The index lives in `brain/server/seeds/`; git ignores it, since it holds passages of your readings. After adding readings later, run `npm run seed:class-texts` (or the wizard again).

## Calling it something else

The kit calls the participant Kairos, and so do people in the room: "Kairos, what do you think?" is how they call on it by voice. If your robot already has a name, or Kairos is hard to say in your language, give it another in `brain/.env`:

```
KAIROS_NAME=Robin
KAIROS_NAME_HEARD_AS=robyn, robbin
```

| Setting | What it does |
|---|---|
| `KAIROS_NAME` | The name it answers to ("Robin, go ahead", "What do you think, Robin?"), the name it uses for itself, and a word speech recognition is told to expect. Up to 30 characters: letters, digits, spaces, hyphens, apostrophes and full stops. |
| `KAIROS_NAME_HEARD_AS` | Other ways your speech recognition writes that name, separated by commas (up to 12). Each counts as the name. |

The wizard sets both without asking: `npm run setup -- --yes --name Robin --heard-as "robyn, robbin"`.

To find the other spellings, start a session, say the name a few times and read how the transcript writes it; the bridge prints every line it hears. A name of two words is heard with or without the gap (`Unit 7` covers "Unit-7" and "unit7"), and capitals don't matter. Accents do: for `Zoë`, list `zoe` if that is what your transcript shows.

Choose a name nobody in your room opens a sentence with for another reason. "Will" or "May" would call on it by accident, and so would a single letter. A name of two or more syllables that is not an everyday word is easiest on people and on speech recognition.

Only the brain needs the setting. It tells the bridge and the browser body its name when a session starts, and they follow: the phone remote's button reads **Call on Robin**, the rehearsal's built-in scene addresses Robin, and the logs and the after-class report use the name. The kit's own words stay as they are: settings begin with `KAIROS_` and commands with `kairos`.

With a name of its own, the brain no longer answers to "Kairos". The kit's name comes with spellings tuned by hand to how speech recognition mishears it ("Kyros", "Cairo's"); a name of your own gets the spellings you list and no others. The scripted evaluation ([evaluation.md](evaluation.md)) always runs its brains as Kairos, because its scenes are written to that name.

## Running it with Node

```
cd brain
npm start          # http://127.0.0.1:8787, WebSocket at /ws/audio
```

(`npm run setup` has installed and built it if it built the index; otherwise `npm install && npm run build` first.)

## Who can reach the brain

Started this way, the brain listens on 127.0.0.1: only programs on this computer can reach it, which is all a bridge or a browser on the same computer needs. Three settings in `brain/.env` change that:

| Setting | What it does |
|---|---|
| `KAIROS_HOST=0.0.0.0` | Listen on every network interface, so a bridge, a robot or a phone on another device can connect. |
| `KAIROS_TOKEN=...` | Ask for this token before starting a session or answering any `/api` route except `/api/health`. Set one whenever the brain is open to the network; without it, anyone who can reach the port can start sessions on your API keys and change the readings and the course description. The brain says so when it starts. |
| `KAIROS_ALLOWED_ORIGINS=https://kairos.example.org` | Let pages served by another website call this brain (comma-separated origins). Normally leave it unset: a browser page from any other site is refused, so a web page you happen to have open can't talk to your brain. |

Clients send the token like this:

```
python -m kairos_bridge --body jibo --host 192.168.1.42 --brain ws://<brain-ip>:8787/ws/audio --brain-token "$KAIROS_TOKEN"
kairos-rehearse --brain ws://<brain-ip>:8787/ws/audio --brain-token "$KAIROS_TOKEN"
KAIROS_TOKEN=... node eval/run.mjs --host <brain-ip> --port 8787 --condition A
http://<brain-ip>:8787/?token=...                          # the browser body
curl -H "Authorization: Bearer $KAIROS_TOKEN" http://<brain-ip>:8787/api/session
```

The bridge and the rehearsal also read `KAIROS_TOKEN` from their own environment, and never print it. A token keeps strangers out; it does not hide what is said. On a network you don't control, put HTTPS in front of the brain as well (a reverse proxy such as Caddy), so the token and the room's audio aren't sent in the clear. If the proxy rewrites the `Host` header, list the address people open in `KAIROS_ALLOWED_ORIGINS`.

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
- It listens on 127.0.0.1:8787, so only this computer can reach it. To let a bridge or a phone elsewhere on the network connect, set `KAIROS_BIND=0.0.0.0` (and `KAIROS_PORT` for another port) in your shell or in a `.env` file next to `docker-compose.yml`, and set `KAIROS_TOKEN` in `brain/.env` first ([who can reach the brain](#who-can-reach-the-brain)). Inside the container the brain always listens on every interface; what reaches it is decided by this published port.
- A volume, `kairos-data`, mounted at `/data`: recorded runs (`/data/eval-runs`) and readings uploaded while it runs.
- Your folders, mounted from `brain/`: `Class Texts` and `Class Transcripts` (read-only) and `server/seeds` (the prebuilt index). Readings added to `Class Texts` are picked up at the next start; build their index on this computer with `npm run seed:class-texts` so the brain doesn't embed them at every start.
- `host.docker.internal` reaches this computer from inside the container, for a model server such as Ollama running here: use it in `KAIROS_LLM_BASE_URL` and `KAIROS_EMBED_BASE_URL` instead of `localhost`.

Reports of recorded runs, from inside the container:

```
docker compose exec -u node brain node dist-server/scripts/sessionReport.js <run> --html /data/report.html
docker compose cp brain:/data/report.html .
```

Then connect a body as usual: `python -m kairos_bridge --body laptop` (its default brain is `ws://127.0.0.1:8787/ws/audio`).
