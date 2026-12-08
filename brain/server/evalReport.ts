/**
 * What happened in an evaluation run (evalRecorder.ts), and two runs side by
 * side: what Kairos heard, decided and said, and when its lines played if the
 * client reported that (the bridge does, for Jibo). Used by `npm run eval:compare`
 * and at the end of `npm run eval:replay`.
 */

import { readdirSync } from 'node:fs';
import { evalDir, loadRun, RUN_ID_RE, type RunMeta } from './evalRecorder.js';
import { addUse, totalUse, type UsageByModel } from './usage.js';

/** About how fast a line is spoken, to turn words into seconds. */
const WORDS_PER_SECOND = 2.5;
/** Hand raises turned down by less than this count as near misses. */
const NEAR_MISS = 0.1;
/** The voices the bridge reports playing a line in. */
const VOICES: Record<string, string> = { griffin: "Jibo's voice", elevenlabs: "Kairos's voice" };

/** A line Kairos sent, and when the client played it, from its playback reports. Seconds since the epoch. */
interface Sent {
  at: number;
  filler: boolean;
  start?: number;
  end?: number;
  stopped?: boolean;
  voice?: string;
}

interface Line {
  at: number;
  kind: string;
  text: string;
  words: number;
  sent?: Sent;
}

export interface RunSummary {
  meta: RunMeta;
  minutes: number;
  heard: number;
  decisions: number;
  busy: number;
  raises: number;
  updates: number;
  gated: number;
  nearMisses: number;
  /** Silent nods, and moves held back by each condition rule (docs/conditions.md). */
  acknowledged: number;
  heldBack: Map<string, number>;
  dropped: number;
  calls: Map<string, number>;
  critiqued: number;
  revised: number;
  lines: Line[];
  fillers: number;
  /** Whether the client reported when Kairos's lines played. */
  playback: boolean;
  /** Seconds from each call-on to the first sound after it (a filler, perhaps), and to its answer. */
  toFirstSound: number[];
  toAnswer: number[];
  /** Language-model calls and tokens by model (usage.ts). Empty for runs recorded before they were counted. */
  used: UsageByModel;
}

