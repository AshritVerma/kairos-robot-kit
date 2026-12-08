# Models: choosing and swapping them

Kairos needs three kinds of model. Each has a default and can be swapped, so you aren't tied to three paid accounts, and can run everything on one computer.

| What | Default | Or |
|---|---|---|
| Language models: deciding when to raise a hand, drafting, the self-critique, telling questions from call-ons, direct answers, summaries of the readings | Anthropic (`ANTHROPIC_API_KEY`) | Any server with an OpenAI-compatible Chat Completions endpoint: OpenAI, Ollama, LM Studio, vLLM, llama.cpp's server |
| Embeddings, for finding passages in the readings | OpenAI (`OPENAI_API_KEY`) | Any OpenAI-compatible `/v1/embeddings` server, such as Ollama with `nomic-embed-text` |
| Speech recognition of the room | AssemblyAI, in the brain (`ASSEMBLYAI_API_KEY`) | The client: the bridge, or the robot, recognizes speech and sends text |

Without any of them the brain still runs: it passes on every line and answers with a fallback line, which is enough to try a body. At start-up it logs what it uses, for example `[Models] language models: OpenAI-compatible server at http://localhost:11434/v1 (fast llama3.1:8b, ...); embeddings: nomic-embed-text at ...`. When someone asks Kairos where their words go, it describes the setup it is actually running with.

## Language models

| Variable | Meaning |
|---|---|
| `KAIROS_LLM_PROVIDER` | `anthropic` (default) or `openai` (any OpenAI-compatible server) |
| `KAIROS_LLM_BASE_URL` | The server's base URL, ending in `/v1`. Left out with `openai`: OpenAI's own API. |
| `KAIROS_LLM_API_KEY` | Its key, if it needs one. For OpenAI's own API, `OPENAI_API_KEY` works too; that key is never sent to any other server. |
| `KAIROS_LLM_MODEL` | One model for every role below whose own variable isn't set |

Kairos uses its models in three roles, each with its own variable (the names are older than the other providers):

| Role | Variable | Used for | Default |
|---|---|---|---|
| Fast | `ANTHROPIC_CHECK_MODEL` | Deciding on every finalized line whether to raise a hand (strict JSON), the call-on classifier, the critic | `claude-haiku-5-5` |
| Speech | `KAIROS_DRAFTING_MODEL` | Everything Kairos says: drafts and direct answers | `claude-opus-5-5` |
| General | `ANTHROPIC_MODEL` (and `ANTHROPIC_DISTILL_MODEL`) | Summaries of readings and past sessions when the index is built | `claude-sonnet-5-5` |

With another provider, Anthropic-only options (extended thinking, effort) are left out; reasoning a model writes in `<think>` tags is removed from its replies; JSON is found inside code fences or a sentence around it; and OpenAI models that refuse `max_tokens` are asked with `max_completion_tokens` instead. The legacy REST endpoints that send PDFs to the model send only their text.

Picking models: the fast model runs on every line and has to return a small JSON object within 250 tokens, so it should be quick and follow formats well. A model that thinks before answering may run out of room: turn its thinking off if it has a switch. The speech model shapes what Kairos says, so use the best one you can run fast enough to answer within a few seconds.

## Running everything on one computer with Ollama

```
ollama pull llama3.1:8b
ollama pull nomic-embed-text
```

In `brain/.env` (or `npm run setup -- --provider openai --base-url http://localhost:11434/v1 --model llama3.1:8b --embed-base-url http://localhost:11434/v1 --embed-model nomic-embed-text`):

```
KAIROS_LLM_PROVIDER=openai
KAIROS_LLM_BASE_URL=http://localhost:11434/v1
KAIROS_LLM_MODEL=llama3.1:8b
KAIROS_EMBED_BASE_URL=http://localhost:11434/v1
KAIROS_EMBED_MODEL=nomic-embed-text
```

Then build the reading index with the new embeddings (`npm run seed:class-texts -- --force`) and start the brain. A smaller fast model can sit beside a larger speech model, for example `ANTHROPIC_CHECK_MODEL=qwen2.5:3b` with `KAIROS_LLM_MODEL=qwen2.5:14b`.

Other servers work the same way with their own base URL: LM Studio usually serves `http://localhost:1234/v1`, vLLM `http://localhost:8000/v1`, llama.cpp's server `http://localhost:8080/v1`. In the Docker Compose setup the brain runs in a container, where `localhost` is the container itself: write `host.docker.internal` instead of `localhost` (the compose file maps it to this computer, on Linux too).

