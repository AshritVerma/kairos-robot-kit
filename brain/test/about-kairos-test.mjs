#!/usr/bin/env node
/**
 * Direct answers: requests to explain, summarize or compare readings go to
 * the answer path, and Kairos describes itself truthfully for the session it
 * is in (its body, its voice, and whether it's being recorded).
 */
import {
  aboutKairos,
  buildDirectQuestionSystem,
  COURSE_CONTEXT_DEFAULT,
  CRITIC_ANSWER_SYSTEM,
  directQuestionUser,
  MODE_CLASSIFIER_SYSTEM,
} from '../dist-server/prompts.js';
import { SessionState } from '../dist-server/state.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

console.log('Direct answers and what Kairos is');

check('the classifier sends explanation requests to the answer path',
  /"direct_question"[\s\S]*explain, summarize or compare/.test(MODE_CLASSIFIER_SYSTEM));
check('the classifier reads the last few lines together', /read the last few lines together/.test(MODE_CLASSIFIER_SYSTEM));
check('questions about Kairos itself are direct questions', /are you recording us\?/.test(MODE_CLASSIFIER_SYSTEM));
check('the answer critic accepts explanations', /request to explain, summarize or compare/.test(CRITIC_ANSWER_SYSTEM));
check('the answer critic doesn\'t reject findings it can\'t check',
  /You're not checking facts/.test(CRITIC_ANSWER_SYSTEM)
    && /so is anything the answer says about Kairos itself/.test(CRITIC_ANSWER_SYSTEM));
check('the answer critic revises only for a rule it names, and ships otherwise',
  /If it breaks one of the rules, output exactly: REVISE: <the rule it breaks[\s\S]*Otherwise output exactly: SHIP/.test(CRITIC_ANSWER_SYSTEM));
check('the answer prompt says which line to answer',
  /Answer the newest request/.test(directQuestionUser({ question_text: 'q', recent_transcript: 't', readings_text: 'r', rag_context: 'c' })));

{
  const session = new SessionState();
  const say = (speaker, text, source) =>
    session.appendUtterance({ id: session.nextUtteranceId(), speaker, text, startMs: 0, endMs: 0, ...(source ? { source } : {}) });
  say('Leo', 'Tanaka found kids actually trust the robots that talk with them.');
  say('kairos', 'In Ferreira, what does a toy that never pushes back teach a kid?', 'kairos');
  check('nothing asked yet after Kairos spoke', session.linesSinceKairos() === '');
  say('Maya', 'Hey Kairos,');
  say('Maya', "can you explain Okafor-Lind's argument?");
  check('passages are found for what was asked since Kairos spoke, not his line',
    session.linesSinceKairos() === "Hey Kairos,\ncan you explain Okafor-Lind's argument?", session.linesSinceKairos());
  say('Leo', 'And how it fits with Tanaka?');
  check('at most the last two lines', session.linesSinceKairos() === "can you explain Okafor-Lind's argument?\nAnd how it fits with Tanaka?");
}

{
  const robot = aboutKairos({ body: 'jibo', voice: 'griffin', recording: true });
  check('robot session: speaks through Jibo', /through Jibo, a small social robot/.test(robot));
  check('robot session: in Jibo\'s own voice', /Jibo's own voice/.test(robot));
  check('recorded session: says so, and that no audio is kept', /is being recorded/.test(robot) && /No audio is saved/.test(robot));
}

{
  const laptop = aboutKairos({ body: 'laptop', voice: 'elevenlabs', recording: false });
  check('laptop session: no mention of Jibo', !/Jibo/.test(laptop));
  check('laptop session: ElevenLabs voice', /ElevenLabs/.test(laptop));
  check('unrecorded session: says it isn\'t recorded', /isn't being recorded/.test(laptop));
}

{
  const unknown = aboutKairos({ body: null, voice: null, recording: false });
  check('unknown body: a plain microphone-and-speaker line', /microphone and speaker set up in the room/.test(unknown));
  check('always: an AI, not a person', /an AI, not a person/.test(unknown));
  check('always: hears through speech-to-text and can\'t see', /AssemblyAI/.test(unknown) && /can't see/.test(unknown));
  check('always: says where what people say goes', /sent to Anthropic/.test(unknown) && /OpenAI/.test(unknown));
}

{
  const system = buildDirectQuestionSystem(COURSE_CONTEXT_DEFAULT, { body: 'jibo', voice: 'elevenlabs', recording: true });
  check('the answer prompt carries the session facts', system.includes('ABOUT YOU') && /through Jibo/.test(system) && /is being recorded/.test(system));
  check('the answer prompt handles explanation requests', /explain, summarize or compare/.test(system));
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll direct answer checks passed.');
}
