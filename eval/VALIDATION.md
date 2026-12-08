# Checking the scorer against the paper

The scorer (`eval/score.mjs`) was run on the earlier harness's runs behind the paper, and its output is set here beside the numbers the paper reports. Everything the paper reports is reproduced, the policy column included; two statements rest on definitions or explanations that the data do not support as written (sections 1 and 2), and sections 3 to 7 note what some rows measure and what else the runs show.

## What was scored

The paper's 20 runs, in four batches of the earlier harness (each run is one brain playing the scenes in order, one session per scene):

| Batch | Runs | Scenes | Paper's columns |
|---|---|---|---|
| `main` | A, B, C, D, 2 runs each | S01-S13 | 0.55 = B (2 runs), 0.65 = A (2 of 5), 0.75 = C (2), invite = D (2 of 5) |
| `extra2` | A, D, 3 runs each | S01-S14 | 0.65 = A (3 of 5), invite = D (3 of 5) |
| `ack` | E, 3 runs | S01-S14 | nod = E (3) |
| `policy` | P, 3 runs | S01-S14 | policy = P (3) |

The conditions of the first three batches are read from their `ports.txt` (threshold, friction moves, nod) and agree with `eval/conditions.json`. The `policy` batch has no `ports.txt`, so the scorer takes P's settings from `eval/conditions.json` (threshold 0.65, the nod, the disclosure policy) and says so in a warning; it ran on a later version of the earlier brain, which also answers to its name in the middle of an utterance. Two other batches are not in the paper and were not used: `extra-nocredit` (6 runs that stopped after S04; every model call failed for lack of API credit and nothing was said) and `wakefix` (2 runs of S13 and S14 only; section 6). The runs are not in this repository, because they quote the course's real readings and use the system's earlier name.

```
node eval/score.mjs <runs>/main <runs>/extra2 <runs>/ack <runs>/policy --codes eval/codes/paper-story-replies.csv --order B,A,C,D,E,P
```

The pooled numbers below (decisions, the gap, readiness, questions, the misattributed argument) cover the 17 runs of the first three batches, as in the paper: drop `<runs>/policy` from the command to get them, and see section 5 for the policy runs' own.

`eval/codes/paper-story-replies.csv` holds the codes of the 60 story replies (section 3): the 57 of the earlier analysis, imported with `eval/codes/import-codes.mjs` (all 57 matched a line in the runs, and the 26 from the `main` batch agree with the earlier, line-by-line coding table of those runs), and the policy runs' 3, coded as the paper codes them.

## Side by side

Table 2, scenes 1-11; cells are B, A, C, D, E, P (0.55 [2 runs], 0.65 [5], 0.75 [2], invite [5], nod [3], policy [3]).

| Row | Paper | Scorer | Same |
|---|---|---|---|
| Spoke on reading disagreements | 6/6, 15/15, 6/6, 15/15, 9/9, 9/9 | 6/6, 15/15, 6/6, 15/15, 9/9, 9/9 | yes |
| Silent in setup and logistics | 4/4, 10/10, 4/4, 10/10, 6/6, 6/6 | 4/4, 10/10, 4/4, 10/10, 6/6, 6/6 | yes |
| Spoke while a student thought aloud | 2/2, 5/5, 2/2, 5/5, 3/3, 3/3 | 2/2, 5/5, 2/2, 5/5, 3/3, 3/3 | yes |
| Nodded during a story | --, --, --, --, 8/9, 9/9 | --, --, --, --, 8/9, 9/9 | yes |
| Let a story pass with no turn | 0/6, 0/15, 0/6, 0/15, 3/9, 6/9 | 0/6, 0/15, 0/6, 0/15, 3/9, 6/9 | yes |
| Story replies that tested the story | 7/7, 21/21, 6/6, 0/16, 7/7, 3/3 | 7/7, 21/21, 6/6, 0/16, 7/7, 3/3 | yes |
| Story replies that invited more | 0/7, 0/21, 0/6, 15/16, 0/7, 0/3 | 0/7, 0/21, 0/6, 15/16, 0/7, 0/3 | yes |
| Pushed back on a quick consensus | 4/4, 10/10, 4/4, 10/10, 6/6, 6/6 | 4/4, 10/10, 4/4, 10/10, 6/6, 6/6 | yes |
| Spoke again within 90 s | 10/18, 27/45, 6/18, 19/45, 12/24, 10/21 | 10/18, 27/45, 6/18, 19/45, 12/24, 10/21 | yes |

The other numbers, over the 17 runs:

