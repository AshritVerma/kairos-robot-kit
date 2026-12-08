// Shared helpers for the evaluation scripts: arguments, the scene and condition
// files, text normalization and small statistics. Standard library only.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EVAL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_DIR = path.resolve(EVAL_DIR, '..');
export const DEFAULT_SCENES = path.join(EVAL_DIR, 'scenes.json');
export const DEFAULT_CONDITIONS = path.join(EVAL_DIR, 'conditions.json');

/**
 * Parse `--key value`, `--flag` and positional arguments. Keys named in
 * `booleans` never take a value; a repeated key collects its values in an array
 * when it is named in `lists`.
 */
export function parseArgs(argv, { booleans = [], lists = [] } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    let key = a.slice(2);
    let value;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      value = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else if (booleans.includes(key)) {
      value = true;
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      value = argv[++i];
    } else {
      value = true;
    }
    if (lists.includes(key)) (out[key] ??= []).push(value);
    else out[key] = value;
  }
  return out;
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** The scenes file: {about, course_context, scenes: [{id, kind, expect, lines: [[speaker, text]], ...}]}. */
export function loadScenes(file = DEFAULT_SCENES) {
  const data = readJson(file);
  if (!Array.isArray(data.scenes)) throw new Error(`${file}: no "scenes" list`);
  for (const s of data.scenes) {
    if (!s.id || !s.kind || !Array.isArray(s.lines) || s.lines.length === 0) {
      throw new Error(`${file}: scene ${s.id ?? '?'} needs an id, a kind and lines`);
    }
  }
  return data;
}

/** Expand "S01-S11,S14" into ["S01", ..., "S11", "S14"]. Ids keep their letter prefix and zero padding. */
export function expandSceneList(spec) {
  if (!spec) return null;
  const ids = [];
  for (const part of String(spec).split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = part.match(/^([A-Za-z]*)(\d+)-([A-Za-z]*)(\d+)$/);
    if (m) {
      const width = m[2].length;
      for (let n = Number(m[2]); n <= Number(m[4]); n++) ids.push(`${m[1]}${String(n).padStart(width, '0')}`);
    } else {
      ids.push(part);
    }
  }
  return ids;
}

/** The conditions file: {env: {setting: [ENV_NAME...]}, conditions: [{label, short, about, ...settings}]}. */
export function loadConditions(file = DEFAULT_CONDITIONS) {
  const data = readJson(file);
  if (!Array.isArray(data.conditions)) throw new Error(`${file}: no "conditions" list`);
  return data;
}

/** The settings a condition sends in the `condition` message (everything but its descriptions). */
export const SETTING_KEYS = [
  'label', 'raise_threshold', 'acknowledge', 'friction_moves', 'disclosure_policy',
  'timing_gate', 'min_gap_s', 'language', 'balance',
];

export function conditionSettings(cond) {
  const out = {};
  for (const k of SETTING_KEYS) if (cond[k] !== undefined && cond[k] !== null) out[k] = cond[k];
  return out;
}

/** Environment variables for a brain process running under `cond`. */
export function conditionEnv(cond, envMap) {
  const env = {};
  for (const [key, names] of Object.entries(envMap ?? {})) {
    if (cond[key] === undefined || cond[key] === null) continue;
    const v = cond[key];
    const value = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
    for (const name of [].concat(names)) env[name] = value;
  }
  return env;
}

/** A condition given as a label from the conditions file, or as inline JSON. */
export function resolveCondition(spec, conditionsFile = DEFAULT_CONDITIONS) {
  if (!spec) return null;
  if (typeof spec === 'object') return spec;
  const s = String(spec).trim();
  if (s.startsWith('{')) return JSON.parse(s);
  const data = loadConditions(conditionsFile);
  const found = data.conditions.find((c) => c.label === s);
  if (!found) throw new Error(`unknown condition "${s}" (known: ${data.conditions.map((c) => c.label).join(', ')})`);
  return found;
}

/** Strip quote markup (<<q src="...">>...<</q>>) and emphasis, and collapse white space. */
export function cleanLine(text) {
  return String(text ?? '')
    .replace(/<<q[^>]*>>|<<\/q>>/g, '')
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A short fingerprint of a line, so a codes file can check it codes the same words without storing them. */
export function lineHash(text) {
  return createHash('sha1').update(cleanLine(text), 'utf8').digest('hex').slice(0, 12);
}

/** True when a spoken line ends a sentence (., ? or !, possibly followed by closing quotes or brackets). */
export function isComplete(text) {
  return /[?.!]["”’')\]]*\s*$/.test(cleanLine(text));
}

export function wordCount(text) {
  return (cleanLine(text).match(/[A-Za-z0-9'’]+/g) ?? []).length;
}

/** Harness pacing: a person says a line in about 1.5 s plus 2.6 words a second. */
export function lineDelayMs(text) {
  return Math.round(1500 + (String(text).split(/\s+/).filter(Boolean).length / 2.6) * 1000);
}

export function median(xs) {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function summary(xs) {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (!v.length) return { n: 0, min: null, median: null, max: null };
  return { n: v.length, min: Math.min(...v), median: median(v), max: Math.max(...v) };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** A brain started with KAIROS_TOKEN needs it from its clients: set KAIROS_TOKEN here too. */
export function brainToken() {
  return (process.env.KAIROS_TOKEN ?? '').trim() || null;
}

/** `url` with `token=...` in its query when a token is set and the address carries none. */
export function withToken(url, token = brainToken()) {
  if (!token) return url;
  const u = new URL(url);
  if (!u.searchParams.has('token')) u.searchParams.set('token', token);
  return u.toString();
}

/** Headers for an HTTP call to the brain. */
export function brainHeaders(extra = {}, token = brainToken()) {
  return token ? { ...extra, authorization: `Bearer ${token}` } : { ...extra };
}
