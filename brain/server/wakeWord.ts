/**
 * Wake-word detection for "Hey Kairos" and ASR variants.
 *
 * Ported from an earlier Python prototype. Two-shot pattern:
 *   1. Utterance starts with a wake phrase + has >=2 substantive tokens
 *      after the phrase → trigger call_on immediately.
 *   2. Utterance is just the wake phrase alone → set a 4.5s follow-up
 *      window. The next substantive utterance within the window triggers
 *      call_on. Anything else inside the window is dropped (no
 *      sense-making) so the model doesn't get distracted.
 * Either way, "say that again" and the like repeat Kairos's last line instead.
 */

import { AGENT_NAME, DEFAULT_NAME, HEARD_AS, nameAlternatives } from './agentName.js';

// Variant matcher: optional "hey" / "hey there" / "ok" prefix, then the
// Kairos name in any of its common ASR mishearings.
//
// Covered forms (case-insensitive):
//   Exact:          kairos
//   Split:          kai ros, kai-ros, ky ros, ky ross, chi ros
//   Homophone:      kyros, kiros, kyrus, karos, keros
//   Place name:     cairo, cairos, cairo's (a common ASR spelling)
//   Chi cluster:    chiros, chi ros
// These are the kit's own name. With KAIROS_NAME set (agentName.ts), the name
// is that one instead, with the spellings listed in KAIROS_NAME_HEARD_AS.
const _DEFAULT_NAME_ALTS = String.raw`kairos|kai[\s-]*ros+|ky[\s-]*ros+|kyros|kiros|kyr[ou]s|karos|keros|cairo'?s?|chi[\s-]*ros|chiros`;

