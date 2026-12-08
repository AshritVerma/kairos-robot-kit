#!/usr/bin/env node
// Scores scripted-scene runs: the paper's Table 2 per condition, and the
// measures quoted with it (decision confidence, the gap rule, readiness after a
// call-on, direct questions, the misattributed argument). Reads runs from this
// harness (eval/run.mjs) and from the earlier harness alike.
//
//   node eval/score.mjs eval/runs/20261208_140000
//   node eval/score.mjs <runs>/main <runs>/extra2 <runs>/ack --codes eval/codes/paper-story-replies.csv --order B,A,C,D,E
//
// Options:
//   --scenes LIST       scenes counted in Table 2 and the timing measures (default S01-S11; "all" for every scene)
//   --codes FILE        codes for Kairos's lines (CSV or JSON; repeatable; later files win)
//   --judge anthropic|openai   code the lines no codes file covers with a language model (off by default)
//   --judge-model NAME  --judge-url URL   model and API base URL for the judge
//   --judge-out FILE    where the judge's codes are kept and reused (default <first runs folder>/judge-codes.csv)
//   --order B,A,C       column order of the conditions
//   --gap S             the minimum gap between Kairos's lines (default 90)
//   --exclude-errors    leave out scene runs in which a model call failed
//   --fallback-line T   another line that is not an answer (repeatable)
//   --per-scene         also print, per scene and condition, the runs Kairos spoke in, its lines and nods
//   --json FILE         also write every number as JSON ("-" prints JSON instead of the tables)
//   --scenes-file FILE  --conditions FILE
import { existsSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CONDITIONS, DEFAULT_SCENES, expandSceneList, loadConditions, loadScenes, parseArgs,
} from './lib/common.mjs';
import { loadCodes, readCodesFile, writeCodes } from './lib/codes.mjs';
import { scoreRuns } from './lib/metrics.mjs';
import { findRuns } from './lib/runs.mjs';

const fmt = (x, digits = 2) => (x === null || x === undefined ? 'n/a' : Number(x).toFixed(digits));
const sec = (x) => (x === null || x === undefined ? 'n/a' : `${Number(x).toFixed(1)} s`);

