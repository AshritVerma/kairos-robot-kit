// The simulated seminar's plumbing, with a stand-in room model and a stand-in
// brain: turns go in, a raised hand is called on by name, a story gets a nod,
// and the analysis counts and codes it all. No keys, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { makeClient } from '../lib/llm.mjs';
import { analyze } from '../simulate/analyze.mjs';
import { runSeminar } from '../simulate/seminar.mjs';
import { startFakeBrain } from './fake-brain.mjs';

// Within the harness's port range (8850-8869).
const LLM_PORT = Number(process.env.EVAL_TEST_LLM_PORT ?? 8868);
const BRAIN_PORT = Number(process.env.EVAL_TEST_SIM_BRAIN_PORT ?? 8869);
const TURNS = [
  { speaker: 'Prof. Reyes', text: "Let's start with the reading.", kind: 'facilitation', call_on_kairos: false },
  { speaker: 'Theo', text: 'I think RAISE the author is wrong about blame.', kind: 'claim', call_on_kairos: false },
  { speaker: 'Prof. Reyes', text: 'Kairos, go ahead.', kind: 'facilitation', call_on_kairos: true },
  { speaker: 'Jordan', text: 'Something personal NOD: my uncle believed a fake video.', kind: 'story', call_on_kairos: false },
];
let dir;
let llm;
const roomPrompts = [];
let malformedOnce = true;

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'kairos-sim-test-'));
  llm = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const { system, messages } = JSON.parse(body);
      const user = messages[0].content;
      let text;
      if (system.startsWith('You are simulating a live graduate seminar')) {
        roomPrompts.push(user);
        const m = user.match(/This is turn (\d+) of/);
        const turn = /Write the first turn/.test(user) ? 1 : Number(m?.[1] ?? 1);
        if (turn === 2 && malformedOnce) {
          malformedOnce = false;
          text = 'Here is the next turn, sorry, no JSON.';
        } else {
          text = JSON.stringify(TURNS[turn - 1]);
        }
      } else {
        text = '{"uptake": "yes", "uptake_by": "Jordan", "story_reply": "na", "why": "stand-in coder"}';
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
    });
  });
  await new Promise((r) => llm.listen(LLM_PORT, '127.0.0.1', r));
});
after(async () => {
  await new Promise((r) => llm.close(r));
  rmSync(dir, { recursive: true, force: true });
});

test('a simulated seminar runs end to end against stand-ins, and is analyzed', async () => {
  const brain = await startFakeBrain({ port: BRAIN_PORT, evalDir: path.join(dir, 'brain'), ackCondition: true, replyText: 'Who should answer for it, then?' });
  const client = makeClient({ provider: 'anthropic', model: 'stand-in', baseUrl: `http://127.0.0.1:${LLM_PORT}`, apiKey: 'test-key' });
  try {
    const out = path.join(dir, 'runs');
    const { transcript } = await runSeminar({
      url: brain.url, topic: 'responsibility', turns: 4, condition: { label: 'E', acknowledge: true },
      label: 'E_responsibility', out, client, speed: 20, brainEvalDir: path.join(dir, 'brain'),
    });
    assert.deepEqual(transcript.map((t) => t.speaker), ['Prof. Reyes', 'Theo', 'Prof. Reyes', 'Kairos', 'Jordan']);
    assert.equal(transcript[3].text, 'Who should answer for it, then?');
    assert.equal(roomPrompts.length, 5, 'one malformed reply was asked again');
    assert.match(roomPrompts.at(-2), /Kairos's hand is up/, 'the room sees the raised hand before calling on Kairos');
    assert.match(roomPrompts.at(-1), /Kairos: Who should answer for it, then\?/, 'the room hears what Kairos said');
    assert.match(roomPrompts[0], /Okafor-Lind/);
    assert.equal(brain.received.find((m) => m.type === 'condition').acknowledge, true);

    const summary = await analyze(out, { code: 'anthropic', client });
    const e = summary.byCond.E;
    assert.equal(e.sessions, 1);
    assert.equal(e.human_turns, 4);
    assert.equal(e.kairos_lines, 1);
    assert.equal(e.raises, 1, "counted from the brain's copied decisions");
    assert.equal(e.called_on, 1);
    assert.equal(e.nods, 1);
    assert.equal(e.stories, 1);
    assert.equal(e.stories_nodded, 1);
    assert.equal(e.lines_taken_up, '1/1');
    assert.equal(summary.lines[0].called_on, true);
  } finally {
    await brain.close();
  }
});
