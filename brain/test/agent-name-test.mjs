#!/usr/bin/env node
/**
 * A name of its own (server/agentName.ts, KAIROS_NAME): how a name is read
 * from the settings, the wake word for it, and, in brains started with one,
 * that every prompt, the speech-recognition key terms and the transcript the
 * models read use that name and not the kit's.
 */
import './default-name.mjs'; // this process keeps the kit's own name; the checks of another name start their own
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_NAME, DEFAULT_NAME, HEARD_AS, IS_DEFAULT_NAME, cleanName, nameAlternatives, nameForClients, resolveHeardAs,
  resolveName, spokenPattern,
} from '../dist-server/agentName.js';
import { WakeState, isWakeWord, midUtteranceAddress, wakePatterns, wakeWordRemainder } from '../dist-server/wakeWord.js';

const brainRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${String(detail).slice(0, 600)}` : ''}`);
    failed += 1;
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('A name of its own');

// ── Reading the name from the settings ──────────────────────────────────
check('with nothing set it is the kit\'s own name', AGENT_NAME === 'Kairos' && IS_DEFAULT_NAME && HEARD_AS.length === 0
  && same(nameForClients(), { name: 'Kairos' }));
check('"kairos" in any case is the default', resolveName('KAIROS') === DEFAULT_NAME && resolveName('  ') === DEFAULT_NAME && resolveName(undefined) === DEFAULT_NAME);
check('a name keeps its letters, digits, spaces, hyphens, apostrophes and full stops',
  same(['Robin', 'Zoë', 'Unit-7', "O'Neil", 'Dr. Bot'].map(cleanName), ['Robin', 'Zoë', 'Unit-7', "O'Neil", 'Dr. Bot']));
check('anything else is dropped, and spaces are tidied', cleanName('  Robin\n(the <b>robot</b>)  ') === 'Robin the b robot b' && cleanName('a|b$c') === 'a b c');
check('a name is at most 30 characters', cleanName('x'.repeat(80)).length === 30);
check('a curly apostrophe is an apostrophe', cleanName('O\u2019Neil') === "O'Neil");
check('a name needs a letter or a digit', same(['-', '...', "' '", ' . - '].map(cleanName), ['', '', '', '']) && resolveName('---') === DEFAULT_NAME);
check('other spellings leave out the name itself, repeats and empties',
  same(resolveHeardAs('robyn, Robin, ROBYN, , robbin', 'Robin'), ['robyn', 'robbin']));
check('at most 12 other spellings', resolveHeardAs(Array.from({ length: 20 }, (_, i) => `r${i}`).join(','), 'Robin').length === 12);

// ── The patterns ────────────────────────────────────────────────────────
check('words may run together or be hyphenated', spokenPattern('Unit 7') === String.raw`Unit[\s-]*7` && spokenPattern('Unit-7') === String.raw`Unit[\s-]*7`);
check('signs in a name are taken literally', spokenPattern('Dr. Bot') === String.raw`Dr\.[\s-]*Bot`);
check('an apostrophe may be straight or curly', spokenPattern("O'Neil") === "O['\u2019]Neil");
check('a spelling with no letter or digit is no spelling', same(['-', '...', "'"].map(spokenPattern), ['', '', '']) && nameAlternatives('Robin', ['-', '...']) === 'Robin');
check('the longest spelling comes first', nameAlternatives('Robin', ['robbin', 'rob']) === 'robbin|Robin|rob');

const robin = wakePatterns('Robin', ['robyn', 'robbin']);
for (const text of ['Robin, thoughts?', 'hey robyn what do you think', 'ROBBIN go ahead', 'Ok Robin.', 'robin']) {
  check(`"${text}" opens with its name`, isWakeWord(text, robin));
}
for (const text of ['Robinson said so', 'Kairos, thoughts?', 'I asked the robin outside', 'robins are birds']) {
  check(`"${text}" does not`, !isWakeWord(text, robin));
}
check('what follows the name is what was asked', wakeWordRemainder('Hey Robin, what does Tanaka say?', robin) === 'what does Tanaka say?');
check('"What do you think, Robin?" addresses it', midUtteranceAddress('What do you think, Robin?', robin) === 'What do you think?');
check('"Let\'s ask Robbin what the author meant." addresses it', midUtteranceAddress("Let's ask Robbin what the author meant.", robin) === 'what the author meant.');
check('a later sentence that opens with it addresses it', midUtteranceAddress('I am not sure. Robyn, what was she worried about?', robin) === 'what was she worried about?');
for (const text of ['do you agree with Robin?', 'Thanks, Robin.', 'what Robin is getting at is fair', 'Kairos, what do you think?']) {
  check(`"${text}" does not address it`, midUtteranceAddress(text, robin) === null);
}