export function mmss(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function summarizeRun(run: string): RunSummary {
  const { meta, events } = loadRun(run);
  const t0 = events[0]?.t ?? 0;
  const s: RunSummary = {
    meta,
    minutes: ((events.at(-1)?.t ?? t0) - t0) / 60,
    heard: 0,
    decisions: 0,
    busy: 0,
    raises: 0,
    updates: 0,
    gated: 0,
    nearMisses: 0,
    acknowledged: 0,
    heldBack: new Map(),
    dropped: 0,
    calls: new Map(),
    critiqued: 0,
    revised: 0,
    lines: [],
    fillers: 0,
    playback: false,
    toFirstSound: [],
    toAnswer: [],
    used: {},
  };
  /** Kairos's lines by session and line_id, since each session numbers its own. */
  const sent = new Map<string, Sent>();
  const calls: { at: number; repeat: boolean }[] = [];
  let unsent: Line | null = null;
  for (const e of events) {
    const m = e.msg;
    if (e.type === '_usage') {
      addUse(s.used, m.models);
      continue;
    }
    if (e.dir === 'out') {
      if (e.type === 'utterance') s.heard += 1;
      else if (e.type === 'hand_raised_dropped') s.dropped += 1;
      else if (e.type === 'agent_utterance') {
        const line: Sent = { at: e.t, filler: Boolean(m.filler) };
        if (m.line_id !== undefined) sent.set(`${e.session}:${m.line_id}`, line);
        if (m.filler) s.fillers += 1;
        else {
          // A run kept without text (KAIROS_RECORD_TEXT=0) can only match by order.
          if (unsent && (unsent.text === m.text || m.text === undefined)) unsent.sent = line;
          unsent = null;
        }
      }
    } else if (e.type === 'playback') {
      const line = sent.get(`${e.session}:${m.line_id}`);
      if (!line) continue;
      s.playback = true;
      const at = typeof m.client_t === 'number' ? m.client_t / 1000 : e.t;
      if (m.state === 'start') {
        line.start = at;
        if (typeof m.voice === 'string') line.voice = m.voice;
      } else {
        line.end = at;
        line.stopped = m.state === 'stopped';
      }
    } else if (e.type === '_eval.sense') {
      if (m.reason === 'queued for later' || m.reason === 'session aborted') {
        s.busy += 1;
        continue;
      }
      s.decisions += 1;
      if (m.action === 'acknowledge') s.acknowledged += 1;
      if (typeof m.blocked_by === 'string') s.heldBack.set(m.blocked_by, (s.heldBack.get(m.blocked_by) ?? 0) + 1);
      if (m.action === 'raise' || m.action === 'replace') s.raises += 1;
      if (m.action === 'update') s.updates += 1;
      if (m.gated_from) {
        s.gated += 1;
        if (typeof m.confidence === 'number' && typeof m.threshold === 'number' && m.threshold - m.confidence <= NEAR_MISS) {
          s.nearMisses += 1;
        }
      }
    } else if (e.type === '_eval.call') {
      const source = m.source === 'wake_word' ? 'wake word' : String(m.source);
      const mode = m.mode === 'direct_question' ? 'answer' : String(m.mode);
      const key = `${source}, ${mode}`;
      s.calls.set(key, (s.calls.get(key) ?? 0) + 1);
      // Logged once the call is classified, `ms` after it came in.
      calls.push({ at: e.t - (Number(m.ms) || 0) / 1000, repeat: m.mode === 'repeat' });
    } else if (e.type === '_eval.critic') {
      s.critiqued += 1;
      if (m.verdict !== 'ship') s.revised += 1;
    } else if (e.type === '_eval.line') {
      const text = typeof m.text === 'string' ? m.text : '(text not recorded)';
      unsent = { at: e.t - t0, kind: String(m.kind), text, words: Number(m.words) || 0 };
      s.lines.push(unsent);
    }
  }

  // A call-on's lines are the ones sent before the next call-on or repeat.
  calls.sort((x, y) => x.at - y.at);
  const played = [...sent.values()].filter((line) => line.start !== undefined);
  calls.forEach((call, i) => {
    if (call.repeat) return;
    const until = calls[i + 1]?.at ?? Infinity;
    const answering = played.filter((line) => line.at >= call.at && line.at < until);
    const first = Math.min(...answering.map((line) => line.start!));
    const answer = Math.min(...answering.filter((line) => !line.filler).map((line) => line.start!));
    if (first < Infinity) s.toFirstSound.push(first - call.at);
    if (answer < Infinity) s.toAnswer.push(answer - call.at);
  });
  return s;
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** How long a line took to say: as played, if the client reported it, or estimated from its words. */
function timing(l: Line, playback: boolean): string {
  const estimate = `~${Math.round(l.words / WORDS_PER_SECOND)} s`;
  if (!playback) return estimate;
  const p = l.sent;
  if (p?.start === undefined) return `${estimate}, not played`;
  const voice = p.voice ? ` in ${VOICES[p.voice] ?? `the ${p.voice} voice`}` : '';
  const wait = `${(p.start - p.at).toFixed(1)} s after it was sent`;
  if (p.end === undefined) return `started${voice} ${wait}`;
  return `${p.stopped ? 'cut off after' : 'played'} ${(p.end - p.start).toFixed(1)} s${voice}, starting ${wait}`;
}

/** The table's playback rows for one run: lines played and cut off, and the median waits. */
function playbackColumn(s: RunSummary): string[] {
  if (!s.playback) return ['-', '-', '-', '-', '-'];
  const secs = (xs: number[]) => {
    const m = median(xs);
    return m === null ? '-' : `${m.toFixed(1)} s`;
  };
  const played = s.lines.flatMap((l) => (l.sent?.start === undefined ? [] : [l.sent]));
  return [
    String(played.length),
    String(played.filter((p) => p.stopped).length),
    secs(played.map((p) => p.start! - p.at)),
    secs(s.toFirstSound),
    secs(s.toAnswer),
  ];
}

function describe(s: RunSummary): string {
  const clients = [...new Set(s.meta.sessions.map((x) => x.client))].join(', ') || 'no sessions';
  const replay = s.meta.replay
    ? `, a replay of ${s.meta.replay.of} at ${s.meta.replay.speed}x speed`
    : s.meta.replay_of ? `, a replay of ${s.meta.replay_of}` : '';
  return `${s.meta.run} (${clients}${replay}; ${s.minutes.toFixed(1)} min; commit ${s.meta.commit ?? 'unknown'})`;
}

function wordStats(lines: Line[]): { average: string; most: number } {
  const spoken = lines.filter((l) => l.kind !== 'repeat');
  if (!spoken.length) return { average: '-', most: 0 };
  const total = spoken.reduce((n, l) => n + l.words, 0);
  return { average: (total / spoken.length).toFixed(1), most: Math.max(...spoken.map((l) => l.words)) };
}

function flatten(obj: Record<string, unknown> | undefined, prefix = ''): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(flat, flatten(v as Record<string, unknown>, `${prefix}${k}.`));
    else flat[`${prefix}${k}`] = JSON.stringify(v);
  }
  return flat;
}