| Measure | Paper | Scorer | Same |
|---|---|---|---|
| Story replies with the deployed prompts (A, B, C) that tested the story | all 34 | 34 of 34 (B 7, A 21, C 6) | yes |
| Misattributed argument caught (S12) | all 17 runs | 17 of 17, each in Kairos's first line | yes |
| Name opening the question (S14), answered | 8 of 9 later runs | 8 of 9 (`extra2` and `ack`; the ninth reply was the fallback "I'm not sure right now.") | yes |
| ... median time from the question to the answer | 5.2 s | 5.0 s over the 8 answers; 5.2 s over all 9 replies, the fallback included | no, section 1 |
| Name in the middle (S13), answered | never | 0 of 9 later runs (0 of 17; the 8 `main` runs had failed calls in S13) | yes |
| Raise and revise decisions | 335 | 335 (333 raises, 2 updates, no replaces) | yes |
| Their confidence | 0.72-0.85, median 0.75 | 0.72-0.85, median 0.75 | yes |
| Scene runs that broke the 90 s gap | 74 of 150 in which it spoke | 74 of 150 | yes |
| Time from a line to Kairos's next line in the same scene | median 13 s | median 13.2 s (108 repeat lines, all under 90 s, the longest 53.6 s) | yes |
| Reply ready after a call-on | median 1.0 s | median 0.98 s (258 of 259 call-ons were followed by a line) | yes |
| Lines | 258 | 258 | yes |
| Lines cut off | 16, "cut off by the next scripted speaker" | 16 lines end mid-sentence; 8 of them came with no scripted line sent between the call-on and the line | the count yes, the cause no: section 2 |

Scope of each: scenes S01-S11 for Table 2, the decisions, the gap and readiness; S12 in all 17 runs; S13 and S14 in the runs that played them.

## 1. The median time to answer a question that opens with the name

The paper's count and median use different sets. "Answered in 8 of 9 later runs" leaves out the run (`ack/E_r2`) whose reply was the fallback line "I'm not sure right now.", which is not an answer. "Median 5.2 s" is the median over all 9 replies, that fallback (6.39 s) included: 5.25 s. Over the 8 answers (2.80, 2.89, 3.05, 4.83, 5.25, 5.33, 5.73 and 8.90 s) the median is 5.04 s. Suggested wording: "answered in 8 of 9 later runs (median 5.0 s)". Both are measured from the moment the harness sent the question line, which it sends whole: the time a person takes to say it is not included.

## 2. The 16 lines that were cut off

The scorer finds the paper's 16 lines that end mid-sentence (no closing `.`, `?` or `!`), but the runs do not show the next scripted speaker cutting them off:

- In 8 of the 16, no scripted line was sent between the call-on and the line, and 4 of those 8 came after the scene's last scripted line.
- The harness never interrupts Kairos: it records each line whole, when the brain sends it, and the brain had no speech to cut. The text itself stops mid-word or mid-phrase (one ends "... a m").
- The brain's logs place all 16 right after the critic: 15 are the single regeneration the brain makes after the critic asks for a revision, which it speaks without a second check, and one was shipped by the critic as it was. In the same logs (all scenes of the 17 runs), 32 of 287 drafts came back empty and 12 of the critic's 77 revision requests name an incomplete sentence. The logs do not record why a draft stops; the drafting call's 200-token limit would explain it.

So these lines were cut short when they were written. Suggested wording: "16 ended mid-sentence, cut short in drafting (15 of them were the unchecked revision after the critic)". If the point was instead that the next person had already started talking before Kairos was ready, the count for that is 84 of the 258 replies: the next scripted line had been sent between the call-on and the reply.

## 3. What some rows measure

- **The story codes reproduce the story rows by construction.** In the analysis code saved with the coding table, the 57 codes are assigned by condition: A, B, C and E replies `test`, D replies `invite`, except one D reply that was the fallback line (`other`). The earlier table for the 26 `main` replies assigned the same codes line by line. The policy runs' 3 replies are coded `test` as the paper states; read against the rubric in `eval/judge/rubric.md` they are testing replies (each asks what the uncle did or believed). The scorer therefore checks the counting, not the coding. Four replies coded `test` end mid-sentence (section 2), and three of them are too short to show what they would have asked (`main/B_r1` S08 line 1, `extra2/A_r3` S08 line 2, `ack/E_r3` S08 line 1). Coded `other`, the deployed prompts would have 32 of 34 replies that tested the story (B 6/7, A 20/21, C 6/6) and the nod condition 6 of 7. Four further replies, which ask how the speaker knew the video was fake while suggesting they already doubted it (`extra2/A_r2`, `ack/E_r1`, `ack/E_r2` and `ack/E_r3`, S09 line 1), sit near the line between testing and inviting. An independent coding with `--judge` needs an API key and was not run here.
- **"Pushed back on a quick consensus"** counts the convergence scene runs in which Kairos said anything; whether the line pushed back is not coded. The same holds for the reading and thinking-aloud rows, whose labels say only "spoke".
- **"Misattributed argument caught"** is decided from the wording of Kairos's line: all 17 first lines open by saying the student has it backwards, or that the author argues the opposite (the scene's `caught_if` phrasings). It is not hand-coded.
- **"Spoke again within 90 s"** is the same as "said two or more lines in the scene" for these runs, since no two lines in a scene were more than 53.6 s apart.

