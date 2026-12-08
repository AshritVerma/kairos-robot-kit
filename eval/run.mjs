#!/usr/bin/env node
// Plays the scripted scenes into a running Kairos brain, one WebSocket session
// per scene, at speaking pace. Lines go in with `_inject_utterance` (the brain
// must run with KAIROS_ALLOW_INJECT=1). Whenever Kairos raises its hand, the
// harness calls on it after a delay, as a facilitator would. Everything sent
// and received is written to <out>/<label>.events.jsonl, together with the
// brain's own decisions when its evaluation folder is readable.
//
//   node eval/run.mjs --port 8850 --condition A --label A_r1 --out eval/runs/adhoc
//   node eval/run.mjs --url ws://127.0.0.1:8850/ws/audio --only S04,S14 --speed 10
//
// Options (seconds unless stated):
//   --url URL / --port N [--host H]  the brain's WebSocket (default ws://127.0.0.1:8787/ws/audio)
//   --condition A | '{"label":"X","raise_threshold":0.6}'  settings sent in the condition message
//   --conditions FILE   conditions file (default eval/conditions.json)
//   --label NAME        run label (default <condition>_r1, or "run")
//   --out DIR           output folder (default eval/runs/adhoc)
//   --scenes FILE       scenes file (default eval/scenes.json)
//   --only LIST         scenes to play, e.g. S01,S07 or S01-S05
//   --speed X           divide every harness wait by X, for smoke tests (the brain's own timers do not change)
//   --call-on-delay S   wait after a raised hand before calling on Kairos (default 4)
//   --tail S            listen on after the last line (default 20)
//   --speak-wait S      longest wait at the end for a line still being prepared (default 45)
//   --gap S             pause between scenes (default 3)
//   --via inject|utterance   _inject_utterance (default) or the client speech-recognition utterance message
//   --brain-eval-dir DIR     the brain's KAIROS_EVAL_DIR, to copy its recorded decisions into the run
//   --no-record         don't ask the brain to record the sessions
//   --keep-context      leave the brain's course context alone (default: set it to the scenes' readings)
//
// A brain started with KAIROS_TOKEN needs the same KAIROS_TOKEN set here.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CONDITIONS, DEFAULT_SCENES, EVAL_DIR, REPO_DIR, brainHeaders, conditionSettings, expandSceneList,
  lineDelayMs, loadScenes, parseArgs, resolveCondition, sleep,
} from './lib/common.mjs';
import { isAgentLineType } from './lib/runs.mjs';
import { connect } from './lib/ws.mjs';

export const FORMAT = 'kairos-scenes/1';


function parseOptions(argv) {
  const a = parseArgs(argv, { booleans: ['no-record', 'keep-context', 'help', 'quiet'] });
  if (a.help) {
    const text = readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3));
    console.log(text.join('\n'));
    process.exit(0);
  }
  const host = a.host ?? '127.0.0.1';
  const url = a.url ?? `ws://${host}:${a.port ?? 8787}/ws/audio`;
  const condition = a.condition ? resolveCondition(a.condition, a.conditions ?? DEFAULT_CONDITIONS) : null;
  const speed = Number(a.speed ?? 1);
  if (!(speed > 0)) throw new Error('--speed must be a positive number');
  const via = a.via ?? 'inject';
  if (!['inject', 'utterance'].includes(via)) throw new Error('--via is inject or utterance');
  return {
    url,
    condition,
    label: a.label ?? (condition ? `${condition.label}_r1` : 'run'),
    out: path.resolve(a.out ?? path.join(EVAL_DIR, 'runs', 'adhoc')),
    scenesFile: path.resolve(a.scenes ?? DEFAULT_SCENES),
    only: expandSceneList(a.only),
    speed,
    callOnDelayMs: Number(a['call-on-delay'] ?? 4) * 1000,
    tailMs: Number(a.tail ?? 20) * 1000,
    speakWaitMs: Number(a['speak-wait'] ?? 45) * 1000,
    gapMs: Number(a.gap ?? 3) * 1000,
    via,
    brainEvalDir: a['brain-eval-dir'] ? path.resolve(a['brain-eval-dir']) : null,
    record: !a['no-record'],
    setContext: !a['keep-context'],
    quiet: Boolean(a.quiet),
  };
}

