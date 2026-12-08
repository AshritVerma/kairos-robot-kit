#!/usr/bin/env node
/**
 * Prompt snapshot test.
 *
 * Captures the exact rendered system prompts and user-message templates
 * that ship with the current build. The first run writes a baseline; every
 * subsequent run diffs against it and prints any changes.
 *
 * Stages of the v3 prompt overhaul each produce a clean diff here, which
 * doubles as the human-readable review artifact.
 *
 * Usage:
 *   node test/prompts-snapshot.test.mjs            # diff against baseline
 *   node test/prompts-snapshot.test.mjs --update   # write a new baseline
 *
 * Exit code:
 *   0 if snapshots match (or --update was passed)
 *   1 if any snapshot differs from baseline
 */
import './default-name.mjs'; // first: the snapshot is of the kit's own name
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PERSONA,
  COURSE_CONTEXT,
  SENSEMAKING_SYSTEM,
  DRAFTING_SYSTEM,
  MODE_CLASSIFIER_SYSTEM,
  DIRECT_QUESTION_SYSTEM,
  CRITIC_SYSTEM,
  CRITIC_ANSWER_SYSTEM,
  sensemakingUser,
  draftingUserFresh,
  draftingUserEvolution,
  modeClassifierUser,
  directQuestionUser,
  criticUser,
} from '../dist-server/prompts.js';
import {
  LEGACY_CONTRIBUTION_CHECK_SYSTEM,
  LEGACY_CONTRIBUTION_STREAM_SYSTEM,
} from '../dist-server/legacyPrompts.js';
// The prompts as per-session condition settings change them (docs/conditions.md).
import {
  buildSensemakingSystem,
  buildDraftingSystem,
  buildDirectQuestionSystem,
  heldThreadNote,
  COURSE_CONTEXT_DEFAULT,
} from '../dist-server/prompts.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const SNAPSHOT_DIR = resolve(__dirname, 'snapshots');
const SNAPSHOT_FILE = resolve(SNAPSHOT_DIR, 'prompts.snapshot.txt');

const updateMode = process.argv.includes('--update');

const FIXTURE_TRANSCRIPT = `Student A: I think chatbots are making people lonelier.
Student B: Wait, lonelier than what, though?
Student A: Like, people talk to the bot instead of calling a friend.`;

const FIXTURE_THREAD_DESC = `Hook: the claim that chatbots replace rather than add to human contact
Angle: challenge
Source passage: (none)`;

const FIXTURE_READINGS = `(Readings are available via the retrieved passages section below.)`;
const FIXTURE_RAG = `[Class Texts] "Having few close friends predicts poorer health later in life..." — Okafor-Lind 2018
[Class Transcripts] On 3/4 the class debated whether loneliness is about how many friends you have or how they respond.`;

