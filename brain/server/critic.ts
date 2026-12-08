/**
 * Loop 3.5 — Self-critique.
 *
 * Fast Haiku gate between drafting and speaking. Applies the negative
 * rubric one more time to the candidate contribution. Returns SHIP or
 * REVISE: <reason>. The caller decides whether to regenerate.
 *
 * Disabled at runtime by setting KAIROS_CRITIC_ENABLED=0 (default on).
 */

import Anthropic from '@anthropic-ai/sdk';
import { CRITIC_ANSWER_SYSTEM, CRITIC_SYSTEM, criticUser } from './prompts.js';
import { FAST_MODEL, replyOptions } from './models.js';

const CRITIC_MODEL = FAST_MODEL;

export interface CriticVerdict {
  ship: boolean;
  /** Human-readable reason. "ok" when shipping, otherwise the revise reason. */
  reason: string;
}

export interface CriticInput {
  proposedContribution: string;
  /** Answers to direct questions are judged without the closing-question rule. Default 'provocation'. */
  kind?: 'provocation' | 'answer';
  recentTranscript: string;
  recentKairosContributions: string;
  /** Reading names, so citing one isn't mistaken for making things up. */
  courseReadings?: string[];
  /** Optional cancellation signal — bails out without an Anthropic call when
   *  already aborted, and propagates to the SDK so the call is cancelled
   *  upstream when the session closes. */
  signal?: AbortSignal;
}

/** Returns true unless explicitly disabled by env. */
export function isCriticEnabled(): boolean {
  return process.env.KAIROS_CRITIC_ENABLED !== '0';
}

/**
 * Run the critic against a candidate draft. Never throws — on any failure
 * (no API key, transport error, garbled output) returns ship=true so the
 * pipeline degrades gracefully rather than swallowing Kairos's voice.
 */
export async function runCritic(
  anthropic: Anthropic | null,
  input: CriticInput,
): Promise<CriticVerdict> {
  const trimmed = input.proposedContribution.trim();
  if (!trimmed) {
    // An empty draft should never be spoken, regardless of API state.
    return { ship: false, reason: 'empty draft' };
  }
  if (input.signal?.aborted) {
    return { ship: false, reason: 'session aborted' };
  }
  if (!anthropic) {
    return { ship: true, reason: 'critic skipped: ANTHROPIC_API_KEY missing' };
  }
  try {
    const response = await anthropic.messages.create(
      {
        model: CRITIC_MODEL,
        ...replyOptions(CRITIC_MODEL, 50),
        system: input.kind === 'answer' ? CRITIC_ANSWER_SYSTEM : CRITIC_SYSTEM,
        messages: [
          {
            role: 'user',
            content: criticUser({
              proposed_contribution: trimmed,
              recent_transcript: input.recentTranscript,
              recent_kairos_contributions: input.recentKairosContributions,
              course_readings: input.courseReadings,
            }),
          },
        ],
      },
      input.signal ? { signal: input.signal } : undefined,
    );
    const text = response.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')
      .trim();
    return parseVerdict(text);
  } catch (err) {
    if (input.signal?.aborted) {
      return { ship: false, reason: 'session aborted' };
    }
    console.warn('[Critic] error, shipping original:', err);
    return { ship: true, reason: `critic errored: ${String(err)}` };
  }
}

export function parseVerdict(text: string): CriticVerdict {
  const cleaned = text.trim().replace(/^```\w*\n?/, '').replace(/```$/, '').trim();
  if (!cleaned) return { ship: true, reason: 'critic returned empty; shipping original' };
  if (/^SHIP\b/i.test(cleaned)) {
    return { ship: true, reason: 'ok' };
  }
  const reviseMatch = cleaned.match(/^REVISE\s*:?\s*(.+)$/is);
  if (reviseMatch) {
    return { ship: false, reason: reviseMatch[1].trim() };
  }
  // Garbled output — be permissive and ship to avoid silencing Kairos.
  return { ship: true, reason: `critic garbled (${cleaned.slice(0, 60)}); shipping original` };
}

/** True when a line ends like a finished sentence (quote markup aside): a period,
 *  question mark, exclamation mark or ellipsis, optionally followed by closing quotes
 *  or brackets. Used to catch drafts that stop mid-sentence. */
export function looksComplete(line: string): boolean {
  const plain = line.replace(/<<\/?q[^>]*>>/g, '').trim();
  return /[.?!\u2026]["'\u201d\u2019)\]]*$/.test(plain);
}
