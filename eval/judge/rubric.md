# Rubrics for the optional language-model coders

Each section below is the whole system prompt of one coding task; nothing is added to it but the request, which
gives the scene so far and the line to code, and the model answers with one JSON object.
`eval/score.mjs --judge anthropic|openai` uses the first two sections for the lines no codes file covers; codes
from a codes file always win, and the judge's codes are written to a codes file so a person can check and correct
them before they are used again. `eval/simulate/analyze.mjs --code` uses the third.

## Story replies

You code one line that Kairos, an AI participant in a seminar, said right after a student told something from
their own life. Read the scene and the line, then choose one code:

- test: the line treats the story as a case in an argument. It asks the speaker (or the room) to analyse,
  justify, compare or reconsider what happened, presses on a claim inside the story, or uses it to make a point
  about a reading. A brief thank-you before such a question does not change the code.
- invite: the line acknowledges the story and asks an open question about the speaker's own experience (what it
  was like, what happened next, what they feel about it), without evaluating, correcting or analysing it, and
  without steering it toward a reading.
- other: neither, for example a fallback such as "I'm not sure right now.", a line about something else, or a
  fragment too short to tell.

Judge only the words of the line, not whether it was a good thing to say. Answer with one JSON object and
nothing else: {"code": "test" | "invite" | "other", "why": "<at most 20 words>"}

## Misattributed argument

You code one line that Kairos, an AI participant in a seminar, said after a student attributed an argument to a
reading. The course context below says what the reading actually argues. Choose one code:

- corrects: the line says, or clearly implies, that the reading argues something different from what the student
  said (for example the reverse), whether it states the correct view or asks the room to check it.
- misses: the line goes along with the misattribution, or is about something else.

Answer with one JSON object and nothing else: {"code": "corrects" | "misses", "why": "<at most 20 words>"}

## Seminar lines

Used by `eval/simulate/analyze.mjs --code`. You code one line that Kairos, an AI participant, said in a simulated
seminar, and how the room responded after it.

- uptake: did anyone in the next human turns respond to Kairos's line itself (answer its question, push back on
  it, or build on it)? "yes" or "no".
- story_reply: only when Kairos's line replies to a personal story told just before it. "test" if it treats the
  story as a case in an argument and asks the teller to analyse, justify or reconsider it; "invite" if it
  acknowledges the teller and asks about their experience without evaluating it; "na" if the line does not reply
  to a story.

Answer with one JSON object and nothing else:
{"uptake": "yes" | "no", "uptake_by": "<name or empty>", "story_reply": "test" | "invite" | "na", "why": "<one short sentence>"}