/** Rows for silent nods and the moves each condition rule held back, when either run had any. */
function conditionRuleRows(a: RunSummary, b: RunSummary): [string, number, number][] {
  const rows: [string, number, number][] = [];
  if (a.acknowledged || b.acknowledged) rows.push(['  silent nods (acknowledge)', a.acknowledged, b.acknowledged]);
  for (const rule of [...new Set([...a.heldBack.keys(), ...b.heldBack.keys()])].sort()) {
    rows.push([`  held back by the ${rule} rule`, a.heldBack.get(rule) ?? 0, b.heldBack.get(rule) ?? 0]);
  }
  return rows;
}

/** A plain-text report of two runs: counts side by side, then every line Kairos said. */
export function compareRuns(runA: string, runB: string): string {
  const a = summarizeRun(runA);
  const b = summarizeRun(runB);
  const total = (calls: Map<string, number>) => [...calls.values()].reduce((n, c) => n + c, 0);
  const wa = wordStats(a.lines);
  const wb = wordStats(b.lines);
  const rows: [string, string | number, string | number][] = [
    ['Lines heard', a.heard, b.heard],
    ['Sense-making decisions', a.decisions, b.decisions],
    ['  skipped while busy', a.busy, b.busy],
    ['  hands raised', a.raises, b.raises],
    ['  thoughts updated', a.updates, b.updates],
    ['  turned down by the threshold', a.gated, b.gated],
    [`  near misses (within ${NEAR_MISS})`, a.nearMisses, b.nearMisses],
    ...conditionRuleRows(a, b),
    ['  hands dropped, never called on', a.dropped, b.dropped],
    ['Call-ons', total(a.calls), total(b.calls)],
  ];
  for (const key of [...new Set([...a.calls.keys(), ...b.calls.keys()])].sort()) {
    rows.push([`  ${key}`, a.calls.get(key) ?? 0, b.calls.get(key) ?? 0]);
  }
  rows.push(
    ['Critic rewrites', `${a.revised} of ${a.critiqued}`, `${b.revised} of ${b.critiqued}`],
    ["Kairos's lines", a.lines.length, b.lines.length],
    ['  average words', wa.average, wb.average],
    ['  most words', wa.most, wb.most],
    ['Fillers', a.fillers, b.fillers],
  );
  const [ua, ub] = [totalUse(a.used), totalUse(b.used)];
  if (ua.calls || ub.calls) {
    rows.push(
      ['Language-model calls', ua.calls, ub.calls],
      ['  tokens in', ua.input_tokens.toLocaleString('en-US'), ub.input_tokens.toLocaleString('en-US')],
      ['  tokens out', ua.output_tokens.toLocaleString('en-US'), ub.output_tokens.toLocaleString('en-US')],
    );
  }
  if (a.playback || b.playback) {
    const pa = playbackColumn(a);
    const pb = playbackColumn(b);
    ["Kairos's lines played", '  cut off', '  sent to sound, median', 'Call-on to first sound, median', 'Call-on to the answer, median']
      .forEach((label, i) => rows.push([label, pa[i], pb[i]]));
  }
  const width = Math.max(...rows.map(([label]) => label.length));
  const out = [`A: ${describe(a)}`, `B: ${describe(b)}`, '', `${''.padEnd(width)}  ${'A'.padStart(9)}  ${'B'.padStart(9)}`];
  for (const [label, va, vb] of rows) out.push(`${label.padEnd(width)}  ${String(va).padStart(9)}  ${String(vb).padStart(9)}`);

  out.push('', "Kairos's lines, by time from the start of each run:");
  const lines = [
    ...a.lines.map((l) => ({ ...l, run: 'A', playback: a.playback })),
    ...b.lines.map((l) => ({ ...l, run: 'B', playback: b.playback })),
  ].sort((x, y) => x.at - y.at);
  for (const l of lines) {
    out.push(`  ${l.run} ${mmss(l.at).padStart(5)}  ${l.kind}, ${l.words} words (${timing(l, l.playback)}): ${l.text}`);
  }
  if (!lines.length) out.push('  (none)');

  const fa = flatten(a.meta.settings);
  const fb = flatten(b.meta.settings);
  const diffs = [...new Set([...Object.keys(fa), ...Object.keys(fb)])]
    .sort()
    .filter((k) => fa[k] !== fb[k])
    .map((k) => `  ${k}: ${fa[k] ?? '(unset)'} -> ${fb[k] ?? '(unset)'}`);
  out.push('', diffs.length ? 'Settings that differ:' : 'Same settings.', ...diffs);
  return out.join('\n');
}

/** One line per recorded run, oldest first. */
export function listRuns(): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(evalDir()).filter((n) => RUN_ID_RE.test(n)).sort();
  } catch {
    return [];
  }
  return names.map((name) => {
    try {
      const s = summarizeRun(name);
      return `${describe(s)}: ${s.heard} line${s.heard === 1 ? '' : 's'} heard, Kairos said ${s.lines.length}`;
    } catch {
      return `${name} (unreadable)`;
    }
  });
}
