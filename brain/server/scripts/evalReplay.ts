/**
 * Replays a recorded run (server/evalRecorder.ts) through a fresh Kairos: what
 * people said, the call-ons, dismissals and the rest, at the pace they happened,
 * typed in through the test hook instead of heard. Whatever people did after
 * Kairos spoke waits until the replaying Kairos has spoken, then follows it as
 * closely as it did in the original, so a slower or quieter Kairos isn't talked
 * over. The replay is recorded as a new run, with replay_of set, and compared
 * with the original, so a change to the prompts or settings can be judged on a
 * real class.
 *
 *   npm run eval:replay -- <run> [--speed 2] [--max-gap 20] [--env NAME=VALUE ...] [--server WS_URL]
 *
 *   --speed     play it this many times faster. Kairos's own time windows (the
 *               last 90 s of transcript, the 70 s hand-raise timeout) don't speed
 *               up, so use it for quick checks rather than final numbers.
 *   --max-gap   shorten silences longer than this many seconds to this.
 *   --env       a setting for the replaying Kairos, such as KAIROS_RAISE_THRESHOLD=0.6
 *               (repeatable).
 *   --server    replay into this Kairos instead of starting one. It must allow the
 *               test hook (KAIROS_ALLOW_INJECT=1) and keep its runs in the same folder.
 *
 * Without --server, Kairos runs from this checkout's source on a free port, with the
 * test hook on and without AssemblyAI or ElevenLabs (nothing to hear or play), under
 * the name the run was recorded with (KAIROS_NAME), so the lines that called on it
 * still do. Its output goes to data/eval-runs/replay-kairos.log.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import dotenv from 'dotenv';
import { WebSocket } from 'ws';
import { evalDir, loadRun, type RunEvent, type RunMeta } from '../evalRecorder.js';
import { compareRuns, mmss } from '../evalReport.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

/** Client messages that steer Kairos, sent again as they were. */
const REPLAYED = new Set(['call_on', 'dismiss', 'stop', 'repeat', 'set_speaker', 'condition']);
/** Kairos is done once it has been listening (or waiting with its hand up) this long. */
const SETTLE_MS = 5000;
const MAX_SETTLE_MS = 120_000;
/** How long a step that followed one of Kairos's lines waits for the replaying Kairos to say one. */
const LINE_WAIT_MS = 90_000;
const BOOT_TIMEOUT_MS = 90_000;

interface Options {
  run: string;
  speed: number;
  maxGap: number;
  env: Record<string, string>;
  server: string | null;
}

function usage(problem: string): never {
  console.error(`${problem}\nUsage: npm run eval:replay -- <run> [--speed N] [--max-gap SECONDS] [--env NAME=VALUE ...] [--server WS_URL]`);
  process.exit(2);
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { run: '', speed: 1, maxGap: Infinity, env: {}, server: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = (): string => argv[++i] ?? usage(`${arg} needs a value`);
    if (arg === '--speed') opts.speed = Number(value());
    else if (arg === '--max-gap') opts.maxGap = Number(value());
    else if (arg === '--server') opts.server = value();
    else if (arg === '--env') {
      const [name, ...rest] = value().split('=');
      if (!name || !rest.length) usage('--env takes NAME=VALUE');
      opts.env[name] = rest.join('=');
    } else if (!arg.startsWith('--') && !opts.run) opts.run = arg;
    else usage(`Unknown option ${arg}`);
  }
  if (!opts.run) usage('Which run?');
  if (!(opts.speed > 0) || !(opts.maxGap > 0)) usage('--speed and --max-gap must be more than 0');
  return opts;
}

interface Step {
  /** Seconds after the previous step, or after Kairos's last line if it spoke in between. */
  gap: number;
  /** How many lines Kairos said between the previous step and this one, which the replay waits for. */
  waitForLines: number;
  msg: Record<string, unknown>;
  label: string;
}

/** What people did in the run, timed from what came just before it: the previous
 *  step, or Kairos's line if it spoke in between (people wait for it to finish). */
