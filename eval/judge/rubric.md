# Rubric for the optional language-model judge

`eval/score.mjs --judge anthropic|openai` sends each uncoded line, with the scene so far, to a model under the
matching section below, and reads back one JSON object. The section text is the whole system prompt; nothing
else is added but the request. Codes from a codes file always win over the judge, and the judge's codes are
written to a codes file so a person can check and correct them before they are used again.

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
