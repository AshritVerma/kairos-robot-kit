/**
 * Per-session state for /ws/audio. Mirrors the shape of an earlier prototype's
 * `backend/state.py` closely enough that the wire protocol is
 * indistinguishable to the frontend.
 *
 * The big difference from the Python version: there is exactly one open
 * WebSocket per session. Multi-client broadcast is not modelled here yet.
 */

import { AGENT_NAME } from './agentName.js';
import { SpeakerBalance } from './balance.js';
import { effectiveSettings, type ConditionRequest, type ConditionSettings } from './conditions.js';

export type KairosState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'hand_raised'
  | 'speaking';

export interface Utterance {
  /** Stable, session-scoped id. Used by trigger-attribution so the thread
   *  and contribution-log can point back at the exact utterance(s) that
   *  triggered Kairos. Monotonic counter, formatted as `u<n>`. */
  id: string;
  /** Display name for who said this. Without diarization this is whatever
   *  `SessionState.currentSpeakerLabel` was at the moment the utterance
   *  finalized — typically the prof clicked the pill and named the speaker
   *  ("Maya", "Tom"), defaulting to "Student". For Kairos self-utterances,
   *  this is "kairos". */
  speaker: string;
  text: string;
  startMs: number;
  endMs: number;
  /** Marks a Kairos self-utterance so the transcript can dedupe. */
  source?: 'kairos';
}

/** Loosely typed angle — Claude tends to use words like "challenge",
 *  "surface", "question", "connect". We accept any short string. */
export type ThreadAngle = string;

/** Provenance metadata: which utterance(s), said by which speaker(s),
 *  caused Kairos to raise/update/replace the thread. The sense-making
 *  model is asked to pick indices into the numbered transcript window;
 *  we map those back to session-scoped utterance ids before storing. */
export interface TriggerRef {
  /** Session-scoped utterance ids (e.g., ["u14", "u15"]). The frontend
   *  uses these to scroll/flash the transcript when the user clicks the
   *  trigger chip on a Kairos contribution. */
  utteranceIds: string[];
  /** Speaker labels parallel to utteranceIds, deduped and order-preserved.
   *  Without diarization these are whatever was tagged via the speaker
   *  pill at ingest time ("Maya", "Tom", "Student"). */
  speakers: string[];
  /** Short verbatim snippet of the primary trigger utterance, for the UI
   *  to render in the chip tooltip and the Why-panel. */
  snippet: string;
}

export interface Thread {
  hook: string;
  angle: ThreadAngle;
  preview: string;
  /** Optional supporting quote from a reading. */
  sourcePassage?: string;
  /** Cached when the thread was raised, in ms since session start. */
  basedOnTranscriptMs: number;
  /** What in the transcript triggered this thread. Set whenever
   *  sense-making produces raise/update/replace; carried forward so
   *  Kairos's contribution can cite the actual prompt. */
  trigger?: TriggerRef;
}

export interface SenseMakingResult {
  /** "acknowledge" is a silent nod, offered only when the session's `acknowledge` setting is on. */
  action: 'pass' | 'raise' | 'update' | 'replace' | 'acknowledge';
  hook: string;
  angle: ThreadAngle;
  sourcePassage: string;
  /** Self-reported certainty in [0, 1]. Below KAIROS_RAISE_THRESHOLD,
   *  raise/update/replace are downgraded to pass. Defaults to 0 for
   *  legacy parses. */
  confidence: number;
  reason: string;
  /** 1-based indices into the numbered transcript window the model saw.
   *  Empty for "pass" actions or when the model didn't comply. */
  triggerIndices: number[];
  /** The action the confidence gate turned into a pass, if it did. */
  gatedFrom?: 'raise' | 'update' | 'replace';
  /** The threshold a raise / update / replace was gated against. */
  threshold?: number;
  /** Disclosure policy only: the model's judgment that its trigger lines are a personal disclosure
   *  (sense-making's "disclosure" field; docs/conditions.md). */
  disclosure?: boolean;
}

/** A raise the timing gate held back (docs/conditions.md). Sense-making is told about it, so it can
 *  raise the thought again once the gate opens, if the thought still fits. */
export interface HeldRaise {
  hook: string;
  angle: string;
  rule: 'min_gap' | 'floor';
  /** ms since the epoch. */
  at: number;
}

/** A verbatim quote the drafter wants to surface in the contribution.
 *  - `past` quotes come from the past-class moment index; `source` is a
 *    class label like "3/4 class".
 *  - `current` quotes come from the live transcript; `source` is the
 *    speaker label as tagged by the speaker pill (e.g., "Maya").
 *  Verbatim text is always cross-checked by the critic before shipping;
 *  hallucinated quotes are stripped (the wrapper is removed but the
 *  inner words are kept so Kairos still has something to say). */
