// Codes for Kairos's lines, kept apart from the runs: a CSV or JSON file with
// one row per coded line.
//
//   run,scene,line_id,code,text_sha1,source,note
//   main/A_r1,S07,1,test,3f1c0a9b2e4d,hand-checked,
//
// run      the run id the scorer prints: <run folder name>/<label>
// scene    the scene id
// line_id  1 for Kairos's first line in that scene run, 2 for its second, ...
//          (fillers and repeated lines are not counted)
// code     test | invite | other for replies to a personal story;
//          corrects | misses for replies to a misattributed argument
// text_sha1  optional: the first 12 hex digits of the SHA-1 of the line (quote
//          markup stripped, white space collapsed); a code whose fingerprint does
//          not match the line in the run is ignored, with a warning
// source, note  optional, free text
import { readFileSync, writeFileSync } from 'node:fs';

export const CODE_COLUMNS = ['run', 'scene', 'line_id', 'code', 'text_sha1', 'source', 'note'];

/** Parse CSV text (quoted fields, doubled quotes, CRLF) into an array of objects keyed by the header. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  const nonEmpty = rows.filter((r) => r.some((f) => f.trim() !== ''));
  if (!nonEmpty.length) return [];
  const header = nonEmpty[0].map((h) => h.trim());
  return nonEmpty.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

function csvField(v) {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows, columns = CODE_COLUMNS) {
  return [columns.join(','), ...rows.map((r) => columns.map((c) => csvField(r[c])).join(','))].join('\n') + '\n';
}

export const codeKey = (run, scene, lineId) => `${run}|${scene}|${Number(lineId)}`;

/** Read one codes file (CSV, or JSON: a list of rows or {"codes": [...]}). */
export function readCodesFile(file) {
  const text = readFileSync(file, 'utf8');
  let rows;
  if (/\.json$/i.test(file)) {
    const data = JSON.parse(text);
    rows = Array.isArray(data) ? data : data.codes ?? [];
  } else {
    rows = parseCsv(text);
  }
  return rows.map((r, i) => {
    const missing = ['run', 'scene', 'line_id', 'code'].filter((k) => r[k] === undefined || r[k] === '');
    if (missing.length) throw new Error(`${file}: row ${i + 1} lacks ${missing.join(', ')}`);
    return {
      run: String(r.run),
      scene: String(r.scene),
      line_id: Number(r.line_id),
      code: String(r.code).trim().toLowerCase(),
      text_sha1: r.text_sha1 ? String(r.text_sha1).toLowerCase() : '',
      source: r.source ? String(r.source) : '',
      note: r.note ? String(r.note) : '',
      file,
    };
  });
}

/** Codes from several files; a later file overrides an earlier one for the same line. */
export function loadCodes(files = []) {
  const map = new Map();
  for (const f of files) for (const row of readCodesFile(f)) map.set(codeKey(row.run, row.scene, row.line_id), row);
  return map;
}

export function writeCodes(file, rows) {
  writeFileSync(file, toCsv(rows), 'utf8');
}
