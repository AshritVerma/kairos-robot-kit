#!/usr/bin/env node
/**
 * What the per-session condition settings (docs/conditions.md) change in the prompts, and that
 * sense-making and drafting use a session's settings: the nod (acknowledge), the disclosure policy,
 * the friction moves (invite, counter), the timing gate's gap, speaker balance and the language.
 * The model is a stand-in that records what it was sent, like sensemaking-gating-test.mjs's.
 */
import {
  buildSensemakingSystem,
  buildDraftingSystem,
  buildDirectQuestionSystem,
  sensemakingUser,
  heldThreadNote,
  resolveAngleBucket,
  senseOptionsFor,
  speechOptionsFor,
  personaText,
  SENSEMAKING_SYSTEM,
  DRAFTING_SYSTEM,
  DIRECT_QUESTION_SYSTEM,
  DRAFTING_EXEMPLARS,
  COURSE_CONTEXT_DEFAULT,
  PERSONA,
} from '../dist-server/prompts.js';
import { SenseMakingService } from '../dist-server/sensemaking.js';
import { DraftingService } from '../dist-server/drafting.js';
import { SessionState } from '../dist-server/state.js';
import { effectiveSettings } from '../dist-server/conditions.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

for (const k of ['KAIROS_RAISE_THRESHOLD', 'KAIROS_ACK_MOVE', 'KAIROS_DISCLOSURE_POLICY', 'KAIROS_TIMING_GATE', 'KAIROS_MIN_GAP_S',
  'KAIROS_LANGUAGE', 'KAIROS_BALANCE', 'KAIROS_FRICTION_MOVES', 'KAIROS_CONDITION_LABEL']) delete process.env[k];

const ctx = COURSE_CONTEXT_DEFAULT;
const BODY = 'EXPERIMENTAL BODY (this adds to the rules above):';
const POLICY = 'DISCLOSURE POLICY (this adds to the rules above):';
const MOVES = 'EXPERIMENTAL MOVES (these add to the rules above):';

console.log('Sense-making prompt');
{
  check('no settings: the prompt is the default one', buildSensemakingSystem(ctx) === SENSEMAKING_SYSTEM
    && buildSensemakingSystem(ctx, senseOptionsFor(effectiveSettings({}))) === SENSEMAKING_SYSTEM);
  check('the default asks for no disclosure field', !SENSEMAKING_SYSTEM.includes('"disclosure"') && !SENSEMAKING_SYSTEM.includes(BODY));

  const ack = buildSensemakingSystem(ctx, { acknowledge: true });
  check('acknowledge adds the body rules and nothing else', ack.includes(BODY) && ack.includes('"action":"acknowledge"')
    && !ack.includes(POLICY) && !ack.includes(MOVES) && ack.startsWith(`${PERSONA}\n\n`));

  const policy = buildSensemakingSystem(ctx, senseOptionsFor(effectiveSettings({ disclosure_policy: 'nonverbal' })));
  check('the nonverbal policy adds the body rules, then the policy', policy.indexOf(BODY) > 0 && policy.indexOf(POLICY) > policy.indexOf(BODY));
  check('the policy asks for "disclosure" in every output', policy.includes('Add a field "disclosure": true or false to every output.'));
  check('an anecdote offered as evidence stays fair to question',
    /including an anecdote that\nsomeone offers as evidence for a position they are arguing; that stays fair\nto question\./.test(policy));
  check('with calibration examples H and I', policy.includes('Calibration example H:') && policy.includes('"disclosure":true')
    && policy.includes('Calibration example I:') && policy.includes('"disclosure":false'));
  check('the policy prompt ends with the policy', policy.trimEnd().endsWith('is fair to question."}'));

  const friction = buildSensemakingSystem(ctx, { frictionMoves: true });
  check('friction moves add the moves and the persona addendum', friction.includes(MOVES) && friction.startsWith(personaText(true))
    && personaText(true).includes('- Invite.') && personaText(true).includes('- Counter.') && friction.includes('invite | counter'));
  const all = buildSensemakingSystem(ctx, { frictionMoves: true, acknowledge: true, disclosurePolicy: true });
  check('all on: moves, then body, then policy', all.indexOf(MOVES) < all.indexOf(BODY) && all.indexOf(BODY) < all.indexOf(POLICY));

  const gap120 = buildSensemakingSystem(ctx, senseOptionsFor(effectiveSettings({ timing_gate: true, min_gap_s: 120 })));
  check('the timing gate\'s gap replaces the 90 s in Kairos\'s own rule',
    gap120.includes('- You already spoke in the last 120 seconds.') && !gap120.includes('last 90 seconds'));
  check('...but only with the gate on', buildSensemakingSystem(ctx, senseOptionsFor(effectiveSettings({ min_gap_s: 120 }))) === SENSEMAKING_SYSTEM);
  const gap0 = buildSensemakingSystem(ctx, { minGapS: 0 });
  check('a gap of 0 drops that rule', !gap0.includes('You already spoke in the last') && gap0.includes('Let them finish.\n\nSilence is the default.'));

  const slots = { recent_transcript: '[1] Voice 1: hi', current_thread_description: 'None', recent_kairos_contributions: '', readings_text: 'r', rag_context: 'c' };
  const plain = sensemakingUser(slots);
  const balanced = sensemakingUser({ ...slots, speaker_balance: 'Speaker balance by anonymous voice: X.' });
  check('the balance line goes right after the transcript',
    balanced === plain.replace('[1] Voice 1: hi\n\n## Current thread', '[1] Voice 1: hi\n\nSpeaker balance by anonymous voice: X.\n\n## Current thread'));

  const now = 1_800_000_000_000;
  const note = heldThreadNote({ hook: 'a robot as a friend', angle: 'challenge', at: now - 20_000 }, now);
  check('a held-back raise is offered again', note?.startsWith('None. (20s ago you wanted to raise "a robot as a friend" (challenge)'), note);
  check('...until it goes stale', heldThreadNote({ hook: 'h', angle: 'a', at: now - 91_000 }, now) === null && heldThreadNote(null, now) === null);
}

