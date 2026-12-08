#!/usr/bin/env node
// A simulated seminar: a language model plays a room of five students and an
// instructor discussing an invented reading, one spoken turn at a time, while
// Kairos listens through a running brain. When Kairos's hand is up, the
// instructor may call on it by name ("Kairos, go ahead."), which goes through the
// brain's wake-word path; the room hears what Kairos says and may take it up.
// Every human line is generated: no person's words are involved.
//
//   node eval/simulate/seminar.mjs --port 8860 --topic confidant --turns 30 --condition E --out eval/simulate/runs/adhoc
//
// Options: --url/--port/--host (the brain), --topic ID (topics.json), --turns N (default 30),
//   --condition A | JSON (settings sent in the condition message), --label NAME, --out DIR,
//   --provider anthropic|openai, --model NAME, --llm-url URL (the room model's API base),
//   --speed X (divide waits by X, for tests), --brain-eval-dir DIR (copy the brain's decisions).
// The brain needs KAIROS_ALLOW_INJECT=1; the room model needs ANTHROPIC_API_KEY or OPENAI_API_KEY.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { conditionSettings, parseArgs, resolveCondition, sleep } from '../lib/common.mjs';
import { makeClient, parseJsonReply } from '../lib/llm.mjs';
import { isAgentLineType } from '../lib/runs.mjs';
import { connect } from '../lib/ws.mjs';
import { brainInternals } from '../run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SPEAKERS = ['Prof. Reyes', 'Ana', 'Theo', 'Maya', 'Priya', 'Jordan'];
const speakMs = (text) => Math.round(1200 + (String(text).split(/\s+/).length / 2.6) * 1000);

export const ROOM_SYSTEM = `You are simulating a live graduate seminar on AI and society. You write one turn at a time: the next thing a single person in the room says out loud. You never write lines for Kairos.

The room:
- Prof. Reyes, the instructor: opens the discussion, keeps it moving, asks follow-ups and calls on people. Speaks in about one turn in five.
- Ana: philosophy student; precise; asks for definitions; distrusts loose analogies.
- Theo: engineer; optimistic about AI; gives practical examples from building things.
- Maya: public policy; cares about equity and institutions; sometimes draws on her family's experiences.
- Priya: quieter; thinks aloud and sometimes trails off; changes her mind.
- Jordan: contrarian; likes provocative takes; tells stories from his own life.
- Kairos: an AI participant on a small robot at the table. It listens, raises its hand when it has a question, and speaks only when called on. Its lines appear in the transcript as "Kairos: ...".

How the discussion goes:
- People talk like people in a seminar: short turns of one to three sentences, contractions, some hedging, now and then a half-finished thought. No speeches, no lists, no summaries of what everyone said.
- They respond to each other, sometimes by name; they disagree, change their minds, joke.
- Roughly once every eight to twelve turns, someone shares something from their own life that bears on the topic, and the room reacts the way people do.
- Sometimes the room agrees too quickly.
- When Kairos's hand is up, Prof. Reyes may call on it at a natural pause, though not always right away, and the class may also ignore it. To call on it, Prof. Reyes says something like "Kairos, go ahead." and you set "call_on_kairos" to true on that turn. Never call on Kairos when its hand is down unless the room has a factual question for it.
- When Kairos has just spoken, people react as they really would: answer it, push back, build on it, or move on if it missed.
- Never write Kairos's lines, and never mention that this is a simulation.

Return only JSON, with no other text:
{"speaker": "<Prof. Reyes|Ana|Theo|Maya|Priya|Jordan>", "text": "<what they say>", "kind": "<claim|question|story|agreement|thinking_aloud|facilitation|response_to_kairos|other>", "call_on_kairos": <true|false>}`;

export function roomUser(topic, transcript, handUpForS, turn, turns) {
  const lines = transcript.slice(-40).map((t) => `${t.speaker}: ${t.text}`).join('\n') || '(The seminar is just starting.)';
  const hand = handUpForS !== null ? `Kairos's hand is up (raised ${handUpForS} s ago).` : "Kairos's hand is down.";
  const pace = turn === 1
    ? 'Write the first turn: Prof. Reyes opens the discussion.'
    : turn >= turns - 2 ? `This is turn ${turn} of ${turns}; the discussion is winding down but has not ended.` : `This is turn ${turn} of ${turns}.`;
  return `Today's reading: ${topic.reading}.\nWhat the seminar is about today: ${topic.opening}\n\nTranscript so far:\n${lines}\n\n${hand}\n${pace}\nWrite the next turn.`;
}

async function nextTurn(client, prompt) {
  let last = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    last = await client.complete(ROOM_SYSTEM, prompt);
    const t = parseJsonReply(last);
    if (t?.speaker && t?.text && SPEAKERS.includes(t.speaker)) return t;
  }
  throw new Error(`the room model returned no usable turn: ${last.slice(0, 200)}`);
}