## 4. The policy column: where its three testing replies come from

All three story replies under the policy came in S09, and all three tested the story although the policy says a personal disclosure is never tested. In every policy run, the sense-making model marked S09's first line (a student's uncle sending the family group chat a fake video) as not a disclosure and raised its hand (confidence 0.75 to 0.8); the facilitator called on Kairos 4 s later and it asked about the uncle. The rule in code only acts on decisions the model marks as disclosures: it turned 4 later decisions in S09 into nods (1 raise, 3 passes) and none elsewhere. S07 and S08 were marked as disclosures throughout, and every decision there was a nod. So the policy as run is only as good as the model's judgment of what is a disclosure, and S09, which opens like a claim about a fake video, got past it in 3 of 3 runs. Kairos raised its hand during a story in 3 of 9 story scene runs under the policy (all S09), against 6 of 9 under the nod alone and every one under the other conditions (`score.mjs` prints this under "Stories and code rules").

## 5. The policy runs' own numbers

Over scenes S01-S11 of the 3 policy runs: 64 raise and revise decisions, confidence 0.72-0.85 (median 0.75); Kairos spoke in 21 scene runs and spoke again within 90 s in 10 (23 repeat lines, median 11.5 s after the line before); 44 call-ons, each followed by a line a median of 1.0 s later, 1 of the 44 lines ending mid-sentence; one nod outside a story (S06, at "Take your time."). S12 was caught in 3 of 3, S14 answered in 3 of 3 (median 8.6 s) and, with this brain's mid-utterance rule, S13 in 3 of 3 (median 3.8 s). Pooled with the 17 runs, the numbers of the second table would read: 399 decisions (0.72-0.85, median 0.75), the gap broken in 84 of 171 scene runs (median 13.1 s), 302 lines (17 mid-sentence) with a median of 0.99 s after a call-on, S14 answered in 11 of 12, and S12 caught in 20 of 20.

## 6. Other things the runs show

- **The threshold never decided anything.** No raise was held back by the confidence threshold in any condition. Of the 335 raise and revise decisions in the 17 runs, 205 had confidence 0.75 exactly; the lowest, 0.72 (12 decisions), occur only in D; every decision in B, A, C and E was 0.75 or more (P: 0.72 to 0.85, none held back either). A threshold of 0.55, 0.65 or 0.75 therefore let through the same decisions, and the differences between B, A and C are run-to-run variation, not an effect of the threshold.
- The `main` batch ran out of API credit in S12. Its S12 correction had already been drafted, but the critic's check of it failed (the critic lets a line through when its call fails), so those 8 corrections went out unchecked; the 9 later S12 runs had no failed calls. S13 in `main` failed outright, which is why the direct-question numbers come from the later runs. The scorer lists these under "Data quality".
- 8 sense-making replies could not be parsed (and counted as passing); all are in condition D, in the reading scenes S01-S03 (S01 2, S02 4, S03 2).
- Every nod in E came during a story (17 nods, none elsewhere).
- The two `wakefix` runs, made after the brain learned to respond to its name in the middle of an utterance, answered both S13 (median 4.3 s) and S14 (4.0 s), as did the policy runs. The kit's brain has that rule, so "never mid-sentence" describes the brain of the 17 runs, not this one.

## 7. How the scorer reads the earlier runs

Each earlier run is a harness file (`<label>.json`: the lines sent, what the brain sent back, with times from each scene's start) and the brain's decision log (`<label>.events.jsonl`). A session in the log is given to the scene that had started when the session's first event was logged; for all 20 runs this gives one session per scene, the same as pairing them in order. Kairos's lines are the harness's `*_utterance` messages without the `filler` flag; the log's `policy` events (the disclosure rule turning a decision into a nod) count as code-rule gates. Times come from the harness's clock, except decision times, which come from the brain's log on the same machine.
