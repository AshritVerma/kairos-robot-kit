#!/usr/bin/env node
/**
 * Stage 3 smoke test: course-context override resolution.
 *
 * Verifies:
 *   1. Default resolves to COURSE_CONTEXT_DEFAULT.
 *   2. Setting KAIROS_COURSE_CONTEXT changes the resolved text.
 *   3. setCourseContextOverride() takes precedence over env.
 *   4. Clearing the override falls back to env, then default.
 *   5. buildSensemakingSystem / buildDraftingSystem / buildDirectQuestionSystem
 *      / buildContributionCheckSystem / buildContributionStreamSystem all
 *      embed whatever course context they're given.
 */
import {
  COURSE_CONTEXT_DEFAULT,
  resolveCourseContext,
  setCourseContextOverride,
  getCourseContextOverride,
  buildSensemakingSystem,
  buildDraftingSystem,
  buildDirectQuestionSystem,
} from '../dist-server/prompts.js';
import {
  buildContributionCheckSystem,
  buildContributionStreamSystem,
} from '../dist-server/legacyPrompts.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

console.log('Stage 3: course-context resolver');

// Reset to known clean state.
setCourseContextOverride(null);
const previousEnv = process.env.KAIROS_COURSE_CONTEXT;
delete process.env.KAIROS_COURSE_CONTEXT;

// 1. Default
check(
  'default resolves to COURSE_CONTEXT_DEFAULT',
  resolveCourseContext() === COURSE_CONTEXT_DEFAULT,
);
check('no override active by default', getCourseContextOverride() === null);

// 2. env var
process.env.KAIROS_COURSE_CONTEXT = 'A philosophy seminar on free will and moral responsibility.';
check(
  'env var supersedes default',
  resolveCourseContext() === 'A philosophy seminar on free will and moral responsibility.',
);

// 3. runtime override beats env
setCourseContextOverride('A graduate law clinic on housing policy.');
check(
  'runtime override supersedes env var',
  resolveCourseContext() === 'A graduate law clinic on housing policy.',
);

// 4. clearing override falls back
setCourseContextOverride(null);
check(
  'cleared override falls back to env',
  resolveCourseContext() === 'A philosophy seminar on free will and moral responsibility.',
);
delete process.env.KAIROS_COURSE_CONTEXT;
check(
  'cleared env falls back to default',
  resolveCourseContext() === COURSE_CONTEXT_DEFAULT,
);

// 5. factories embed the supplied context
const customCtx = 'A studio class on AI agents in K-12 learning.';
const sense = buildSensemakingSystem(customCtx);
const draft = buildDraftingSystem(customCtx);
const direct = buildDirectQuestionSystem(customCtx);
const check2 = buildContributionCheckSystem(customCtx);
const stream = buildContributionStreamSystem(customCtx);
check('buildSensemakingSystem embeds custom context', sense.includes(customCtx));
check('buildDraftingSystem embeds custom context', draft.includes(customCtx));
check('buildDirectQuestionSystem embeds custom context', direct.includes(customCtx));
check('buildContributionCheckSystem embeds custom context', check2.includes(customCtx));
check('buildContributionStreamSystem embeds custom context', stream.includes(customCtx));

// Restore env.
if (previousEnv !== undefined) process.env.KAIROS_COURSE_CONTEXT = previousEnv;

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll course-context checks passed.');
}
