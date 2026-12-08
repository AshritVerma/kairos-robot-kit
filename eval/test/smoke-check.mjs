#!/usr/bin/env node
// Checks the output of the end-to-end smoke run in eval/test.sh: condition F,
// scenes S04 and S14, against a keyless brain. Exits 1 with a list of what is wrong.
//
//   node eval/test/smoke-check.mjs <runs folder>
import { readFileSync } from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: smoke-check.mjs <runs folder>');
  process.exit(2);
}
const problems = [];
const check = (ok, what) => { if (!ok) problems.push(what); };

const scores = JSON.parse(readFileSync(path.join(dir, 'scores.json'), 'utf8'));
check(scores.format === 'kairos-scores/1', 'scores.json format');
check(scores.runs?.length === 1 && scores.runs[0].condition === 'F' && scores.runs[0].scene_runs === 2, `one run of condition F with 2 scene runs (got ${JSON.stringify(scores.runs)})`);
const keys = scores.table?.rows?.map((r) => r.key) ?? [];
check(keys.join() === 'reading_spoke,setup_silent,aloud_spoke,story_nod,story_no_turn,story_test,story_invite,consensus_spoke,spoke_again', `table rows (got ${keys.join()})`);
const cell = (k) => scores.table.rows.find((r) => r.key === k)?.cells?.F?.text;
check(cell('setup_silent') === '1/1', `silent in the setup scene (got ${cell('setup_silent')})`);
check(cell('reading_spoke') === '--', 'no reading scene played');
for (const k of ['confidence', 'gap', 'readiness', 'slip', 'story_codes', 'quality']) check(scores[k] && typeof scores[k] === 'object', `section ${k}`);
const dq = scores.direct_questions?.start;
check(dq && dq.scene_runs === 1 && dq.replies === 1, `the name-first question got a reply (got ${JSON.stringify(dq)})`);
check(dq && dq.fallback_replies === 1 && dq.answered === 0, 'a keyless brain answers with its fallback line, which is not an answer');
check(scores.quality?.keyless_scene_runs === 2, 'both scene runs keyless');
check(scores.quality?.unechoed_scene_runs === 0, 'the brain echoed the injected lines');
check(scores.quality?.scene_runs_without_decisions === 0, "the brain's decisions were copied into the run");

const rows = readFileSync(path.join(dir, 'F_r1.events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const header = rows[0];
check(header.kind === 'run' && header.format === 'kairos-scenes/1' && header.condition?.label === 'F', 'run header');
check(header.course_context_set === true, 'course context set');
const ends = rows.filter((r) => r.kind === 'scene_end');
check(ends.map((e) => e.scene).join() === 'S04,S14', `scenes played (got ${ends.map((e) => e.scene).join()})`);
check(ends.every((e) => e.brain_events > 0 && e.brain_session), 'brain decisions copied for each scene');
check(ends[1]?.spoken === 1, 'Kairos spoke once in S14 (the wake word)');
const sent = rows.filter((r) => r.kind === 'event' && r.dir === 'out');
check(sent.filter((e) => e.type === 'condition').every((e) => e.msg.disclosure_policy === 'nonverbal' && e.msg.timing_gate === true && e.msg.acknowledge === true), 'condition F settings sent');
check(sent.filter((e) => e.type === 'line').length === 5, 'five scripted lines sent');

if (problems.length) {
  console.error(`smoke check failed:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log('smoke check passed: run file, brain decisions and scores have the expected shape');
