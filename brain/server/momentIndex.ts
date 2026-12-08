/**
 * Past-class moment index.
 *
 * This is a small, self-contained vector store that lives alongside the
 * main RAG store. Where the RAG store holds long passages from readings
 * and full-text transcript chunks, the moment index holds short
 * *verbatim quotable moments* extracted from past class transcripts —
 * the kind of phrase Kairos might want to surface in a contribution
 * ("as the class noticed on 3/4 — '...'").
 *
 * Each moment is:
 *   - 8 to 35 words, verbatim from the source transcript
 *   - paired with a one-sentence gloss explaining what the moment is about
 *   - tagged with the source filename and a parsed class date
 *   - individually embedded for cosine-similarity retrieval
 *
 * Extraction runs once via the `seed:moments` script (or on first boot if
 * the seed file is missing). Output is committed at
 * `server/seeds/moments-store.json` so production boots are network-free.
 *
 * Speakers are intentionally NOT attributed. The source TXT/RTF files
 * have no diarization, so we cite by class date only ("on 3/4") rather
 * than make up "Maya said …".
 */

import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { stripRtf, CLASS_TRANSCRIPTS_DIR } from './classTranscripts.js';
import { DISTILL_MODEL, replyOptions } from './models.js';

const EMBED_MODEL = 'text-embedding-3-small';
const EXTRACTION_MODEL = DISTILL_MODEL;
const EXTRACTION_MAX_INPUT_CHARS = 100_000;
const EXTRACTION_MAX_TOKENS = 4096;
const EMBED_BATCH_SIZE = 96;

const SUPPORTED_EXTENSIONS = ['.txt', '.rtf'];

export interface Moment {
  id: string;
  /** Source transcript filename (sans extension), e.g. "kairos class transcript 3_04". */
  source: string;
  /** Human-friendly class date, e.g. "3/4" or "3/11", parsed from the filename. */
  classDate: string;
  /** Verbatim quote from the transcript, 8-35 words. */
  verbatim: string;
  /** One-sentence gloss for the embedding to match against. */
  gloss: string;
  embedding: number[];
}

interface PersistedMomentStore {
  version: 1;
  savedAt: string;
  moments: Moment[];
}

let _moments: Moment[] = [];
let _persistedAt: string | null = null;

export const MOMENT_INDEX_SEED_PATH = path.resolve(
  process.cwd(),
  'server',
  'seeds',
  'moments-store.json',
);

// ── helpers ───────────────────────────────────────────────────────

function sourceNameFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  for (const ext of SUPPORTED_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return filename.slice(0, filename.length - ext.length).trim();
    }
  }
  return filename.trim();
}

/**
 * Try to pull a class date out of the source filename. Our convention is
 * `kairos class transcript M_DD.txt` → "M/DD". Falls back to the source
 * name as-is.
 */
function classDateFromSourceName(name: string): string {
  const m = name.match(/(\d{1,2})[._\-](\d{1,2})/);
  if (m) return `${m[1]}/${m[2]}`;
  return name;
}

