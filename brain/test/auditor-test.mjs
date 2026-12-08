#!/usr/bin/env node
/**
 * Stage 7 unit test: persona-drift auditor.
 *
 * Verifies:
 *   1. Below AUDIT_INTERVAL contributions → no drift detected.
 *   2. Healthy contributions (short, questions, no jargon) → no drift.
 *   3. Jargon creep (≥2/5 use banned terms) → drift + threshold bump.
 *   4. Length creep (avg > LENGTH_CREEP_WORDS, just under the MAX_WORDS cap)
 *      → drift + threshold bump; lines well inside the cap don't count.
 *   5. Falling question-rate (≤2/5 end in '?') → drift + threshold bump.
 *   6. Threshold caps at RAISE_THRESHOLD_CAP (0.85).
 *   7. Multiple flags compound but threshold only bumps once per audit.
 */
import {
  auditRecentContributions,
  AUDIT_INTERVAL,
  LENGTH_CREEP_WORDS,
  RAISE_THRESHOLD_BUMP,
  RAISE_THRESHOLD_CAP,
  RAISE_THRESHOLD_FLOOR,
} from '../dist-server/auditor.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

const now = Date.now();
const c = (text) => ({ text, spokenAt: now });

console.log('Stage 7: persona-drift auditor');

// 1. Too few contributions to audit
{
  const r = auditRecentContributions(
    [c('Are we sure?'), c('Why?')],
    RAISE_THRESHOLD_FLOOR,
  );
  check('below AUDIT_INTERVAL → no drift', r.driftDetected === false);
  check('no threshold change', r.newRaiseThreshold === null);
}

// 2. Healthy contributions
{
  const r = auditRecentContributions(
    [
      c('Are we sure that holds?'),
      c('What would change if it didn\'t?'),
      c('Could the chatbot be causing it?'),
      c('Does Okafor-Lind actually agree there?'),
      c('What would a counterexample look like?'),
    ],
    RAISE_THRESHOLD_FLOOR,
  );
  check('healthy contributions → no drift', r.driftDetected === false,
    `flags=${r.flags.join('|')}`);
  check('healthy → no threshold change', r.newRaiseThreshold === null);
}

// 3. Jargon creep
{
  const r = auditRecentContributions(
    [
      c('Should we problematize this assumption?'),
      c('Is the framing wrong?'),
      c('We need to interrogate the premise here.'),
      c('Does that hold?'),
      c('What if we unpack the implications?'),
    ],
    RAISE_THRESHOLD_FLOOR,
  );
  check('jargon creep → drift detected', r.driftDetected === true);
  check('jargon flag present', r.flags.some((f) => /jargon/i.test(f)));
  check(
    'threshold bumps by RAISE_THRESHOLD_BUMP',
    r.newRaiseThreshold !== null &&
      Math.abs(r.newRaiseThreshold - (RAISE_THRESHOLD_FLOOR + RAISE_THRESHOLD_BUMP)) < 1e-9,
    `got ${r.newRaiseThreshold}`,
  );
}

// 4. Length creep — avg word count > LENGTH_CREEP_WORDS across last 5 contributions.
{
  const midContrib = c(
    'I think the question of whether the companion chatbot is actually replacing the very friendships that it claims merely to support needs careful examination here today, and what would change if we agreed?',
  );
  const mid = auditRecentContributions(
    [midContrib, midContrib, midContrib, midContrib, midContrib],
    RAISE_THRESHOLD_FLOOR,
  );
  check('33 words is inside the cap → no length flag', !mid.flags.some((f) => /length/i.test(f)),
    `flags=${mid.flags.join('|')}`);

  const longContrib = c(
    'I think the question of whether the companion chatbot is actually replacing the very friendships that it claims merely to support needs careful examination here today, especially since Okafor-Lind measured loneliness in adults who mostly lacked these tools, and the students in this room might use them quite differently, so what would change in our argument if we agreed that it does?',
  );
  check('the long contribution is over the line', longContrib.text.split(/\s+/).length > LENGTH_CREEP_WORDS);
  const r = auditRecentContributions(
    [longContrib, longContrib, longContrib, longContrib, longContrib],
    RAISE_THRESHOLD_FLOOR,
  );
  check(
    'length creep → drift detected',
    r.driftDetected === true,
    `metrics.avgWords=${r.metrics.avgWords.toFixed(1)}`,
  );
  check(
    'length flag present',
    r.flags.some((f) => /length/i.test(f)),
    `flags=${r.flags.join('|')} avgWords=${r.metrics.avgWords.toFixed(1)}`,
  );
}

