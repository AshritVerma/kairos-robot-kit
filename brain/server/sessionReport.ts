/**
 * An after-class report of one recorded evaluation run (evalRecorder.ts): the
 * settings it ran under, a timeline of what Kairos did (each raised hand, how long
 * it waited and how it came down, the line it said, nods, and rules that held its
 * hand down), and a summary. Built from the messages the session sent and received,
 * plus the counts in evalReport.ts. Used by `npm run report`.
 */

import { loadRun, type RunEvent, type RunMeta } from './evalRecorder.js';
import { mmss, summarizeRun, type RunSummary } from './evalReport.js';
import { DEFAULT_NAME, resolveName } from './agentName.js';
import {
  addUse, describeModelUse, dollars, estimateCost, totalUse, type Prices, type UsageByModel,
} from './usage.js';

/** Contributions closer together than this are counted in the summary. */
export const DEFAULT_GAP_S = 90;

export interface SpokenLine {
  /** Seconds from the start of the run. */
  at: number;
  /** provocation (its own thought), answer (to a direct question) or repeat. */
  kind: string;
  /** null when the run kept no text (KAIROS_RECORD_TEXT=0). */
  text: string | null;
  words: number;
}

export interface Hand {
  session: string;
  at: number;
  hook: string | null;
  angle: string | null;
  /** The line it was raised after. */
  preview: string | null;
  /** Who said what it responded to (pseudonyms). */
  speakers: string[];
  /** Times it changed its thought while the hand was up. */
  changes: number;
  outcome: 'called_on' | 'dismissed' | 'lowered' | 'reset' | 'open';
  outcomeAt: number | null;
  /** How it was called on: "button" or "wake word". */
  via: string | null;
  /** What it said when called on. */
  line: SpokenLine | null;
}

export interface TimelineItem {
  at: number;
  session: string;
  event: string;
  detail: string;
}

