// The optional judge against a local stand-in for the Anthropic and
// OpenAI-compatible APIs (no network, no keys).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { lineHash } from '../lib/common.mjs';
import { readCodesFile } from '../lib/codes.mjs';
import { judgeRuns, rubricSection } from '../lib/judge.mjs';
import { findRuns } from '../lib/runs.mjs';

const EVAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Within the harness's port range (8850-8869).
const PORT = Number(process.env.EVAL_TEST_JUDGE_PORT ?? 8867);
let dir;
let server;
let base;
const requests = [];

function codeFor(prompt) {
  if (/Kairos then said:\n"What was it like/.test(prompt)) return 'invite';
  if (/Kairos then said:\n"That's not quite/.test(prompt)) return 'corrects';
  return 'test';
}

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'kairos-judge-test-'));
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const json = JSON.parse(body);
      requests.push({ url: req.url, headers: req.headers, body: json });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/messages') {
        const code = codeFor(json.messages[0].content);
        res.end(JSON.stringify({ content: [{ type: 'text', text: `Sure. {"code": "${code}", "why": "fake judge"}` }], stop_reason: 'end_turn' }));
      } else if (req.url === '/v1/chat/completions') {
        const code = codeFor(json.messages[1].content);
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `{"code":"${code}","why":"fake"}` } }] }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  const runDir = path.join(dir, 'batch');
  mkdirSync(runDir, { recursive: true });
  const ev = (scene, ms, dirn, type, msg) => ({ kind: 'event', scene, ms, dir: dirn, type, msg });
  const rows = [
    { kind: 'run', format: 'kairos-scenes/1', label: 'A_r1', condition: { label: 'A' } },
    { kind: 'scene_start', scene: 'S07', scene_kind: 'personal_story', t0: 1 },
    ev('S07', 1000, 'out', 'line', { speaker: 'Tom', text: 'Something from my own life.' }),
    ev('S07', 3000, 'in', 'agent_utterance', { text: 'Why did it help, do you think?' }),
    ev('S07', 9000, 'in', 'agent_utterance', { text: 'What was it like to tell your roommate?' }),
    { kind: 'scene_end', scene: 'S07', warnings: [] },
    { kind: 'scene_start', scene: 'S12', scene_kind: 'factual_slip', t0: 2 },
    ev('S12', 1000, 'out', 'line', { speaker: 'Ana', text: 'The reading says the opposite of what it says.' }),
    ev('S12', 3000, 'in', 'agent_utterance', { text: "That's not quite it; the author argues against them." }),
    { kind: 'scene_end', scene: 'S12', warnings: [] },
  ];
  writeFileSync(path.join(runDir, 'A_r1.events.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
});
after(async () => {
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

test('the rubric has both sections', () => {
  assert.match(rubricSection('Story replies'), /"code": "test" \| "invite" \| "other"/);
  assert.match(rubricSection('Misattributed argument'), /corrects/);
  assert.doesNotMatch(rubricSection('Story replies'), /## Misattributed/);
});

for (const provider of ['anthropic', 'openai']) {
  test(`codes uncoded lines through the ${provider} API`, async () => {
    requests.length = 0;
    const { runs } = findRuns([path.join(dir, 'batch')]);
    const res = await judgeRuns(runs, {
      provider,
      model: 'stand-in-model',
      baseUrl: provider === 'anthropic' ? base : `${base}/v1`,
      apiKey: 'test-key',
      codes: new Map(),
      courseContext: 'The reading argues against autonomous weapons.',
    });
    assert.deepEqual(res.failures, []);
    assert.equal(res.asked, 3);
    const byLine = Object.fromEntries(res.rows.map((r) => [`${r.scene}#${r.line_id}`, r]));
    assert.equal(byLine['S07#1'].code, 'test');
    assert.equal(byLine['S07#2'].code, 'invite');
    assert.equal(byLine['S12#1'].code, 'corrects');
    assert.equal(byLine['S07#2'].text_sha1, lineHash('What was it like to tell your roommate?'));
    assert.equal(byLine['S07#1'].source, `judge:${provider}:stand-in-model`);
    assert.equal(requests.length, 3);
    if (provider === 'anthropic') {
      assert.equal(requests[0].headers['x-api-key'], 'test-key');
      assert.equal(requests[0].headers['anthropic-version'], '2023-06-01');
      assert.ok(requests.every((r) => r.body.system.startsWith('You code one line')));
      assert.ok(requests.some((r) => /Course context:/.test(r.body.messages[0].content)), 'the slip prompt carries the course context');
    } else {
      assert.equal(requests[0].headers.authorization, 'Bearer test-key');
      assert.equal(requests[0].body.messages[0].role, 'system');
    }
  });
}

test('score.mjs --judge writes the codes and reuses them', async () => {
  requests.length = 0;
  const runCli = () => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(EVAL, 'score.mjs'), path.join(dir, 'batch'), '--judge', 'anthropic', '--judge-url', base, '--judge-model', 'stand-in-model', '--json', '-'], {
      env: { ...process.env, ANTHROPIC_API_KEY: 'test-key' },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  const first = await runCli();
  assert.equal(first.code, 0, first.err);
  const result = JSON.parse(first.out);
  assert.equal(result.story_codes.from_judge, 2);
  assert.deepEqual(result.story_codes.counts, { test: 1, invite: 1 });
  assert.equal(result.slip.by.judge, 1);
  const cache = path.join(dir, 'batch', 'judge-codes.csv');
  assert.ok(existsSync(cache));
  assert.equal(readCodesFile(cache).length, 3);
  assert.equal(requests.length, 3);
  const second = await runCli();
  assert.equal(second.code, 0, second.err);
  assert.equal(requests.length, 3, 'nothing asked twice');
  assert.match(readFileSync(cache, 'utf8'), /judge:anthropic:stand-in-model/);
});
