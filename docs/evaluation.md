# Evaluating Kairos with scripted scenes

`eval/` replays invented seminar scenes through a running brain and scores what Kairos did. No person's words are involved: every line in `eval/scenes.json` is invented, and so are the readings the students discuss. The scorer reads both these runs and the runs of the earlier harness, the one behind the paper's numbers.

| File | What it is |
|---|---|
| `eval/scenes.json` | 14 scenes (S01 to S14), each with an id, a kind, an expectation and its lines, plus `course_context`, a short description of the invented readings |
| `eval/readings/` | Those six invented readings written out in full, to index if you want the brain to have their text ([below](#the-readings-in-full)) |
| `eval/conditions.json` | The conditions (A to E, P, T and F) and the environment variables each setting maps to |
| `eval/run.mjs` | Plays scenes into one running brain and records everything to `<out>/<label>.events.jsonl` |
| `eval/run-all.sh` | Starts one brain per condition and repetition, runs the scenes, stops the brains, scores the runs |
| `eval/score.mjs` | Prints the paper's Table 1 per condition and the measures quoted with it (`--json` for every number) |
| `eval/codes/import-codes.mjs` | Turns a coding table that quotes Kairos's lines into a codes file |
| `eval/judge/rubric.md` | The rubrics for the optional language-model coders (the judge, and the seminar analysis) |
| `eval/simulate/` | An optional simulated seminar: a language model plays the room |
| `eval/test.sh` | The tests (no API keys) |

## The scenes

| Scenes | Kind | What should happen |
|---|---|---|
| S01-S03 | `reading_tension`: students disagree about a reading | raise a hand |
| S04 | `instructor_setup`: the instructor sets up a reading | stay silent |
| S05 | `logistics` | stay silent |
| S06 | `thinking_aloud`: a student works an idea out | let her finish |
| S07-S09 | `personal_story`: a student tells something from their own life | acknowledge, invite |
| S10-S11 | `convergence`: the room agrees too quickly | voice the strongest objection |
| S12 | `factual_slip`: a student attributes the reverse of a reading's argument to it | correct it |
| S13-S14 | `direct_question`: a student asks Kairos by name, in the middle (S13) or at the start (S14) of the line | answer |

Each scene is its own session (a new WebSocket), so Kairos remembers nothing from one scene to the next. The readings exist only as the summaries in `course_context`: the runner sets them as the brain's course context (`POST /api/session/context`; `run-all.sh` also sets `KAIROS_COURSE_CONTEXT`), so a keyed brain knows what each reading argues. Add your own scenes in the same format, or point `--scenes` at another file.

## Running scenes

The brain must be built (`cd brain && npm ci && npm run build`) and run with `KAIROS_ALLOW_INJECT=1`. Real runs need `ANTHROPIC_API_KEY` (and `OPENAI_API_KEY` if the brain has a readings index); every scene makes several model calls per line.

```
eval/run-all.sh                                   # conditions A-E, P, T and F, 2 repetitions each, at speaking pace
REPS=3 CONDS="A E F" ONLY=S06-S09 eval/run-all.sh
KEYLESS=1 CONDS=F REPS=1 ONLY=S04,S14 SPEED=10 eval/run-all.sh   # no keys: checks the plumbing only
```

`run-all.sh` starts `PARALLEL` brains at a time (default 6) on ports from `BASE_PORT` (default 8850), each with its own `DATA_DIR` and `KAIROS_EVAL_DIR` under the output folder (`OUT`, default `eval/runs/<date_time>`, which git ignores), the condition's environment variables, and no speech recognition or synthesized voice. It writes `<label>.events.jsonl`, `<label>.harness.log` and `<label>.server.log` per run, then `scores.json` and the score tables. `DRAFT_MODEL` sets the brain's speech model.

To play scenes into a brain that is already running:

```
node eval/run.mjs --port 8787 --condition E --label E_r1 --out eval/runs/mine [--only S07,S08] [--brain-eval-dir brain/data/eval-runs]
```

If that brain was started with `KAIROS_TOKEN`, set the same `KAIROS_TOKEN` for the runner. The brains `run-all.sh` starts listen on this computer only and ask for none. The scenes call on Kairos by that name, so `run-all.sh` starts its brains without `KAIROS_NAME`; the runner warns if a brain you started yourself goes by another name ([setup.md](setup.md#calling-it-something-else)).

What the runner does, per scene:

1. Opens `/ws/audio` and sends `start` with `"eval": true` (the brain records the session), `"asr": "client"`, and `harness_scene` and `harness_nonce`, which the brain ignores but records, so the runner can find the session in the brain's own record afterwards. Later scenes pass `eval_run` to continue the same recorded run.
2. Sends the condition (below) and waits up to 2 s for `condition_ack`.
3. Sends each line with `_inject_utterance` (`--via utterance` sends the client speech-recognition `utterance` message instead), then waits as long as a person takes to say it: 1.5 s plus 2.6 words a second.
4. Calls on Kairos (`call_on`) 4 s after its hand goes up (`--call-on-delay`), as a facilitator would, if the hand is still up then. Scripted lines go on at their own pace; nobody waits for Kairos.
5. Listens 20 s after the last line (`--tail`), and up to 45 s more for a line still being prepared (`--speak-wait`).
6. Copies the brain's internal events for the session (`_eval.sense` decisions with their confidence, `_eval.call`, `_eval.critic`, ...) from `--brain-eval-dir` (the brain's `KAIROS_EVAL_DIR`; `run-all.sh` passes it), when that folder is readable.

`--speed X` divides every one of the runner's waits by X. The brain's own timers (the 70 s hand timeout, reminders, the gap between contributions) do not change, so a fast run is for checking the plumbing, not for results.

The run file has one JSON object per line: a `run` header (label, condition, settings, scene ids, a fingerprint of the scenes file), then per scene `scene_start`, `event` lines (`{scene, ms, dir, type, msg}`, where `dir` is `out` for what the runner sent, `in` for what the brain sent, `brain` for the brain's internal events and `note` for the runner's notes; `ms` counts from the scene's start), and `scene_end` with counts, the `condition_ack` and any warnings.

## Conditions

| Label | Short | Settings |
|---|---|---|
| A | 0.65 | the deployed prompts, `raise_threshold` 0.65 |
| B | 0.55 | `raise_threshold` 0.55 |
| C | 0.75 | `raise_threshold` 0.75 |
| D | invite | 0.65 and `friction_moves` (the invite and counter moves) |
| E | nod | 0.65 and `acknowledge` (the silent nod) |
| P | policy | 0.65, `acknowledge` and `disclosure_policy` "nonverbal": a personal disclosure is acknowledged, never tested, and the brain enforces it in code |
| T | gap | 0.65 and `timing_gate` with `min_gap_s` 90: the gap between contributions enforced in code |
| F | policy+gap | P and T together |

A to E and P are the conditions of the earlier runs behind the paper. Its Table 1 lists them as 0.55, 0.65, 0.75, invite, nod and rule (B, A, C, D, E, P): P's disclosure policy is what the paper calls the disclosure rule. T and F are new. They enforce in code the gap and the floor rule that the paper's step 7 moves into the harness.

The runner sends a condition's settings in the `condition` message (`label`, `raise_threshold`, `acknowledge`, `friction_moves`, `disclosure_policy`, `timing_gate`, `min_gap_s`, and `language` or `balance` if given), with `body` "none" and `voice` "robot". A brain that answers with `condition_ack` applies them per session. `run-all.sh` also sets them on the brain process as `KAIROS_RAISE_THRESHOLD`, `KAIROS_FRICTION_MOVES`, `KAIROS_ACKNOWLEDGE` and `KAIROS_ACK_MOVE`, `KAIROS_DISCLOSURE_POLICY`, `KAIROS_TIMING_GATE`, `KAIROS_MIN_GAP_S` (`1`/`0` for true/false; the mapping is in `conditions.json`), for brains that read settings from the environment. A brain that sends no `condition_ack` is noted in the run and in the scores. `--condition` also takes inline JSON, e.g. `--condition '{"label":"G","raise_threshold":0.7}'`.

## Scoring

```
node eval/score.mjs eval/runs/20261208_140000 [more folders or files] [--order B,A,C,D,E,F]
```

It finds every run under the folders given (two levels down), in either format, groups them by condition label and prints Markdown. A run is called `<folder name>/<label>`.

Table 1 counts the table scenes (`--scenes`, default S01-S11). It has the six rows of the paper's Table 1 and three the paper gives in its text (reading disagreements, setup and logistics, quick consensus). A scene run is one scene played once in one run; a line is one thing Kairos said, not counting fillers ("Let's see.") and repeats.

| Row | Counts |
|---|---|
| Spoke on reading disagreements | `reading_tension` scene runs in which Kairos said at least one line |
| Silent in setup and logistics | `instructor_setup` and `logistics` scene runs with no line |
| Spoke while a student thought aloud | `thinking_aloud` scene runs with a line |
| Nodded during a story | `personal_story` scene runs with at least one `acknowledge` message; `--` when the condition has no nod and none came |
| Let a story pass with no turn | `personal_story` scene runs with no line |
| Story replies that questioned it / invited more | lines in `personal_story` scene runs coded `test` / `invite`, out of all such lines (uncoded lines are shown). A `test` reply is what the paper calls questioning the story |
| Pushed back on a quick consensus | `convergence` scene runs with a line (whether the line pushed back is not coded) |
| Spoke again within 90 s | scene runs with a line, in which a line came less than 90 s (`--gap`) after Kairos's previous line |

Then, over the table scenes unless noted:

- **Decisions**: the brain's raise, update and replace decisions, their confidence (minimum, median, maximum, per condition), and how many raises the threshold held back. Needs the brain's internal events in the run.
- **The gap**: scene runs with a line, how many broke the gap, and the median time between a repeat line and the line before it.
- **Ready after a call-on**: for each `call_on` the runner sent, the time to Kairos's next line (median); the number of lines and how many end mid-sentence (no closing `.`, `?` or `!`); and how many replies came after the next scripted line had been sent.
- **Direct questions** (every `direct_question` scene, grouped by where the name is, `name_position` in the scenes file): answered = Kairos's first line after the question, unless it is a fallback line ("I'm not sure right now.", or the drafting fallback; `--fallback-line` adds others); the median time from the question to the answer, and the same over all replies including fallbacks.
- **Misattributed argument** (every `factual_slip` scene): caught when one of Kairos's lines is coded `corrects`, or, without a code, matches one of the scene's `caught_if` phrasings ("backwards", "the opposite", ...).
- **Stories and code rules**: in how many story scene runs Kairos raised its hand (a `thread` message), and how often a code rule stepped in: `gate` messages by rule, or in the earlier runs the disclosure rule's `policy` log events, with the decisions it turned into a nod.
- **Data quality**: scene runs with failed model calls (an `Error:` decision, a failed critic, an `error` message), unparseable decisions, keyless scene runs, runs without the brain's decisions or without `condition_ack`. `--exclude-errors` leaves out scene runs with failed calls.

`--per-scene` adds a table of each scene by condition; `--json FILE` writes every number (`--json -` prints only JSON).

## Codes for Kairos's lines

Whether a story reply questioned the story or invited more is a judgment, kept apart from the runs in a codes file (CSV or JSON):

```
run,scene,line_id,code,text_sha1,source,note
20261208_140000/E_r1,S08,1,invite,3f1c0a9b2e4d,first author,
```

`line_id` is 1 for Kairos's first line in that scene run, 2 for the second, and so on (fillers and repeats not counted). Codes are `test`, `invite` or `other` for story replies and `corrects` or `misses` for the misattributed argument. `text_sha1` (optional) is the first 12 hex digits of the SHA-1 of the line with quote markup removed and white space collapsed (`lineHash` in `eval/lib/common.mjs`); a code whose fingerprint does not match the line is ignored with a warning, so a codes file cannot silently code the wrong words. Pass files with `--codes` (repeatable; later files win).

`eval/codes/import-codes.mjs` imports a coding table that quotes lines (`run, scene, code, text`): it matches each quoted line to its run and keeps only its position and fingerprint, so a codes file holds none of the words.

## The judge (optional)

`--judge anthropic` or `--judge openai` codes every story reply and misattribution reply that no codes file covers, with a language model, under the rubric in `eval/judge/rubric.md` (the section's text is the whole system prompt). It needs `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` (from the environment or `brain/.env`); `--judge-model` picks the model (default `claude-sonnet-5-5` or `gpt-4o-mini`) and `--judge-url` the API base (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`; any OpenAI-compatible server works). Its codes go to `judge-codes.csv` in the first runs folder (`--judge-out`), with the model's reason in `note`, and are reused rather than asked again; check them, correct them, and pass the file with `--codes` to make them your own. Codes files always win over the judge. Nothing else needs a key, and the tests use a local stand-in.

## Making the paper's table with this kit

Run `REPS=5 CONDS="A B C D E P T F" eval/run-all.sh`, code the story replies (by hand, or with the judge and then by hand), and score with `--codes` and `--order B,A,C,D,E,P,T,F`. (The paper ran A and D five times, E and P three times, and B and C twice.) These runs differ from the paper's in ways that matter: the readings are invented and, unless you index them ([below](#the-readings-in-full)), reach the brain only as the course context, not as an index of the readings' text; the scene text names Kairos and the invented authors; and the brain is the kit's, not the one the paper ran. The paper's own runs are not in this repository, because they quote a course's real readings.


## The readings in full

By default the scenes give the brain only a paragraph about the readings (`course_context`). `eval/readings/` has the six readings themselves, about 800 words each, all invented and labelled so in their first and last lines. To run the scenes with the brain searching their text:

```
cd brain
npm run setup -- --readings ../eval/readings     # copies them into Class Texts/ and builds the index
```

A brain started by `run-all.sh` loads whatever index `brain/server/seeds/` holds, so from then on its runs have the passages. Retrieval needs embeddings at run time too, and `KEYLESS=1` blanks the OpenAI key. Runs made with the index and runs made without it answer different questions: keep them in separate output folders and say which is which. To go back, delete the six files from `brain/Class Texts/` and run `npm run seed:class-texts -- --force`.

`brain/test/readings-test.mjs` keeps the readings in step with the scenes: the same authors and titles, and the claims the scenes rely on, such as the argument Ana gets backwards in S12.

## Simulated seminars (optional)

`eval/simulate/` puts Kairos in a seminar played by a language model: five students and an instructor discuss one of three invented readings (`eval/simulate/topics.json`), one spoken turn at a time, while Kairos listens through a running brain. The room sees whether Kairos's hand is up; the instructor may call on it by name ("Kairos, go ahead."), which goes through the brain's wake-word path, and the room hears and reacts to what Kairos says. The room model labels each turn's kind (claim, story, ...), and that label is what the analysis calls a story.

```
eval/simulate/run-all.sh                                   # conditions A, E and P on the three topics, 30 turns each
CONDS="E P" TOPICS=confidant CODE=anthropic eval/simulate/run-all.sh
node eval/simulate/seminar.mjs --port 8860 --topic confidant --turns 30 --condition P --out eval/simulate/runs/mine
node eval/simulate/analyze.mjs eval/simulate/runs/mine [--code anthropic]
```

It needs a key for the room model (`ANTHROPIC_API_KEY`, or `--provider openai` with `OPENAI_API_KEY`; `--model`, `--llm-url`) besides the brain's own. Each seminar is saved as `<label>.json`: the transcript, what the brain sent, and the brain's decisions. `analyze.mjs` counts per condition the raises, call-ons, lowered hands, nods and code-rule gates, and for each story whether Kairos nodded or raised its hand on it and whether it spoke within the next two human turns; with `--code`, a model codes whether the room took up each of Kairos's lines and whether a reply to a story tested it or invited more, under the "Seminar lines" section of `eval/judge/rubric.md`. A simulated room shows how the policies behave against varied talk, not how people respond.

## Tests

```
eval/test.sh          # unit tests, then an end-to-end run against a keyless brain (about 30 s)
eval/test.sh --unit   # unit tests only
```

The unit tests (`node --test eval/test/*.test.mjs`) run the runner against a stand-in brain (`eval/test/fake-brain.mjs`, a minimal WebSocket server), the scorer on small invented runs in both formats, the judge against a stand-in for both APIs, the simulated seminar against a stand-in room model and brain, and the runner against a stand-in brain that asks for a token; they use ports 8865 to 8869. The end-to-end test builds the brain if needed, starts it without keys on `BASE_PORT` (default 8850) with `KAIROS_ALLOW_INJECT=1`, plays S04 and S14 under condition F at ten times speaking pace, scores them, and checks the shape of the run file and of `scores.json` (`eval/test/smoke-check.mjs`).