const zoe = wakePatterns('Zoë');
check('a name with an accent ends where no letter follows', isWakeWord('Zoë, go ahead', zoe) && isWakeWord('zoë go ahead', zoe) && !isWakeWord('Zoëlle is here', zoe));
const unit = wakePatterns('Unit 7');
check('a name of two words is heard with or without the gap', isWakeWord('unit7 what do you think', unit) && isWakeWord('Unit-7, go ahead', unit) && isWakeWord('hey unit 7', unit)
  && !isWakeWord('Unit 70 is next door', unit));
const dr = wakePatterns('Dr. Bot');
check('a name with a full stop', isWakeWord('Dr. Bot, go ahead', dr) && !isWakeWord('Dr Bot go ahead', dr));
check('listing "dr bot" as another spelling covers that', isWakeWord('Dr Bot go ahead', wakePatterns('Dr. Bot', ['dr bot'])));

// The cases the bridge's and the browser body's tests read too (test/name-cases.json).
{
  const { cases } = JSON.parse(readFileSync(resolve(brainRoot, 'test/name-cases.json'), 'utf8'));
  let lines = 0;
  const wrong = [];
  for (const c of cases) {
    const patterns = wakePatterns(c.name, c.heard_as);
    for (const [texts, want] of [[c.opens, true], [c.does_not, false]]) {
      for (const text of texts) {
        lines += 1;
        if (isWakeWord(text, patterns) !== want) wrong.push(`${c.name} [${c.heard_as}]: "${text}" should ${want ? '' : 'not '}open with it`);
      }
    }
  }
  check(`the shared cases: ${lines} lines over ${cases.length} names`, lines > 50 && wrong.length === 0, wrong.join('; '));
}

{
  const none = wakePatterns('...', ['-']);
  check('a name that is no name is the kit\'s name, not every line', isWakeWord('Kairos, go ahead', none) && !isWakeWord('anything at all', none)
    && !isWakeWord('... and then she left', none) && midUtteranceAddress('What do you think, anyone?', none) === null);
}

const kit = wakePatterns('Kairos', ['robin']);
check('the kit\'s own name keeps its own spellings, and no others', isWakeWord('Hey, Kyros. Talk.', kit) && isWakeWord("cairo's turn", kit) && !isWakeWord('Robin, thoughts?', kit));

// ── The wake word's state machine, under another name ───────────────────
{
  const wake = new WakeState(robin);
  const asked = wake.evaluate('Robin, what does Tanaka say about kids?', 1000);
  check('a question after the name: it speaks now', asked.kind === 'trigger_call_on' && asked.reason === 'substantive_wake', JSON.stringify(asked));
  const go = wake.evaluate('Robyn, go ahead', 2000);
  check('"go ahead" after the name: it speaks now', go.kind === 'trigger_call_on' && go.reason === 'speak_directive', JSON.stringify(go));
  const alone = wake.evaluate('Hey Robin.', 3000);
  const next = wake.evaluate('what was the first reading about?', 4000);
  check('the name alone opens a window for the question', alone.kind === 'open_followup_window' && next.kind === 'trigger_call_on' && next.reason === 'followup');
  const old = wake.evaluate('Kairos, what does Tanaka say about kids?', 20000);
  check('the kit\'s name is an ordinary word to it now', old.kind === 'normal_sensemaking', JSON.stringify(old));
  const mid = wake.evaluate('I am lost. What do you think, Robin?', 30000);
  check('addressed at the end of a question: it speaks now', mid.kind === 'trigger_call_on' && mid.reason === 'mid_utterance', JSON.stringify(mid));
  const again = wake.evaluate('Robin, say that again', 40000);
  check('"say that again" after the name repeats', again.kind === 'repeat', JSON.stringify(again));
}
{
  const wake = new WakeState();
  check('without a name of its own nothing changed', wake.evaluate('Kairos, go ahead', 1000).kind === 'trigger_call_on'
    && wake.evaluate('Robin, go ahead', 2000).kind === 'normal_sensemaking');
}

