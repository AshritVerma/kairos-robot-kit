/**
 * Who has spoken how much in a session, by anonymous speaker label ("Voice 2"): turns and words,
 * for the whole session and the last five minutes (docs/conditions.md). With the `balance` setting
 * on, sense-making gets the counts in one line, so it can favour moves that open the floor to the
 * quieter voices. GET /api/session shows them either way. Only labels are kept, never names.
 */

import type { Utterance } from './state.js';

/** The recent window, in seconds. */
export const BALANCE_WINDOW_S = 300;

/** True for a label that tells speakers apart: not empty, not Kairos, and not "Student", the label
 *  an utterance gets when nobody said who was speaking (SessionState.currentSpeakerLabel). */
export function isSpeakerLabel(label: string | null | undefined): boolean {
  const l = (label ?? '').trim().toLowerCase();
  return l !== '' && l !== 'student' && l !== 'kairos';
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export interface Counts {
  turns: number;
  words: number;
  recent_turns: number;
  recent_words: number;
}

export interface VoiceCounts extends Counts {
  label: string;
}

export interface BalanceSnapshot {
  window_s: number;
  /** Labelled voices, in label order ("Voice 2" before "Voice 10"). */
  voices: VoiceCounts[];
  /** Lines nobody labelled. */
  unlabelled: Counts;
}

/** The recent list never grows past this, however busy the room. */
const MAX_RECENT = 2000;

export class SpeakerBalance {
  private totals = new Map<string, { turns: number; words: number }>();
  /** Lines in the recent window, oldest first; '' is the unlabelled speaker. */
  private recent: { label: string; words: number; at: number }[] = [];

  /** Count a line of the transcript; `at` is when it ended (ms since the epoch). Kairos's own lines don't count. */
  add(u: Utterance, at: number): void {
    if (u.source === 'kairos') return;
    const label = isSpeakerLabel(u.speaker) ? u.speaker.trim() : '';
    const words = wordCount(u.text);
    const total = this.totals.get(label) ?? { turns: 0, words: 0 };
    total.turns += 1;
    total.words += words;
    this.totals.set(label, total);
    this.recent.push({ label, words, at });
    this.prune(at);
  }

  private prune(now: number): void {
    const cutoff = now - BALANCE_WINDOW_S * 1000;
    let drop = 0;
    while (drop < this.recent.length && this.recent[drop].at < cutoff) drop += 1;
    drop = Math.max(drop, this.recent.length - MAX_RECENT);
    if (drop > 0) this.recent.splice(0, drop);
  }

  snapshot(now = Date.now()): BalanceSnapshot {
    const cutoff = now - BALANCE_WINDOW_S * 1000;
    const counts = new Map<string, Counts>();
    for (const [label, t] of this.totals) counts.set(label, { turns: t.turns, words: t.words, recent_turns: 0, recent_words: 0 });
    for (const r of this.recent) {
      if (r.at < cutoff) continue;
      const c = counts.get(r.label);
      if (!c) continue;
      c.recent_turns += 1;
      c.recent_words += r.words;
    }
    const voices = [...counts]
      .filter(([label]) => label !== '')
      .map(([label, c]) => ({ label, ...c }))
      .sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));
    return {
      window_s: BALANCE_WINDOW_S,
      voices,
      unlabelled: counts.get('') ?? { turns: 0, words: 0, recent_turns: 0, recent_words: 0 },
    };
  }

  /** The line for sense-making's input, or null while fewer than two labelled voices have spoken. */
  line(now = Date.now()): string | null {
    const { voices } = this.snapshot(now);
    if (voices.length < 2) return null;
    const counts = voices
      .map((v) => `${v.label} ${v.recent_turns}/${v.recent_words} (${v.turns}/${v.words})`)
      .join(', ');
    return `Speaker balance by anonymous voice, turns/words in the last 5 minutes (whole session in parentheses): ${counts}. Prefer moves that open the floor to the voices that have spoken least, without naming or singling out anyone.`;
  }

  reset(): void {
    this.totals.clear();
    this.recent = [];
  }
}