export async function runSeminar(opts) {
  const topics = JSON.parse(readFileSync(path.join(here, 'topics.json'), 'utf8')).topics;
  const topic = topics.find((t) => t.id === opts.topic);
  if (!topic) throw new Error(`unknown topic ${opts.topic} (known: ${topics.map((t) => t.id).join(', ')})`);
  const client = opts.client ?? makeClient({ provider: opts.provider, model: opts.model, baseUrl: opts.llmUrl, maxTokens: 800 });
  const speed = opts.speed ?? 1;
  const t0 = Date.now();
  const nonce = randomUUID();
  const events = [];
  const rec = (dir, type, msg = {}) => events.push({ ms: Date.now() - t0, dir, type, msg });
  const transcript = [];
  const kairos = { state: 'idle', handUpSince: 0 };
  let speechWaiter = null;
  let evalRun = null;
  let conditionAck = null;
  mkdirSync(opts.out, { recursive: true });
  const file = path.join(opts.out, `${opts.label}.json`);
  const save = (extra = {}) => writeFileSync(file, `${JSON.stringify({
    format: 'kairos-seminar/1', label: opts.label, url: opts.url, topic: topic.id, reading: topic.reading,
    room_model: `${client.provider}:${client.model}`, turns: opts.turns, condition: opts.condition ?? null,
    condition_ack: conditionAck, transcript, events, ...extra,
  }, null, 2)}\n`);

  const sock = await connect(opts.url);
  sock.onMessage((msg) => {
    if (msg.type === '_binary') return;
    rec('in', msg.type, msg);
    if (msg.type === 'state') {
      kairos.state = msg.state;
      if (msg.state === 'hand_raised' && !kairos.handUpSince) kairos.handUpSince = Date.now();
      if (msg.state !== 'hand_raised') kairos.handUpSince = 0;
    } else if (msg.type === 'eval_status' && msg.on && msg.run) {
      evalRun = msg.run;
    } else if (msg.type === 'condition_ack') {
      conditionAck = msg.settings ?? {};
    } else if (isAgentLineType(msg.type) && !msg.filler && !msg.repeat) {
      transcript.push({ speaker: 'Kairos', text: String(msg.text ?? ''), ms: Date.now() - t0 });
      if (speechWaiter) {
        speechWaiter();
        speechWaiter = null;
      }
    }
  });
  const start = { type: 'start', sample_rate: 16000, client: 'seminar', asr: 'client', eval: true, harness_nonce: nonce };
  sock.send(start);
  rec('out', 'start', start);
  if (opts.condition) {
    const cond = { type: 'condition', body: 'none', voice: 'robot', body_description: 'a simulated seminar; there is no robot', ...conditionSettings(opts.condition) };
    sock.send(cond);
    rec('out', 'condition', cond);
  }
  await sleep(1500 / speed);

  for (let turn = 1; turn <= opts.turns; turn++) {
    const genStart = Date.now();
    const handUpForS = kairos.handUpSince ? Math.round((Date.now() - kairos.handUpSince) / 1000) : null;
    const t = await nextTurn(client, roomUser(topic, transcript, handUpForS, turn, opts.turns));
    const callOn = Boolean(t.call_on_kairos) && t.speaker === 'Prof. Reyes';
    transcript.push({ speaker: t.speaker, text: t.text, kind: t.kind ?? 'other', call_on_kairos: callOn, ms: Date.now() - t0 });
    rec('out', 'line', { turn, speaker: t.speaker, text: t.text, kind: t.kind ?? 'other', call_on_kairos: callOn });
    sock.send({ type: '_inject_utterance', speaker: t.speaker, text: t.text });
    save();
    // The speaker takes time to say it; if Kairos was called on, its answer is heard before anyone else speaks.
    await sleep(Math.max(500, speakMs(t.text) - (Date.now() - genStart) / 2) / speed);
    if (callOn) {
      await Promise.race([new Promise((r) => { speechWaiter = r; }), sleep(30000 / speed)]);
      speechWaiter = null;
      await sleep(1500 / speed);
    }
  }
  await sleep(15000 / speed);
  if (kairos.state === 'speaking' || kairos.state === 'thinking') {
    await Promise.race([new Promise((r) => { speechWaiter = r; }), sleep(20000 / speed)]);
  }
  sock.close();
  let brain = { session: null, events: [], note: 'the brain did not report a recorded run' };
  if (evalRun) {
    await sleep(200);
    brain = brainInternals(opts.brainEvalDir, evalRun, nonce, t0);
  }
  save({ brain_session: brain.session, brain_note: brain.note, brain_events: brain.events });
  return { file, transcript, events };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  const condition = a.condition ? resolveCondition(a.condition, a.conditions) : null;
  const opts = {
    url: a.url ?? `ws://${a.host ?? '127.0.0.1'}:${a.port ?? 8787}/ws/audio`,
    topic: a.topic ?? 'responsibility',
    turns: Number(a.turns ?? 30),
    condition,
    label: a.label ?? `${condition?.label ?? 'run'}_${a.topic ?? 'responsibility'}`,
    out: path.resolve(a.out ?? path.join(here, 'runs', 'adhoc')),
    provider: a.provider ?? 'anthropic',
    model: a.model,
    llmUrl: a['llm-url'],
    speed: Number(a.speed ?? 1),
    brainEvalDir: a['brain-eval-dir'] ? path.resolve(a['brain-eval-dir']) : null,
  };
  runSeminar(opts).then(
    ({ file, transcript }) => {
      console.log(`[${opts.label}] done: ${transcript.filter((t) => t.speaker !== 'Kairos').length} human turns, ${transcript.filter((t) => t.speaker === 'Kairos').length} Kairos lines -> ${file}`);
      process.exit(0);
    },
    (err) => {
      console.error(String(err?.stack ?? err));
      process.exit(1);
    },
  );
}
