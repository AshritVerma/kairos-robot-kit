/**
 * Privacy for evaluation runs (evalRecorder.ts). Everything a run writes to disk
 * goes through here first, so the files never hold the speaker labels people were
 * given, or the names listed in KAIROS_REDACT_NAMES.
 *
 * - Speaker labels become pseudonyms, P1, P2, ..., in the order they first appear in
 *   the run: wherever a label is a label (`speaker`, `speakers`, a `set_speaker` or
 *   `speaker` message's `label`, the source of a quote from the room, an object key),
 *   and wherever a label that looks like a name turns up in text (also each name in
 *   a label of several words). Generic labels such as "Student" or "Voice 2" are
 *   replaced as labels but left alone as words in text.
 * - Names in KAIROS_REDACT_NAMES (comma-separated) become "[name]" in any text.
 *   Both kinds of matching ignore case and match whole words only.
 * - KAIROS_RECORD_TEXT=0 keeps only timing and decisions: what people and Kairos
 *   said, hooks, previews, reasons and quotes are left out; a `text` leaves its
 *   word count behind as `words`.
 *
 * A label can turn up in text before anyone is given it ("I agree with Leo", and
 * only later is someone labelled Leo). When the run closes, its events are written
 * once more with every label it learned (`rewrite`), which catches those; until then
 * they are on disk as said. Names known in advance belong in KAIROS_REDACT_NAMES.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export interface PrivacySettings {
  redactNames: string[];
  recordText: boolean;
}

/** What a run's meta.json says about how it was written. */
export interface RunPrivacy {
  speaker_labels: 'pseudonyms';
  /** Whether a list of names was redacted (never the names themselves). */
  names_redacted: boolean;
  /** False when only timing and decisions were kept. */
  text_recorded: boolean;
  /** The highest pseudonym number handed out, so a run continued after a restart numbers on from there. */
  pseudonyms: number;
}

