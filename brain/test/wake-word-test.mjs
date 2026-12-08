#!/usr/bin/env node
/**
 * Wake word: "Hey Kairos" and its mishearings, the speak directives that
 * make Kairos talk right away, and "say that again".
 */
import { WakeState, isRepeatDirective, isSpeakDirective, isWakeWord } from '../dist-server/wakeWord.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

function actionFor(text) {
  return new WakeState().evaluate(text, 1000);
}

console.log('Wake word');

for (const text of ['Kairos speak.', 'Kyros speaks.', 'Hey Kairos, speak', 'Kairos speaking', 'Kairos says',
  'Kairos goes', 'Kairos, go ahead', 'Kairos your turn', 'Kairos chimes in', 'Hey, Kyros. Talk.']) {
  const a = actionFor(text);
  check(`"${text}" → speaks now`, a.kind === 'trigger_call_on' && a.reason === 'speak_directive', JSON.stringify(a));
}

for (const text of ['Kairos speaker', 'Kairos goat']) {
  check(`"${text}" isn't a directive`, !isSpeakDirective(text.replace(/^Kairos\s+/, '')));
}

{
  const a = actionFor('Hey Kairos, what does Tanaka say about kids?');
  check('a question after the wake word → speaks now', a.kind === 'trigger_call_on' && a.reason === 'substantive_wake', JSON.stringify(a));
}

{
  const wake = new WakeState();
  const first = wake.evaluate('Hey Kairos.', 1000);
  check('the wake word alone → waits for more', first.kind === 'open_followup_window', JSON.stringify(first));
  const second = wake.evaluate('What do you think about that?', 3000);
  check('the next sentence in the window → speaks', second.kind === 'trigger_call_on' && second.reason === 'followup', JSON.stringify(second));
}

for (const text of ['Hey Kairos, say that again.', 'Kairos, can you repeat that?', 'Kairos, could you say that one more time please?',
  'Hey Kairos, what did you just say?', 'Kairos, repeat the question.', 'Kairos, come again?', 'Kyros, pardon?',
  'Kairos, again please.']) {
  const a = actionFor(text);
  check(`"${text}" → says its last line again`, a.kind === 'repeat', JSON.stringify(a));
}

{
  const wake = new WakeState();
  wake.evaluate('Hey Kairos.', 1000);
  const a = wake.evaluate('Can you say that again?', 3000);
  check('"say that again" in the window → repeats', a.kind === 'repeat', JSON.stringify(a));
}

for (const text of ['say again what Tanaka argues', 'repeat the experiment with older kids', 'what did you say about Tanaka?',
  'what was that study called?', 'again, why does it matter?']) {
  check(`"${text}" isn't a repeat`, !isRepeatDirective(text));
}

{
  const a = actionFor('Hey Kairos, can you explain what Tanaka says about trust? Any thoughts?');
  check('an explanation request → answers, not a repeat', a.kind === 'trigger_call_on', JSON.stringify(a));
}

check('an ordinary sentence isn\'t a wake word', !isWakeWord('I think Carlos is right.'));

console.log('Name later in the utterance');
for (const [text, reason] of [
  ["Let's ask. Kairos, what was Brennan most worried about?", 'mid_utterance'],
  ["Let's ask Kairos what Brennan was most worried about.", 'mid_utterance'],
  ['Okay so. Kairos what do you make of Ferreira here?', 'mid_utterance'],
  ['What do you think about that, Kairos?', 'mid_utterance'],
  ['Hold on. Hey kairos, can you weigh in?', 'mid_utterance'],
]) {
  const a = actionFor(text);
  check(`"${text}" → answers`, a.kind === 'trigger_call_on' && a.reason === reason, JSON.stringify(a));
}
for (const text of [
  'I wonder what kairos is getting at with that.',
  'Thanks, kairos.',
  "Maybe that's why kairos keeps asking about evidence.",
  'Do you agree with kairos?',
  'I disagree. Kairos is wrong about Brennan.',
  "We were in Cairo's old town last spring.",
]) {
  const a = actionFor(text);
  check(`"${text}" is a mention, not a call`, a.kind === 'normal_sensemaking', JSON.stringify(a));
}
{
  const a = actionFor("Sorry, I missed it. Kairos, can you say that again?");
  check('"..., Kairos, can you say that again?" later in the utterance → repeats', a.kind === 'repeat', JSON.stringify(a));
}
{
  const a = actionFor("Let's ask Kairos.");
  check('"ask Kairos" with nothing after it waits for the question', a.kind === 'open_followup_window', JSON.stringify(a));
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll wake word checks passed.');
}