console.log('Drafting and answering prompts');
{
  check('no settings: the defaults', buildDraftingSystem(ctx) === DRAFTING_SYSTEM && buildDraftingSystem(ctx, undefined, {}) === DRAFTING_SYSTEM
    && buildDirectQuestionSystem(ctx) === DIRECT_QUESTION_SYSTEM);
  check('"invite" is always the invite bucket', resolveAngleBucket('invite') === 'invite' && resolveAngleBucket('invite', true) === 'invite');
  check('other friction angles only with the moves on', resolveAngleBucket('counter') === 'question' && resolveAngleBucket('counter', true) === 'counter'
    && resolveAngleBucket('personal story') === 'question' && resolveAngleBucket('personal story', true) === 'invite'
    && resolveAngleBucket('challenge', true) === 'challenge');

  const invite = buildDraftingSystem(ctx, 'invite');
  check('an invite without the moves: its rule and examples only', invite.includes('If your angle is "invite"') && !invite.includes('If your angle is "counter"')
    && invite.includes(DRAFTING_EXEMPLARS.invite[0]) && invite.startsWith(`${PERSONA}\n\n`) && !invite.includes('- Invite.'));
  const counter = buildDraftingSystem(ctx, 'counter', { frictionMoves: true });
  check('with the moves: both rules, the persona addendum, the counter examples', counter.includes('If your angle is "invite"')
    && counter.includes('If your angle is "counter"') && counter.startsWith(personaText(true)) && counter.includes(DRAFTING_EXEMPLARS.counter[0]));
  const compendium = buildDraftingSystem(ctx, undefined, { frictionMoves: true });
  check('the compendium shows the friction buckets only with the moves on', compendium.includes('[invite]') && compendium.includes('[counter]')
    && !DRAFTING_SYSTEM.includes('[invite]'));
  check('no "30 words" from the earlier version', !counter.includes('30 words'));

  const es = buildDraftingSystem(ctx, 'challenge', { language: 'es' });
  check('drafting in Spanish ends with the language block', es.endsWith('\n\nLANGUAGE: This discussion is in Spanish (es). These instructions are in English, but say everything in natural spoken Spanish.'));
  check('English adds nothing', buildDraftingSystem(ctx, 'challenge', { language: 'en-GB' }) === buildDraftingSystem(ctx, 'challenge'));
  const answer = buildDirectQuestionSystem(ctx, { body: null, voice: null, recording: false, language: 'de', frictionMoves: true });
  check('direct answers: the language block, and the friction persona', answer.endsWith('say everything in natural spoken German.')
    && answer.startsWith(personaText(true)));
  check('speech options from settings', JSON.stringify(speechOptionsFor(effectiveSettings({ language: 'fr', friction_moves: true })))
    === JSON.stringify({ language: 'fr', frictionMoves: true }));
}

/** A stand-in model that records what it was sent and answers with `reply`. */
class MockModel {
  constructor(reply) {
    this.reply = reply;
    this.system = '';
    this.user = '';
    this.messages = {
      create: async (req) => {
        this.system = req.system;
        this.user = req.messages[0].content;
        return { content: [{ type: 'text', text: this.reply }] };
      },
    };
  }
}

