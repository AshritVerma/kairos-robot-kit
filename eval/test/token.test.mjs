// A brain that asks for a token (its KAIROS_TOKEN): the runner sends this computer's
// KAIROS_TOKEN with the session and with the course context, and says what to do when
// the brain refuses.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { brainHeaders, withToken } from '../lib/common.mjs';
import { runAll } from '../run.mjs';
import { startFakeBrain } from './fake-brain.mjs';

// Within the harness's port range (8850-8869).
const PORT = Number(process.env.EVAL_TEST_TOKEN_PORT ?? 8865);
const TOKEN = 'a token with spaces & signs';
let dir;
let scenesFile;
let saved;
before(() => {
  saved = process.env.KAIROS_TOKEN;
  dir = mkdtempSync(path.join(tmpdir(), 'kairos-token-test-'));
  scenesFile = path.join(dir, 'scenes.json');
  writeFileSync(scenesFile, JSON.stringify({
    about: 'test scenes',
    course_context: 'Invented readings for a test.',
    scenes: [{ id: 'T01', kind: 'logistics', expect: 'pass', lines: [['Leo', 'When is the essay due?'], ['Noor', 'Friday.']] }],
  }));
});
after(() => {
  if (saved === undefined) delete process.env.KAIROS_TOKEN;
  else process.env.KAIROS_TOKEN = saved;
  rmSync(dir, { recursive: true, force: true });
});

const options = (brain, label) => ({
  url: brain.url, condition: null, label, out: path.join(dir, 'runs'), scenesFile, only: null, speed: 20,
  callOnDelayMs: 4000, tailMs: 2000, speakWaitMs: 5000, gapMs: 1000, via: 'inject', brainEvalDir: null,
  record: false, setContext: true, quiet: true,
});
const rowsOf = (file) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('the token goes into an address once, and into the headers', () => {
  assert.equal(withToken('ws://127.0.0.1:8787/ws/audio', null), 'ws://127.0.0.1:8787/ws/audio');
  assert.equal(withToken('ws://127.0.0.1:8787/ws/audio', 'abc'), 'ws://127.0.0.1:8787/ws/audio?token=abc');
  assert.equal(withToken('ws://h/ws/audio?voice_id=v', 'a b&c'), 'ws://h/ws/audio?voice_id=v&token=a+b%26c');
  assert.equal(withToken('ws://h/ws/audio?token=mine', 'abc'), 'ws://h/ws/audio?token=mine');
  assert.deepEqual(brainHeaders({ 'content-type': 'application/json' }, null), { 'content-type': 'application/json' });
  assert.deepEqual(brainHeaders({}, 'abc'), { authorization: 'Bearer abc' });
});

test('with KAIROS_TOKEN set, the runner gets into a brain that asks for it', async () => {
  const brain = await startFakeBrain({ port: PORT, token: TOKEN });
  process.env.KAIROS_TOKEN = TOKEN;
  try {
    const rows = rowsOf(await runAll(options(brain, 'with')));
    assert.equal(rows[0].course_context_set, true);
    assert.equal(brain.context, 'Invented readings for a test.');
    assert.equal(brain.received.filter((m) => m.type === '_inject_utterance').length, 2);
    assert.ok(rows.every((r) => !JSON.stringify(r).includes(TOKEN)), 'the token is not written to the run');
    assert.ok(rows.every((r) => !JSON.stringify(r).includes('token=')), 'nor an address that carries it');
  } finally {
    await brain.close();
  }
});

test('a brain that goes by another name is pointed out: the scenes call on Kairos', async () => {
  delete process.env.KAIROS_TOKEN;
  const named = await startFakeBrain({ port: PORT, name: 'Robin' });
  try {
    const rows = rowsOf(await runAll(options(named, 'named')));
    assert.equal(rows[0].warnings.length, 1);
    assert.match(rows[0].warnings[0], /this brain goes by "Robin" \(its KAIROS_NAME\), but the scenes call on Kairos/);
    assert.equal(rows[0].course_context_set, true, 'that warning is not about the course context');
  } finally {
    await named.close();
  }
  const plain = await startFakeBrain({ port: PORT });
  try {
    assert.deepEqual(rowsOf(await runAll(options(plain, 'plain')))[0].warnings, []);
  } finally {
    await plain.close();
  }
});

test('without it, the run says what the brain wants instead of only failing', async () => {
  const brain = await startFakeBrain({ port: PORT, token: TOKEN });
  delete process.env.KAIROS_TOKEN;
  try {
    const rows = rowsOf(await runAll(options(brain, 'without')));
    const text = JSON.stringify(rows);
    assert.equal(rows[0].course_context_set, false);
    assert.match(text, /the brain asks for its token/);
    assert.match(text, /could not connect to ws:\/\/127\.0\.0\.1:\d+\/ws\/audio/);
    assert.equal(brain.received.length, 0, 'nothing reached the brain');
  } finally {
    await brain.close();
  }
});