const _SUBSTANTIVE_TOKEN_RE = /[A-Za-z0-9']+/g;

// Finding the name after the start of an utterance. A false alarm costs more
// here, so only the closest ASR spellings of "Kairos" count (not "cairo" on
// its own, which comes up in ordinary talk), and only when the name is used to
// address it:
//   "Let's ask. Kairos, what was the author worried about?"   (a later sentence opens with it)
//   "Let's ask Kairos what the author was worried about."     ("ask Kairos ...")
//   "What do you think, Kairos?"                               (vocative ending a question)
// Mentions in the third person ("what kairos is getting at with that",
// "Thanks, kairos.", "do you agree with kairos?") do not count.
const _DEFAULT_NAME = String.raw`(?:kairos|kai[\s-]*ros+|kyros|kiros|kyr[ou]s|cairos|cairo's)`;
const _SENTENCE_SPLIT_RE = /(?<=[.!?])\s+/;

/** The regular expressions that find the name in an utterance. */
export interface WakePatterns {
  /** The name opening an utterance, after an optional "hey"; group 1 is what follows it. */
  wake: RegExp;
  /** A later sentence opening with the name; group 1 a comma after it, group 2 the rest. */
  sentenceOpens: RegExp;
  /** "ask <name> ..."; group 1 is what is asked. */
  ask: RegExp;
  /** "..., <name>?"; group 1 is the question. */
  vocative: RegExp;
}

/**
 * The patterns for a name. The kit's own name keeps its hand-tuned spellings,
 * a narrower set after the start of an utterance than at it. A name of your own
 * is matched as written, plus the spellings in `heardAs`, in both places: so
 * choose a name that isn't an everyday word in your room.
 */
export function wakePatterns(name = AGENT_NAME, heardAs: string[] = HEARD_AS): WakePatterns {
  const alternatives = nameAlternatives(name, heardAs);
  // A name with no letter or digit has no spelling to listen for (it would match every line): the kit's name then.
  const own = name.toLowerCase() !== DEFAULT_NAME.toLowerCase() && alternatives !== '';
  const atStart = own ? alternatives : _DEFAULT_NAME_ALTS;
  const later = own ? `(?:${atStart})` : _DEFAULT_NAME;
  // \b only knows ASCII letters, so a name of your own ("Zoë") ends where no letter or digit follows.
  const end = own ? String.raw`(?![\p{L}\p{N}])` : String.raw`\b`;
  const flags = own ? 'iu' : 'i';
  return {
    wake: new RegExp(String.raw`^\s*(?:(?:hey|ok|hi)[\s,!.?-]*(?:there[\s,!.?-]*)?)?(?:${atStart})${end}[\s,!.?-]*(.*)$`, flags),
    sentenceOpens: new RegExp(String.raw`^\s*(?:(?:hey|ok|hi)[\s,]+)?${later}${end}(\s*,)?\s*(.*)$`, flags),
    ask: new RegExp(String.raw`\bask\s+(?:(?:hey|ok)[\s,]+)?${later}${end}[\s,:;-]*(.*)$`, flags),
    vocative: new RegExp(String.raw`^(.*?\S)\s*,\s*${later}\s*\?\s*$`, flags),
  };
}

/** The patterns for this process's name. */
const _PATTERNS = wakePatterns();

/** If the utterance addresses Kairos by name somewhere after its start,
 *  return what was asked (possibly empty); otherwise null. */
export function midUtteranceAddress(text: string, patterns: WakePatterns = _PATTERNS): string | null {
  const t = (text ?? '').trim();
  if (!t) return null;
  const sentences = t.split(_SENTENCE_SPLIT_RE);
  for (let i = 1; i < sentences.length; i++) {
    const m = sentences[i].match(patterns.sentenceOpens);
    // "Kairos, ..." or a question to it; not "Kairos is wrong about that."
    if (m && (m[1] || /\?\s*$/.test(sentences[i]))) {
      return [m[2], ...sentences.slice(i + 1)].join(' ').trim();
    }
  }
  const ask = t.match(patterns.ask);
  if (ask) return (ask[1] ?? '').trim();
  for (const s of sentences) {
    const v = s.match(patterns.vocative);
    if (v) return `${v[1].trim()}?`;
  }
  return null;
}

/**
 * Imperative directives that, when found at the start of the wake-word
 * remainder, should fire call_on immediately even if the rest of the
 * utterance is short (would normally fall into the follow-up window).
 *
 * Example matches:
 *   "Kairos speak"            → speak
 *   "Kyros speaks"            → speaks (people say it as a narration, too)
 *   "Hey kairos, go ahead"    → go ahead
 *   "Kairos say something"    → say something
 *   "Kairos your turn"        → your turn
 *   "Kairos chime in"         → chime in
 */
const _SPEAK_DIRECTIVE_RE =
  /^(?:(?:speak|talk|answer|contribute|respond|say|tell|chime|weigh|jump)(?:s|ing)?|go(?:es)?|please|now|your[\s-]*turn)\b/i;

/**
 * Asking Kairos to say its last line again. The request has to be the whole
 * sentence, so "say that again, please?" repeats but "repeat that point about
 * the reading" is a new question.
 *
 * Example matches: "say that again", "can you repeat that?", "repeat please",
 * "what did you say?", "what was that?", "come again?", "one more time", "pardon?"
 */
const _REPEAT_DIRECTIVE_RE =
  /^(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:(?:say|read)\s+(?:(?:that|it|this)\s+)?(?:again|one\s+more\s+time)|repeat(?:\s+(?:that|it|this|yourself|the\s+question|what\s+you\s+(?:just\s+)?said))?(?:\s+again)?|what\s+did\s+you\s+(?:just\s+)?say|what\s+was\s+that|come\s+again|one\s+more\s+time|again|pardon(?:\s+me)?)(?:[\s,]+please)?\s*(?:[.!?]|$)/i;

export const WAKE_FOLLOWUP_WINDOW_MS = 4500;

export function isWakeWord(text: string, patterns: WakePatterns = _PATTERNS): boolean {
  return patterns.wake.test((text ?? '').trim());
}

export function wakeWordRemainder(text: string, patterns: WakePatterns = _PATTERNS): string {
  const m = (text ?? '').trim().match(patterns.wake);
  if (!m) return '';
  return (m[1] ?? '').trim();
}

export function hasSubstantiveContent(text: string): boolean {
  const matches = (text ?? '').trim().match(_SUBSTANTIVE_TOKEN_RE);
  return (matches?.length ?? 0) >= 2;
}

/** True if the post-wake-word remainder begins with a speak imperative
 *  (e.g., "speak", "go ahead", "your turn") and therefore should fire
 *  call_on immediately, regardless of how short the rest is. */
export function isSpeakDirective(remainder: string): boolean {
  return _SPEAK_DIRECTIVE_RE.test((remainder ?? '').trim());
}

/** True if the post-wake-word remainder asks Kairos to say its last line again. */
export function isRepeatDirective(remainder: string): boolean {
  return _REPEAT_DIRECTIVE_RE.test((remainder ?? '').trim());
}

/** Result of evaluating an utterance against the wake-word state machine. */
export type WakeAction =
  | { kind: 'trigger_call_on'; reason: 'substantive_wake' | 'followup' | 'speak_directive' | 'mid_utterance' }
  | { kind: 'repeat' }
  | { kind: 'open_followup_window'; until: number }
  | { kind: 'in_window_silent_drop' }
  | { kind: 'normal_sensemaking' };

/** Per-session wake-word state holder. */
export class WakeState {
  private waitUntilMs = 0;

  /** `patterns`: the name to listen for (default: this process's, from KAIROS_NAME). */
  constructor(private readonly patterns: WakePatterns = _PATTERNS) {}

  /** Decide what to do with `text` finalized at `nowMs` (session-relative). */
  evaluate(text: string, nowMs: number): WakeAction {
    if (isWakeWord(text, this.patterns)) {
      const remainder = wakeWordRemainder(text, this.patterns);
      if (isRepeatDirective(remainder)) {
        this.waitUntilMs = 0;
        return { kind: 'repeat' };
      }
      // "Kairos speak" / "Kairos go ahead" / "Kairos your turn" — short
      // imperatives that mean "contribute now". Don't wait for substantive
      // content; trigger call_on immediately.
      if (isSpeakDirective(remainder)) {
        this.waitUntilMs = 0;
        return { kind: 'trigger_call_on', reason: 'speak_directive' };
      }
      if (hasSubstantiveContent(remainder)) {
        this.waitUntilMs = 0;
        return { kind: 'trigger_call_on', reason: 'substantive_wake' };
      }
      const until = nowMs + WAKE_FOLLOWUP_WINDOW_MS;
      this.waitUntilMs = until;
      return { kind: 'open_followup_window', until };
    }

    // The name used to address Kairos later in the utterance.
    const addressed = midUtteranceAddress(text, this.patterns);
    if (addressed !== null) {
      if (isRepeatDirective(addressed)) {
        this.waitUntilMs = 0;
        return { kind: 'repeat' };
      }
      if (isSpeakDirective(addressed) || hasSubstantiveContent(addressed)) {
        this.waitUntilMs = 0;
        return { kind: 'trigger_call_on', reason: 'mid_utterance' };
      }
      const until = nowMs + WAKE_FOLLOWUP_WINDOW_MS;
      this.waitUntilMs = until;
      return { kind: 'open_followup_window', until };
    }

    if (this.waitUntilMs && nowMs <= this.waitUntilMs) {
      if (isRepeatDirective(text)) {
        this.waitUntilMs = 0;
        return { kind: 'repeat' };
      }
      if (hasSubstantiveContent(text)) {
        this.waitUntilMs = 0;
        return { kind: 'trigger_call_on', reason: 'followup' };
      }
      return { kind: 'in_window_silent_drop' };
    }

    if (this.waitUntilMs && nowMs > this.waitUntilMs) {
      this.waitUntilMs = 0;
    }
    return { kind: 'normal_sensemaking' };
  }

  /** Reset for tests. */
  reset(): void {
    this.waitUntilMs = 0;
  }
}
