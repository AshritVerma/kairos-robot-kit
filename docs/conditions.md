# Per-session conditions

Each session can run under its own condition: the nine settings below. A study's conditions can then run on one brain and be reproduced later. The brain answers every `condition` message with the settings in force, keeps them in evaluation runs, and shows them in `GET /api/session`.

## Setting them

Send them in the `condition` message, with or without `body` and `voice`:

```json
{"type":"condition","body":"laptop","voice":"robot","label":"B","disclosure_policy":"nonverbal","timing_gate":true}
```

- A setting you leave out keeps its value. `null` puts it back to the server's default. (`body`, `voice` and `body_description` are set by every condition message, as before.)
- A value that isn't valid is ignored, and the brain sends an `error` that names it.
- The brain answers each condition message with `{"type":"condition_ack","settings":{…}}`, listing all nine settings in force.

| Setting | Values | Default, and its environment variable | What it does |
|---|---|---|---|
| `label` | text (80 characters) | none, `KAIROS_CONDITION_LABEL` | A name for the condition, kept with evaluation runs. |
| `acknowledge` | true, false | false, `KAIROS_ACK_MOVE` | Sense-making may answer with a silent nod. |
| `disclosure_policy` | `"nonverbal"`, `"off"` (1 and 0 work too) | off, `KAIROS_DISCLOSURE_POLICY` | Never raise a hand to test a personal disclosure; nod instead. Turns `acknowledge` on. |
| `timing_gate` | true, false | false, `KAIROS_TIMING_GATE` | Enforce the gap after Kairos spoke, and the floor rule, in code. |
| `min_gap_s` | 0 to 3600 | 90, `KAIROS_MIN_GAP_S` | The gap the timing gate keeps. |
| `raise_threshold` | 0 to 1 | 0.65, `KAIROS_RAISE_THRESHOLD` | How confident sense-making must be to raise a hand. |
| `language` | a BCP-47 tag: `"en"`, `"es"`, `"pt-BR"` | `"en"`, `KAIROS_LANGUAGE` | The language Kairos speaks. |
| `balance` | true, false | false, `KAIROS_BALANCE` | Tell sense-making how much each anonymous voice has spoken. |
| `friction_moves` | true, false | false, `KAIROS_FRICTION_MOVES` | The invite and counter moves. |

In the environment, true and false can also be written 1 and 0, on and off, or yes and no. With every setting at its default, the prompts are exactly the ones Kairos uses without conditions.

## What each setting does

### The silent nod (`acknowledge`)

Sense-making may answer `"action":"acknowledge"` (the EXPERIMENTAL BODY rules in `brain/server/prompts.ts`): for a personal story, or for someone still thinking aloud. The brain then sends `{"type":"acknowledge","utterance_id":"u12","reason":"…"}` and does nothing else: no hand, no line. A body can turn toward the speaker and nod; a client without a body can ignore it. A nod isn't held to the raise threshold. With the setting off, a nod counts as a pass.

### The disclosure policy (`disclosure_policy: "nonverbal"`)

This is the policy as it was tested on the earlier version of the code, word for word:

- Sense-making's prompt gets the DISCLOSURE POLICY block, with calibration examples H and I. It asks for `"disclosure": true|false` in every output: true when the lines that would trigger Kairos include someone telling something from their own life or their family's; false for argument, including an anecdote offered as evidence for a position, which stays fair to question.
- In code, any decision with `"disclosure": true` that isn't already a nod (a raise, update, replace or pass) becomes a nod, and the brain sends `{"type":"gate","rule":"disclosure","detail":{"action":"raise","utterance_id":"u7","triggers":["u7"],"hook":"…","angle":"…"}}` with what sense-making had decided. A hand that was already up stays as it was.
- The policy brings the nod with it (`acknowledge` is on).

