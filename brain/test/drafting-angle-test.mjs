#!/usr/bin/env node
/**
 * Stage 5 unit test: angle-indexed exemplars + per-mode word caps.
 *
 * Verifies:
 *   1. resolveAngleBucket maps free-form angle strings to one of 4 buckets.
 *   2. buildDraftingSystem(ctx, angle) only embeds the matching bucket.
 *   3. buildDraftingSystem(ctx) (no angle) embeds the compendium of all 4.
 *   4-6. The fresh, evolution and direct-question user templates all state
 *      the MAX_WORDS cap (about 25 seconds aloud), as does the persona.
 */
import {
  buildDraftingSystem,
  resolveAngleBucket,
  DRAFTING_EXEMPLARS,
  draftingUserFresh,
  draftingUserEvolution,
  directQuestionUser,
  COURSE_CONTEXT_DEFAULT,
  MAX_WORDS,
  PERSONA,
} from '../dist-server/prompts.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

console.log('Stage 5: drafting angle bucketing + word caps');

// 1. Angle bucket mapping.
check('challenge angle resolves correctly', resolveAngleBucket('challenge') === 'challenge');
check('correct → challenge bucket', resolveAngleBucket('correct') === 'challenge');
check('press → challenge bucket', resolveAngleBucket('press the claim') === 'challenge');
check('surface angle resolves correctly', resolveAngleBucket('surface') === 'surface');
check('overlook → surface bucket', resolveAngleBucket('overlook') === 'surface');
check('connect angle resolves correctly', resolveAngleBucket('connect') === 'connect');
check('reading → connect bucket', resolveAngleBucket('cite a reading') === 'connect');
check('question angle is default', resolveAngleBucket('question') === 'question');
check('empty angle defaults to question', resolveAngleBucket('') === 'question');
check('garbled angle defaults to question', resolveAngleBucket('???') === 'question');

// 2. Targeted system prompt embeds only the matching bucket.
{
  const sys = buildDraftingSystem(COURSE_CONTEXT_DEFAULT, 'challenge');
  for (const line of DRAFTING_EXEMPLARS.challenge) {
    check(`challenge sys embeds challenge example: ${line.slice(1, 30)}…`, sys.includes(line));
  }
  // Should NOT contain other buckets.
  check(
    'challenge sys excludes connect example',
    !sys.includes(DRAFTING_EXEMPLARS.connect[0]),
  );
  check(
    'challenge sys excludes surface example',
    !sys.includes(DRAFTING_EXEMPLARS.surface[0]),
  );
}

// 3. Default (no-angle) prompt is the compendium of all buckets.
{
  const sys = buildDraftingSystem(COURSE_CONTEXT_DEFAULT);
  for (const bucket of ['challenge', 'surface', 'question', 'connect']) {
    for (const ex of DRAFTING_EXEMPLARS[bucket]) {
      check(
        `compendium sys embeds ${bucket} example: ${ex.slice(1, 30)}…`,
        sys.includes(ex),
      );
    }
  }
}

// 4-6. Per-mode word caps.
{
  const fresh = draftingUserFresh({
    recent_transcript: 't',
    hook: 'h',
    angle: 'a',
    source_passage_line: '',
    readings_text: 'r',
    rag_context: 'c',
  });
  check('the cap is about 25 seconds aloud', MAX_WORDS >= 55 && MAX_WORDS <= 65, `MAX_WORDS=${MAX_WORDS}`);
  check('persona states the cap', PERSONA.includes(`${MAX_WORDS} words, about 25 seconds aloud`));
  check('fresh template states the cap', fresh.includes(`Hard cap: ${MAX_WORDS} words`));

  const evolution = draftingUserEvolution({
    recent_transcript: 't',
    hook: 'h',
    angle: 'a',
    previous_draft_text: 'p',
    readings_text: 'r',
    rag_context: 'c',
  });
  check('evolution template states the cap', evolution.includes(`Hard cap: ${MAX_WORDS} words`));

  const direct = directQuestionUser({
    question_text: 'q',
    recent_transcript: 't',
    readings_text: 'r',
    rag_context: 'c',
  });
  check('direct-question template states the cap', direct.includes(`Hard cap: ${MAX_WORDS} words`));
  check('templates state no other cap', ![fresh, evolution, direct].some((t) => /\b(20|25|30|50) words\b/.test(t)));
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll drafting angle + word-cap checks passed.');
}
