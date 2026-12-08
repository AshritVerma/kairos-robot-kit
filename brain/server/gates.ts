/**
 * Code rules that can hold back a raised hand (docs/conditions.md):
 *   - min_gap: no raise within min_gap_s of the end of Kairos's last spoken contribution
 *     (answers to direct questions don't count);
 *   - floor: no raise while one labelled speaker has held the floor for more than ~30 s;
 *   - disclosure: no raise, update or replace on a personal disclosure (wsAudio turns it into a nod).
 * The first two are the timing gate (`timing_gate`); the third is the nonverbal disclosure policy.
 */

import { isSpeakerLabel } from './balance.js';
import type { SenseMakingResult, Utterance } from './state.js';

export type GateRule = 'min_gap' | 'floor' | 'disclosure';

/** More continuous speech than this, by one labelled speaker, closes the floor gate. */
export const FLOOR_LIMIT_S = 30;
/** A pause this long, or longer, ends a speaker's hold on the floor. */
export const FLOOR_PAUSE_S = 8;
/** About how fast people talk (150 words a minute), to time a line from its words. */
export const WORDS_PER_SECOND = 2.5;

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** How long it takes to say `words` words, in ms. */
export function speakingMs(words: number): number {
  return Math.round((words / WORDS_PER_SECOND) * 1000);
}

/**
 * What a decision would do to the hand: raise it (it was down), update or replace the thought behind a
 * raised hand, or nothing (a pass, a nod, a raise while the hand is already up, an update with no thought).
 */
export function moveEffect(action: SenseMakingResult['action'], handUp: boolean): 'raise' | 'update' | 'replace' | null {
  if (action === 'raise') return handUp ? null : 'raise';
  if (action === 'replace') return handUp ? 'replace' : 'raise';
  if (action === 'update') return handUp ? 'update' : null;
  return null;
}

/** When a line started being said, in session ms. Speech recognition only knows when it ended, so a line
 *  that ends sooner after its start than its words take to say is taken to have started earlier. */
export function spokenStartMs(u: Utterance): number {
  return Math.min(u.startMs, u.endMs - speakingMs(wordCount(u.text)));
}

export interface FloorHold {
  /** The speaker's anonymous label. */
  speaker: string;
  /** Seconds since the speaker took the floor, to the end of their latest line. */
  held_s: number;
}

/**
 * Who holds the floor: the speaker of the newest line, and for how long they have been talking without
 * anyone else (Kairos included) speaking and without a pause of FLOOR_PAUSE_S. Null when the newest
 * line has no speaker label, since then nobody can tell speakers apart.
 */
export function currentFloor(utterances: Utterance[]): FloorHold | null {
  const last = utterances[utterances.length - 1];
  if (!last || last.source === 'kairos' || !isSpeakerLabel(last.speaker)) return null;
  let start = spokenStartMs(last);
  for (let i = utterances.length - 2; i >= 0; i -= 1) {
    const u = utterances[i];
    if (u.source === 'kairos' || u.speaker !== last.speaker) break;
    if (start - u.endMs >= FLOOR_PAUSE_S * 1000) break;
    start = Math.min(start, spokenStartMs(u));
  }
  return { speaker: last.speaker, held_s: Math.round((last.endMs - start) / 100) / 10 };
}

/** Why the timing gate keeps a hand down. */
export interface GateBlock {
  rule: 'min_gap' | 'floor';
  detail: Record<string, unknown>;
}

const tenths = (s: number) => Math.round(s * 10) / 10;

/** The timing gate: why a hand can't go up now, or null if it can. */
export function timingGate(input: {
  now: number;
  /** When Kairos's last contribution ended or will end (ms since the epoch); null if it hasn't made one. */
  lastContributionEnd: number | null;
  minGapS: number;
  floor: FloorHold | null;
}): GateBlock | null {
  if (input.lastContributionEnd !== null && input.minGapS > 0) {
    const since = (input.now - input.lastContributionEnd) / 1000;
    if (since < input.minGapS) {
      return {
        rule: 'min_gap',
        detail: { min_gap_s: input.minGapS, since_s: tenths(Math.max(0, since)), opens_in_s: tenths(input.minGapS - since) },
      };
    }
  }
  if (input.floor && input.floor.held_s > FLOOR_LIMIT_S) {
    return { rule: 'floor', detail: { speaker: input.floor.speaker, held_s: input.floor.held_s, limit_s: FLOOR_LIMIT_S } };
  }
  return null;
}

/**
 * When Kairos's last spoken contribution ends. Set when it starts saying one (estimated from its words),
 * then moved to what the client reports: `playback` start (the words take that long from there) and
 * end or stopped (it ended then).
 */
export class ContributionClock {
  private last: { lineId: number; durationMs: number; endMs: number } | null = null;

  /** Kairos started saying contribution `lineId`, `words` words long, at `now`. */
  spoke(lineId: number, words: number, now = Date.now()): void {
    const durationMs = speakingMs(words);
    this.last = { lineId, durationMs, endMs: now + durationMs };
  }

  /** The client reported playing line `lineId` (`state` is start, end or stopped). */
  played(lineId: number, state: string, now = Date.now()): void {
    if (!this.last || this.last.lineId !== lineId) return;
    if (state === 'start') this.last.endMs = now + this.last.durationMs;
    else if (state === 'end' || state === 'stopped') this.last.endMs = now;
  }

  /** When the last contribution ended, or will end (ms since the epoch); null before the first. */
  get endMs(): number | null {
    return this.last?.endMs ?? null;
  }
}
