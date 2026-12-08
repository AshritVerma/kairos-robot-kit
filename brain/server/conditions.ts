/**
 * Per-session condition settings (docs/conditions.md): what a `condition` message can set for one
 * session, the server's defaults for them (KAIROS_* environment variables), and the values in force.
 * A study condition is reproduced by sending the same settings, or by starting the brain with the
 * same defaults.
 */

import { canonicalLanguage, DEFAULT_LANGUAGE } from './language.js';
import { resolveBaseRaiseThreshold } from './sensemaking.js';

export type DisclosurePolicy = 'nonverbal' | 'off';

/** The settings in force for a session, as `condition_ack` reports them. (A type, not an interface,
 *  so it can be stored as a plain record in evaluation runs.) */
export type ConditionSettings = {
  /** A name for the condition, kept with evaluation runs. */
  label: string | null;
  /** Sense-making may answer with a silent nod. Always on with the nonverbal disclosure policy. */
  acknowledge: boolean;
  /** "nonverbal": never raise a hand to test a personal disclosure; nod instead. */
  disclosure_policy: DisclosurePolicy;
  /** Enforce the gap after Kairos's last contribution, and the floor rule, in code. */
  timing_gate: boolean;
  /** Seconds the timing gate keeps after the end of Kairos's last contribution. */
  min_gap_s: number;
  /** How confident sense-making must be to raise a hand (0..1). */
  raise_threshold: number;
  /** The language Kairos speaks (BCP-47). */
  language: string;
  /** Tell sense-making how much each anonymous voice has spoken. */
  balance: boolean;
  /** The invite and counter moves. */
  friction_moves: boolean;
};

export type ConditionKey = keyof ConditionSettings;

export const CONDITION_KEYS: ConditionKey[] = [
  'label', 'acknowledge', 'disclosure_policy', 'timing_gate', 'min_gap_s', 'raise_threshold', 'language', 'balance',
  'friction_moves',
];

/** What a client set for its session. A key that isn't here takes the server's default. */
export type ConditionRequest = Partial<ConditionSettings>;

export const DEFAULT_MIN_GAP_S = 90;
const MAX_MIN_GAP_S = 3600;
const MAX_LABEL_LENGTH = 80;

function parseBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 0) return value === 1;
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(v)) return true;
  if (['0', 'false', 'off', 'no'].includes(v)) return false;
  return undefined;
}

function parseNumber(value: unknown, min: number, max: number): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

/** How each setting is read from a message or an environment variable; undefined means not valid. */
const PARSE: { [K in ConditionKey]: (value: unknown) => ConditionSettings[K] | undefined } = {
  label: (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_LABEL_LENGTH) : undefined),
  acknowledge: parseBool,
  disclosure_policy: (v) => {
    const policy = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (policy === 'nonverbal' || policy === 'off') return policy;
    // 1 and 0 (or true and false) also work, as the policy's flag was set when it was tested.
    const on = parseBool(v);
    return on === undefined ? undefined : on ? 'nonverbal' : 'off';
  },
  timing_gate: parseBool,
  min_gap_s: (v) => parseNumber(v, 0, MAX_MIN_GAP_S),
  raise_threshold: (v) => parseNumber(v, 0, 1),
  language: (v) => canonicalLanguage(v) ?? undefined,
  balance: parseBool,
  friction_moves: parseBool,
};

/** The environment variable that sets each setting's server default. */
export const CONDITION_ENV: Record<ConditionKey, string> = {
  label: 'KAIROS_CONDITION_LABEL',
  acknowledge: 'KAIROS_ACK_MOVE',
  disclosure_policy: 'KAIROS_DISCLOSURE_POLICY',
  timing_gate: 'KAIROS_TIMING_GATE',
  min_gap_s: 'KAIROS_MIN_GAP_S',
  raise_threshold: 'KAIROS_RAISE_THRESHOLD',
  language: 'KAIROS_LANGUAGE',
  balance: 'KAIROS_BALANCE',
  friction_moves: 'KAIROS_FRICTION_MOVES',
};

const warned = new Set<string>();

function envDefault<K extends ConditionKey>(key: K, fallback: ConditionSettings[K]): ConditionSettings[K] {
  const name = CONDITION_ENV[key];
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = PARSE[key](raw);
  if (value !== undefined) return value;
  if (!warned.has(`${name}=${raw}`)) {
    warned.add(`${name}=${raw}`);
    console.warn(`[Conditions] ignoring ${name}=${JSON.stringify(raw)} (see docs/conditions.md)`);
  }
  return fallback;
}

/**
 * The settings in force: what the session asked for, else the server's defaults. The environment is
 * read each time, like the rest of the brain's KAIROS_* settings, so tests can change it.
 */
export function effectiveSettings(request: ConditionRequest = {}): ConditionSettings {
  const pick = <K extends ConditionKey>(key: K, fallback: ConditionSettings[K]): ConditionSettings[K] =>
    request[key] !== undefined ? (request[key] as ConditionSettings[K]) : envDefault(key, fallback);
  const disclosurePolicy = pick('disclosure_policy', 'off');
  return {
    label: pick('label', null),
    // The nonverbal policy answers a disclosure with a nod, so it needs the nod.
    acknowledge: pick('acknowledge', false) || disclosurePolicy === 'nonverbal',
    disclosure_policy: disclosurePolicy,
    timing_gate: pick('timing_gate', false),
    min_gap_s: pick('min_gap_s', DEFAULT_MIN_GAP_S),
    // KAIROS_RAISE_THRESHOLD is read (and clamped) where it always was.
    raise_threshold: request.raise_threshold ?? resolveBaseRaiseThreshold(),
    language: pick('language', DEFAULT_LANGUAGE),
    balance: pick('balance', false),
    friction_moves: pick('friction_moves', false),
  };
}

/** The server's defaults, from KAIROS_* (what a session gets if it sets nothing). */
export function conditionDefaults(): ConditionSettings {
  return effectiveSettings({});
}

/**
 * Apply a condition message's settings to what the session asked for before. A key left out keeps its
 * value, a key set to null (or an empty label) goes back to the server's default, and a value that
 * isn't valid is ignored and named in `invalid`.
 */
export function applyCondition(
  before: ConditionRequest,
  msg: Record<string, unknown>,
): { request: ConditionRequest; invalid: ConditionKey[] } {
  const request: ConditionRequest = { ...before };
  const invalid: ConditionKey[] = [];
  for (const key of CONDITION_KEYS) {
    if (!(key in msg)) continue;
    const raw = msg[key];
    if (raw === null || (key === 'label' && typeof raw === 'string' && !raw.trim())) {
      delete request[key];
      continue;
    }
    const value = PARSE[key](raw);
    if (value === undefined) invalid.push(key);
    else (request as Record<string, unknown>)[key] = value;
  }
  return { request, invalid };
}