export interface SessionReport {
  meta: RunMeta;
  counts: RunSummary;
  /** Settings of the conditions the run reported, in order (condition_ack, or else the condition messages). */
  conditions: Record<string, unknown>[];
  /** "server" or "client" for each session that said. */
  asr: string[];
  hands: Hand[];
  lines: SpokenLine[];
  acknowledgments: number;
  gates: Map<string, number>;
  timeline: TimelineItem[];
  gapSeconds: number;
  /** What the run used (usage.ts): language-model calls and tokens by model, characters sent to the voice
   *  service, and seconds of audio the brain's own speech recognition was sent. */
  used: { models: UsageByModel; voiceCharacters: number; asrSeconds: number };
  /** Prices to estimate the language models' cost with, if any were given. */
  prices: Prices;
  summary: {
    contributions: number;
    byKind: Map<string, number>;
    raised: number;
    calledOn: number;
    medianWait: number | null;
    dismissed: number;
    shareDismissed: number | null;
    lowered: number;
    stillUp: number;
    withinGap: number;
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clip(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function quoteOrMissing(text: string | null): string {
  return text === null ? '(text not recorded)' : `"${text}"`;
}

/** A gate event's detail, said briefly: {since_last_s: 45} is "since last: 45 s". */
function describeDetail(detail: unknown): string {
  if (!detail || typeof detail !== 'object') return '';
  return Object.entries(detail as Record<string, unknown>)
    .map(([k, v]) => {
      const seconds = /_s$/.test(k);
      const shown = typeof v === 'number' ? String(Math.round(v * 10) / 10) : typeof v === 'object' ? JSON.stringify(v) : String(v);
      return `${k.replace(/_s$/, '').replace(/_/g, ' ')}: ${shown}${seconds ? ' s' : ''}`;
    })
    .join(', ');
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Build the report for a run id (or a run folder). */
export function buildSessionReport(run: string, gapSeconds = DEFAULT_GAP_S, prices: Prices = {}): SessionReport {
  const { meta, events: raw } = loadRun(run);
  const counts = summarizeRun(run);
  const events = [...raw].sort((a, b) => a.t - b.t);
  const t0 = events[0]?.t ?? 0;
  const rel = (t: number) => Math.max(0, t - t0);
  const useEvalLines = events.some((e) => e.type === '_eval.line');
  const hasAcks = events.some((e) => e.type === 'condition_ack');

  const hands: Hand[] = [];
  const lines: SpokenLine[] = [];
  const timeline: TimelineItem[] = [];
  const conditions: Record<string, unknown>[] = [];
  /** The last condition message per session, for the body and voice its acknowledgment leaves out. */
  const lastCondition = new Map<string, Record<string, unknown>>();
  const asr: string[] = [];
  /** Who recognized speech in each session, for counting the audio the brain's recognition was sent. */
  const asrOf = new Map<string, string>();
  const used: SessionReport['used'] = { models: {}, voiceCharacters: 0, asrSeconds: 0 };
  const gates = new Map<string, number>();
  let acknowledgments = 0;
  /** The hand that is up, per session. */
  const up = new Map<string, Hand>();
  /** A call-on whose line hasn't come yet, per session. */
  const calls = new Map<string, { at: number; hand: Hand | null; fromButton: boolean }>();
  const item = (e: RunEvent, at: number, event: string, detail = '') => timeline.push({ at, session: e.session, event, detail });

  const closeHand = (e: RunEvent, at: number, outcome: Hand['outcome'], via: string | null = null): Hand | null => {
    const hand = up.get(e.session);
    if (!hand) return null;
    up.delete(e.session);
    hand.outcome = outcome;
    hand.outcomeAt = at;
    hand.via = via;
    return hand;
  };

  const call = (e: RunEvent, at: number, via: string, mode: string | null) => {
    const hand = closeHand(e, at, 'called_on', via);
    if (hand) {
      item(e, at, `Called on (${via}) after waiting ${mmss(at - hand.at)}`);
    } else if (mode === 'direct_question') {
      item(e, at, `Asked directly (${via})`, 'no hand was up');
    } else {
      item(e, at, `Called on (${via})`, 'no hand was up');
    }
    calls.set(e.session, { at, hand, fromButton: via === 'button' });
  };

  for (const e of events) {
    const m = e.msg ?? {};
    const at = rel(e.t);
    if (e.type === '_usage') {
      addUse(used.models, m.models);
      if (typeof m.voice_characters === 'number' && m.voice_characters > 0) used.voiceCharacters += m.voice_characters;
    } else if (e.type === '_audio_in') {
      const bytes = Number(m.bytes);
      const rate = Number(m.rate);
      if (asrOf.get(e.session) === 'server' && bytes > 0 && rate > 0) used.asrSeconds += bytes / (2 * rate);
    } else if (e.dir === 'in' && e.type === 'start') {
      asr.push(m.asr === 'client' ? 'client' : 'server');
      asrOf.set(e.session, m.asr === 'client' ? 'client' : 'server');
    } else if (e.dir === 'in' && e.type === 'condition') {
      lastCondition.set(e.session, m);
      if (!hasAcks) conditions.push(Object.fromEntries(Object.entries(m).filter(([k]) => k !== 'type')));
    } else if (e.dir === 'out' && e.type === 'condition_ack') {
      const settings = m.settings && typeof m.settings === 'object' ? (m.settings as Record<string, unknown>) : {};
      // The acknowledgment carries the settings; the body and voice come from the condition it answers.
      const asked = lastCondition.get(e.session) ?? {};
      const body = Object.fromEntries(['body', 'voice'].filter((k) => asked[k] !== undefined).map((k) => [k, asked[k]]));
      conditions.push({ ...body, ...settings });
      const label = str(settings.label);
      item(e, at, 'Condition set', label ? `"${label}"` : '');
    } else if (e.dir === 'out' && e.type === 'thread') {
      const current = up.get(e.session);
      if (current) {
        current.changes += 1;
        item(e, at, 'Changed its thought', [str(m.angle), str(m.hook) && `"${str(m.hook)}"`].filter(Boolean).join(': '));
        continue;
      }
      const trigger = (m.trigger && typeof m.trigger === 'object' ? m.trigger : {}) as { speakers?: unknown };
      const hand: Hand = {
        session: e.session,
        at,
        hook: str(m.hook),
        angle: str(m.angle),
        preview: str(m.preview),
        speakers: Array.isArray(trigger.speakers) ? trigger.speakers.map(String) : [],
        changes: 0,
        outcome: 'open',
        outcomeAt: null,
        via: null,
        line: null,
      };
      up.set(e.session, hand);
      hands.push(hand);
      const parts = [
        hand.angle && hand.hook ? `${hand.angle}: "${hand.hook}"` : hand.angle ?? (hand.hook ? `"${hand.hook}"` : ''),
        hand.preview ? `after "${clip(hand.preview, 100)}"` : '',
      ].filter(Boolean);
      item(e, at, 'Raised its hand', parts.join(', '));
    } else if (e.dir === 'in' && e.type === 'call_on') {
      call(e, at, 'button', null);
    } else if (e.type === '_eval.call') {
      const via = m.source === 'wake_word' ? 'wake word' : String(m.source ?? 'button');
      const mode = str(m.mode);
      if (mode === 'repeat') {
        item(e, at, `Asked to say that again (${via})`);
        continue;
      }
      const pending = calls.get(e.session);
      // A button call-on was already counted when it came in; this only says what kind of answer it got.
      if (via === 'button' && pending?.fromButton && !pending.hand && mode === 'direct_question') {
        for (let i = timeline.length - 1; i >= 0; i -= 1) {
          if (timeline[i].session === e.session && timeline[i].event === 'Called on (button)') {
            timeline[i] = { ...timeline[i], event: 'Asked directly (button)' };
            break;
          }
        }
        continue;
      }
      if (via === 'button' && pending?.fromButton) continue;
      call(e, rel(e.t - (Number(m.ms) || 0) / 1000), via, mode);
    } else if (e.dir === 'in' && e.type === 'dismiss') {
      const hand = closeHand(e, at, 'dismissed');
      if (hand) item(e, at, `Dismissed after waiting ${mmss(at - hand.at)}`);
      else if (calls.has(e.session)) {
        calls.delete(e.session);
        item(e, at, 'Dismissed while it was answering');
      } else item(e, at, 'Dismissed', 'no hand was up');
    } else if (e.dir === 'out' && e.type === 'hand_raised_dropped') {
      const hand = closeHand(e, at, 'lowered');
      if (hand) item(e, at, `Lowered its hand after ${mmss(at - hand.at)}`, 'nobody called on it');
    } else if (e.dir === 'out' && e.type === 'session_reset') {
      closeHand(e, at, 'reset');
    } else if (e.dir === 'out' && e.type === 'acknowledge') {
      acknowledgments += 1;
      const reason = str(m.reason);
      item(e, at, 'Nodded instead of speaking', [str(m.utterance_id) && `to ${str(m.utterance_id)}`, reason].filter(Boolean).join(': '));
    } else if (e.dir === 'out' && e.type === 'gate') {
      const rule = str(m.rule) ?? 'rule';
      gates.set(rule, (gates.get(rule) ?? 0) + 1);
      item(e, at, `A rule held its hand down (${rule})`, describeDetail(m.detail));
    } else if (
      (useEvalLines && e.type === '_eval.line') ||
      (!useEvalLines && e.dir === 'out' && e.type === 'agent_utterance' && !m.filler)
    ) {
      const kind = useEvalLines ? String(m.kind ?? 'line') : m.repeat ? 'repeat' : 'provocation';
      const text = typeof m.text === 'string' ? m.text : null;
      const words = Number(m.words) || (text ? text.split(/\s+/).filter(Boolean).length : 0);
      const line: SpokenLine = { at, kind, text, words };
      lines.push(line);
      if (kind === 'repeat') {
        item(e, at, 'Said its last line again');
        continue;
      }
      const pending = calls.get(e.session);
      calls.delete(e.session);
      if (pending?.hand) pending.hand.line = line;
      item(e, at, kind === 'answer' ? `Answered (${plural(words, 'word')})` : `Said (${plural(words, 'word')})`, quoteOrMissing(text));
    }
  }
  // A recording started mid-session has the condition only in its metadata.
  if (!conditions.length) {
    for (const c of meta.conditions ?? []) {
      conditions.push(Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'at' && k !== 'session')));
    }
  }
  const end = events.length ? rel(events[events.length - 1].t) : 0;
  for (const hand of up.values()) {
    timeline.push({ at: end, session: hand.session, event: 'Its hand was still up when the recording ended', detail: '' });
  }

  const contributions = lines.filter((l) => l.kind !== 'repeat');
  const byKind = new Map<string, number>();
  for (const l of contributions) byKind.set(l.kind, (byKind.get(l.kind) ?? 0) + 1);
  const calledOn = hands.filter((h) => h.outcome === 'called_on');
  const dismissed = hands.filter((h) => h.outcome === 'dismissed').length;
  let withinGap = 0;
  for (let i = 1; i < contributions.length; i += 1) {
    if (contributions[i].at - contributions[i - 1].at < gapSeconds) withinGap += 1;
  }
  timeline.sort((a, b) => a.at - b.at);

  return {
    meta,
    counts,
    conditions,
    asr,
    hands,
    lines,
    acknowledgments,
    gates,
    timeline,
    gapSeconds,
    used,
    prices,
    summary: {
      contributions: contributions.length,
      byKind,
      raised: hands.length,
      calledOn: calledOn.length,
      medianWait: median(calledOn.map((h) => (h.outcomeAt ?? h.at) - h.at)),
      dismissed,
      shareDismissed: hands.length ? dismissed / hands.length : null,
      lowered: hands.filter((h) => h.outcome === 'lowered').length,
      stillUp: hands.filter((h) => h.outcome === 'open').length,
      withinGap,
    },
  };
}

// ── Rendering ─────────────────────────────────────────────────────

const SETTING_NAMES: Record<string, string> = {
  label: 'Condition',
  body: 'Body',
  voice: 'Voice',
  body_description: 'Body description',
  jibo: 'Robot',
  acknowledge: 'Silent nods',
  disclosure_policy: 'Personal disclosures',
  timing_gate: 'Minimum gap enforced',
  min_gap_s: 'Minimum gap (s)',
  raise_threshold: 'Raise threshold',
  language: 'Language',
  balance: 'Favour quieter voices',
  friction_moves: 'Friction moves',
};

const sentenceCase = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** How many contributions of a kind, in words. */
function kindCount(kind: string, n: number): string {
  if (kind === 'provocation' || kind === 'contribution') return `${n} of its own`;
  if (kind === 'answer') return `${n} ${n === 1 ? 'answer' : 'answers'} to a direct question`;
  return `${n} ${kind}`;
}

function value(v: unknown): string {
  if (v === null || v === undefined || v === '') return '-';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function percent(share: number | null): string {
  return share === null ? '-' : `${Math.round(share * 100)}%`;
}

/** The report's sections as plain data, shared by the Markdown and HTML renderers. */
function sections(r: SessionReport) {
  const s = r.summary;
  const clients = [...new Set(r.meta.sessions.map((x) => x.client))].join(', ') || 'no sessions';
  const started = new Date(r.meta.started_at);
  const when = Number.isNaN(started.getTime())
    ? r.meta.started_at
    : `${started.getFullYear()}-${String(started.getMonth() + 1).padStart(2, '0')}-${String(started.getDate()).padStart(2, '0')} ` +
      `${String(started.getHours()).padStart(2, '0')}:${String(started.getMinutes()).padStart(2, '0')}`;
  const intro = [
    `Recorded ${when}, ${r.counts.minutes.toFixed(1)} min, ${plural(r.meta.sessions.length, 'session')} (${clients}).`,
    r.meta.replay_of ? `A replay of run ${r.meta.replay_of}.` : '',
    r.meta.privacy && !r.meta.privacy.text_recorded ? 'This run kept timing and decisions only, not what was said.' : '',
    r.meta.privacy ? 'Speakers appear under pseudonyms (P1, P2, ...).' : '',
  ].filter(Boolean).join(' ');

  const settings: [string, string][] = [];
  r.conditions.forEach((c, i) => {
    const prefix = r.conditions.length > 1 ? `Condition ${i + 1}: ` : '';
    for (const [k, v] of Object.entries(c)) {
      if (k === 'at' || k === 'session' || v === null || v === undefined) continue;
      settings.push([`${prefix}${SETTING_NAMES[k] ?? sentenceCase(k.replace(/_/g, ' '))}`, value(v)]);
    }
  });
  const run = r.meta.settings ?? {};
  const env = (run.env && typeof run.env === 'object' ? run.env : {}) as Record<string, unknown>;
  if (!r.conditions.some((c) => 'raise_threshold' in c) && run.raise_threshold !== undefined) {
    settings.push(['Raise threshold', value(run.raise_threshold)]);
  }
  if (r.asr.length) {
    const kinds = [...new Set(r.asr)];
    settings.push(['Speech recognition', kinds.map((k) => (k === 'client' ? 'on the client' : 'in the brain')).join(', ')]);
  }
  // What the participant was called in this run (its KAIROS_NAME then, whatever the brain is called now).
  const name = resolveName(typeof env.KAIROS_NAME === 'string' ? env.KAIROS_NAME : '');
  if (name !== DEFAULT_NAME) settings.push(['Name', name]);
  settings.push(['Language models', value(env.KAIROS_LLM_PROVIDER ?? 'anthropic')]);
  if (run.fast_model !== undefined) settings.push(['Fast model', value(run.fast_model)]);
  if (run.speech_model !== undefined) settings.push(['Speech model', value(run.speech_model)]);
  if (run.critic !== undefined) settings.push(['Self-critique', value(run.critic)]);
  if (r.meta.commit) settings.push(['Code version', r.meta.commit]);

  const kinds = [...s.byKind.entries()].map(([k, n]) => kindCount(k, n)).join(', ');
  const summary: [string, string][] = [
    ['Contributions', `${s.contributions}${kinds ? ` (${kinds})` : ''}`],
    ['Hands raised', String(s.raised)],
    ['  called on', s.raised ? `${s.calledOn}` : '-'],
    ['  median wait before being called on', s.medianWait === null ? '-' : mmss(s.medianWait)],
    ['  dismissed', s.raised ? `${s.dismissed} (${percent(s.shareDismissed)} of hands raised)` : '-'],
    ['  lowered with nobody calling on it', s.raised ? String(s.lowered) : '-'],
    [`Contributions within ${r.gapSeconds} s of the previous one`, s.contributions > 1 ? `${s.withinGap} of ${s.contributions - 1}` : '-'],
    ['Silent nods', String(r.acknowledgments)],
    ['Rules that held its hand down', r.gates.size ? [...r.gates.entries()].map(([k, n]) => `${k} ${n}`).join(', ') : '0'],
    ['Lines heard', String(r.counts.heard)],
    ['Decisions to stay quiet or raise', `${r.counts.decisions} (${r.counts.gated} raises turned down by the threshold)`],
  ];
  if (s.stillUp) summary.splice(6, 0, ['  still up when the recording ended', String(s.stillUp)]);
  return { intro, settings, summary, name, used: usedRows(r) };
}

/** What the run used, as rows: each model's calls and tokens, the paid speech services, and a cost at given prices. */
function usedRows(r: SessionReport): [string, string][] {
  const rows: [string, string][] = [];
  const models = Object.entries(r.used.models).sort((a, b) => a[0].localeCompare(b[0]));
  for (const [model, use] of models) rows.push([model, describeModelUse(use)]);
  if (models.length > 1) rows.push(['All language models', describeModelUse(totalUse(r.used.models))]);
  if (r.used.asrSeconds > 0) rows.push(['Speech recognition in the brain', `${(r.used.asrSeconds / 60).toFixed(1)} min of audio`]);
  if (r.used.voiceCharacters > 0) rows.push(['Synthesized voice', `${r.used.voiceCharacters.toLocaleString('en-US')} characters`]);
  const estimate = models.length ? estimateCost(r.used.models, r.prices) : null;
  if (estimate) {
    const at = estimate.priced
      .map((model) => `${model} ${r.prices[model].input}/${r.prices[model].output}`)
      .join(', ');
    const missing = estimate.unpriced.length ? `; no price given for ${estimate.unpriced.join(', ')}` : '';
    rows.push(['Estimated cost of the language models', `${dollars(estimate.dollars)} at ${at} dollars per million tokens in/out${missing}`]);
  }
  return rows;
}

function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
}

/** The report as Markdown. */
export function renderMarkdown(r: SessionReport): string {
  const { intro, settings, summary, name, used } = sections(r);
  const sessions = new Set(r.timeline.map((x) => x.session)).size > 1;
  const out = [`# After-class report: run ${r.meta.run}`, '', intro, '', '## Settings', '', '| Setting | Value |', '|---|---|'];
  for (const [k, v] of settings) out.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
  out.push('', '## Summary', '', '| | |', '|---|---|');
  for (const [k, v] of summary) out.push(`| ${mdCell(k.replace(/^ {2}/, '&nbsp;&nbsp;'))} | ${mdCell(v)} |`);
  if (used.length) {
    out.push('', '## What it used', '', '| | |', '|---|---|');
    for (const [k, v] of used) out.push(`| ${mdCell(k)} | ${mdCell(v)} |`);
  }
  out.push('', '## Timeline', '');
  if (!r.timeline.length) out.push(`${name} did nothing worth listing in this run.`);
  else {
    out.push(`| Time |${sessions ? ' Session |' : ''} What happened | Details |`, `|---|${sessions ? '---|' : ''}---|---|`);
    for (const t of r.timeline) {
      out.push(`| ${mmss(t.at)} |${sessions ? ` ${t.session} |` : ''} ${mdCell(t.event)} | ${mdCell(t.detail)} |`);
    }
  }
  return `${out.join('\n')}\n`;
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** The report as one self-contained HTML page. */
export function renderHtml(r: SessionReport): string {
  const { intro, settings, summary, name, used } = sections(r);
  const sessions = new Set(r.timeline.map((x) => x.session)).size > 1;
  const rows = (pairs: [string, string][]) =>
    pairs.map(([k, v]) => `<tr><th${k.startsWith('  ') ? ' class="sub"' : ''}>${esc(k.trim())}</th><td>${esc(v)}</td></tr>`).join('\n');
  const timeline = r.timeline.length
    ? `<table class="timeline"><thead><tr><th>Time</th>${sessions ? '<th>Session</th>' : ''}<th>What happened</th><th>Details</th></tr></thead><tbody>
${r.timeline.map((t) => `<tr><td class="time">${mmss(t.at)}</td>${sessions ? `<td>${esc(t.session)}</td>` : ''}<td>${esc(t.event)}</td><td>${esc(t.detail)}</td></tr>`).join('\n')}
</tbody></table>`
    : `<p>${esc(name)} did nothing worth listing in this run.</p>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>After-class report: run ${esc(r.meta.run)}</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; color: #1d1d1f; max-width: 60rem; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1.1rem; margin-top: 2rem; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; vertical-align: top; padding: .35rem .6rem; border-bottom: 1px solid #e3e3e6; }
  thead th { border-bottom: 2px solid #c7c7cc; }
  table.pairs th { width: 22rem; font-weight: 500; }
  th.sub { padding-left: 1.6rem; font-weight: 400; color: #48484a; }
  td.time { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .intro { color: #48484a; }
</style>
</head>
<body>
<h1>After-class report: run ${esc(r.meta.run)}</h1>
<p class="intro">${esc(intro)}</p>
<h2>Settings</h2>
<table class="pairs">
${rows(settings)}
</table>
<h2>Summary</h2>
<table class="pairs">
${rows(summary)}
</table>${used.length ? `
<h2>What it used</h2>
<table class="pairs">
${rows(used)}
</table>` : ''}
<h2>Timeline</h2>
${timeline}
</body>
</html>
`;
}