## Embeddings

| Variable | Meaning |
|---|---|
| `KAIROS_EMBED_BASE_URL` | An OpenAI-compatible embeddings server, ending in `/v1`. Unset: OpenAI. |
| `KAIROS_EMBED_MODEL` | Its model (default `text-embedding-3-small`) |
| `KAIROS_EMBED_API_KEY` | Its key, if it needs one. With OpenAI, `OPENAI_API_KEY` is used; it never goes to another server. |

Vectors from different models can't be compared. After changing the embedding model, rebuild the index (`npm run seed:class-texts -- --force`, and `seed:class-transcripts` and `seed:moments` if you use them). Until then, passages embedded by the old model are left out of searches, with a warning in the log.

## Speech recognition on the client

`KAIROS_ASR=assemblyai` (the default) streams each session's audio to AssemblyAI. `KAIROS_ASR=none` never does: the brain then hears only text.

A client that recognizes speech itself, on the laptop or the robot (a local Whisper or Vosk model, or the robot's own recognizer), starts its session with `"asr":"client"` and sends each finalized line as an `utterance` message (see [protocol.md](protocol.md)):

```
{"type":"start","sample_rate":16000,"client":"bridge","asr":"client"}
{"type":"set_speaker","label":"Voice 2"}
{"type":"utterance","text":"But it always agrees with you.","start_ms":41200,"end_ms":43100}
```

Such a session opens no speech-recognition stream whatever `KAIROS_ASR` says, and its lines take the same path as lines AssemblyAI would have finalized: the wake word, sense-making, drafting. The brain times each line by its own clock when it arrives and keeps the length the client measured, so the client's clock doesn't need to match. The client may still send audio frames; the brain counts them for recorded runs and otherwise ignores them. With local models and embeddings too, and the robot's own voice rather than ElevenLabs, nothing anyone says leaves the computers in the room.

## What a session uses, and what that costs

The brain counts every language-model call a session makes: how many, and the tokens in and out, by model. It keeps counts only, never what was sent or said.

| Where | What it shows |
|---|---|
| The brain's log, when a session ends | One line, in this shape (these numbers are made up): `[WS] this session used my-fast-model: 212 calls, 331,480 tokens in, 9,120 out; my-speech-model: 9 calls, 30,412 tokens in, 1,077 out` |
| `GET /api/session` | `usage` for each open session, so far: `models` (calls, `input_tokens` and `output_tokens` for each model) and `voice_characters` |
| A recorded run | The same counts, which the after-class report adds up under "What it used" ([reports.md](reports.md)) and `npm run eval:compare` shows for two runs side by side |

The kit ships no prices: they differ by provider and they change. Give the report yours, in dollars per million tokens in and out, and it estimates what the run's model calls cost:

```
npm run report -- 2026-11-02_150000 --prices "my-fast-model=0.40/2.00, my-speech-model=4.00/20.00"
```

`KAIROS_MODEL_PRICES` in `brain/.env` does the same without the flag. The numbers above are placeholders; look up your provider's. Name each model as the report lists it. A model with no price is named in the estimate and left out of its sum, and a model you run yourself can be given `0/0`.

What the estimate covers, and what it leaves to you:

- **Language models in a session** are counted in full: deciding on every line, the call-on classifier, drafts, the critic, direct answers. A call that was cancelled before its reply arrived (a draft the conversation overtook) isn't counted, though a provider may still charge for it. Tokens a provider served from its cache count as ordinary input, so where those are discounted the estimate runs high.
- **Speech recognition in the brain** and the **synthesized voice** are listed in the units those services usually charge by: minutes of audio the brain sent to speech recognition, and characters it sent to the voice service (the short fillers are made once, when the brain starts, and aren't in the count). Multiply by your plan's rate. A session whose client recognizes speech, or whose robot uses its own voice, has nothing on these lines.
- **Embeddings** (a small request for each line and each draft, to find passages in the readings) and **building the indexes** of readings and past sessions (which happens before class, outside any session) aren't counted.

The fast model runs on every finalized line and the speech model only when Kairos has something to say, so the rows for each model show where a session's tokens went. To see what another model would have used on the same class, replay a recorded run with it (`npm run eval:replay -- <run> --env ANTHROPIC_CHECK_MODEL=<model>`, see [../brain/README.md](../brain/README.md)): `npm run eval:compare` then shows both runs' calls and tokens beside what Kairos did in each.