const sections = [
  { name: 'PERSONA', body: PERSONA },
  { name: 'COURSE_CONTEXT', body: COURSE_CONTEXT },
  { name: 'SENSEMAKING_SYSTEM', body: SENSEMAKING_SYSTEM },
  {
    name: 'sensemakingUser(...)',
    body: sensemakingUser({
      recent_transcript: FIXTURE_TRANSCRIPT,
      current_thread_description: FIXTURE_THREAD_DESC,
      recent_kairos_contributions: '- (45s ago) "Are we sure the chatbot is replacing friends rather than filling time nobody was using?"',
      readings_text: FIXTURE_READINGS,
      rag_context: FIXTURE_RAG,
    }),
  },
  {
    name: 'sensemakingUser(... no prior contributions)',
    body: sensemakingUser({
      recent_transcript: FIXTURE_TRANSCRIPT,
      current_thread_description: 'None',
      recent_kairos_contributions: '',
      readings_text: FIXTURE_READINGS,
      rag_context: FIXTURE_RAG,
    }),
  },
  { name: 'DRAFTING_SYSTEM', body: DRAFTING_SYSTEM },
  {
    name: 'draftingUserFresh(...)',
    body: draftingUserFresh({
      recent_transcript: FIXTURE_TRANSCRIPT,
      hook: 'the claim that chatbots replace rather than add to human contact',
      angle: 'challenge',
      source_passage_line: 'Passage you want to use: "Having few close friends predicts poorer health later in life..."',
      readings_text: FIXTURE_READINGS,
      rag_context: FIXTURE_RAG,
    }),
  },
  {
    name: 'draftingUserEvolution(...)',
    body: draftingUserEvolution({
      recent_transcript: FIXTURE_TRANSCRIPT,
      hook: 'the claim that chatbots replace rather than add to human contact',
      angle: 'challenge',
      previous_draft_text: 'Are we sure the chatbot replaces friends rather than filling empty time?',
      readings_text: FIXTURE_READINGS,
      rag_context: FIXTURE_RAG,
    }),
  },
  { name: 'CRITIC_SYSTEM', body: CRITIC_SYSTEM },
  { name: 'CRITIC_ANSWER_SYSTEM', body: CRITIC_ANSWER_SYSTEM },
  {
    name: 'criticUser(...)',
    body: criticUser({
      proposed_contribution: 'Are we sure the chatbot is replacing friends rather than filling time nobody was using?',
      recent_transcript: FIXTURE_TRANSCRIPT,
      recent_kairos_contributions: '- (60s ago) "What if lonely people are just the ones who use chatbots most?"',
      course_readings: ['Petrov and Ahn 2023 - On AI anthropomorphism', 'Tanaka 2023 - Talking with machines'],
    }),
  },
  { name: 'MODE_CLASSIFIER_SYSTEM', body: MODE_CLASSIFIER_SYSTEM },
  { name: 'modeClassifierUser(...)', body: modeClassifierUser('Student: Kairos, what do you think?') },
  { name: 'DIRECT_QUESTION_SYSTEM', body: DIRECT_QUESTION_SYSTEM },
  {
    name: 'directQuestionUser(...)',
    body: directQuestionUser({
      question_text: 'What did Okafor-Lind find?',
      recent_transcript: FIXTURE_TRANSCRIPT,
      readings_text: FIXTURE_READINGS,
      rag_context: FIXTURE_RAG,
    }),
  },
  {
    name: 'buildSensemakingSystem(friction_moves, disclosure_policy "nonverbal" (with the nod), timing_gate with min_gap_s 120)',
    body: buildSensemakingSystem(COURSE_CONTEXT_DEFAULT, { frictionMoves: true, acknowledge: true, disclosurePolicy: true, minGapS: 120 }),
  },
  {
    name: 'sensemakingUser(... speaker balance, a held-back raise)',
    body: sensemakingUser({
      recent_transcript: '[1] Voice 1: I think chatbots are making people lonelier.\n[2] Voice 2: Lonelier than what, though?',
      current_thread_description: heldThreadNote({ hook: 'chatbots replacing friends', angle: 'challenge', at: 1_000_000 }, 1_030_000),
      recent_kairos_contributions: '',
      readings_text: FIXTURE_READINGS,
      rag_context: FIXTURE_RAG,
      speaker_balance: 'Speaker balance by anonymous voice, turns/words in the last 5 minutes (whole session in parentheses): Voice 1 6/180 (9/260), Voice 2 1/5 (2/14), Voice 3 0/0 (1/9). Prefer moves that open the floor to the voices that have spoken least, without naming or singling out anyone.',
    }),
  },
  {
    name: 'buildDraftingSystem(angle "counter", friction_moves)',
    body: buildDraftingSystem(COURSE_CONTEXT_DEFAULT, 'counter', { frictionMoves: true }),
  },
  {
    name: 'buildDraftingSystem(angle "invite" after a disclosure, language "es")',
    body: buildDraftingSystem(COURSE_CONTEXT_DEFAULT, 'invite', { language: 'es' }),
  },
  {
    name: 'buildDirectQuestionSystem(language "es")',
    body: buildDirectQuestionSystem(COURSE_CONTEXT_DEFAULT, { body: null, voice: null, recording: false, language: 'es' }),
  },
  { name: 'LEGACY_CONTRIBUTION_CHECK_SYSTEM', body: LEGACY_CONTRIBUTION_CHECK_SYSTEM },
  { name: 'LEGACY_CONTRIBUTION_STREAM_SYSTEM', body: LEGACY_CONTRIBUTION_STREAM_SYSTEM },
];

const renderedParts = sections.map(({ name, body }) => {
  return `========== ${name} ==========\n${body}\n`;
});
const rendered = renderedParts.join('\n');

if (updateMode) {
  if (!existsSync(SNAPSHOT_DIR)) mkdirSync(SNAPSHOT_DIR, { recursive: true });
  writeFileSync(SNAPSHOT_FILE, rendered, 'utf8');
  console.log(`Snapshot written to ${SNAPSHOT_FILE} (${rendered.length} bytes).`);
  process.exit(0);
}

if (!existsSync(SNAPSHOT_FILE)) {
  if (!existsSync(SNAPSHOT_DIR)) mkdirSync(SNAPSHOT_DIR, { recursive: true });
  writeFileSync(SNAPSHOT_FILE, rendered, 'utf8');
  console.log(`No baseline; wrote initial snapshot to ${SNAPSHOT_FILE} (${rendered.length} bytes).`);
  process.exit(0);
}

const baseline = readFileSync(SNAPSHOT_FILE, 'utf8');

if (baseline === rendered) {
  console.log(`Snapshot matches baseline (${rendered.length} bytes, ${sections.length} sections).`);
  process.exit(0);
}

console.log('SNAPSHOT MISMATCH:');
console.log(`  baseline: ${baseline.length} bytes`);
console.log(`  current:  ${rendered.length} bytes`);

const baselineLines = baseline.split('\n');
const currentLines = rendered.split('\n');
const max = Math.max(baselineLines.length, currentLines.length);
let firstDiff = -1;
for (let i = 0; i < max; i += 1) {
  if (baselineLines[i] !== currentLines[i]) {
    firstDiff = i;
    break;
  }
}
if (firstDiff >= 0) {
  const start = Math.max(0, firstDiff - 2);
  const end = Math.min(max, firstDiff + 6);
  console.log('\nFirst diff context:');
  for (let i = start; i < end; i += 1) {
    const oldLine = baselineLines[i] ?? '';
    const newLine = currentLines[i] ?? '';
    if (oldLine === newLine) {
      console.log(`  ${i + 1}: ${oldLine}`);
    } else {
      console.log(`- ${i + 1}: ${oldLine}`);
      console.log(`+ ${i + 1}: ${newLine}`);
    }
  }
}
console.log('\nRun with --update to accept these changes as the new baseline.');
process.exit(1);