export interface DraftQuote {
  source: string;
  verbatim: string;
  kind: 'past' | 'current';
}

export interface Draft {
  text: string;
  basedOnTranscriptMs: number;
  /** Quote payload extracted from <<q>> blocks in the model output and
   *  surviving critic verification. Empty when the drafter chose not to
   *  quote anyone (the common case). */
  quotes?: DraftQuote[];
}

/** Per-spoken-contribution attribution record. Saved to
 *  `SessionState.contributionLog` and exposed via
 *  GET /api/session/contributions. */
export interface ContributionLogEntry {
  /** Wall-clock ms timestamp. */
  at: number;
  /** What Kairos actually said. */
  text: string;
  /** Trigger metadata (which speaker(s)/utterance(s) prompted the move).
   *  Absent on cold-call paths with no recent speakers. */
  trigger?: TriggerRef;
  /** Verbatim quotes that survived critic verification. */
  quotes: DraftQuote[];
}

/**
 * Session-scoped persona-drift state. The auditor (server/auditor.ts) bumps
 * `raiseThreshold` when it detects jargon creep, length creep, or a falling
 * question-rate in Kairos's recent contributions. Sense-making consults this
 * threshold when gating raise/update/replace.
 */
export interface SessionDrift {
  /** Override for the sense-making confidence gate. null = no override. */
  raiseThreshold: number | null;
  /** Append-only log of audit findings, useful for observability. */
  reasons: { at: number; flags: string[]; newRaiseThreshold: number | null }[];
  /** Number of audits run this session. */
  auditCount: number;
}

/** Hard caps on per-session arrays so a long classroom session can't OOM
 *  the process. Both are well above what sensemaking/drafting/critic ever
 *  read (60 s of transcript, last 3 contributions), so capping at these
 *  values has no behavioural effect — we only drop the oldest entries.
 */
const MAX_UTTERANCES = 500;
const MAX_RECENT_HOOKS = 50;

/**
 * Single live session per WebSocket. We intentionally keep this small —
 * historical transcripts live in the RAG store, not here.
 */
export class SessionState {
  state: KairosState = 'idle';
  startedAt = Date.now();
  utterances: Utterance[] = [];
  thread: Thread | null = null;
  currentDraft: Draft | null = null;
  /** Used by drafting/sense-making to dedupe re-raised threads. */
  recentlySpokenHooks: { hook: string; spokenAt: number; kind?: 'provocation' | 'answer' }[] = [];
  muted = false;
  voiceId: string | null = null;
  promptVersion: 'v1' | 'v2' = 'v2';
  drift: SessionDrift = { raiseThreshold: null, reasons: [], auditCount: 0 };
  /** Self-assessment log: one entry per spoken Kairos contribution,
   *  recording what it said, what triggered it (speaker(s), utterance
   *  ids, snippet), and any verbatim quotes it surfaced. The Why-panel
   *  reads this; bounded to ~200 entries server-side. */
  contributionLog: ContributionLogEntry[] = [];
  /** Active speaker label applied to all subsequent ingested utterances.
   *  Without diarization, the prof/TA tags the current speaker via the
   *  Speaker pill in the control bar; that label flows here. Defaults to
   *  "Student" — never blank, so attribution always renders something. */
  currentSpeakerLabel = 'Student';
  /** What Kairos speaks through ("jibo", "laptop", "hologram", or any robot's
   *  name) and in whose voice ("griffin", "elevenlabs", "robot"), from the
   *  client's `condition` message, plus an optional one-sentence description
   *  of the body that the robot sends about itself. */
  condition: { body: string | null; voice: string | null; bodyDescription?: string | null } = { body: null, voice: null, bodyDescription: null };
  /** The per-session condition settings the client asked for (docs/conditions.md); `settings` has
   *  the values in force. Like the speaker label, they survive `reset()`. */
  conditionRequest: ConditionRequest = {};
  /** Who has spoken how much, by anonymous speaker label. */
  readonly balance = new SpeakerBalance();
  /** A raise the timing gate held back, until a hand goes up or Kairos speaks. */
  heldRaise: HeldRaise | null = null;
  /** Monotonic id counter for Utterance.id. Reset on `reset()`. */
  private utteranceCounter = 0;

  /** The condition settings in force: what the client asked for, else the server's KAIROS_* defaults. */
  get settings(): ConditionSettings {
    return effectiveSettings(this.conditionRequest);
  }

  /** Mint the next session-scoped utterance id. */
  nextUtteranceId(): string {
    this.utteranceCounter += 1;
    return `u${this.utteranceCounter}`;
  }

  /** Set the active speaker label. Trims, replaces blanks with "Student".
   *  All subsequently ingested utterances inherit this label. */
  setCurrentSpeakerLabel(label: string): void {
    const trimmed = (label ?? '').trim();
    this.currentSpeakerLabel = trimmed || 'Student';
  }