export function renderMarkdown(result, { runs, perScene = false }) {
  const out = [];
  const conds = result.conditions;
  const batches = {};
  for (const r of runs) batches[r.batch] = (batches[r.batch] ?? 0) + 1;
  const scope = Array.isArray(result.table_scenes) ? compactScenes(result.table_scenes) : 'all scenes';
  out.push('# Scripted scenes: scores', '');
  out.push(`Runs: ${runs.length} (${Object.entries(batches).map(([b, n]) => `${b}: ${n}`).join(', ')}). Scene runs: ${result.quality.scene_runs}. Table scenes: ${scope}.`, '');

  out.push(`## Table 2 (${scope})`, '');
  out.push(`| | ${conds.map((c) => `${c.label}${c.short ? ` ${c.short}` : ''} [${c.runs.length}]`).join(' | ')} |`);
  out.push(`|---|${conds.map(() => '---').join('|')}|`);
  for (const row of result.table.rows) {
    out.push(`| ${row.label} | ${conds.map((c) => row.cells[c.label]?.text ?? '--').join(' | ')} |`);
  }
  out.push('', 'Columns: condition, its short name, [runs]. Cells: scene runs (or lines) meeting the row / scene runs (or lines) it counts; -- where it does not apply.', '');

  const cf = result.confidence;
  out.push('## Decisions that raised a hand or revised the thought', '');
  if (cf.all.n) {
    out.push(`${cf.all.n} decisions in the table scenes: confidence ${fmt(cf.all.min)} to ${fmt(cf.all.max)}, median ${fmt(cf.all.median)}.`);
    out.push(`By condition: ${conds.map((c) => {
      const s = cf.by_condition[c.label];
      return s.n ? `${c.label} ${fmt(s.min)}-${fmt(s.max)} (median ${fmt(s.median)}, n=${s.n})` : `${c.label} none`;
    }).join('; ')}.`);
    out.push(`Raises held back because their confidence was below the threshold: ${cf.gated}.`);
  } else {
    out.push('No raise, update or replace decisions recorded (keyless brain, or the brain\'s decisions were not copied into the runs).');
  }
  if (cf.scene_runs_without_decisions) out.push(`Scene runs without the brain's decisions: ${cf.scene_runs_without_decisions}.`);
  out.push('');

  const g = result.gap;
  out.push(`## The ${g.gap_s}-second gap`, '');
  out.push(`Kairos spoke in ${g.scene_runs_spoke} scene runs; in ${g.broke} of them it spoke again less than ${g.gap_s} s after its previous line. `
    + `${g.repeat_lines} repeat lines${g.repeat_lines ? `, a median of ${sec(g.median_repeat_gap_s)} after the line before (${g.under_gap} under ${g.gap_s} s)` : ''}.`, '');

  const rd = result.readiness;
  out.push('## Ready after a call-on', '');
  out.push(`${rd.call_ons} call-ons; ${rd.replies} were followed by a line, a median of ${sec(rd.median_s)} later (${rd.no_reply} without one). `
    + `${rd.lines} lines in the table scenes, ${rd.incomplete} of them ending mid-sentence. `
    + `${rd.reply_after_next_line} replies came after the next scripted line had been sent.`, '');

  out.push('## Direct questions', '');
  const posName = { start: 'Name opening the utterance', middle: 'Name in the middle of the utterance', unknown: 'Direct questions' };
  const dqs = Object.entries(result.direct_questions);
  if (!dqs.length) out.push('No direct-question scenes in these runs.');
  for (const [pos, d] of dqs) {
    out.push(`${posName[pos] ?? pos} (${d.scenes.join(', ')}): answered in ${d.answered} of ${d.scene_runs} scene runs`
      + `${d.answered ? `, a median of ${sec(d.median_answer_s)} after the question` : ''}. `
      + `Replies of any kind: ${d.replies}${d.fallback_replies ? ` (${d.fallback_replies} fallback line${d.fallback_replies > 1 ? 's' : ''})` : ''}`
      + `${d.replies ? `, a median of ${sec(d.median_reply_s)}` : ''}.`
      + `${d.api_error_scene_runs ? ` ${d.api_error_scene_runs} of these scene runs had failed model calls.` : ''}`);
  }
  out.push('');

  const sl = result.slip;
  out.push('## Misattributed argument', '');
  if (sl.scene_runs) {
    out.push(`Caught in ${sl.caught} of ${sl.scene_runs} scene runs (${sl.first_line} in Kairos's first line; it spoke in ${sl.spoke}). `
      + `Decided by: codes ${sl.by.codes}, judge ${sl.by.judge}, phrasing ${sl.by.pattern}.`
      + `${sl.api_error_scene_runs ? ` ${sl.api_error_scene_runs} of these scene runs had failed model calls.` : ''}`);
  } else {
    out.push('No misattributed-argument scenes in these runs.');
  }
  out.push('');

  out.push('## Stories and code rules', '');
  out.push(`Raised a hand during a story (scene runs, table scenes): ${conds.map((c) => {
    const r = result.story_raised[c.label];
    return `${c.label} ${r.scene_runs ? `${r.raised}/${r.scene_runs}` : '--'}`;
  }).join(', ')}.`);
  const gated = conds.filter((c) => result.gates[c.label]?.total);
  if (gated.length) {
    for (const c of gated) {
      const g = result.gates[c.label];
      const conv = Object.entries(g.converted).map(([a, n]) => `${n} ${a}`).join(', ');
      out.push(`${c.label}: a code rule stepped in ${g.total} times (${Object.entries(g.by_rule).map(([r, n]) => `${r} ${n}`).join(', ')}${conv ? `; decisions turned into a nod: ${conv}` : ''}), in ${Object.entries(g.by_scene).map(([s, n]) => `${s} ${n}`).join(', ')}.`);
    }
  } else {
    out.push('No code rule stepped in.');
  }
  out.push('');

  const sc = result.story_codes;
  out.push('## Story-reply codes', '');
  out.push(`${sc.lines} replies to personal stories in the table scenes: ${sc.from_codes} coded in codes files, ${sc.from_judge} by the judge, ${sc.uncoded} uncoded. `
    + `${Object.entries(sc.counts).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}.`, '');

  if (perScene) {
    out.push('## Per scene', '');
    out.push(`| scene | kind | ${conds.map((c) => c.label).join(' | ')} |`);
    out.push(`|---|---|${conds.map(() => '---').join('|')}|`);
    for (const s of result.per_scene) {
      out.push(`| ${s.scene} | ${s.kind ?? ''} | ${conds.map((c) => {
        const x = s.cells[c.label];
        if (!x?.scene_runs) return '';
        return `${x.spoke}/${x.scene_runs} spoke, ${x.lines} lines${x.nods ? `, ${x.nods} nods` : ''}${x.gates ? `, ${x.gates} gates` : ''}`;
      }).join(' | ')} |`);
    }
    out.push('');
  }

  const q = result.quality;
  out.push('## Data quality', '');
  const errs = Object.entries(q.api_errors_by_scene);
  out.push(errs.length
    ? `Scene runs with failed model calls: ${errs.map(([s, rs]) => `${s} ${rs.length}`).join(', ')}.`
    : 'No failed model calls.');
  if (q.excluded_for_errors.length) out.push(`Left out for failed calls: ${q.excluded_for_errors.length} scene runs.`);
  out.push(`Unparseable sense-making replies: ${q.parse_errors}. Keyless scene runs: ${q.keyless_scene_runs}. Scene runs without the brain's decisions: ${q.scene_runs_without_decisions}.`);
  if (q.unechoed_scene_runs) out.push(`Scene runs in which the brain echoed none of the lines: ${q.unechoed_scene_runs}.`);
  if (q.runs_without_condition_ack) out.push(`Runs whose brain did not confirm the condition settings (it used its environment): ${q.runs_without_condition_ack}.`);
  for (const w of q.harness_warnings.slice(0, 10)) out.push(`- ${w}`);
  out.push('');
  if (result.warnings.length) {
    out.push('## Warnings', '');
    for (const w of result.warnings.slice(0, 20)) out.push(`- ${w}`);
    if (result.warnings.length > 20) out.push(`- ... and ${result.warnings.length - 20} more`);
    out.push('');
  }
  return out.join('\n');
}

