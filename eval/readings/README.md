# Sample readings

Six short readings to try Kairos with before you have your own. They are the readings the students discuss in the scripted scenes ([../scenes.json](../scenes.json)), written out in full.

**All six are invented.** The authors, titles, years, arguments and findings were made up for this kit. No such publications exist, so don't cite them, and don't take Moreau's surveys for evidence of anything. Each file says so in its first and last lines, and the brain indexes those lines with the rest.

| Reading | What it argues | Scenes that discuss it |
|---|---|---|
| Okafor-Lind 2019 - Who Answers for the Machine | Autonomous weapons should not be deployed, because when one kills wrongly nobody can justly answer for it: not the programmers, not the commander, not the machine | S01, S11, S12 |
| Lindqvist 2023 - Forged Persons | Making an AI that passes as a human should be a crime, as counterfeiting money is; watermarks help but can be removed | S02 |
| Moreau 2011 - Heard and Judged | In surveys, people who lost in court accepted the ruling when they felt heard; the surveys measure the feeling, not whether anyone listened | S03 |
| Halvorsen 1987 - Words That Act | Constatives are true or false; performatives do something, and succeed or misfire depending on who says them and how | S04 |
| Ferreira 1979 - The PENNY Experiment | The author of an early chatbot is alarmed when his secretary, who knew what it was, asks him to leave the room | S06 |
| Varga 1984 - The Obliging Machine | People hand their judgment to machines, and to offices that work like machines, for efficiency's sake, and are diminished by it | S13, S14 |

## Loading them

```
cd brain
npm run setup -- --readings ../eval/readings
```

That copies the six files into `brain/Class Texts/` and builds the reading index (it needs embeddings; see [../../docs/models.md](../../docs/models.md)). This README is left out, since it isn't named like a reading. To do the same by hand, copy the files and run `npm run seed:class-texts`.

With the readings indexed, Kairos finds passages from them as the discussion moves, in the scenes ([../../docs/evaluation.md](../../docs/evaluation.md)), in a rehearsal, or in a room. The authors' names are also passed to speech recognition, so "Okafor-Lind" is spelled the way the reading spells it.

To take them out again, delete the six files from `brain/Class Texts/` and rebuild with `npm run seed:class-texts -- --force`.

## Writing your own

A reading is a PDF, or a plain-text (`.txt`) or Markdown (`.md`) file, named `Author Year - Title`. These six are Markdown, kept to plain ASCII so that what a speech recognizer writes can match them. In a Markdown reading the brain drops heading marks, block-quote marks and comments, and keeps everything else as written.

`brain/test/readings-test.mjs` checks that these files stay in step with the scenes: the same authors and titles, and the claims the scenes rely on.
