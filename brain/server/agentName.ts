/**
 * What the participant is called.
 *
 * The kit, its settings and its logs say "Kairos". KAIROS_NAME gives the
 * participant in your room another name: the one people call it by ("Robin,
 * what do you think?"), the one it uses for itself, and the one speech
 * recognition is told to listen for. KAIROS_NAME_HEARD_AS lists other ways
 * speech recognition writes that name ("robyn, robbin"), comma-separated; they
 * count as the name too.
 *
 * The name is the brain's: it tells each client in `ready`, and the bridge and
 * the browser body follow it. With the default name nothing changes: the wake
 * word keeps its hand-tuned spellings (wakeWord.ts).
 */
import path from 'node:path';
import dotenv from 'dotenv';

// Read .env here too: ES modules evaluate imports before index.ts runs its own dotenv.config().
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

export const DEFAULT_NAME = 'Kairos';
const MAX_NAME_LENGTH = 30;
const MAX_HEARD_AS = 12;

const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * A name as people would say it: letters, digits, spaces, hyphens, apostrophes and full stops,
 * with at least one letter or digit (so "-" or "..." is no name, and gives '').
 */
export function cleanName(raw: string | undefined | null): string {
  const name = (raw ?? '')
    .normalize('NFC')
    .replace(/[\u2018\u2019\u02BC]/g, "'") // a curly apostrophe is an apostrophe
    .replace(/[^\p{L}\p{N} .'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH)
    .trim();
  return HAS_LETTER_OR_DIGIT.test(name) ? name : '';
}

/** The name from the environment, or the default. "kairos" in any case is the default. */
export function resolveName(raw: string | undefined | null): string {
  const name = cleanName(raw);
  return !name || name.toLowerCase() === DEFAULT_NAME.toLowerCase() ? DEFAULT_NAME : name;
}

/** Other spellings from a comma-separated list, without the name itself or repeats. */
export function resolveHeardAs(raw: string | undefined | null, name: string): string[] {
  const seen = new Set([name.toLowerCase()]);
  const out: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const spelling = cleanName(part);
    if (!spelling || seen.has(spelling.toLowerCase())) continue;
    seen.add(spelling.toLowerCase());
    out.push(spelling);
  }
  return out.slice(0, MAX_HEARD_AS);
}

/** The participant's name in this process. */
export const AGENT_NAME = resolveName(process.env.KAIROS_NAME);
/** Whether it is the kit's own name, with its hand-tuned wake word. */
export const IS_DEFAULT_NAME = AGENT_NAME === DEFAULT_NAME;
/** Other ways speech recognition writes the name; only used with a name of your own. */
export const HEARD_AS = IS_DEFAULT_NAME ? [] : resolveHeardAs(process.env.KAIROS_NAME_HEARD_AS, AGENT_NAME);

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * A regular-expression source for one spelling as it may be written down: its
 * words in order, with or without spaces or hyphens between them ("Unit 7",
 * "Unit-7", "Unit7"), and an apostrophe straight or curly. Meant for the `i` and
 * `u` flags. The bridge (bridge.py) and the browser body (public/body.js) build
 * theirs by the same rule; test/name-cases.json holds all three to it.
 */
export function spokenPattern(spelling: string): string {
  if (!HAS_LETTER_OR_DIGIT.test(spelling)) return ''; // nothing anyone could say: it would match every line
  return spelling
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((part) => escapeRegExp(part).replace(/'/g, "['\u2019]"))
    .join(String.raw`[\s-]*`);
}

/** Alternatives for a name and its other spellings, longest first so "robin's" wins over "robin". */
export function nameAlternatives(name: string, heardAs: string[] = []): string {
  return [name, ...heardAs]
    .map(spokenPattern)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .join('|');
}

/** What a client needs to follow the name (sent in `ready`, shown in GET /api/session). */
export function nameForClients(): { name: string; heard_as?: string[] } {
  return HEARD_AS.length ? { name: AGENT_NAME, heard_as: HEARD_AS } : { name: AGENT_NAME };
}
