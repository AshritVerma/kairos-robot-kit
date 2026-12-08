# After-class reports

A recorded session becomes a readable report of what Kairos did: the settings it ran under, a timeline of its raised hands and what came of them, and a summary.

```
cd brain
npm run report                                              # the recorded runs
npm run report -- 2026-11-02_150000                         # print the report (Markdown)
npm run report -- 2026-11-02_150000 --md class.md --html class.html
npm run report -- 2026-11-02_150000 --prices "my-fast-model=0.40/2.00"   # with an estimated cost
```

A run is recorded when a session starts with `"eval": true` (the bridge's `--record`) and lives in `data/eval-runs/<run>/` (`KAIROS_EVAL_DIR` moves it; see [privacy.md](privacy.md) for what it holds). The run can also be given as a folder path. `--html` writes one self-contained page; `--gap 60` counts contributions within 60 s of each other instead of 90.

<img src="images/report.png" width="640" alt="A report: the settings, the summary, what the session used, and the timeline">

This one is from the kit's own scripted test session. Its models are stand-ins that give canned replies, which is why Kairos says the same line twice and the whole thing lasts half a minute. It shows what a report looks like, not how Kairos behaves ([images/README.md](images/README.md)).

## What's in it

**Settings**: the condition the session reported (its label, body, voice and the per-session settings such as silent nods, the minimum gap and the raise threshold), whether speech was recognized in the brain or on the client, the name the participant went by if not Kairos, the language models, and the code version.

**Summary**:

| Line | Meaning |
|---|---|
| Contributions | Lines Kairos said, split into its own thoughts and answers to direct questions. Fillers ("Let's see.") and lines said again on request don't count. |
| Hands raised | Times it raised its hand. Changing its thought while the hand was up is the same hand. |
| called on | Raised hands someone called on, with a button or the wake word |
| median wait before being called on | From the hand going up to the call-on, over the hands called on |
| dismissed | Raised hands someone dismissed, and their share of all hands raised |
| lowered with nobody calling on it | Hands it lowered itself after the timeout (70 s by default) |
| Contributions within 90 s of the previous one | How often it spoke again soon after it last spoke |
| Silent nods, Rules that held its hand down | `acknowledge` and `gate` events, when the session used them |
| Lines heard, Decisions | What it heard, and how often it decided, with the raises the confidence threshold turned down |

**What it used**: for each language model, the calls the session made and the tokens in and out, and their total; the minutes of audio sent to speech recognition in the brain; and the characters sent to the voice service. With `--prices "MODEL=IN/OUT, ..."` (dollars per million tokens in and out; or `KAIROS_MODEL_PRICES`), an estimated cost of the model calls follows, naming any model it had no price for. The kit ships no prices, and the placeholder above is not one; [models.md](models.md#what-a-session-uses-and-what-that-costs) says what the estimate covers. The section is left out for a run that has nothing to show, such as one recorded before these counts existed.

**Timeline**: one row per event, timed from the start of the run: "Raised its hand" (the kind of move, what it wanted to raise, and the line it was raised after), "Called on (button) after waiting 0:20", "Dismissed after waiting 0:12", "Lowered its hand after 1:10", "Said (21 words)" with the line, "Asked directly (wake word)" and "Answered", nods, and rules that held its hand down with their reason. A run with several sessions (reconnects) shows which session each row belongs to.

Speakers appear under the pseudonyms the run was recorded with. A run recorded with `KAIROS_RECORD_TEXT=0` gives the same report with "(text not recorded)" in place of what was said.

Two runs side by side, counted the same way, come from `npm run eval:compare -- <runA> <runB>`, with each run's model calls and tokens when either has them.