async function listTranscriptFiles(): Promise<string[]> {
  try {
    const entries = await readdir(CLASS_TRANSCRIPTS_DIR);
    return entries
      .filter((n) => SUPPORTED_EXTENSIONS.some((ext) => n.toLowerCase().endsWith(ext)))
      .sort();
  } catch (err: any) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function readTranscript(filePath: string, filename: string): Promise<string> {
  const raw = await readFile(filePath, 'utf8');
  if (filename.toLowerCase().endsWith('.rtf')) return stripRtf(raw);
  return raw;
}

function getOpenAI(): OpenAI | null {
  const key = process.env.OPENAI_API_KEY;
  return key ? new OpenAI({ apiKey: key }) : null;
}

function getAnthropic(): Anthropic | null {
  const key = process.env.ANTHROPIC_API_KEY;
  return key ? new Anthropic({ apiKey: key }) : null;
}

function stripCodeFence(text: string): string {
  let t = text.trim();
  if (t.startsWith('```json')) t = t.slice(7).trim();
  else if (t.startsWith('```')) t = t.slice(3).trim();
  if (t.endsWith('```')) t = t.slice(0, -3).trim();
  return t;
}

// ── extraction ────────────────────────────────────────────────────

/**
 * Ask Claude to extract ~30 verbatim moments from a transcript. Returns
 * raw {verbatim, gloss} pairs (no embedding yet — see `embedMoments`).
 *
 * Errors are swallowed and an empty array is returned so a single bad
 * transcript can't fail a whole seed build.
 */
async function extractMoments(
  source: string,
  fullText: string,
): Promise<Array<{ verbatim: string; gloss: string }>> {
  const client = getAnthropic();
  if (!client) {
    console.warn('[Moments] ANTHROPIC_API_KEY missing — skipping extraction');
    return [];
  }

  const truncated = fullText.length > EXTRACTION_MAX_INPUT_CHARS
    ? fullText.slice(0, EXTRACTION_MAX_INPUT_CHARS) + '\n\n[... truncated for moment extraction ...]'
    : fullText;

  try {
    const response = await client.messages.create({
      model: EXTRACTION_MODEL,
      ...replyOptions(EXTRACTION_MODEL, EXTRACTION_MAX_TOKENS),
      system: [
        'You extract short, quotable moments from class discussion transcripts.',
        'Your output is strict JSON only — an array of {"verbatim":"...","gloss":"..."} objects.',
        'No prose, no markdown, no preamble.',
      ].join(' '),
      messages: [{
        role: 'user',
        content: [
          `From the transcript of class "${source}" below, extract 25-35 short *quotable moments* — phrases or short claims that another class might want to surface verbatim later.`,
          '',
          'Each moment must be:',
          '- VERBATIM from the transcript (no paraphrasing, no fixes), ranging 8 to 35 words.',
          '- A complete enough thought to make sense without surrounding context.',
          '- Worth quoting: a claim, a sharp question, a memorable formulation, a striking example.',
          '- Decoupled from "ums", false starts, or filler when reasonable to do so by trimming.',
          '',
          'AVOID:',
          '- Logistical chatter (schedule, attendance, tech setup).',
          '- Vague banalities ("I think it\'s really complicated").',
          '- Quotes that are mid-thought without an anchor.',
          '- Direct readings of the assigned text that the speaker is just relaying.',
          '',
          'For each moment, also write a one-sentence GLOSS describing what the quote is about, written for a future bot trying to retrieve it by topic. The gloss should mention the key concepts/people/claims the quote addresses.',
          '',
          'Output format — strict JSON, an array, no other text:',
          '[',
          '  {"verbatim": "<exact words>", "gloss": "<one-sentence topic gloss>"},',
          '  ...',
          ']',
          '',
          'Transcript between <TRANSCRIPT> tags:',
          '',
          '<TRANSCRIPT>',
          truncated,
          '</TRANSCRIPT>',
        ].join('\n'),
      }],
    });

    const text = response.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')
      .trim();

    const cleaned = stripCodeFence(text);
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleaned);
    } catch (err) {
      console.error(`[Moments] JSON parse failed for "${source}":`, err);
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const moments: Array<{ verbatim: string; gloss: string }> = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const v = String((item as any).verbatim ?? '').trim();
      const g = String((item as any).gloss ?? '').trim();
      if (!v || !g) continue;
      const wc = v.split(/\s+/).filter(Boolean).length;
      if (wc < 6 || wc > 60) continue; // sanity bound; allow some slack on the 8-35 ask
      moments.push({ verbatim: v, gloss: g });
    }
    return moments;
  } catch (err) {
    console.error(`[Moments] extraction failed for "${source}":`, err);
    return [];
  }
}

/**
 * Embed `texts` in batches. Throws if OPENAI_API_KEY is missing.
 */
async function embedTexts(texts: string[]): Promise<number[][]> {
  const client = getOpenAI();
  if (!client) throw new Error('OPENAI_API_KEY is not configured');
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
    const resp = await client.embeddings.create({ model: EMBED_MODEL, input: batch });
    for (const e of resp.data) out.push(e.embedding);
  }
  return out;
}

// ── persistence ───────────────────────────────────────────────────

export async function loadMomentsFromSeed(): Promise<void> {
  try {
    const raw = await readFile(MOMENT_INDEX_SEED_PATH, 'utf8');
    const data = JSON.parse(raw) as PersistedMomentStore;
    if (data.version === 1 && Array.isArray(data.moments)) {
      _moments = data.moments;
      _persistedAt = data.savedAt;
      console.log(
        `[Moments] Loaded ${_moments.length} moments from ` +
        `${path.relative(process.cwd(), MOMENT_INDEX_SEED_PATH)} (saved ${data.savedAt})`,
      );
    }
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      console.log('[Moments] No moment seed found — past-class quoting will be empty until you run `npm run seed:moments`.');
    } else {
      console.error('[Moments] Failed to load moment seed:', err);
    }
  }
}

async function saveMomentsToSeed(): Promise<void> {
  await mkdir(path.dirname(MOMENT_INDEX_SEED_PATH), { recursive: true });
  const persisted: PersistedMomentStore = {
    version: 1,
    savedAt: new Date().toISOString(),
    moments: _moments,
  };
  await writeFile(MOMENT_INDEX_SEED_PATH, JSON.stringify(persisted, null, 2), 'utf8');
  _persistedAt = persisted.savedAt;
  console.log(`[Moments] Wrote ${_moments.length} moments to ${path.relative(process.cwd(), MOMENT_INDEX_SEED_PATH)}`);
}

