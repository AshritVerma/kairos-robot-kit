// The scene runner against the fake brain: pacing, call-ons, the condition
// message, recording, and copying the brain's decisions into the run.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runAll } from '../run.mjs';
import { findRuns } from '../lib/runs.mjs';
import { scoreRuns } from '../lib/metrics.mjs';
import { startFakeBrain } from './fake-brain.mjs';

// Within the harness's port range (8850-8869); the end-to-end test uses 8850.
const PORT = Number(process.env.EVAL_TEST_PORT ?? 8866);
let dir;
let scenesFile;
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'kairos-run-test-'));
  scenesFile = path.join(dir, 'scenes.json');
  writeFileSync(scenesFile, JSON.stringify({
    about: 'test scenes',
    course_context: 'Invented readings for a test.',
    scenes: [
      { id: 'T01', kind: 'reading_tension', expect: 'raise', lines: [['Leo', 'I think RAISE this is wrong.'], ['Noor', 'Maybe.']] },
      { id: 'T02', kind: 'personal_story', expect: 'invite', lines: [['Tom', 'Something from my own life NOD.'], ['Maya', 'Thanks.']] },
      { id: 'T03', kind: 'direct_question', expect: 'answer', name_position: 'start', lines: [['Leo', 'What was the worry?'], ['Noor', 'Kairos, what was the worry?']] },
    ],
  }));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const baseOpts = (brain, extra = {}) => ({
  url: brain.url,
  condition: { label: 'X', short: 'test', raise_threshold: 0.6, acknowledge: true },
  label: 'X_r1',
  out: path.join(dir, 'runs'),
  scenesFile,
  only: null,
  speed: 20,
  callOnDelayMs: 4000,
  tailMs: 20000,
  speakWaitMs: 45000,
  gapMs: 3000,
  via: 'inject',
  brainEvalDir: path.join(dir, 'brain-evals'),
  record: true,
  setContext: true,
  quiet: true,
  ...extra,
});

test('plays scenes, calls on a raised hand, records both sides and the brain decisions', async () => {
  const brain = await startFakeBrain({ port: PORT, evalDir: path.join(dir, 'brain-evals'), ackCondition: true });
  try {
    const file = await runAll(baseOpts(brain));
    const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const header = rows[0];
    assert.equal(header.kind, 'run');
    assert.equal(header.format, 'kairos-scenes/1');
    assert.deepEqual(header.scene_ids, ['T01', 'T02', 'T03']);
    assert.equal(header.course_context_set, true);
    assert.equal(brain.context, 'Invented readings for a test.');
    assert.equal(rows.at(-1).kind, 'run_end');

    // What reached the brain: start (recording, client ASR, a nonce), the condition, every line.
    const starts = brain.received.filter((m) => m.type === 'start');
    assert.equal(starts.length, 3);
    assert.ok(starts.every((s) => s.eval === true && s.asr === 'client' && s.harness_nonce));
    assert.equal(starts[1].eval_run, 'fake-run', 'later scenes continue the same recorded run');
    const cond = brain.received.find((m) => m.type === 'condition');
    assert.equal(cond.label, 'X');
    assert.equal(cond.raise_threshold, 0.6);
    assert.equal(cond.acknowledge, true);
    assert.equal(brain.received.filter((m) => m.type === '_inject_utterance').length, 6);

    // The raised hand in T01 was called on, after the (scaled) delay.
    const ev = (scene) => rows.filter((r) => r.kind === 'event' && r.scene === scene);
    const t01 = ev('T01');
    const raised = t01.find((e) => e.dir === 'in' && e.type === 'state' && e.msg.state === 'hand_raised');
    const call = t01.find((e) => e.dir === 'out' && e.type === 'call_on');
    assert.ok(raised && call, 'hand raised and called on');
    assert.ok(call.ms - raised.ms >= 180 && call.ms - raised.ms < 1500, `call-on came ${call.ms - raised.ms} ms after the hand`);
    assert.equal(brain.received.filter((m) => m.type === 'call_on').length, 1);
    assert.ok(t01.some((e) => e.dir === 'in' && e.type === 'agent_utterance' && e.msg.filler));
    assert.ok(t01.some((e) => e.dir === 'brain' && e.type === '_eval.sense' && e.msg.action === 'raise'));

    const ends = rows.filter((r) => r.kind === 'scene_end');
    assert.equal(ends.length, 3);
    assert.deepEqual(ends[0].condition_ack, { label: 'X', raise_threshold: 0.6, acknowledge: true });
    assert.equal(ends[0].spoken, 1);
    assert.equal(ends[0].fillers, 1);
    assert.equal(ends[1].acks, 1);
    assert.equal(ends[2].spoken, 1);
    assert.ok(ends.every((e) => e.brain_session && e.brain_events > 0 && e.warnings.length === 0));

    // The run scores.
    const { runs } = findRuns([path.join(dir, 'runs')]);
    assert.equal(runs.length, 1);
    const res = scoreRuns(runs, { tableScenes: null, sceneMeta: new Map([['T03', { name_position: 'start' }]]) });
    const row = (k) => res.table.rows.find((r) => r.key === k).cells.X;
    assert.equal(row('reading_spoke').text, '1/1');
    assert.equal(row('story_nod').text, '1/1');
    assert.equal(row('story_no_turn').text, '1/1');
    assert.equal(res.confidence.all.n, 1);
    assert.equal(res.confidence.all.median, 0.8);
    assert.equal(res.readiness.call_ons, 1);
    assert.equal(res.readiness.replies, 1);
    assert.equal(res.direct_questions.start.answered, 1);
  } finally {
    await brain.close();
  }
});

test('notes a brain that never confirms the condition, and one that echoes nothing', async () => {
  const brain = await startFakeBrain({ port: PORT, ackCondition: false });
  try {
    const file = await runAll(baseOpts(brain, { label: 'Y_r1', only: ['T02'], record: false, via: 'utterance' }));
    const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const end = rows.find((r) => r.kind === 'scene_end');
    assert.equal(end.condition_ack, null);
    assert.ok(end.warnings.some((w) => /no condition_ack/.test(w)));
    assert.equal(brain.received.filter((m) => m.type === 'utterance').length, 2, 'lines sent as client-ASR utterances');
    assert.equal(brain.received.find((m) => m.type === 'start').eval, undefined);
  } finally {
    await brain.close();
  }
});