function planSteps(events: RunEvent[], speed: number, maxGap: number): Step[] {
  const steps: Step[] = [];
  let prevAt: number | null = null;
  let lineAt: number | null = null;
  let lines = 0;
  for (const e of events) {
    if (e.dir === 'out' && e.type === 'agent_utterance' && !e.msg.filler) {
      lineAt = e.t;
      lines += 1;
      continue;
    }
    const heard = e.dir === 'out' && e.type === 'utterance';
    if (!heard && !(e.dir === 'in' && REPLAYED.has(e.type))) continue;
    const gap = Math.min(e.t - (lineAt ?? prevAt ?? e.t), maxGap) / speed;
    const speaker = String(e.msg.speaker ?? 'Student');
    steps.push({
      gap,
      waitForLines: lines,
      msg: heard ? { type: '_inject_utterance', speaker, text: e.msg.text } : e.msg,
      label: heard ? `${speaker}: ${e.msg.text}` : `(${e.type.replace('_', ' ')})`,
    });
    prevAt = e.t;
    lineAt = null;
    lines = 0;
  }
  return steps;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(ready: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) return false;
    await sleep(200);
  }
  return true;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/**
 * The name the run was recorded under (its KAIROS_NAME, or none for Kairos), so that the lines
 * that called on it then call on the replaying brain too, whatever brain/.env calls it now.
 */
function nameOf(meta: RunMeta): Record<string, string> {
  const recorded = meta.settings?.env;
  const env = (recorded && typeof recorded === 'object' ? recorded : {}) as Record<string, unknown>;
  const text = (key: string) => (typeof env[key] === 'string' ? (env[key] as string) : '');
  return { KAIROS_NAME: text('KAIROS_NAME'), KAIROS_NAME_HEARD_AS: text('KAIROS_NAME_HEARD_AS') };
}

async function startKairos(env: Record<string, string>): Promise<{ url: string; child: ChildProcess }> {
  const port = await freePort();
  mkdirSync(evalDir(), { recursive: true });
  const logPath = path.join(evalDir(), 'replay-kairos.log');
  const log = createWriteStream(logPath);
  const child = spawn(process.execPath, ['--import', 'tsx', path.join('server', 'index.ts')], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      KAIROS_HOST: '127.0.0.1',
      KAIROS_TOKEN: '',
      KAIROS_ALLOWED_ORIGINS: '',
      KAIROS_ALLOW_INJECT: '1',
      ASSEMBLYAI_API_KEY: '',
      ELEVENLABS_API_KEY: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.pipe(log, { end: false });
  child.stderr!.pipe(log, { end: false });
  console.log(`Starting a Kairos for the replay on port ${port} (its output goes to ${logPath})…`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Kairos didn't start within ${BOOT_TIMEOUT_MS / 1000} s; see ${logPath}`)), BOOT_TIMEOUT_MS);
    let tail = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      tail = (tail + chunk.toString()).slice(-500);
      if (tail.includes('[Boot] ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Kairos stopped (exit code ${code}); see ${logPath}`));
    });
  });
  return { url: `ws://127.0.0.1:${port}/ws/audio`, child };
}