// 5. Falling question-rate
{
  const r = auditRecentContributions(
    [
      c('That seems wrong.'),
      c('I disagree with the framing.'),
      c('The reading suggests otherwise.'),
      c('That assumes too much.'),
      c('Is that really true?'),
    ],
    RAISE_THRESHOLD_FLOOR,
  );
  check('only-1-question contribution → drift detected', r.driftDetected === true);
  check(
    'question-rate flag present',
    r.flags.some((f) => /question/i.test(f)),
  );
  check('metrics report 1 question', r.metrics.questionCount === 1);
}

// 6. Threshold caps at RAISE_THRESHOLD_CAP
{
  const r = auditRecentContributions(
    [
      c('Should we problematize?'),
      c('Could we interrogate this?'),
      c('Time to unpack the implications.'),
      c('Let us situate this in context.'),
      c('We could further complicate the picture.'),
    ],
    RAISE_THRESHOLD_CAP,
  );
  check(
    'at-cap detection: drift detected but no further bump',
    r.driftDetected === true && r.newRaiseThreshold === null,
  );
}

// 7. At-cap contribution would-have-bumped
{
  const r = auditRecentContributions(
    [
      c('Should we problematize?'),
      c('Could we interrogate this?'),
      c('Time to unpack the implications.'),
      c('Let us situate this in context.'),
      c('We could further complicate the picture.'),
    ],
    0.83,
  );
  check(
    'partial bump — capped at RAISE_THRESHOLD_CAP',
    r.newRaiseThreshold !== null && Math.abs(r.newRaiseThreshold - RAISE_THRESHOLD_CAP) < 1e-9,
    `got ${r.newRaiseThreshold}`,
  );
}

// 8. Multiple flags but single bump
{
  const r = auditRecentContributions(
    [
      c('We should problematize this whole thing because the assumptions are wrong throughout.'),
      c('It is important to interrogate the premise that chatbots reduce loneliness for everyone.'),
      c('Something to unpack about the framing.'),
      c('I want to situate this against the prior session readings on belonging and isolation.'),
      c('Time to complicate this further.'),
    ],
    RAISE_THRESHOLD_FLOOR,
  );
  check('multi-flag: drift detected', r.driftDetected === true);
  check(
    'multi-flag: at least 2 flags',
    r.flags.length >= 2,
    `got ${r.flags.length} flags`,
  );
  check(
    'multi-flag: threshold only bumps once',
    r.newRaiseThreshold !== null &&
      Math.abs(r.newRaiseThreshold - (RAISE_THRESHOLD_FLOOR + RAISE_THRESHOLD_BUMP)) < 1e-9,
  );
}

// 9. Answers to direct questions don't count
{
  const answer = (text) => ({ text, spokenAt: now, kind: 'answer' });
  const r = auditRecentContributions(
    [
      c('Are we sure that holds?'),
      answer('Tanaka found kids treat smart speakers as partly alive.'),
      c('What would change if it didn\'t?'),
      answer('Okafor-Lind says loneliness matters as much as smoking.'),
      c('Could the chatbot be causing it?'),
      answer('Petrov and Ahn warn against designing AI to seem human.'),
      c('Does Okafor-Lind actually agree there?'),
      c('What would a counterexample look like?'),
    ],
    RAISE_THRESHOLD_FLOOR,
  );
  check('answers are skipped → no drift', r.driftDetected === false, `flags=${r.flags.join('|')}`);
  check('audits the five questions', r.metrics.questionCount === 5, `got ${r.metrics.questionCount}`);
}

// 10. Fewer than AUDIT_INTERVAL provocations → nothing to audit yet
{
  const answer = (text) => ({ text, spokenAt: now, kind: 'answer' });
  const r = auditRecentContributions(
    [c('Why?'), answer('Yes.'), answer('No.'), answer('Maybe.'), answer('It depends.')],
    RAISE_THRESHOLD_FLOOR,
  );
  check('mostly answers → no audit', r.driftDetected === false && r.metrics.sampled === 0);
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll auditor checks passed.');
}
