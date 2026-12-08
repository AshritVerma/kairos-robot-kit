/**
 * Persona-drift auditor.
 *
 * After every spoken contribution, scans the last AUDIT_INTERVAL provocations
 * (answers to direct questions are skipped)
 * for signs that Kairos is sliding away from the persona — jargon creep,
 * length creep, falling question-rate. When drift is detected, bumps the
 * session's raise-threshold by a small step so subsequent sense-making
 * calls require higher confidence to raise. Self-correcting feedback loop.
 *
 * Heuristic-only: no LLM call, sub-millisecond. The cap on raise_threshold
 * (RAISE_THRESHOLD_CAP) prevents the auditor from silencing Kairos entirely.
 */

import { MAX_WORDS } from './prompts.js';

export const AUDIT_INTERVAL = 5;
export const RAISE_THRESHOLD_BUMP = 0.05;
export const RAISE_THRESHOLD_CAP = 0.85;
export const RAISE_THRESHOLD_FLOOR = 0.65;
/** Provocations averaging more words than this are creeping up on the cap. */
export const LENGTH_CREEP_WORDS = MAX_WORDS - 4;

const BANNED_JARGON = [
  'problematize',
  'interrogate',
  'unpack',
  'situate',
  'complicate',
];
// "frame" and "lens" are common enough English words that we can't trigger
// purely on their presence — they're banned in PERSONA but treated softer
// here so the auditor doesn't false-positive on "frame the question".

export interface AuditableContribution {
  text: string;
  /** ms since epoch. */
  spokenAt: number;
  /** Answers to direct questions aren't meant to end in a question, so the
   *  auditor skips them. Default 'provocation'. */
  kind?: 'provocation' | 'answer';
}

export interface AuditorReport {
  driftDetected: boolean;
  flags: string[];
  /** New threshold to apply, or null if no change is needed (drift not
   *  detected, or already at the cap). */
  newRaiseThreshold: number | null;
  metrics: {
    avgWords: number;
    questionCount: number;
    jargonCount: number;
    sampled: number;
  };
}

/**
 * Audit the last `AUDIT_INTERVAL` contributions and return what should
 * change. Pure function — caller decides whether to apply.
 */
export function auditRecentContributions(
  contributions: AuditableContribution[],
  currentRaiseThreshold: number,
): AuditorReport {
  const empty: AuditorReport = {
    driftDetected: false,
    flags: [],
    newRaiseThreshold: null,
    metrics: { avgWords: 0, questionCount: 0, jargonCount: 0, sampled: 0 },
  };
  const provocations = contributions.filter((c) => c.kind !== 'answer');
  if (provocations.length < AUDIT_INTERVAL) return empty;

  const last = provocations.slice(-AUDIT_INTERVAL);
  const flags: string[] = [];

  // 1. Jargon creep
  let jargonCount = 0;
  const jargonRegexes = BANNED_JARGON.map((j) => new RegExp(`\\b${j}\\w*`, 'i'));
  for (const c of last) {
    if (jargonRegexes.some((re) => re.test(c.text))) jargonCount += 1;
  }
  if (jargonCount >= 2) {
    flags.push(`jargon creep: ${jargonCount}/${AUDIT_INTERVAL} contributions used banned terms`);
  }

  // 2. Length creep
  const wordCounts = last.map((c) => c.text.split(/\s+/).filter(Boolean).length);
  const avgWords = wordCounts.reduce((a, b) => a + b, 0) / wordCounts.length;
  if (avgWords > LENGTH_CREEP_WORDS) {
    flags.push(`length creep: avg ${avgWords.toFixed(1)} words / ${MAX_WORDS} cap across last ${AUDIT_INTERVAL}`);
  }

  // 3. Falling question-rate
  const questionCount = last.filter((c) => /\?\s*$/.test(c.text.trim())).length;
  if (questionCount <= 2) {
    flags.push(`falling question-rate: ${questionCount}/${AUDIT_INTERVAL} ended in '?'`);
  }

  const metrics = {
    avgWords,
    questionCount,
    jargonCount,
    sampled: AUDIT_INTERVAL,
  };

  if (flags.length === 0) {
    return { driftDetected: false, flags: [], newRaiseThreshold: null, metrics };
  }

  const proposed = Math.min(RAISE_THRESHOLD_CAP, currentRaiseThreshold + RAISE_THRESHOLD_BUMP);
  const newRaiseThreshold = proposed > currentRaiseThreshold ? proposed : null;

  return {
    driftDetected: true,
    flags,
    newRaiseThreshold,
    metrics,
  };
}