If someone calls on Kairos with no hand up within 90 seconds of a disclosure, before Kairos has made a contribution of its own since (answers to direct questions don't count), it answers with an invitation to say more (the invite move: a few warm words and an open question), with no filler before it, instead of a test. A direct question is answered as usual.

### The timing gate (`timing_gate`, `min_gap_s`)

Two rules, checked in code whenever a hand would go up (a raise, or a replace while the hand is down):

- `min_gap`: not within `min_gap_s` seconds of the end of Kairos's last contribution. Answers to direct questions and repeats don't count. The end is estimated from the line's words (about 2.5 words a second) and then taken from the client's `playback` reports (start, end, stopped) when they come.
- `floor`: not while one labelled speaker has held the floor for more than 30 seconds: their lines in a row, with nobody else (Kairos included) speaking and no pause of 8 seconds or more. A line lasts the longer of its recorded span and the time its words take to say. This rule needs speaker labels: lines with the default label (`Student`) never hold the floor.

A raise the gate holds back becomes a pass, sends `{"type":"gate","rule":"min_gap","detail":{"min_gap_s":90,"since_s":31.2,"opens_in_s":58.8,"action":"raise","utterance_id":"u40","hook":"…"}}` (or `"rule":"floor"` with `speaker`, `held_s` and `limit_s`), and is recorded. Sense-making keeps running on every later line, and for 90 seconds it is told, under "Current thread", which thought was held back, so it can raise it again once the gate opens if it still fits.

With the gate on, `min_gap_s` also replaces the 90 seconds in sense-making's own rule ("You already spoke in the last 90 seconds"); 0 drops that rule.

### `raise_threshold`

The session's starting threshold, in place of `KAIROS_RAISE_THRESHOLD`. The persona-drift auditor can still raise it during a session (never above 0.85, and its bumps start from at least 0.65). A new value starts the auditor over from it.

### Speaker balance (`balance`)

The brain always counts turns and words for each speaker label, for the whole session and the last five minutes, and shows them in `GET /api/session`. Lines with the default label count as unlabelled, Kairos's own lines don't count, and only labels are kept. With `balance` on and at least two labelled voices, sense-making's input gets one line after the transcript:

```
Speaker balance by anonymous voice, turns/words in the last 5 minutes (whole session in parentheses): Voice 1 6/180 (9/260), Voice 2 1/5 (2/14). Prefer moves that open the floor to the voices that have spoken least, without naming or singling out anyone.
```

### Language (`language`)

The prompts stay in English. The prompts for drafts and for direct answers end with `LANGUAGE: This discussion is in Spanish (es). These instructions are in English, but say everything in natural spoken Spanish.` English adds nothing.

- Fillers ("Let's see.") exist in Spanish, French, German, Italian, Portuguese and Dutch. With an ElevenLabs key, a language's fillers are made the first time a session needs them (`KAIROS_LANGUAGE`'s at startup). Other languages get no filler rather than an English one.
- The lines Kairos says without a model (its fallbacks) are translated for the same languages.
- Speech recognition: English sessions keep AssemblyAI's `universal-streaming-english`. Other languages get the multilingual `universal-3-6-pro`, steered with `language_codes=["es"]`. A `condition` that changes the language after `start` reopens the stream. `KAIROS_ASR_SPEECH_MODEL` sets the model for every session (for example `assemblyai-stt-3-7-realtime`); `KAIROS_ASR_LANGUAGE` sets `language_codes` (`en,es` for a room that speaks both, `auto` to let the model detect the language); `KAIROS_ASR_URL` points at another endpoint (the tests use a local stand-in). The brain logs a warning if the model AssemblyAI reports in its `Begin` message isn't the one it asked for. The parameter names come from AssemblyAI's v3 streaming docs, linked in `brain/server/assemblyaiV3.ts`.

### Friction moves (`friction_moves`)

The two moves from the earlier version: invite (a finished personal story gets a few warm words and an open question, never a test) and counter (when the room agrees too quickly, ask about the strongest objection nobody has voiced, without taking a side). They add a persona addendum to every prompt, rules and calibration examples E and F to sense-making (angles `invite` and `counter`), and rules and examples for both angles to drafting.

## Recorded runs

- `meta.json`: `conditions` keeps every condition message with the settings in force after it, and `settings.condition` holds the settings in force, so `npm run eval:compare` lists the condition settings that differ between two runs.
- `events.jsonl`: the `condition` message, the `condition_ack`, every `gate` and `acknowledge`, and in each `_eval.sense`: `blocked_by` (the rule that changed the decision, or null), `blocked_action` (what sense-making had decided) and `disclosure` (under the disclosure policy). `_eval.invite` marks an invitation after a disclosure.
- `eval:compare` also counts silent nods and the moves each rule held back.

## GET /api/session

As before, for the newest open session (`session_id`, `state`, `has_thread` and the rest), plus `name` (what the participant is called, with `heard_as` if it has a name of its own), `settings` (the server's defaults when no session is open), `balance`, and `sessions`: every open session with its settings, `raise_threshold_now` (with the drift auditor's changes), `balance`, the number of nods (`acknowledged`), the moves held back by each rule (`gated`), and `usage`: what the session has used so far, as language-model calls and tokens by model (`models`) and characters sent to the voice service (`voice_characters`); see [models.md](models.md#what-a-session-uses-and-what-that-costs).

## Testing without API keys

With `KAIROS_ALLOW_INJECT=1`, `{"type":"_inject_decision","decision":{…}}` makes the next sense-making decision this JSON, as the model would write it; the brain reads and confidence-gates it like the model's. `brain/test/ws-conditions-test.mjs` drives every rule above this way.

## The earlier version's flags

| Earlier flag | Here |
|---|---|
| raise threshold | `raise_threshold`, or `KAIROS_RAISE_THRESHOLD` |
| friction moves = 1 | `friction_moves: true`, or `KAIROS_FRICTION_MOVES=1` |
| acknowledge move = 1 | `acknowledge: true`, or `KAIROS_ACK_MOVE=1` |
| disclosure policy = 1 | `disclosure_policy: "nonverbal"`, or `KAIROS_DISCLOSURE_POLICY=1` |

The condition blocks (friction moves, nod, disclosure policy) are the earlier version's text word for word. The rest of the sense-making prompt is the kit's own, which has changed since.
