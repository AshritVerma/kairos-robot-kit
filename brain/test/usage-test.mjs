#!/usr/bin/env node
/**
 * What a session used (server/usage.ts): counting each model reply's tokens,
 * keeping the counts in a recorded run, adding them up in the after-class
 * report and the side-by-side comparison, and estimating the cost from prices
 * the user gives. Nothing here calls a model.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const brainRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(path.join(tmpdir(), 'kairos-usage-test-'));
process.env.KAIROS_EVAL_DIR = dir;
const {
  UsageMeter, addUse, describeModelUse, describeUse, dollars, estimateCost, meteredClient, parsePrices, totalUse, useOf,
} = await import('../dist-server/usage.js');
const { SessionRecorder, loadRun } = await import('../dist-server/evalRecorder.js');
const { compareRuns, summarizeRun } = await import('../dist-server/evalReport.js');
const { buildSessionReport, renderHtml, renderMarkdown } = await import('../dist-server/sessionReport.js');
const { speak } = await import('../dist-server/speaking.js');

let failed = 0;
// Written straight to the streams: one block below quiets console.warn and console.error.
function check(name, cond, detail = '') {
  if (cond) process.stdout.write(`  PASS  ${name}\n`);
  else {
    process.stderr.write(`  FAIL  ${name}${detail ? ` — ${String(detail).slice(0, 900)}` : ''}\n`);
    failed += 1;
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('What a session used');

try {
  // ── Counting ──────────────────────────────────────────────────────────
  check('a reply counts as one call with its tokens', same(useOf({ input_tokens: 1200, output_tokens: 40 }), { calls: 1, input_tokens: 1200, output_tokens: 40 }));
  check('input a provider cached is input all the same',
    same(useOf({ input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 7 }), { calls: 1, input_tokens: 1050, output_tokens: 7 }));
  check('a reply with no usage is still a call', same(useOf(undefined), { calls: 1, input_tokens: 0, output_tokens: 0 })
    && same(useOf({ input_tokens: null, output_tokens: 'many' }), { calls: 1, input_tokens: 0, output_tokens: 0 }));

  const meter = new UsageMeter();
  check('a new meter is empty', meter.empty && same(meter.snapshot(), {}));
  meter.add('fast', { input_tokens: 1000, output_tokens: 20 });
  meter.add('fast', { input_tokens: 2000, output_tokens: 30 });
  const added = meter.add('speech', { input_tokens: 500, output_tokens: 60 });
  check('a meter adds up by model', same(meter.snapshot(), { fast: { calls: 2, input_tokens: 3000, output_tokens: 50 }, speech: { calls: 1, input_tokens: 500, output_tokens: 60 } })
    && same(added, { calls: 1, input_tokens: 500, output_tokens: 60 }) && !meter.empty);
  const copy = meter.snapshot();
  copy.fast.calls = 99;
  check('its snapshot is a copy', meter.snapshot().fast.calls === 2);
  check('totals', same(totalUse(meter.snapshot()), { calls: 3, input_tokens: 3500, output_tokens: 110 }));
  check('said in words, the busiest model first', describeUse(meter.snapshot()) === 'fast: 2 calls, 3,000 tokens in, 50 out; speech: 1 call, 500 tokens in, 60 out'
    && describeModelUse({ calls: 1, input_tokens: 1204113, output_tokens: 18220 }) === '1 call, 1,204,113 tokens in, 18,220 out');
  check('adding ignores what is not a count', same(addUse({}, { a: { calls: 1, input_tokens: -5, output_tokens: 2.6 }, b: 'x', '': { calls: 1 } }), { a: { calls: 1, input_tokens: 0, output_tokens: 3 } })
    && same(addUse({ a: { calls: 1, input_tokens: 1, output_tokens: 1 } }, null), { a: { calls: 1, input_tokens: 1, output_tokens: 1 } }));

  // ── The metered client ────────────────────────────────────────────────
  {
    const seen = [];
    const calls = [];
    const inner = {
      messages: {
        create: async (body, options) => {
          calls.push([body, options]);
          if (body.model === 'broken') throw new Error('refused');
          return { content: [{ type: 'text', text: 'ok' }], model: `${body.model}-2026-01-01`, usage: { input_tokens: 11, output_tokens: 3 } };
        },
        stream: (body) => ({ streamed: body.model }),
      },
    };
    const client = meteredClient(inner, (model, usage) => seen.push([model, usage]));
    const options = { signal: null };
    const reply = await client.messages.create({ model: 'fast', max_tokens: 5, messages: [] }, options);
    check('the reply comes back as it was', reply.content[0].text === 'ok' && calls[0][1] === options);
    check('its tokens are reported under the model that was asked for', same(seen, [['fast', { input_tokens: 11, output_tokens: 3 }]]));
    let threw = false;
    try {
      await client.messages.create({ model: 'broken', messages: [] });
    } catch {
      threw = true;
    }
    check('a call that fails reports nothing, and still fails', threw && seen.length === 1);
    const loud = meteredClient(inner, () => { throw new Error('counting broke'); });
    check('counting never costs a reply', (await loud.messages.create({ model: 'fast', messages: [] })).content[0].text === 'ok');
    check('streams pass through', client.messages.stream({ model: 'general' }).streamed === 'general');
    check('no client, no metered client', meteredClient(null, () => {}) === null);
  }

  // ── The voice ─────────────────────────────────────────────────────────
  // speak() says how many characters the voice service took on. The service is stood in
  // for here: nothing leaves this computer.
  {
    const realFetch = globalThis.fetch;
    const realKey = process.env.ELEVENLABS_API_KEY;
    const quiet = { warn: console.warn, error: console.error };
    console.warn = () => {};
    console.error = () => {};
    const requests = [];
    const sent = [];
    const sink = { sendJson: (m) => sent.push(m), sendBinary: (b) => sent.push({ type: '_audio', bytes: b.length }) };
    const audio = (chunks, onChunk = () => {}) => new Response(new ReadableStream({
      async pull(controller) {
        if (!chunks) {
          controller.close();
          return;
        }
        chunks -= 1;
        await onChunk();
        controller.enqueue(new Uint8Array(64));
      },
    }), { status: 200 });
    let reply = () => audio(2);
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) });
      return reply(init);
    };
    try {
      delete process.env.ELEVENLABS_API_KEY;
      check('without a voice key a line is text only, and no characters are counted',
        await speak(sink, 'Is a mirror a listener?', '') === 0 && requests.length === 0 && sent.some((m) => m.type === 'agent_utterance'));
      process.env.ELEVENLABS_API_KEY = 'test-voice-key';
      const line = '  Is a mirror a listener?  ';
      check('a synthesized line counts the characters that were sent', await speak(sink, line, '') === line.trim().length
        && requests.length === 1 && requests[0].body.text === line.trim() && sent.some((m) => m.type === '_audio'));
      check('an empty line counts nothing', await speak(sink, '   ', '') === 0 && requests.length === 1);
      reply = () => new Response('no', { status: 401 });
      check('a line the service refuses counts nothing', await speak(sink, 'Refused.', '') === 0 && requests.length === 2);
      reply = () => { throw new Error('offline'); };
      check('nor does one that never reached it', await speak(sink, 'Offline.', '') === 0);
      // Cut off once the service has started sending audio: it was sent the whole line.
      const cut = new AbortController();
      reply = () => audio(5, () => cut.abort());
      check('a line cut short after that still counts whole', await speak(sink, 'Interrupted halfway.', '', cut.signal) === 'Interrupted halfway.'.length);
      const before = requests.length;
      check('a line cancelled before it was sent counts nothing', await speak(sink, 'Never sent.', '', cut.signal) === 0 && requests.length === before);
    } finally {
      globalThis.fetch = realFetch;
      if (realKey === undefined) delete process.env.ELEVENLABS_API_KEY;
      else process.env.ELEVENLABS_API_KEY = realKey;
      Object.assign(console, quiet);
    }
  }

  // ── Prices ────────────────────────────────────────────────────────────
  const { prices, problems } = parsePrices(' my-fast-model = 1/5, my-speech-model=$5 / $25 ;\n local:7b=0/0 ');
  check('prices are read per model, in and out', same(prices, { 'my-fast-model': { input: 1, output: 5 }, 'my-speech-model': { input: 5, output: 25 }, 'local:7b': { input: 0, output: 0 } }) && problems.length === 0);
  check('what cannot be read is said, not guessed', same(parsePrices('a=1, b=2/x, c=0.5/1.5').problems, ['a=1', 'b=2/x']) && same(parsePrices('c=.5/1.5').prices, { c: { input: 0.5, output: 1.5 } }));
  check('no prices, nothing to parse', same(parsePrices(undefined), { prices: {}, problems: [] }) && same(parsePrices('  '), { prices: {}, problems: [] }));
  const use = { 'my-fast-model': { calls: 300, input_tokens: 1_200_000, output_tokens: 20_000 }, 'my-speech-model': { calls: 9, input_tokens: 30_000, output_tokens: 1_000 } };
  const estimate = estimateCost(use, prices);
  // 1.2 M in at $1 + 0.02 M out at $5 = 1.30; 0.03 M in at $5 + 0.001 M out at $25 = 0.175
  check('the cost is tokens times price, per million', Math.abs(estimate.dollars - 1.475) < 1e-9 && same(estimate.priced, ['my-fast-model', 'my-speech-model']) && estimate.unpriced.length === 0);
  const partial = estimateCost(use, { 'my-fast-model': { input: 1, output: 5 } });
  check('a model without a price is named, and left out of the sum', Math.abs(partial.dollars - 1.3) < 1e-9 && same(partial.unpriced, ['my-speech-model']));
  check('no estimate without a price for something that was used', estimateCost(use, {}) === null && estimateCost(use, { other: { input: 1, output: 1 } }) === null && estimateCost({}, prices) === null);
  check('money in words', dollars(1.475) === '$1.48' && dollars(0) === '$0.00' && dollars(0.0004) === 'less than $0.01' && dollars(12) === '$12.00');

  // ── In a recorded run ─────────────────────────────────────────────────
  const recorder = new SessionRecorder();
  recorder.countUsage('fast', { calls: 1, input_tokens: 5, output_tokens: 5 });
  recorder.start({ client: 'bridge', sampleRate: 16000, settings: {} });
  const run = recorder.runId;
  recorder.record('in', { type: 'start', sample_rate: 16000, client: 'bridge', eval: true });
  recorder.countUsage('fast', { calls: 1, input_tokens: 1000, output_tokens: 20 });
  recorder.countUsage('fast', { calls: 1, input_tokens: 2000, output_tokens: 30 });
  recorder.countUsage('speech', { calls: 1, input_tokens: 500, output_tokens: 60 });
  recorder.countVoice(41);
  recorder.countAudio('in', 16000 * 2 * 90); // a minute and a half of 16 kHz audio
  recorder.end();
  const events = loadRun(run).events;
  const usage = events.filter((e) => e.type === '_usage');
  check('nothing is counted before recording starts', usage.length === 1 && usage[0].msg.models.fast.calls === 2);
  check('the run keeps calls and tokens by model, and the characters spoken',
    same(usage[0].msg, { models: { fast: { calls: 2, input_tokens: 3000, output_tokens: 50 }, speech: { calls: 1, input_tokens: 500, output_tokens: 60 } }, voice_characters: 41 })
    && usage[0].dir === 'internal', JSON.stringify(usage));
  check('a run with nothing used keeps no such event', (() => {
    const quiet = new SessionRecorder();
    quiet.start({ client: 'bridge', sampleRate: 16000, settings: {} });
    const id = quiet.runId;
    quiet.record('in', { type: 'start', sample_rate: 16000, client: 'bridge', eval: true, asr: 'client' });
    quiet.end();
    return loadRun(id).events.every((e) => e.type !== '_usage');
  })());

  // ── In the report ─────────────────────────────────────────────────────
  const report = buildSessionReport(run, 90, { fast: { input: 1_000_000, output: 2_000_000 } });
  check('the report adds the run up', same(report.used.models, usage[0].msg.models) && report.used.voiceCharacters === 41 && Math.abs(report.used.asrSeconds - 90) < 1e-9);
  const md = renderMarkdown(report);
  check('"What it used" lists each model, the total and the paid speech services',
    md.includes('## What it used') && md.includes('| fast | 2 calls, 3,000 tokens in, 50 out |') && md.includes('| speech | 1 call, 500 tokens in, 60 out |')
    && md.includes('| All language models | 3 calls, 3,500 tokens in, 110 out |') && md.includes('| Speech recognition in the brain | 1.5 min of audio |')
    && md.includes('| Synthesized voice | 41 characters |'), md);
  // 3,000 in at $1,000,000 per million + 50 out at $2,000,000 per million = 3000 + 100
  check('with prices, an estimate that says what it left out',
    md.includes('| Estimated cost of the language models | $3100.00 at fast 1000000/2000000 dollars per million tokens in/out; no price given for speech |'), md);
  check('it sits between the summary and the timeline', md.indexOf('## Summary') < md.indexOf('## What it used') && md.indexOf('## What it used') < md.indexOf('## Timeline'));
  const html = renderHtml(report);
  check('the HTML report has it too', html.includes('<h2>What it used</h2>') && html.includes('<th>fast</th><td>2 calls, 3,000 tokens in, 50 out</td>') && html.includes('$3100.00'));
  const plain = renderMarkdown(buildSessionReport(run));
  check('without prices there is no estimate', plain.includes('## What it used') && !plain.includes('Estimated cost'));

  // A run recorded before usage was counted, with the client recognizing speech: nothing to show.
  const old = '2026-11-02_150000';
  mkdirSync(path.join(dir, old));
  writeFileSync(path.join(dir, old, 'meta.json'), JSON.stringify({
    run: old, started_at: '2026-11-02T15:00:00.000Z', ended_at: '2026-11-02T15:06:00.000Z', replay_of: null, commit: null,
    settings: { env: {} }, sessions: [{ session: 's1', client: 'bridge', started_at: '2026-11-02T15:00:00.000Z', ended_at: null }], conditions: [],
  }));
  const event = (t, d, type, msg) => JSON.stringify({ t: 1_800_000_000 + t, run: old, session: 's1', dir: d, type, msg: { type, ...msg } });
  writeFileSync(path.join(dir, old, 'events.jsonl'), [
    event(0, 'in', 'start', { sample_rate: 16000, client: 'bridge', eval: true, asr: 'client' }),
    event(10, 'in', '_audio_in', { bytes: 320000, rate: 16000 }),
    event(12, 'out', 'utterance', { id: 'u1', speaker: 'P1', text: 'Hello.' }),
  ].join('\n') + '\n');
  const oldReport = buildSessionReport(old, 90, prices);
  check('an older run, or one that used nothing, has no such section',
    !renderMarkdown(oldReport).includes('What it used') && !renderHtml(oldReport).includes('What it used') && oldReport.used.asrSeconds === 0);

  // ── Side by side ──────────────────────────────────────────────────────
  check('a run summary carries its usage', same(summarizeRun(run).used, usage[0].msg.models) && same(summarizeRun(old).used, {}));
  const compared = compareRuns(old, run);
  check('the comparison shows calls and tokens when either run has them',
    /Language-model calls\s+0\s+3\n/.test(compared) && /  tokens in\s+0\s+3,500\n/.test(compared) && /  tokens out\s+0\s+110\n/.test(compared), compared);
  check('and leaves them out when neither does', !compareRuns(old, old).includes('Language-model calls'));

  // ── The command ───────────────────────────────────────────────────────
  const cli = (args, env = {}) => spawnSync(process.execPath, ['dist-server/scripts/sessionReport.js', ...args], {
    cwd: brainRoot, env: { ...process.env, KAIROS_EVAL_DIR: dir, KAIROS_MODEL_PRICES: '', ...env }, encoding: 'utf8',
  });
  const withFlag = cli([run, '--prices', 'fast=1000000/2000000, speech=0/0']);
  check('npm run report -- <run> --prices estimates the cost', withFlag.status === 0
    && withFlag.stdout.includes('| Estimated cost of the language models | $3100.00 at fast 1000000/2000000, speech 0/0 dollars per million tokens in/out |'), withFlag.stdout + withFlag.stderr);
  const withEnv = cli([run], { KAIROS_MODEL_PRICES: 'speech=2000000/0' });
  check('KAIROS_MODEL_PRICES does the same', withEnv.status === 0 && withEnv.stdout.includes('$1000.00 at speech 2000000/0 dollars per million tokens in/out; no price given for fast'), withEnv.stdout);
  const bad = cli([run, '--prices', 'fast=cheap']);
  check('a price it cannot read stops the report and says which', bad.status === 2 && /Couldn't read this price: fast=cheap\. Give each as MODEL=IN\/OUT/.test(bad.stderr), bad.stderr);
  check('no prices at all is fine', cli([run]).status === 0);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll usage checks passed.');
