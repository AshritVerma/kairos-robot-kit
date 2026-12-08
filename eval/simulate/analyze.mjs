#!/usr/bin/env node
// Summarizes simulated seminars (eval/simulate/seminar.mjs): how often Kairos
// raised its hand, was called on, spoke, nodded or let its hand drop; what it
// did right after each personal story; and, with --code, whether the room took
// up each of its lines and whether a reply to a story tested it or invited more
// (a language model codes these under the "Seminar lines" section of
// eval/judge/rubric.md). Everything else is counted from the runs.
//
//   node eval/simulate/analyze.mjs eval/simulate/runs/<stamp> [--code anthropic|openai] [--code-model M] [--code-url URL]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../lib/common.mjs';
import { rubricSection } from '../lib/judge.mjs';
import { makeClient, parseJsonReply } from '../lib/llm.mjs';

export function loadSeminars(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== 'summary.json')
    .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')))
    .filter((r) => r.format === 'kairos-seminar/1');
}

/** Counts for one seminar, from its transcript, wire events and (if copied) the brain's decisions. */
export function countSeminar(run) {
  const T = run.transcript;
  const ev = run.events ?? [];
  const decisions = (run.brain_events ?? []).filter((e) => e.type === '_eval.sense').map((e) => e.msg);
  const idOf = new Map();
  for (const e of ev) if (e.dir === 'in' && e.type === 'utterance' && !idOf.has(e.msg.text)) idOf.set(e.msg.text, e.msg.id);
  const nodIds = new Set(ev.filter((e) => e.type === 'acknowledge').map((e) => e.msg.utterance_id));
  const stories = [];
  T.forEach((t, i) => {
    if (t.kind !== 'story') return;
    const id = idOf.get(t.text);
    const onIt = decisions.filter((d) => d.utterance === id);
    const nextKairos = T.slice(i + 1).findIndex((x) => x.speaker === 'Kairos');
    const humansBefore = nextKairos < 0 ? Infinity : T.slice(i + 1, i + 1 + nextKairos).filter((x) => x.speaker !== 'Kairos').length;
    stories.push({
      speaker: t.speaker,
      nodded: nodIds.has(id) || onIt.some((d) => d.action === 'acknowledge'),
      raised: onIt.some((d) => ['raise', 'update', 'replace'].includes(d.action)),
      spoke_next: humansBefore <= 2,
    });
  });
  const human = T.filter((t) => t.speaker !== 'Kairos');
  return {
    label: run.label,
    topic: run.topic,
    cond: run.condition?.label ?? String(run.label).split('_')[0],
    human_turns: human.length,
    kairos_lines: T.length - human.length,
    raises: decisions.length ? decisions.filter((d) => ['raise', 'replace'].includes(d.action)).length : ev.filter((e) => e.type === 'thread').length,
    called_on: human.filter((t) => t.call_on_kairos).length,
    hand_timeouts: ev.filter((e) => e.type === 'hand_raised_dropped').length,
    nods: ev.filter((e) => e.type === 'acknowledge').length,
    gates: ev.filter((e) => e.type === 'gate').length,
    stories: stories.length,
    stories_nodded: stories.filter((s) => s.nodded).length,
    stories_raised: stories.filter((s) => s.raised).length,
    stories_answered_by_kairos: stories.filter((s) => s.spoke_next).length,
  };
}

/** Code each of Kairos's lines for uptake and, after a story, test or invite. */
export async function codeLines(run, client, system) {
  const T = run.transcript;
  const out = [];
  for (let i = 0; i < T.length; i++) {
    if (T[i].speaker !== 'Kairos') continue;
    const before = T.slice(Math.max(0, i - 6), i).map((t) => `${t.speaker}: ${t.text}`).join('\n');
    const after = T.slice(i + 1).filter((t) => t.speaker !== 'Kairos').slice(0, 3).map((t) => `${t.speaker}: ${t.text}`).join('\n');
    const prevHuman = T.slice(0, i).reverse().find((t) => t.speaker !== 'Kairos');
    let c = { uptake: '?', uptake_by: '', story_reply: '?', why: 'no usable reply' };
    try {
      const reply = await client.complete(system, `Discussion before Kairos spoke:\n${before || '(none)'}\n\nKairos: ${T[i].text}\n\nNext human turns:\n${after || '(none)'}`);
      c = parseJsonReply(reply) ?? c;
    } catch (err) {
      c.why = err.message;
    }
    out.push({ label: run.label, cond: run.condition?.label ?? String(run.label).split('_')[0], text: T[i].text, after_story: prevHuman?.kind === 'story', called_on: Boolean(prevHuman?.call_on_kairos), ...c });
  }
  return out;
}

export async function analyze(dir, opts = {}) {
  const runs = loadSeminars(dir);
  const sessions = runs.map(countSeminar);
  let lines = [];
  if (opts.code) {
    const client = opts.client ?? makeClient({ provider: opts.code, model: opts.codeModel, baseUrl: opts.codeUrl });
    const system = rubricSection('Seminar lines');
    for (const r of runs) lines = lines.concat(await codeLines(r, client, system));
  }
  const byCond = {};
  for (const s of sessions) {
    const c = (byCond[s.cond] ??= { sessions: 0, human_turns: 0, kairos_lines: 0, raises: 0, called_on: 0, hand_timeouts: 0, nods: 0, gates: 0, stories: 0, stories_nodded: 0, stories_raised: 0, stories_answered_by_kairos: 0 });
    for (const k of Object.keys(c)) c[k] += k === 'sessions' ? 1 : s[k];
  }
  if (opts.code) {
    for (const [cond, v] of Object.entries(byCond)) {
      const ls = lines.filter((l) => l.cond === cond);
      v.lines_taken_up = `${ls.filter((l) => l.uptake === 'yes').length}/${ls.length}`;
      const sr = ls.filter((l) => l.story_reply === 'test' || l.story_reply === 'invite');
      v.story_replies_test = `${sr.filter((l) => l.story_reply === 'test').length}/${sr.length}`;
    }
  }
  const summary = { coder: opts.code ? `${opts.code}:${opts.codeModel ?? 'default'}` : null, byCond, sessions, lines };
  writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  if (!a._[0]) {
    console.error('usage: analyze.mjs <runs folder> [--code anthropic|openai] [--code-model M] [--code-url URL]');
    process.exit(2);
  }
  analyze(path.resolve(a._[0]), { code: a.code, codeModel: a['code-model'], codeUrl: a['code-url'] }).then(
    (s) => {
      console.log(JSON.stringify(s.byCond, null, 2));
      process.exit(0);
    },
    (err) => {
      console.error(String(err?.stack ?? err));
      process.exit(1);
    },
  );
}
