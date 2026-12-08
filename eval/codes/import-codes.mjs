#!/usr/bin/env node
// Turns a coding table that quotes each line (columns run, scene, code, text)
// into a codes file that identifies each line by run, scene and position, with
// a fingerprint of its words but not the words themselves.
//
//   node eval/codes/import-codes.mjs --from coded.csv <runs>/main <runs>/extra2 [--batch main] [--source "..."] > codes.csv
//
// Runs may be written "batch/C_r1", "C:batch:r1", or "C_r1" with --batch.
import { readFileSync } from 'node:fs';
import { cleanLine, lineHash, parseArgs } from '../lib/common.mjs';
import { parseCsv, toCsv } from '../lib/codes.mjs';
import { findRuns } from '../lib/runs.mjs';

export function runIdOf(value, batch) {
  const v = String(value).trim();
  let m = v.match(/^([A-Za-z]+):([^:]+):r(\d+)$/);
  if (m) return `${m[2]}/${m[1]}_r${m[3]}`;
  if (v.includes('/')) return v;
  m = v.match(/^[A-Za-z]+_r\d+$/);
  if (m && batch) return `${batch}/${v}`;
  throw new Error(`can't tell the run of "${v}" (give --batch for labels without one)`);
}

export function importCodes(rows, runs, { batch, source = '' } = {}) {
  const byRun = new Map();
  for (const r of runs) for (const sr of r.sceneRuns) byRun.set(`${sr.run}|${sr.scene}`, sr);
  const used = new Set();
  const out = [];
  const problems = [];
  for (const [i, row] of rows.entries()) {
    const run = runIdOf(row.run, batch);
    const sr = byRun.get(`${run}|${row.scene}`);
    if (!sr) {
      problems.push(`row ${i + 1}: no scene run ${run} ${row.scene}`);
      continue;
    }
    const want = cleanLine(row.text);
    const line = sr.spoken.find((l) => !used.has(`${run}|${row.scene}|${l.n}`) && cleanLine(l.text) === want);
    if (!line) {
      problems.push(`row ${i + 1}: no line in ${run} ${row.scene} with the quoted words`);
      continue;
    }
    used.add(`${run}|${row.scene}|${line.n}`);
    out.push({ run, scene: row.scene, line_id: line.n, code: String(row.code).trim().toLowerCase(), text_sha1: lineHash(line.text), source, note: '' });
  }
  return { rows: out, problems };
}

if (process.argv[1]?.endsWith('import-codes.mjs')) {
  const a = parseArgs(process.argv.slice(2), { lists: ['runs'] });
  const dirs = [...(a.runs ?? []), ...a._];
  if (!a.from || !dirs.length) {
    console.error('usage: import-codes.mjs --from coded.csv --runs <dir> [--runs <dir>] [--batch main] [--source text]');
    process.exit(2);
  }
  const { runs } = findRuns(dirs);
  const { rows, problems } = importCodes(parseCsv(readFileSync(a.from, 'utf8')), runs, { batch: a.batch, source: a.source ?? '' });
  process.stdout.write(toCsv(rows));
  for (const p of problems) console.error(p);
  console.error(`${rows.length} codes written, ${problems.length} rows not matched.`);
  process.exit(problems.length ? 1 : 0);
}