async function replay(opts: Options, original: { meta: RunMeta; events: RunEvent[] }, url: string): Promise<string> {
  const steps = planSteps(original.events, opts.speed, opts.maxGap);
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  let state = 'idle';
  let stateSince = Date.now();
  let run: string | null = null;
  let recording = false;
  let problem: string | null = null;
  let linesSinceStep = 0;
  let lineAt = 0;
  const t0 = Date.now();
  const stamp = () => mmss((Date.now() - t0) / 1000).padStart(5);
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(data.toString()) as Record<string, unknown>;
    if (msg.type === 'state') {
      state = String(msg.state);
      stateSince = Date.now();
    } else if (msg.type === 'eval_status') {
      recording = msg.on === true;
      if (recording) run = String(msg.run);
    } else if (msg.type === 'agent_utterance') {
      console.log(`  ${stamp()}  KAIROS${msg.filler ? ' (filler)' : msg.repeat ? ' (again)' : ''}: ${msg.text}`);
      if (!msg.filler) {
        linesSinceStep += 1;
        lineAt = Date.now();
      }
    } else if (msg.type === 'error') {
      console.log(`  ${stamp()}  Kairos error: ${msg.message}`);
      if (msg.message === '_inject_utterance disabled') problem = "That Kairos doesn't allow the test hook (KAIROS_ALLOW_INJECT=1).";
    }
  });
  ws.on('close', () => {
    problem ??= 'Kairos closed the connection.';
  });

  ws.send(JSON.stringify({ type: 'start', sample_rate: 16000, client: 'replay', eval: true, replay_of: original.meta.run }));
  if (!(await until(() => run !== null, 15_000))) throw new Error("Kairos didn't start recording the replay.");
  const afterKairos = steps.filter((s) => s.waitForLines).length;
  console.log(`Replaying ${original.meta.run} into run ${run}: ${steps.length} steps, ${afterKairos} of them after Kairos spoke.`);

  let sentAt = Date.now();
  for (const step of steps) {
    let from = sentAt;
    if (step.waitForLines) {
      if (await until(() => linesSinceStep >= step.waitForLines, LINE_WAIT_MS)) from = lineAt;
      else console.log(`  ${stamp()}  (Kairos hasn't spoken as it did in the original; going on without it)`);
    }
    const wait = from + step.gap * 1000 - Date.now();
    if (wait > 0) await sleep(wait);
    if (problem) throw new Error(problem);
    ws.send(JSON.stringify(step.msg));
    sentAt = Date.now();
    linesSinceStep = 0;
    console.log(`  ${stamp()}  ${step.label}`);
  }
  const lastSent = sentAt;
  const settled = await until(
    () => state !== 'thinking' && state !== 'speaking' && Date.now() - Math.max(stateSince, lastSent) >= SETTLE_MS,
    MAX_SETTLE_MS,
  );
  if (!settled) console.log(`Kairos was still ${state} ${MAX_SETTLE_MS / 1000} s after the last step; ending the replay anyway.`);
  if (problem) throw new Error(problem);
  ws.send(JSON.stringify({ type: 'end_eval' }));
  await until(() => !recording, 5000);
  ws.close();
  return run!;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const original = loadRun(opts.run);
  if (original.meta.privacy?.text_recorded === false) {
    throw new Error(`Run ${original.meta.run} was recorded without what people said (KAIROS_RECORD_TEXT=0), so it can't be replayed.`);
  }
  if (!planSteps(original.events, 1, Infinity).length) throw new Error(`Run ${original.meta.run} has nothing to replay.`);

  let kairos: { url: string; child: ChildProcess } | null = null;
  const stopKairos = () => kairos?.child.kill();
  process.once('SIGINT', () => {
    stopKairos();
    process.exit(130);
  });
  let run: string;
  try {
    if (!opts.server) kairos = await startKairos({ ...nameOf(original.meta), ...opts.env });
    else if (Object.keys(opts.env).length) console.log('--env is ignored with --server: that Kairos keeps its own settings.');
    run = await replay(opts, original, opts.server ?? kairos!.url);
  } finally {
    stopKairos();
  }

  const metaPath = path.join(evalDir(), run, 'meta.json');
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as RunMeta;
    meta.replay = {
      of: original.meta.run,
      speed: opts.speed,
      max_gap: Number.isFinite(opts.maxGap) ? opts.maxGap : null,
      env: opts.server ? {} : opts.env,
      server: opts.server ?? 'started for the replay',
    };
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  } catch {
    console.log(`(The replay's run isn't in ${evalDir()}, so it can't be compared here.)`);
    return;
  }
  console.log(`\n${compareRuns(original.meta.run, run)}`);
}

main().catch((err) => {
  console.error(`Replay failed: ${(err as Error).message}`);
  process.exit(1);
});