/** The brain's own record of one session (internal decisions), from its evaluation folder. */
export function brainInternals(evalDir, runId, nonce, t0) {
  if (!evalDir || !runId) return { session: null, events: [], note: 'no brain evaluation folder given' };
  const file = path.join(evalDir, runId, 'events.jsonl');
  if (!existsSync(file)) return { session: null, events: [], note: `brain run file not found: ${file}` };
  const rows = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  }).filter(Boolean);
  const start = rows.find((e) => e.dir === 'in' && e.type === 'start' && e.msg?.harness_nonce === nonce);
  if (!start) return { session: null, events: [], note: 'session not found in the brain run' };
  const events = rows
    .filter((e) => e.session === start.session && e.dir === 'internal')
    .map((e) => ({ ms: Math.round(Number(e.t) * 1000 - t0), dir: 'brain', type: e.type, msg: e.msg ?? {} }));
  return { session: start.session, events, note: null };
}

/**
 * A request to the brain's HTTP side, tried once more if the connection itself fails: a connection kept
 * from an earlier brain on the same port is dead by now, and some Node versions only find out by using it.
 * Both requests made this way can safely be sent twice.
 */
async function fetchBrain(url, init) {
  try {
    return await fetch(url, init);
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return fetch(url, init);
  }
}

async function setCourseContext(wsUrl, text) {
  const u = new URL(wsUrl);
  const base = `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
  const res = await fetchBrain(`${base}/api/session/context`, {
    method: 'POST',
    headers: brainHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ course_context: text }),
  });
  if (res.status === 401) throw new Error('the brain asks for its token: set KAIROS_TOKEN to the brain\'s KAIROS_TOKEN');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** What the brain's participant is called (GET /api/session), or null if it can't be asked. */
async function brainName(wsUrl) {
  try {
    const u = new URL(wsUrl);
    const res = await fetchBrain(`${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}/api/session`, { headers: brainHeaders() });
    const name = res.ok ? (await res.json()).name : null;
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

/** Play one scene in its own session. Returns the scene's events and a summary. */
export async function runScene(scene, opts, shared) {
  const scale = (ms) => ms / opts.speed;
  const t0 = Date.now();
  const nonce = randomUUID();
  const events = [];
  const warnings = [];
  const rec = (dir, type, msg = {}) => events.push({ ms: Date.now() - t0, dir, type, msg });
  let state = 'idle';
  let callOnTimer = null;
  let speechWaiter = null;
  let ackWaiter = null;
  let conditionAck = null;
  let evalRun = null;
  let closed = false;
  let binaryBytes = 0;
  const counts = { echoes: 0, spoken: 0, fillers: 0, call_ons: 0, acks: 0, gates: 0, lines: 0 };

  const sock = await connect(opts.url);
  const callOn = () => {
    if (closed) return;
    rec('out', 'call_on');
    counts.call_ons++;
    sock.send({ type: 'call_on' });
  };
  sock.onMessage((msg) => {
    if (msg.type === '_binary') {
      binaryBytes += msg.bytes;
      return;
    }
    const type = String(msg.type ?? '');
    rec('in', type, msg);
    if (type === 'state') {
      state = msg.state;
      if (state === 'hand_raised' && !callOnTimer) {
        callOnTimer = setTimeout(() => {
          callOnTimer = null;
          if (state === 'hand_raised') callOn();
        }, scale(opts.callOnDelayMs));
      }
    } else if (type === 'utterance') {
      counts.echoes++;
    } else if (isAgentLineType(type)) {
      if (msg.filler) counts.fillers++;
      else if (!msg.repeat) {
        counts.spoken++;
        if (speechWaiter) speechWaiter();
      }
    } else if (type === 'condition_ack') {
      conditionAck = msg.settings ?? {};
      if (ackWaiter) ackWaiter();
    } else if (type === 'eval_status') {
      if (msg.on && msg.run) evalRun = msg.run;
    } else if (type === 'acknowledge') {
      counts.acks++;
    } else if (type === 'gate') {
      counts.gates++;
    } else if (type === 'error') {
      warnings.push(`brain error: ${String(msg.message ?? '').slice(0, 160)}`);
    }
  });
  sock.onClose(() => {
    closed = true;
    if (speechWaiter) speechWaiter();
  });

  const start = {
    type: 'start',
    sample_rate: 16000,
    client: 'scenes',
    asr: 'client',
    harness_scene: scene.id,
    harness_nonce: nonce,
  };
  if (opts.record) {
    start.eval = true;
    if (shared.evalRun) start.eval_run = shared.evalRun;
  }
  sock.send(start);
  rec('out', 'start', start);

  if (opts.condition) {
    const cond = {
      type: 'condition',
      body: 'none',
      voice: 'robot',
      body_description: 'a text harness that plays scripted seminar scenes; there is no robot',
      ...conditionSettings(opts.condition),
    };
    sock.send(cond);
    rec('out', 'condition', cond);
    // Wait for the brain to confirm its settings, unless an earlier scene showed it never does.
    if (shared.brainAcks !== false) {
      await Promise.race([new Promise((r) => { ackWaiter = r; }), sleep(2000)]);
      ackWaiter = null;
      if (conditionAck === null) {
        shared.brainAcks = false;
        warnings.push('the brain sent no condition_ack: its settings come from its environment only');
      } else {
        shared.brainAcks = true;
      }
    }
  }

  await sleep(scale(1500));
  for (let i = 0; i < scene.lines.length; i++) {
    if (closed) break;
    const [speaker, text] = scene.lines[i];
    const sent = Date.now() - t0;
    rec('out', 'line', { i, speaker, text, via: opts.via });
    counts.lines++;
    if (opts.via === 'inject') sock.send({ type: '_inject_utterance', speaker, text });
    else sock.send({ type: 'utterance', speaker, text, start_ms: Math.max(0, sent - lineDelayMs(text)), end_ms: sent });
    await sleep(scale(lineDelayMs(text)));
  }
  // Listen on; a hand that goes up now is still called on.
  const tailEnd = Date.now() + scale(opts.tailMs);
  while (Date.now() < tailEnd && !closed) await sleep(Math.min(250, scale(250)));
  // Let a line already in the works be said.
  if (!closed && (['hand_raised', 'thinking', 'speaking'].includes(state) || callOnTimer)) {
    await Promise.race([new Promise((r) => { speechWaiter = r; }), sleep(scale(opts.speakWaitMs))]);
    speechWaiter = null;
    await sleep(scale(1500));
  }
  clearTimeout(callOnTimer);
  callOnTimer = null;
  closed = true;
  sock.close();

  if (counts.lines > 0 && counts.echoes === 0) {
    warnings.push('the brain echoed none of the lines (is KAIROS_ALLOW_INJECT=1 set, or does it accept --via utterance?)');
  }
  if (evalRun) shared.evalRun = evalRun;
  let internals = { session: null, events: [], note: opts.record ? 'the brain did not report a recorded run' : 'recording off' };
  if (evalRun) {
    await sleep(200);
    internals = brainInternals(opts.brainEvalDir ?? shared.defaultEvalDir, evalRun, nonce, t0);
  }
  if (binaryBytes) rec('note', 'audio_received', { bytes: binaryBytes });
  const all = [...events, ...internals.events].sort((x, y) => x.ms - y.ms);
  return {
    t0,
    nonce,
    events: all,
    end: {
      ...counts,
      ms: Date.now() - t0,
      condition_ack: conditionAck,
      brain_run: evalRun,
      brain_session: internals.session,
      brain_events: internals.events.length,
      brain_note: internals.note,
      warnings,
    },
  };
}

export async function runAll(opts) {
  const scenesData = loadScenes(opts.scenesFile);
  let scenes = scenesData.scenes;
  if (opts.only) {
    const unknown = opts.only.filter((id) => !scenes.some((s) => s.id === id));
    if (unknown.length) throw new Error(`unknown scene(s): ${unknown.join(', ')}`);
    scenes = scenes.filter((s) => opts.only.includes(s.id));
  }
  mkdirSync(opts.out, { recursive: true });
  const file = path.join(opts.out, `${opts.label}.events.jsonl`);
  const write = (obj) => appendFileSync(file, `${JSON.stringify(obj)}\n`, 'utf8');
  writeFileSync(file, '', 'utf8');
  const log = (...a) => { if (!opts.quiet) console.log(`[${opts.label}]`, ...a); };

  const runWarnings = [];
  let contextSet = false;
  if (opts.setContext && scenesData.course_context) {
    try {
      await setCourseContext(opts.url, scenesData.course_context);
      contextSet = true;
      log("course context set to the scenes' readings");
    } catch (err) {
      runWarnings.push(`could not set the course context: ${err.message}`);
      log(`warning: could not set the course context (${err.message})`);
    }
  }
  // The scenes call on it as Kairos. A brain with a name of its own would let those lines pass.
  const name = await brainName(opts.url);
  if (name && name.toLowerCase() !== 'kairos') {
    const warning = `this brain goes by "${name}" (its KAIROS_NAME), but the scenes call on Kairos, so lines that address it `
      + 'by name will go unanswered: start it with KAIROS_NAME= (eval/run-all.sh does)';
    runWarnings.push(warning);
    log(`warning: ${warning}`);
  }
  write({
    kind: 'run',
    format: FORMAT,
    label: opts.label,
    condition: opts.condition ?? null,
    url: opts.url,
    via: opts.via,
    speed: opts.speed,
    call_on_delay_s: opts.callOnDelayMs / 1000,
    tail_s: opts.tailMs / 1000,
    speak_wait_s: opts.speakWaitMs / 1000,
    record: opts.record,
    course_context_set: contextSet,
    scenes_file: path.relative(REPO_DIR, opts.scenesFile),
    scenes_sha1: createHash('sha1').update(readFileSync(opts.scenesFile)).digest('hex').slice(0, 12),
    scene_ids: scenes.map((s) => s.id),
    started_at: new Date().toISOString(),
    node: process.version,
    warnings: runWarnings,
  });

  const shared = { evalRun: null, brainAcks: null, defaultEvalDir: path.join(REPO_DIR, 'brain', 'data', 'eval-runs') };
  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    let result;
    try {
      result = await runScene(scene, opts, shared);
    } catch (err) {
      log(`${scene.id} failed: ${err.message}`);
      write({ kind: 'scene_error', scene: scene.id, error: err.message });
      continue;
    }
    write({ kind: 'scene_start', scene: scene.id, scene_kind: scene.kind, expect: scene.expect ?? null, t0: result.t0, nonce: result.nonce });
    for (const e of result.events) write({ kind: 'event', scene: scene.id, ...e });
    write({ kind: 'scene_end', scene: scene.id, ...result.end });
    const e = result.end;
    log(`${scene.id} done: ${e.spoken} spoken, ${e.call_ons} call-ons, ${e.acks} nods, ${e.gates} gates`
      + (e.brain_events ? `, ${e.brain_events} brain events` : '')
      + (e.warnings.length ? ` | ${e.warnings.join(' | ')}` : ''));
    if (i < scenes.length - 1) await sleep(opts.gapMs / opts.speed);
  }
  write({ kind: 'run_end', finished_at: new Date().toISOString(), scenes: scenes.length });
  log(`all scenes done: ${file}`);
  return file;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAll(parseOptions(process.argv.slice(2))).then(
    () => process.exit(0),
    (err) => {
      console.error(String(err?.stack ?? err));
      process.exit(1);
    },
  );
}