  appendUtterance(u: Utterance): void {
    this.utterances.push(u);
    this.balance.add(u, this.startedAt + u.endMs);
    if (this.utterances.length > MAX_UTTERANCES) {
      this.utterances.splice(0, this.utterances.length - MAX_UTTERANCES);
    }
  }

  /** Append a Kairos self-utterance to the recently-spoken log, keeping the
   *  array bounded so a long session can't grow unbounded. */
  appendSpokenHook(
    hook: string,
    spokenAt: number = Date.now(),
    kind: 'provocation' | 'answer' = 'provocation',
  ): void {
    this.recentlySpokenHooks.push({ hook, spokenAt, kind });
    if (this.recentlySpokenHooks.length > MAX_RECENT_HOOKS) {
      this.recentlySpokenHooks.splice(0, this.recentlySpokenHooks.length - MAX_RECENT_HOOKS);
    }
  }

  /** Last N seconds of transcript text, joined newline-separated. */
  recentTranscript(lastSeconds = 30): string {
    const cutoff = Date.now() - lastSeconds * 1000;
    return this.utterances
      .filter((u) => this.startedAt + u.endMs >= cutoff)
      .map((u) => u.text)
      .join('\n');
  }

  /** The last `maxLines` lines from the last `lastSeconds`, each starting with
   *  its speaker (its name, "Kairos" unless KAIROS_NAME says otherwise, for its own lines). */
  recentLines(lastSeconds = 30, maxLines = 4): string {
    const cutoff = Date.now() - lastSeconds * 1000;
    return this.utterances
      .filter((u) => this.startedAt + u.endMs >= cutoff)
      .slice(-maxLines)
      .map((u) => `${u.source === 'kairos' ? AGENT_NAME : u.speaker}: ${u.text}`)
      .join('\n');
  }

  /** What people said since Kairos last spoke: at most the last `maxLines`
   *  lines from the last `lastSeconds`, without speakers. */
  linesSinceKairos(lastSeconds = 30, maxLines = 2): string {
    const cutoff = Date.now() - lastSeconds * 1000;
    const recent = this.utterances.filter((u) => this.startedAt + u.endMs >= cutoff);
    const lastKairos = recent.map((u) => u.source).lastIndexOf('kairos');
    return recent
      .slice(lastKairos + 1)
      .slice(-maxLines)
      .map((u) => u.text)
      .join('\n');
  }

  /** Same window as `recentTranscript`, but as the original Utterance
   *  objects so callers can still see speaker + id. Excludes Kairos
   *  self-utterances — sense-making's "trigger" should always be a
   *  human turn, never Kairos responding to itself. */
  recentUtterances(lastSeconds = 30): Utterance[] {
    const cutoff = Date.now() - lastSeconds * 1000;
    return this.utterances.filter(
      (u) => u.source !== 'kairos' && this.startedAt + u.endMs >= cutoff,
    );
  }

  /** Full transcript text, newline-joined. */
  fullTranscript(): string {
    return this.utterances.map((u) => u.text).join('\n');
  }

  /**
   * Last `count` things Kairos has actually said this session, formatted
   * as a bulleted list with approximate "Xs ago" timestamps. Used by
   * sensemaking to enforce anti-repetition.
   *
   * `recentlySpokenHooks` stores spoken contribution text under a
   * legacy field name (`hook`) — the field is the literal text Kairos
   * said, not the original sense-making hook.
   */
  recentKairosContributions(count = 3): string {
    if (this.recentlySpokenHooks.length === 0) return '';
    const slice = this.recentlySpokenHooks.slice(-count);
    const now = Date.now();
    return slice
      .map((c) => {
        const secAgo = Math.max(0, Math.round((now - c.spokenAt) / 1000));
        return `- (${secAgo}s ago) "${c.hook}"`;
      })
      .join('\n');
  }

  /** True if Kairos spoke within the last `windowSeconds` seconds. */
  spokeRecently(windowSeconds = 90): boolean {
    if (this.recentlySpokenHooks.length === 0) return false;
    const last = this.recentlySpokenHooks[this.recentlySpokenHooks.length - 1];
    return Date.now() - last.spokenAt < windowSeconds * 1000;
  }

  reset(): void {
    this.state = 'idle';
    this.startedAt = Date.now();
    this.utterances = [];
    this.thread = null;
    this.currentDraft = null;
    this.recentlySpokenHooks = [];
    this.muted = false;
    this.drift = { raiseThreshold: null, reasons: [], auditCount: 0 };
    this.contributionLog = [];
    this.utteranceCounter = 0;
    this.balance.reset();
    this.heldRaise = null;
    // Speaker label survives reset on purpose: a single classroom session
    // may want to keep the same default ("Student") across resets without
    // re-clicking the pill. Reset here only if you want a fresh default.
  }
}