/** Read when a run opens, since scripts load .env after their imports run. */
export function privacySettings(): PrivacySettings {
  const redactNames = (process.env.KAIROS_REDACT_NAMES ?? '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  const recordText = !['0', 'false', 'no', 'off'].includes((process.env.KAIROS_RECORD_TEXT ?? '').trim().toLowerCase());
  return { redactNames, recordText };
}

/** Keys whose text is what someone said, or Kairos's take on it; dropped with KAIROS_RECORD_TEXT=0. */
const TEXT_KEYS = new Set([
  'text', 'preview', 'hook', 'snippet', 'verbatim', 'reason', 'source_passage', 'gloss',
  'question', 'request', 'transcript', 'summary', 'utterance_text', 'line',
]);
/** Settings never written into a run. */
const SECRET_SETTINGS = new Set(['KAIROS_REDACT_NAMES']);
/** Labels that name a role or a seat rather than a person. */
const GENERIC_LABEL =
  /^(?:student|students|instructor|teacher|professor|prof|tutor|ta|speaker|voice|person|participant|someone|somebody|unknown|guest|visitor|room|class|group|table|seat|mic|p)(?:[\s#._-]*[a-z0-9]{1,3})?$/i;
/** Words in names ("van", "de", "Dr.") that aren't names by themselves. */
const PARTICLES = new Set([
  'van', 'von', 'der', 'den', 'del', 'della', 'de', 'da', 'di', 'du', 'la', 'le', 'bin', 'ibn', 'al', 'el', 'and',
  'dr', 'prof', 'mr', 'mrs', 'ms', 'mx', 'sir', 'jr', 'sr',
]);
const PSEUDONYM = /^P(\d+)$/;
/** Keys of the protocol itself, never renamed even if someone were given one as a label. */
const PROTOCOL_KEYS = new Set([
  'type', 'text', 'speaker', 'speakers', 'label', 'source', 'kind', 'id', 'words', 'reason', 'state', 'mode',
  'action', 'rule', 'detail', 'settings', 'hook', 'angle', 'preview', 'trigger', 'quotes', 'message', 'msg',
]);
const DROP = Symbol('drop');

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A case-insensitive whole-word pattern for any of `words` (longest first), or null. */
function wordsPattern(words: string[]): RegExp | null {
  const unique = [...new Set(words.map((w) => w.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!unique.length) return null;
  const alternatives = unique.map((w) => escapeRegExp(w).replace(/\s+/g, '\\s+'));
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives.join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

const fold = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();

/** A name, and each name-like word in it ("Maya Okafor" also gives "Maya" and "Okafor"). */
function nameAndParts(name: string): string[] {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  const words = [trimmed];
  const parts = trimmed.split(' ');
  if (parts.length > 1) {
    for (const part of parts) {
      const word = part.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
      if (word.length >= 3 && /^\p{Lu}/u.test(word) && !PARTICLES.has(word.toLowerCase()) && !GENERIC_LABEL.test(word)) {
        words.push(word);
      }
    }
  }
  return words;
}

export class RecordingPrivacy {
  /** Folded label → pseudonym. */
  private readonly labels = new Map<string, string>();
  /** Folded word (a label, or one name in it) → pseudonym, for text. */
  private readonly inText = new Map<string, string>();
  private readonly used = new Set<number>();
  private textPattern: RegExp | null = null;
  private readonly namePattern: RegExp | null;
  /** The highest pseudonym number used. */
  private highest: number;

  constructor(readonly settings: PrivacySettings = privacySettings(), alreadyUsed = 0) {
    this.highest = alreadyUsed;
    for (let n = 1; n <= alreadyUsed; n += 1) this.used.add(n);
    this.namePattern = wordsPattern(settings.redactNames.flatMap(nameAndParts));
  }

  /** The pseudonym for a speaker label; the same label always gets the same one. */
  pseudonym(label: string): string {
    const key = fold(label);
    if (!key || key === 'kairos') return label;
    const known = this.labels.get(key);
    if (known) return known;
    // A label that is already a pseudonym (a replay of a recorded run) keeps it.
    const already = label.trim().match(PSEUDONYM);
    let n = already ? Number(already[1]) : 1;
    if (!already) while (this.used.has(n)) n += 1;
    this.used.add(n);
    this.highest = Math.max(this.highest, n);
    const pseudonym = `P${n}`;
    this.labels.set(key, pseudonym);
    this.learnForText(label, pseudonym);
    return pseudonym;
  }

  /** Name-like labels, and each name in them, are replaced inside text too. */
  private learnForText(label: string, pseudonym: string): void {
    const trimmed = label.trim().replace(/\s+/g, ' ');
    if (GENERIC_LABEL.test(trimmed) || trimmed.length < 2 || !/\p{L}/u.test(trimmed)) return;
    let changed = false;
    for (const word of nameAndParts(trimmed)) {
      const key = fold(word);
      if (!this.inText.has(key)) {
        this.inText.set(key, pseudonym);
        changed = true;
      }
    }
    if (changed) this.textPattern = wordsPattern([...this.inText.keys()]);
  }

  /** Text with known labels turned into pseudonyms and listed names into "[name]". */
  redact(text: string): string {
    let out = text;
    if (this.textPattern) out = out.replace(this.textPattern, (m) => this.inText.get(fold(m)) ?? m);
    if (this.namePattern) out = out.replace(this.namePattern, '[name]');
    return out;
  }

  private isLabelKey(key: string, messageType: string): boolean {
    return key === 'speaker' || (key === 'label' && (messageType === 'set_speaker' || messageType === 'speaker'));
  }

  private clean(value: unknown, key: string, messageType: string, parent: Record<string, unknown> | null): unknown {
    if (typeof value === 'string') {
      if (key === 'type') return value;
      if (this.isLabelKey(key, messageType)) return this.pseudonym(value);
      // A quote from someone in the room names them as its source.
      if (key === 'source' && parent?.kind === 'current') return this.pseudonym(value);
      if (!this.settings.recordText && TEXT_KEYS.has(key)) return DROP;
      return this.redact(value);
    }
    if (Array.isArray(value)) {
      if (!this.settings.recordText && TEXT_KEYS.has(key)) return DROP;
      if (key === 'speakers') return value.map((v) => (typeof v === 'string' ? this.pseudonym(v) : this.clean(v, '', messageType, null)));
      return value.map((v) => this.clean(v, key, messageType, null)).filter((v) => v !== DROP);
    }
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      const type = typeof obj.type === 'string' ? obj.type : messageType;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        const cleaned = this.clean(v, k, type, obj);
        if (cleaned === DROP) {
          if (k === 'text' && typeof v === 'string' && !('words' in obj)) out.words = wordCount(v);
          continue;
        }
        // A label used as a key (counts per speaker, say) is renamed too.
        const label = PROTOCOL_KEYS.has(k) ? undefined : this.labels.get(fold(k));
        out[label ?? k] = cleaned;
      }
      return out;
    }
    return value;
  }

  /** A message or `_eval.*` event as it may be written. */
  event(msg: Record<string, unknown>): Record<string, unknown> {
    return this.clean(msg, '', typeof msg.type === 'string' ? msg.type : '', null) as Record<string, unknown>;
  }

  /** A copy of a run's meta.json as it may be written: no secret settings, names redacted, and how it was written. */
  meta<M extends { settings?: Record<string, unknown> }>(meta: M): M & { privacy: RunPrivacy } {
    const copy = JSON.parse(JSON.stringify(meta)) as M & { privacy?: RunPrivacy };
    const env = copy.settings?.env;
    if (env && typeof env === 'object') {
      for (const key of SECRET_SETTINGS) delete (env as Record<string, unknown>)[key];
    }
    // Metadata is settings and conditions, never what people said: only redact it.
    return { ...(this.redactDeep(copy) as M), privacy: this.summary() };
  }

  /** Every string redacted, and keys that are known labels renamed, all the way down. */
  private redactDeep(value: unknown): unknown {
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map((v) => this.redactDeep(v));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [
        PROTOCOL_KEYS.has(k) ? k : this.labels.get(fold(k)) ?? k,
        this.redactDeep(v),
      ]));
    }
    return value;
  }

  /**
   * Redact a run's events.jsonl again with every label learned so far, for labels
   * that were said before anyone was given them. Lines that aren't JSON stay as they are.
   */
  rewrite(eventsPath: string): void {
    if (!this.textPattern && !this.namePattern) return;
    let raw: string;
    try {
      raw = readFileSync(eventsPath, 'utf8');
    } catch {
      return;
    }
    const lines = raw.split('\n').map((line) => {
      if (!line.trim()) return line;
      try {
        const event = JSON.parse(line) as { msg?: unknown };
        return JSON.stringify({ ...event, msg: this.redactDeep(event.msg) });
      } catch {
        return line;
      }
    });
    const temp = `${eventsPath}.tmp`;
    writeFileSync(temp, lines.join('\n'), 'utf8');
    renameSync(temp, eventsPath);
  }

  summary(): RunPrivacy {
    return {
      speaker_labels: 'pseudonyms',
      names_redacted: this.settings.redactNames.length > 0,
      text_recorded: this.settings.recordText,
      pseudonyms: this.highest,
    };
  }
}
