/**
 * Evaluation runs: an opt-in record of live sessions, for replaying them with
 * other settings (scripts/evalReplay.ts) and comparing what Kairos did
 * (scripts/evalCompare.ts).
 *
 * A run is a folder under data/eval-runs/ (KAIROS_EVAL_DIR moves it) holding:
 *   - meta.json: the run id, start and end times, its sessions, the conditions
 *     they reported (with their condition settings), the settings at the start
 *     (with `condition`, the condition settings in force) and the git commit.
 *   - events.jsonl: one line per event, {t, run, session, dir, type, msg}.
 *     `in` and `out` are the JSON messages a session received and sent. Audio
 *     is never stored, only its byte count every 10 s. `internal` lines are
 *     `_eval.*` events from inside the server.
 * Nothing is written for a session that didn't turn evaluation on. Everything that is
 * written goes through recordPrivacy.ts first: speaker labels become pseudonyms (P1,
 * P2, ...), names in KAIROS_REDACT_NAMES are redacted, and KAIROS_RECORD_TEXT=0 keeps
 * only timing and decisions.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { RecordingPrivacy, privacySettings, type RunPrivacy } from './recordPrivacy.js';
import { addUse, type ModelUse, type UsageByModel } from './usage.js';

/** Read when used, since scripts load .env after their imports run. Empty counts as unset. */
export function evalDir(): string {
  return path.resolve(
    process.env.KAIROS_EVAL_DIR?.trim() || path.join(process.env.DATA_DIR?.trim() || path.join(process.cwd(), 'data'), 'eval-runs'),
  );
}
/** Run ids are the local start time, plus -2, -3... if two runs start in the same second. */
export const RUN_ID_RE = /^\d{4}-\d{2}-\d{2}_\d{6}(?:-\d+)?$/;
const AUDIO_SUMMARY_MS = 10_000;
/** A run closes this long after its last session leaves, unless one comes back. */
const IDLE_CLOSE_MS = (Number(process.env.KAIROS_EVAL_IDLE_MIN) || 10) * 60_000;

export type EventDir = 'in' | 'out' | 'internal';

export interface RunMeta {
  run: string;
  started_at: string;
  ended_at: string | null;
  replay_of: string | null;
  /** How scripts/evalReplay.ts replayed it. */
  replay?: { of: string; speed: number; max_gap: number | null; env: Record<string, string>; server: string };
  commit: string | null;
  /** How the run was written (recordPrivacy.ts). */
  privacy?: RunPrivacy;
  settings: Record<string, unknown>;
  sessions: { session: string; client: string; started_at: string; ended_at: string | null }[];
  /** Each `condition` a session reported, with the condition settings in force after it (docs/conditions.md). */
  conditions: {
    at: string;
    session: string;
    body: string | null;
    jibo: string | null;
    voice: string | null;
    settings?: Record<string, unknown>;
  }[];
}

export interface RunEvent {
  t: number;
  run: string;
  session: string;
  dir: EventDir;
  type: string;
  msg: Record<string, unknown>;
}

