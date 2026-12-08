/**
 * Quote parsing + verbatim verification.
 *
 * The drafting prompt instructs Kairos to optionally surface verbatim
 * quotes using a small inline markup:
 *
 *   <<q src="Maya">>talking to a robot isn't real connection<</q>>
 *   <<q src="3/4 class">>a friend who always agrees isn't much of a friend<</q>>
 *
 * This module is the only place that knows about that markup. It:
 *
 *   1. Parses <<q src="...">>...<</q>> blocks out of the raw draft text.
 *   2. Looks each one up against either the past-class moment index
 *      (for source="<date> class") or the current-session transcript
 *      (for everything else — treated as a speaker label).
 *   3. Returns clean spoken text (no markers, just the inner words) plus
 *      a structured list of *verified* quotes the UI can attach as chips.
 *
 * If a quote can't be verified, the wrapper is stripped but the inner
 * text is kept verbatim — Kairos still says something coherent, but the
 * UI won't promote it as a quote.
 */

import { findMomentByVerbatim } from './momentIndex.js';
import type { DraftQuote } from './state.js';

const QUOTE_RE = /<<q\s+src=(?:"([^"]+)"|'([^']+)')\s*>>([\s\S]*?)<<\/q>>/gi;

export interface VerifyOptions {
  /** Recent live transcript window keyed by lower-cased speaker label.
   *  Each entry is the concatenated text from that speaker over the last
   *  N seconds. Used to verify current-class quotes. Empty map disables
   *  current-class verification (all current-class quotes will fail
   *  through to "stripped"). */
  speakerCorpus: Map<string, string>;
}

export interface ParseResult {
  /** Clean spoken text, with all <<q>> wrappers removed (verified or not). */
  text: string;
  /** Verified, normalized quotes. May be empty. */
  quotes: DraftQuote[];
  /** Quotes that the drafter emitted but failed verification. Logged but
   *  not surfaced in the UI. */
  rejected: Array<{ source: string; verbatim: string; reason: string }>;
}

/**
 * Heuristic: does `corpus` contain `verbatim`, allowing for whitespace
 * normalization and forgiving punctuation? We collapse whitespace and
 * strip filler punctuation on both sides before comparing. Case-insensitive.
 */
function corpusContainsVerbatim(corpus: string, verbatim: string): boolean {
  const norm = (s: string) =>
    s.toLowerCase()
      .replace(/[\u2018\u2019\u201C\u201D"'`]/g, '')
      .replace(/[.,;:!?…]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const a = norm(corpus);
  const b = norm(verbatim);
  if (!b) return false;
  return a.includes(b);
}

function classifySource(src: string): { kind: DraftQuote['kind']; source: string } {
  // Heuristic: "<date> class" or anything containing a slash → past;
  // otherwise treat as a speaker label (current-session quote).
  const lower = src.toLowerCase().trim();
  if (/\bclass\b/.test(lower) || /\d+\s*\/\s*\d+/.test(lower) || /transcript/.test(lower)) {
    return { kind: 'past', source: src };
  }
  return { kind: 'current', source: src };
}

/**
 * Parse `raw` for <<q>> blocks, verify each, and return clean text +
 * verified quotes. The order of quotes matches their order in the draft.
 */
export function parseAndVerifyQuotes(raw: string, opts: VerifyOptions): ParseResult {
  const quotes: DraftQuote[] = [];
  const rejected: ParseResult['rejected'] = [];

  // First pass: collect blocks. Replace each one with just its inner
  // verbatim text so the spoken contribution stays clean.
  const cleaned = raw.replace(QUOTE_RE, (_match, srcDouble, srcSingle, inner) => {
    const src = String(srcDouble ?? srcSingle ?? '').trim();
    const verbatim = String(inner ?? '').trim();
    if (!src || !verbatim) {
      rejected.push({ source: src, verbatim, reason: 'empty source or text' });
      return verbatim;
    }
    const { kind, source } = classifySource(src);

    let verified = false;
    let reason = '';
    if (kind === 'past') {
      const moment = findMomentByVerbatim(verbatim);
      if (moment) {
        verified = true;
      } else {
        // Looser: case-insensitive whitespace-normalized match against
        // the broader past corpus is too expensive here (we'd have to
        // hold all moments in scope). We rely on the moment index as
        // the source of truth and reject everything else.
        reason = 'no matching past-class moment found';
      }
    } else {
      const speakerKey = source.toLowerCase();
      const corpus = opts.speakerCorpus.get(speakerKey) ?? '';
      if (corpus && corpusContainsVerbatim(corpus, verbatim)) {
        verified = true;
      } else {
        reason = corpus
          ? `quote not found in ${source}'s recent transcript`
          : `${source} has not spoken in the recent window`;
      }
    }

    if (verified) {
      quotes.push({ source, verbatim, kind });
    } else {
      rejected.push({ source, verbatim, reason });
    }
    return verbatim;
  });

  // Tidy up double-spaces left behind by the replace.
  const text = cleaned.replace(/\s+/g, ' ').trim();
  return { text, quotes, rejected };
}

/** Strip <<q>> markup with no verification — used only when the moment
 *  index isn't available (degraded mode) so we never speak the markers. */
export function stripQuoteMarkup(raw: string): string {
  return raw.replace(QUOTE_RE, (_m, _d, _s, inner) => String(inner ?? '').trim()).replace(/\s+/g, ' ').trim();
}

/**
 * Build a corpus map from session utterances for current-class
 * verification. Keys are lower-cased speaker labels; values are the
 * concatenated text of every utterance from that speaker over the last
 * `windowSeconds`. Excludes Kairos self-utterances.
 */
export function buildSpeakerCorpus(
  utterances: Array<{ speaker: string; text: string; endMs: number; source?: string }>,
  startedAt: number,
  windowSeconds = 600,
): Map<string, string> {
  const cutoff = Date.now() - windowSeconds * 1000;
  const map = new Map<string, string>();
  for (const u of utterances) {
    if (u.source === 'kairos') continue;
    if (startedAt + u.endMs < cutoff) continue;
    const key = u.speaker.toLowerCase();
    const prev = map.get(key) ?? '';
    map.set(key, prev ? `${prev} ${u.text}` : u.text);
  }
  return map;
}