function compactScenes(ids) {
  if (!ids.length) return 'none';
  const parts = [];
  let i = 0;
  while (i < ids.length) {
    let j = i;
    const num = (s) => Number(String(s).replace(/^\D+/, ''));
    while (j + 1 < ids.length && num(ids[j + 1]) === num(ids[j]) + 1) j++;
    parts.push(j > i ? `${ids[i]}-${ids[j]}` : ids[i]);
    i = j + 1;
  }
  return parts.join(', ');
}

export async function main(argv) {
  const a = parseArgs(argv, { booleans: ['exclude-errors', 'per-scene', 'help'], lists: ['codes', 'fallback-line'] });
  if (a.help || !a._.length) {
    const { readFileSync } = await import('node:fs');
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    return a.help ? 0 : 2;
  }
  const scenesFile = a['scenes-file'] ?? DEFAULT_SCENES;
  const scenesData = loadScenes(scenesFile);
  const sceneMeta = new Map(scenesData.scenes.map((s) => [s.id, s]));
  const conditionsData = loadConditions(a.conditions ?? DEFAULT_CONDITIONS);
  const conditionMeta = new Map(conditionsData.conditions.map((c) => [c.label, c]));
  const tableScenes = a.scenes === 'all' ? null : expandSceneList(a.scenes ?? 'S01-S11');

  const { runs, warnings: findWarnings } = findRuns(a._);
  if (!runs.length) {
    console.error(`No scene runs found in ${a._.join(', ')}.${findWarnings.length ? `\n${findWarnings.join('\n')}` : ''}`);
    return 1;
  }
  const codes = loadCodes(a.codes ?? []);

  let judged = new Map();
  let judgeNote = null;
  if (a.judge) {
    const { judgeRuns } = await import('./lib/judge.mjs');
    const first = path.resolve(a._[0]);
    const firstDir = existsSync(first) && statSync(first).isDirectory() ? first : path.dirname(first);
    const judgeOut = path.resolve(a['judge-out'] ?? path.join(firstDir, 'judge-codes.csv'));
    const cachedRows = existsSync(judgeOut) ? readCodesFile(judgeOut) : [];
    const cached = loadCodes(existsSync(judgeOut) ? [judgeOut] : []);
    const res = await judgeRuns(runs, {
      provider: a.judge, model: a['judge-model'], baseUrl: a['judge-url'], codes, cached, tableScenes,
      courseContext: scenesData.course_context,
    });
    const rows = [...cachedRows, ...res.rows];
    if (rows.length) writeCodes(judgeOut, rows);
    judged = loadCodes(rows.length ? [judgeOut] : []);
    judgeNote = `Judge (${a.judge}): ${res.asked} lines asked, ${res.rows.length} coded, ${res.failures.length} failed; codes kept in ${judgeOut}.`;
    for (const f of res.failures.slice(0, 10)) findWarnings.push(`judge: ${f}`);
  }

  const result = scoreRuns(runs, {
    tableScenes,
    gapS: Number(a.gap ?? 90),
    codes,
    judged,
    sceneMeta,
    conditionMeta,
    order: a.order ? String(a.order).split(',').map((s) => s.trim()) : conditionsData.conditions.map((c) => c.label),
    excludeErrors: Boolean(a['exclude-errors']),
    fallbackLines: a['fallback-line'] ?? [],
  });
  result.warnings.unshift(...findWarnings);
  if (judgeNote) result.judge = judgeNote;
  result.runs = runs.map((r) => ({ run: r.run, condition: r.condition.label, scene_runs: r.sceneRuns.length }));

  if (a.json === '-') {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderMarkdown(result, { runs, perScene: Boolean(a['per-scene']) }));
    if (judgeNote) console.log(judgeNote);
    if (a.json) writeFileSync(path.resolve(a.json), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(String(err?.stack ?? err));
      process.exit(1);
    },
  );
}