async function decide(request, reply, setup) {
  const session = new SessionState();
  session.conditionRequest = request;
  setup?.(session);
  const model = new MockModel(typeof reply === 'string' ? reply : JSON.stringify(reply));
  const svc = new SenseMakingService(session, model, () => '(readings)');
  const utt = { id: session.nextUtteranceId(), speaker: 'Voice 1', text: 'My aunt still says goodnight to her robot vacuum.', startMs: 0, endMs: 1000 };
  session.appendUtterance(utt);
  return { result: await svc.run(utt), model, session, svc };
}

console.log('Sense-making uses the session\'s settings');
{
  const nod = { action: 'acknowledge', hook: '', angle: '', source_passage: '', confidence: 0.8, trigger_utterance_indices: [1], reason: 'a story' };
  let r = await decide({}, nod);
  check('a nod is a pass when the session doesn\'t offer it', r.result.action === 'pass' && !r.model.system.includes(BODY));
  r = await decide({ acknowledge: true }, nod);
  check('with acknowledge on: the body rules, and the nod', r.result.action === 'acknowledge' && r.model.system.includes(BODY));
  check('a nod isn\'t held to the confidence threshold', (await decide({ acknowledge: true }, { ...nod, confidence: 0.1 })).result.action === 'acknowledge');

  r = await decide({ disclosure_policy: 'nonverbal' }, { ...nod, disclosure: true });
  check('with the policy: its rules, the nod, and the disclosure read', r.model.system.includes(POLICY) && r.result.action === 'acknowledge'
    && r.result.disclosure === true);
  check('"disclosure": "true" counts too', (await decide({ disclosure_policy: 'nonverbal' }, { ...nod, disclosure: 'true' })).result.disclosure === true);
  check('no field, no disclosure', (await decide({ disclosure_policy: 'nonverbal' }, nod)).result.disclosure === false);

  r = await decide({ friction_moves: true }, { action: 'raise', hook: 'h', angle: 'counter', confidence: 0.8, trigger_utterance_indices: [1], reason: 'r' });
  check('friction moves reach the sense-making prompt', r.model.system.includes(MOVES) && r.result.angle === 'counter');

  const raise = { action: 'raise', hook: 'h', angle: 'question', confidence: 0.7, trigger_utterance_indices: [1], reason: 'r' };
  check('the session\'s raise_threshold gates the raise', (await decide({ raise_threshold: 0.75 }, raise)).result.action === 'pass'
    && (await decide({ raise_threshold: 0.6 }, raise)).result.action === 'raise');
  r = await decide({ raise_threshold: 0.6 }, raise, (s) => { s.drift.raiseThreshold = 0.8; });
  check('the drift auditor\'s threshold still comes first', r.result.action === 'pass' && r.result.threshold === 0.8);

  const twoVoices = (s) => s.appendUtterance({ id: 'u0', speaker: 'Voice 2', text: 'I think so too', startMs: 0, endMs: 500 });
  r = await decide({ balance: true }, raise, twoVoices);
  check('balance on: the counts are in the input', r.model.user.includes('Speaker balance by anonymous voice') && r.model.user.includes('Voice 2 1/4'));
  r = await decide({}, raise, twoVoices);
  check('balance off: they are not', !r.model.user.includes('Speaker balance'));

  r = await decide({ timing_gate: true }, raise, (s) => { s.heldRaise = { hook: 'kids and robots', angle: 'surface', rule: 'min_gap', at: Date.now() - 5000 }; });
  check('a held-back raise is shown under "Current thread"', r.model.user.includes('you wanted to raise "kids and robots" (surface)'));

  const svc = new SenseMakingService(new SessionState(), null, () => '');
  check('injected decisions are read like the model\'s', svc.decideFrom('```json\n{"action":"raise","confidence":0.9,"hook":"h"}\n```').action === 'raise');
  check('...and confidence-gated like them', svc.decideFrom('{"action":"raise","confidence":0.2}').action === 'pass');
  check('...and anything else is a pass', svc.decideFrom('not json').action === 'pass');
}

console.log('Drafting uses the session\'s settings');
{
  const session = new SessionState();
  session.conditionRequest = { language: 'es' };
  const model = new MockModel('¿Qué pasó después?');
  const drafting = new DraftingService(session, model, () => '(readings)', 'claude-test');
  await drafting.draft({ thread: { hook: 'a story', angle: 'invite', preview: 'p', basedOnTranscriptMs: 0 } });
  check('the draft is asked for in the session\'s language', model.system.includes('LANGUAGE: This discussion is in Spanish (es).'));
  check('an invite thread gets the invite rule', model.system.includes('If your angle is "invite"') && !model.system.includes('If your angle is "counter"'));
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll condition prompt checks passed.');