// ── A brain started with a name: prompts, key terms, the transcript, what clients are told ──
const PROBE = `
const { AGENT_NAME, HEARD_AS, nameForClients } = await import('./dist-server/agentName.js');
const p = await import('./dist-server/prompts.js');
const { transcriptionKeyterms } = await import('./dist-server/ingestion.js');
const { SessionState } = await import('./dist-server/state.js');
const { isWakeWord } = await import('./dist-server/wakeWord.js');
const about = { body: 'laptop', voice: 'robot', recording: true };
const prompts = {
  persona: p.PERSONA,
  sensemaking: p.buildSensemakingSystem('A seminar.', {}),
  sensemakingFull: p.buildSensemakingSystem('A seminar.', { acknowledge: true, disclosurePolicy: 'nonverbal', frictionMoves: true }),
  drafting: p.buildDraftingSystem('A seminar.', 'invite', { frictionMoves: true }),
  classifier: p.MODE_CLASSIFIER_SYSTEM,
  critic: p.CRITIC_SYSTEM,
  criticAnswer: p.CRITIC_ANSWER_SYSTEM,
  direct: p.buildDirectQuestionSystem('A seminar.', about),
  about: p.aboutKairos(about),
  aboutUnrecorded: p.aboutKairos({ ...about, recording: false }),
  sensemakingUser: p.sensemakingUser({ recent_transcript: '[1] Maya: hello', current_thread_description: 'none', recent_kairos_contributions: '- (5s ago) "Why?"', readings_text: '', rag_context: '' }),
  criticUser: p.criticUser({ proposed_contribution: 'Why not?', recent_transcript: 'Maya: hello', recent_kairos_contributions: '- (5s ago) "Why?"' }),
  directUser: p.directQuestionUser({ question_text: 'Maya: what is it?', recent_transcript: 'Maya: hello', readings_text: '', rag_context: '' }),
};
const state = new SessionState();
const at = Date.now() - state.startedAt;
state.appendUtterance({ id: 'u1', speaker: 'Maya', text: 'What do you think?', startMs: at, endMs: at, source: 'asr' });
state.appendUtterance({ id: 'u2', speaker: 'kairos', text: 'Why does it matter?', startMs: at, endMs: at, source: 'kairos' });
console.log(JSON.stringify({
  name: AGENT_NAME, heardAs: HEARD_AS, clients: nameForClients(), prompts,
  keyterms: transcriptionKeyterms([]), lines: state.recentLines(60, 4),
  wake: [isWakeWord('Robin, go ahead'), isWakeWord('hey robyn go ahead'), isWakeWord('Kairos, go ahead')],
}));
`;
function probe(env) {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', PROBE], {
    cwd: brainRoot, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, KAIROS_NAME: '', KAIROS_NAME_HEARD_AS: '', KAIROS_ASR_KEYTERMS: '', ...env },
  });
  if (run.status !== 0) return { error: `${run.stdout}${run.stderr}` };
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

const named = probe({ KAIROS_NAME: ' Robin ', KAIROS_NAME_HEARD_AS: 'robyn, Robbin' });
check('a brain started with KAIROS_NAME goes by it', named.name === 'Robin' && same(named.heardAs, ['robyn', 'Robbin']), JSON.stringify(named).slice(0, 300));
check('and tells its clients so', same(named.clients, { name: 'Robin', heard_as: ['robyn', 'Robbin'] }));
if (named.prompts) {
  const withKit = Object.entries(named.prompts).filter(([, text]) => /kairos/i.test(text)).map(([key]) => key);
  check('no prompt still says Kairos', withKit.length === 0, withKit.join(', '));
  const without = Object.entries(named.prompts).filter(([key, text]) => !['sensemakingUser', 'criticUser'].includes(key) && !/\bRobin\b/.test(text)).map(([key]) => key);
  check('every system prompt says Robin', without.length === 0, without.join(', '));
  check('the persona opens with its name', named.prompts.persona.startsWith('You are Robin.'));
  check('the classifier\'s examples address it by its name', named.prompts.classifier.includes('"Robin, thoughts?"') && named.prompts.classifier.includes('with "Robin:"'));
  check('it knows what it is set up as', named.prompts.about.includes('set up as Robin,'));
  check('the list of what it said is headed with its name', named.prompts.sensemakingUser.includes('## Recent Robin contributions') && named.prompts.criticUser.includes('## Recent Robin contributions'));
  check('a direct answer is told which lines are its own', named.prompts.directUser.includes('lines starting "Robin:" are what you already said'));
}
check('speech recognition is told the name', same(named.keyterms?.slice(0, 2), ['Robin', 'Hey Robin']), JSON.stringify(named.keyterms));
check('its own lines carry its name in what the models read', named.lines === 'Maya: What do you think?\nRobin: Why does it matter?', named.lines);
check('it answers to the name and its other spellings, not to Kairos', same(named.wake, [true, true, false]), JSON.stringify(named.wake));

const plain = probe({});
check('a brain started without one is Kairos throughout', plain.name === 'Kairos' && same(plain.clients, { name: 'Kairos' })
  && plain.prompts?.persona.startsWith('You are Kairos.') && same(plain.keyterms?.slice(0, 2), ['Kairos', 'Hey Kairos'])
  && plain.lines === 'Maya: What do you think?\nKairos: Why does it matter?' && same(plain.wake, [false, false, true]),
  JSON.stringify({ name: plain.name, keyterms: plain.keyterms, lines: plain.lines, wake: plain.wake, error: plain.error }));
check('other spellings mean nothing without a name of its own', same(probe({ KAIROS_NAME_HEARD_AS: 'robin' }).clients, { name: 'Kairos' }));

if (failed) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll name checks passed.');