function runIdNow(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

let commit: string | null | undefined;
function gitCommit(): string | null {
  if (commit === undefined) {
    try {
      commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim() || null;
    } catch {
      commit = null;
    }
  }
  return commit;
}

class EvalRun {
  closed = false;
  private sessions = new Set<string>();
  private closeTimer: NodeJS.Timeout | null = null;

  /** Pseudonyms and redaction for everything written, for as long as the run is open. */
  private readonly privacy: RecordingPrivacy;

  constructor(readonly id: string, readonly dir: string, readonly meta: RunMeta) {
    this.privacy = new RecordingPrivacy(privacySettings(), meta.privacy?.pseudonyms ?? 0);
  }

  append(session: string, dir: EventDir, type: string, msg: Record<string, unknown>): void {
    const event: RunEvent = { t: Date.now() / 1000, run: this.id, session, dir, type, msg: this.privacy.event(msg) };
    try {
      appendFileSync(path.join(this.dir, 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf8');
    } catch (err) {
      console.error(`[Eval] couldn't write to run ${this.id}:`, err);
    }
  }

  saveMeta(): void {
    try {
      writeFileSync(path.join(this.dir, 'meta.json'), `${JSON.stringify(this.privacy.meta(this.meta), null, 2)}\n`, 'utf8');
    } catch (err) {
      console.error(`[Eval] couldn't save run ${this.id}:`, err);
    }
  }

  join(client: string): string {
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
    const session = `s${this.meta.sessions.length + 1}`;
    this.sessions.add(session);
    this.meta.sessions.push({ session, client, started_at: new Date().toISOString(), ended_at: null });
    this.meta.ended_at = null;
    this.saveMeta();
    return session;
  }

  leave(session: string): void {
    const entry = this.meta.sessions.find((s) => s.session === session);
    if (entry && !entry.ended_at) entry.ended_at = new Date().toISOString();
    this.sessions.delete(session);
    this.saveMeta();
    if (this.sessions.size === 0 && !this.closeTimer) {
      this.closeTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
      this.closeTimer.unref();
    }
  }

  close(): void {
    if (this.closed) return;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = null;
    this.closed = true;
    try {
      this.privacy.rewrite(path.join(this.dir, 'events.jsonl'));
    } catch (err) {
      console.error(`[Eval] couldn't redact run ${this.id} again:`, err);
    }
    const now = new Date().toISOString();
    for (const s of this.meta.sessions) s.ended_at ??= now;
    this.meta.ended_at = now;
    this.saveMeta();
    openRuns.delete(this.id);
    console.log(`[Eval] run ${this.id} closed`);
  }
}

const openRuns = new Map<string, EvalRun>();
process.once('exit', () => {
  for (const run of [...openRuns.values()]) run.close();
});

/** The run named `resume` if it's open or on disk, otherwise a new run. */
function openRun(resume: string | null, replayOf: string | null, settings: Record<string, unknown>): EvalRun {
  if (resume && RUN_ID_RE.test(resume)) {
    const open = openRuns.get(resume);
    if (open) return open;
    const dir = path.join(evalDir(), resume);
    try {
      const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')) as RunMeta;
      const run = new EvalRun(resume, dir, meta);
      openRuns.set(resume, run);
      console.log(`[Eval] continuing run ${resume}`);
      return run;
    } catch {
      console.warn(`[Eval] run ${resume} isn't on disk, so starting a new one`);
    }
  }
  const base = runIdNow();
  let id = base;
  for (let n = 2; existsSync(path.join(evalDir(), id)); n += 1) id = `${base}-${n}`;
  const dir = path.join(evalDir(), id);
  mkdirSync(dir, { recursive: true });
  const run = new EvalRun(id, dir, {
    run: id,
    started_at: new Date().toISOString(),
    ended_at: null,
    replay_of: replayOf && RUN_ID_RE.test(replayOf) ? replayOf : null,
    commit: gitCommit(),
    settings,
    sessions: [],
    conditions: [],
  });
  run.saveMeta();
  openRuns.set(id, run);
  console.log(`[Eval] recording run ${id} in ${dir}`);
  return run;
}

export interface EvalStartOptions {
  /** Who connected: "browser", "bridge" or "replay". */
  client: string;
  sampleRate: number;
  /** A run to continue, after a reconnect. */
  resume?: string | null;
  /** The run this one replays (scripts/evalReplay.ts). */
  replayOf?: string | null;
  settings: Record<string, unknown>;
}

/** One session's part in a run. Every method does nothing while evaluation is off. */
export class SessionRecorder {
  private run: EvalRun | null = null;
  private session = '';
  private sampleRate = 0;
  private audio = { in: 0, out: 0 };
  private audioTimer: NodeJS.Timeout | null = null;
  /** Model calls and tokens, and characters sent to the voice service, since the last `_usage` event. */
  private used: UsageByModel = {};
  private voiceCharacters = 0;

  get on(): boolean {
    return this.run !== null && !this.run.closed;
  }

  get runId(): string | null {
    return this.on ? this.run!.id : null;
  }

  start(opts: EvalStartOptions): void {
    if (this.on) return;
    this.run = openRun(opts.resume ?? null, opts.replayOf ?? null, opts.settings);
    this.session = this.run.join(opts.client);
    this.sampleRate = opts.sampleRate;
    this.audio = { in: 0, out: 0 };
    this.used = {};
    this.voiceCharacters = 0;
    this.audioTimer = setInterval(() => this.flushAudio(), AUDIO_SUMMARY_MS);
    this.audioTimer.unref();
  }

  /** Leave the run. It closes by itself once no session has been in it for a while. */
  stop(): void {
    if (!this.run) return;
    this.flushAudio();
    if (this.audioTimer) clearInterval(this.audioTimer);
    this.audioTimer = null;
    if (!this.run.closed) this.run.leave(this.session);
    this.run = null;
  }

  /** Close the run now. */
  end(): void {
    const run = this.run;
    this.stop();
    run?.close();
  }

  record(dir: 'in' | 'out', msg: Record<string, unknown>): void {
    if (this.on) this.run!.append(this.session, dir, String(msg.type ?? ''), msg);
  }

  event(type: string, data: Record<string, unknown>): void {
    if (this.on) this.run!.append(this.session, 'internal', type, data);
  }

  /** Keep a condition the session reported. Its settings also become `settings.condition`, the condition
   *  settings in force, which is what `eval:compare` lists when two runs differ. */
  condition(c: {
    body: string | null;
    jibo: string | null;
    voice: string | null;
    settings?: Record<string, unknown>;
  }): void {
    if (!this.on) return;
    this.run!.meta.conditions.push({ at: new Date().toISOString(), session: this.session, ...c });
    if (c.settings) this.run!.meta.settings.condition = c.settings;
    this.run!.saveMeta();
  }

  countAudio(dir: 'in' | 'out', bytes: number): void {
    if (this.on) this.audio[dir] += bytes;
  }

  /** One model call's tokens (usage.ts). They are written with the audio counts, as `_usage` events. */
  countUsage(model: string, use: ModelUse): void {
    if (this.on) addUse(this.used, { [model]: use });
  }

  /** Characters of a line sent to the voice service. */
  countVoice(characters: number): void {
    if (this.on) this.voiceCharacters += characters;
  }

  private flushAudio(): void {
    if (!this.on) return;
    if (this.audio.in) {
      this.run!.append(this.session, 'in', '_audio_in', { type: '_audio_in', bytes: this.audio.in, rate: this.sampleRate });
    }
    if (this.audio.out) {
      this.run!.append(this.session, 'out', '_audio_out', { type: '_audio_out', bytes: this.audio.out });
    }
    this.audio = { in: 0, out: 0 };
    if (Object.keys(this.used).length || this.voiceCharacters) {
      this.run!.append(this.session, 'internal', '_usage', {
        models: this.used,
        ...(this.voiceCharacters ? { voice_characters: this.voiceCharacters } : {}),
      });
    }
    this.used = {};
    this.voiceCharacters = 0;
  }
}

/** Read a run's metadata and events, for the replay and compare scripts. */
export function loadRun(idOrDir: string): { dir: string; meta: RunMeta; events: RunEvent[] } {
  const dir = RUN_ID_RE.test(idOrDir) ? path.join(evalDir(), idOrDir) : path.resolve(idOrDir);
  const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')) as RunMeta;
  let raw = '';
  try {
    raw = readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  } catch {
    // a run nobody spoke in has no events yet
  }
  const events = raw
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as RunEvent);
  return { dir, meta, events };
}