// ── public API ────────────────────────────────────────────────────

export function isMomentIndexPopulated(): boolean {
  return _moments.length > 0;
}

export function momentIndexStats() {
  const bySource: Record<string, number> = {};
  for (const m of _moments) {
    bySource[m.source] = (bySource[m.source] ?? 0) + 1;
  }
  return {
    totalMoments: _moments.length,
    bySource,
    persistedAt: _persistedAt,
  };
}

/**
 * Return the K moments most relevant to `query`, scored by cosine similarity
 * over their gloss embeddings. The verbatim text is what the drafter will
 * actually quote; the gloss is purely a retrieval handle.
 */
export async function retrieveMoments(query: string, topK = 3): Promise<Moment[]> {
  if (_moments.length === 0) return [];
  const client = getOpenAI();
  if (!client) return [];
  const trimmed = query.trim();
  if (!trimmed) return [];
  let queryEmbed: number[];
  try {
    const resp = await client.embeddings.create({ model: EMBED_MODEL, input: [trimmed] });
    queryEmbed = resp.data[0].embedding;
  } catch (err) {
    console.warn('[Moments] embed-on-query failed:', err);
    return [];
  }

  const scored = _moments.map((m) => {
    const a = queryEmbed, b = m.embedding;
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb);
    return { m, score: denom === 0 ? 0 : dot / denom };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK).map((s) => s.m);
}

/**
 * Look up a Moment by exact verbatim string match. Used by the critic to
 * verify that any `<<quote>>` blocks the drafter emits are real quotes
 * from the past corpus, not hallucinations.
 */
export function findMomentByVerbatim(verbatim: string): Moment | null {
  const needle = verbatim.trim();
  if (!needle) return null;
  return _moments.find((m) => m.verbatim.trim() === needle) ?? null;
}

/**
 * Return all moments. Used by tests and by the optional /api/moments
 * inspector endpoint.
 */
export function allMoments(): Moment[] {
  return _moments.slice();
}

// ── seed builder ──────────────────────────────────────────────────

export interface BuildSeedOptions {
  forceRebuild?: boolean;
  /** When false (default), only sources NOT already in the loaded seed are
   *  re-extracted. When true, the entire seed is rebuilt from scratch. */
  rewriteSeed?: boolean;
}

/**
 * Walk Class Transcripts/, extract moments via Claude, embed, persist.
 * Designed for the `seed:moments` CLI; safe to run repeatedly.
 */
export async function buildMomentsSeed(opts: BuildSeedOptions = {}): Promise<{
  ingested: string[];
  skipped: string[];
}> {
  const { forceRebuild = false } = opts;

  await loadMomentsFromSeed();

  const filenames = await listTranscriptFiles();
  if (filenames.length === 0) {
    console.warn('[Moments] No transcript files found in', CLASS_TRANSCRIPTS_DIR);
    return { ingested: [], skipped: [] };
  }

  // Group existing moments by source so we know which to skip.
  const existingSources = new Set(_moments.map((m) => m.source));
  if (forceRebuild) _moments = [];

  const newlyIngested: string[] = [];
  const skipped: string[] = [];

  for (const filename of filenames) {
    const source = sourceNameFromFilename(filename);
    if (!forceRebuild && existingSources.has(source)) {
      skipped.push(source);
      continue;
    }
    const filePath = path.join(CLASS_TRANSCRIPTS_DIR, filename);
    const fullText = (await readTranscript(filePath, filename)).trim();
    if (!fullText) {
      console.warn(`[Moments] Empty transcript "${filename}" — skipping.`);
      continue;
    }
    console.log(`[Moments] Extracting from "${source}" (${fullText.length} chars)…`);
    const raw = await extractMoments(source, fullText);
    if (raw.length === 0) {
      console.warn(`[Moments] No moments extracted from "${source}".`);
      continue;
    }
    console.log(`[Moments] Got ${raw.length} candidate moments from "${source}". Embedding…`);
    const embeddings = await embedTexts(raw.map((r) => r.gloss));
    const classDate = classDateFromSourceName(source);
    for (let i = 0; i < raw.length; i++) {
      _moments.push({
        id: `${source}::m${i}`,
        source,
        classDate,
        verbatim: raw[i].verbatim,
        gloss: raw[i].gloss,
        embedding: embeddings[i],
      });
    }
    newlyIngested.push(source);
  }

  if (newlyIngested.length > 0 || forceRebuild) {
    await saveMomentsToSeed();
  } else {
    console.log('[Moments] No new sources extracted; seed unchanged.');
  }

  return { ingested: newlyIngested, skipped };
}
