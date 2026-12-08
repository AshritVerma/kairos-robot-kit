#!/usr/bin/env node
/**
 * Condition settings from the environment, speech recognition in the session's language, and the
 * settings kept in an evaluation run (docs/conditions.md). Starts its own keyless brain on PORT+1,
 * with KAIROS_* condition defaults and a local stand-in for AssemblyAI's streaming endpoint on PORT+2
 * (KAIROS_ASR_URL), so no key or network is needed. Needs `npm run build` first.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_PORT = Number(process.env.PORT || 8788);
const BRAIN_PORT = BASE_PORT + 1;
const ASR_PORT = BASE_PORT + 2;
const HTTP = `http://127.0.0.1:${BRAIN_PORT}`;

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(ready, ms = 6000) {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
  return true;
}

// A stand-in for AssemblyAI's v3 streaming endpoint: it keeps each connection's query and answers
// with the Begin message the real one sends, echoing the model asked for.
const asrStreams = [];
const asr = new WebSocketServer({ host: '127.0.0.1', port: ASR_PORT });
asr.on('connection', (ws, req) => {
  const stream = { query: new URL(req.url, 'http://127.0.0.1').searchParams, ws, closed: false };
  asrStreams.push(stream);
  ws.on('close', () => { stream.closed = true; });
  ws.send(JSON.stringify({ type: 'Begin', id: `stand-in-${asrStreams.length}`, expires_at: 0, configuration: { model: stream.query.get('speech_model') } }));
});

const dataDir = mkdtempSync(join(tmpdir(), 'kairos-conditions-env-'));
const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith('KAIROS_')) delete env[k];
Object.assign(env, {
  PORT: String(BRAIN_PORT),
  KAIROS_HOST: '127.0.0.1',
  KAIROS_TOKEN: '',
  KAIROS_ALLOWED_ORIGINS: '',
  KAIROS_ALLOW_INJECT: '1',
  DATA_DIR: dataDir,
  ANTHROPIC_API_KEY: '',
  OPENAI_API_KEY: '',
  ELEVENLABS_API_KEY: '',
  ASSEMBLYAI_API_KEY: 'not-a-real-key',
  KAIROS_ASR_URL: `ws://127.0.0.1:${ASR_PORT}/v3/ws`,
  KAIROS_CONDITION_LABEL: 'from the environment',
  KAIROS_DISCLOSURE_POLICY: 'nonverbal',
  KAIROS_TIMING_GATE: '1',
  KAIROS_MIN_GAP_S: '45',
  KAIROS_LANGUAGE: 'es',
  KAIROS_BALANCE: '1',
  KAIROS_FRICTION_MOVES: '1',
});
const brain = spawn('node', ['dist-server/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
brain.stdout.on('data', (d) => { log += d; });
brain.stderr.on('data', (d) => { log += d; });
const stopAll = () => {
  brain.kill();
  asr.close();
};
process.on('exit', stopAll);

const ENV_SETTINGS = {
  label: 'from the environment', acknowledge: true, disclosure_policy: 'nonverbal', timing_gate: true, min_gap_s: 45,
  raise_threshold: 0.65, language: 'es', balance: true, friction_moves: true,
};

try {
  if (!(await until(() => /listening on port/.test(log), 30_000))) throw new Error(`the brain did not start:\n${log}`);

  console.log('Defaults from the environment');
  const before = await (await fetch(`${HTTP}/api/session`)).json();
  check('GET /api/session with no session shows the server\'s defaults', JSON.stringify(before.settings) === JSON.stringify(ENV_SETTINGS)
    && before.sessions.length === 0 && before.balance === null, JSON.stringify(before.settings));

  const msgs = [];
  const ws = new WebSocket(`ws://127.0.0.1:${BRAIN_PORT}/ws/audio`);
  ws.on('message', (data, isBinary) => { if (!isBinary) msgs.push(JSON.parse(data.toString('utf8'))); });
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  const send = (m) => ws.send(JSON.stringify(m));
  const next = async (pred, from, what) => {
    let hit;
    if (!(await until(() => (hit = msgs.slice(from).find(pred))))) throw new Error(`timed out waiting for ${what}`);
    return hit;
  };

  send({ type: 'start', sample_rate: 16000, client: 'bridge', eval: true });
  const status = await next((m) => m.type === 'eval_status', 0, 'eval_status');
  check('the session is recorded', status.on === true && typeof status.run === 'string');

  console.log('Speech recognition in the session\'s language');
  await until(() => asrStreams.length >= 1);
  const first = asrStreams[0]?.query;
  check('a Spanish session asks for the multilingual model, steered to Spanish',
    first?.get('speech_model') === 'universal-3-6-pro' && first.get('language_codes') === '["es"]' && first.get('sample_rate') === '16000',
    first?.toString());

  let from = msgs.length;
  send({ type: 'condition', body: 'laptop', voice: 'robot' });
  const ack1 = await next((m) => m.type === 'condition_ack', from, 'condition_ack');
  check('a condition with no settings gets the environment\'s', JSON.stringify(ack1.settings) === JSON.stringify(ENV_SETTINGS), JSON.stringify(ack1.settings));
  await sleep(300);
  check('...and keeps the stream it has', asrStreams.length === 1);

  from = msgs.length;
  send({ type: 'condition', body: 'laptop', voice: 'robot', language: 'en', label: 'switched to English' });
  const ack2 = await next((m) => m.type === 'condition_ack', from, 'condition_ack');
  check('a session setting overrides the environment', ack2.settings.language === 'en' && ack2.settings.label === 'switched to English'
    && ack2.settings.timing_gate === true);
  await until(() => asrStreams.length >= 2 && asrStreams[0].closed);
  const second = asrStreams[1]?.query;
  check('switching to English reopens speech recognition with the English model', second?.get('speech_model') === 'universal-streaming-english'
    && !second.has('language_codes') && asrStreams[0].closed, second?.toString());

  from = msgs.length;
  asrStreams[1].ws.send(JSON.stringify({ type: 'Turn', utterance: '', transcript: 'Hello from', end_of_turn: false }));
  asrStreams[1].ws.send(JSON.stringify({ type: 'Turn', utterance: 'Hello from the speech recognizer.', end_of_turn: true }));
  const heard = await next((m) => m.type === 'utterance', from, 'an utterance');
  check('what the new stream hears reaches the transcript', heard.text === 'Hello from the speech recognizer.', heard.text);

  console.log('The disclosure policy, recorded');
  from = msgs.length;
  send({ type: '_inject_decision', decision: { action: 'raise', hook: 'a vacuum as family', angle: 'challenge', confidence: 0.9, trigger_utterance_indices: [], disclosure: true, reason: 'test it' } });
  send({ type: '_inject_utterance', speaker: 'Voice 1', text: 'My aunt says goodnight to her robot vacuum every night.' });
  const story = await next((m) => m.type === 'utterance' && m.text.startsWith('My aunt'), from, 'the story');
  const gate = await next((m) => m.type === 'gate', from, 'gate');
  await next((m) => m.type === 'acknowledge', from, 'acknowledge');
  check('the environment\'s policy holds back the raise', gate.rule === 'disclosure' && gate.detail.action === 'raise');
  await sleep(100);
  from = msgs.length;
  send({ type: 'call_on' });
  const line = await next((m) => m.type === 'agent_utterance' && !m.filler, from, 'a line');
  check('the call-on is answered with an invitation about the story', line.trigger?.utteranceIds?.[0] === story.id, JSON.stringify(line.trigger));
  await next((m) => m.type === 'state' && m.state === 'listening', from, 'listening');

  from = msgs.length;
  send({ type: 'end_eval' });
  await next((m) => m.type === 'eval_status' && m.on === false, from, 'eval_status off');
  ws.close();
  await sleep(200);

  const runDir = join(dataDir, 'eval-runs', status.run);
  const meta = JSON.parse(readFileSync(join(runDir, 'meta.json'), 'utf8'));
  const events = readFileSync(join(runDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  check('the run keeps each condition with its settings', meta.conditions.length === 2 && meta.conditions[0].settings?.language === 'es'
    && meta.conditions[1].settings?.label === 'switched to English', JSON.stringify(meta.conditions));
  check('...and the settings in force', meta.settings.condition?.language === 'en' && meta.settings.condition?.disclosure_policy === 'nonverbal'
    && meta.settings.env?.KAIROS_DISCLOSURE_POLICY === 'nonverbal');
  check('the events have both acknowledgements', events.filter((e) => e.dir === 'out' && e.type === 'condition_ack').length === 2);
  const sense = events.find((e) => e.type === '_eval.sense' && e.msg.blocked_by === 'disclosure');
  check('the decision is recorded with the rule that changed it', sense?.msg.action === 'acknowledge' && sense.msg.blocked_action === 'raise'
    && sense.msg.disclosure === true, JSON.stringify(sense?.msg));
  check('...and the gate event', events.some((e) => e.dir === 'out' && e.type === 'gate' && e.msg.rule === 'disclosure'));
  check('...and the invitation', events.some((e) => e.type === '_eval.invite' && e.msg.utterance === story.id));
  check('no audio is kept', readdirSync(runDir).every((f) => f === 'meta.json' || f === 'events.jsonl'));
} catch (err) {
  failed += 1;
  console.error(`  FAIL  ${err.message}`);
} finally {
  stopAll();
  rmSync(dataDir, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll environment, speech-recognition and recording checks passed.');
process.exit(0);
