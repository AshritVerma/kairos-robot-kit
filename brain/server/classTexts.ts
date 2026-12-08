import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CLASS_TEXTS_SEED_PATH,
  extractPdfText,
  ingestBuiltInReading,
  isRagAvailable,
  store,
  writeSeedStoreScoped,
} from './rag.js';
import { DISTILL_MODEL, replyOptions } from './models.js';
import { createLlmClient } from './llm.js';

/**
 * Directory containing permanent class readings. Every PDF here becomes a built-in,
 * non-deletable RAG source on boot (full-text chunks + one Claude-generated distillation).
 */
export const CLASS_TEXTS_DIR = path.resolve(process.cwd(), 'Class Texts');

/**
 * Filenames that produced empty text on a previous ingestion attempt (typically
 * scanned PDFs without an OCR layer). We persist this so subsequent boots don't
 * burn time re-extracting the same files. Stored alongside the
 * runtime RAG state in `data/`, gitignored.
 */
const DATA_DIR = path.resolve(process.cwd(), process.env.DATA_DIR ?? 'data');
const SKIP_LIST_PATH = path.join(DATA_DIR, 'class-texts-skip.json');

interface SkipList {
  version: 1;
  /** Filenames (basename) that yielded no extractable text. */
  empty: string[];
}

async function loadSkipList(): Promise<Set<string>> {
  try {
    const raw = await readFile(SKIP_LIST_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SkipList>;
    if (parsed?.version === 1 && Array.isArray(parsed.empty)) {
      return new Set(parsed.empty);
    }
  } catch {
    // Missing or malformed — start fresh.
  }
  return new Set();
}

async function saveSkipList(skip: Set<string>): Promise<void> {
  try {
    await mkdir(DATA_DIR, { recursive: true });
    const payload: SkipList = { version: 1, empty: [...skip].sort() };
    await writeFile(SKIP_LIST_PATH, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    console.warn('[ClassTexts] Failed to persist skip list:', err);
  }
}

const DISTILL_MAX_INPUT_CHARS = 80_000; // ~20k tokens of source text is plenty for a distillation.
const DISTILL_MAX_TOKENS = 1024;

function sourceNameFromFilename(filename: string): string {
  return filename.replace(/\.pdf$/i, '').trim();
}

async function listClassTextPdfs(): Promise<string[]> {
  try {
    const entries = await readdir(CLASS_TEXTS_DIR);
    return entries.filter((name) => /\.pdf$/i.test(name)).sort();
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      console.log(`[ClassTexts] Directory not found at ${CLASS_TEXTS_DIR} — skipping.`);
      return [];
    }
    throw err;
  }
}

/**
 * Generate a ~500-word distillation of a reading with the configured language model.
 * Returns null if no language model is configured or the call fails — the caller
 * should fall back to full-text-only ingestion in that case.
 */
export async function distillWithClaude(name: string, fullText: string): Promise<string | null> {
  const client = createLlmClient();
  if (!client) {
    console.warn(`[ClassTexts] No language model configured — skipping distillation for "${name}".`);
    return null;
  }
  const truncated = fullText.length > DISTILL_MAX_INPUT_CHARS
    ? fullText.slice(0, DISTILL_MAX_INPUT_CHARS) + '\n\n[... truncated for distillation ...]'
    : fullText;

  try {
    const response = await client.messages.create({
      model: DISTILL_MODEL,
      ...replyOptions(DISTILL_MODEL, DISTILL_MAX_TOKENS),
      system: [
        'You produce tight, faithful distillations of academic and essayistic readings for a Socratic discussion bot.',
        'Your output must be plain prose that an embedding model can match against discussion topics.',
        'Do not use markdown headings, bullet lists, or numbered lists — write continuous paragraphs.',
        'No preamble. No sign-off. Do not say "this paper" or "the author"; name the work and author directly.',
      ].join(' '),
      messages: [
        {
          role: 'user',
          content: [
            `Produce a ~500-word distillation of "${name}". Cover, in this order and as flowing prose:`,
            '1. The core thesis or claim.',
            '2. Four to six key concepts, each named and glossed in one sentence.',
            '3. Two or three short quotable lines or passages (you may paraphrase if a verbatim quote is not visible).',
            '4. One sentence on the stakes or why the piece matters for the seminar it was assigned in.',
            '',
            'Full text follows between <SOURCE> tags:',
            '',
            '<SOURCE>',
            truncated,
            '</SOURCE>',
          ].join('\n'),
        },
      ],
    });

    const text = response.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('')
      .trim();

    return text || null;
  } catch (err) {
    console.error(`[ClassTexts] Distillation failed for "${name}":`, err);
    return null;
  }
}

export type EnsureOptions = {
  writeSeed?: boolean;
  /** When true, rebuild distillations and full-text chunks even if already present. */
  forceRebuild?: boolean;
};

/**
 * Scan the Class Texts folder and ensure every PDF is embedded into the store as a
 * built-in, non-deletable source. Missing sources are chunked, distilled, and embedded.
 * When writeSeed is true, the resulting built-in chunks are written back to the seed file
 * so a fresh clone can boot offline without re-embedding.
 */
export async function ensureClassTextsIngested(opts: EnsureOptions = {}): Promise<{
  ingested: string[];
  skipped: string[];
}> {
  const { writeSeed = false, forceRebuild = false } = opts;

  const filenames = await listClassTextPdfs();
  if (filenames.length === 0) {
    return { ingested: [], skipped: [] };
  }

  // Files we've previously tried to extract and got empty text from (scanned PDFs).
  // Skipped silently unless `forceRebuild` is set so retries are explicit.
  const emptySkip = forceRebuild ? new Set<string>() : await loadSkipList();

  const missing: string[] = [];
  const skipped: string[] = [];
  for (const filename of filenames) {
    const name = sourceNameFromFilename(filename);
    if (!forceRebuild && store.hasSource(name)) {
      skipped.push(name);
    } else if (emptySkip.has(filename)) {
      skipped.push(name);
    } else {
      missing.push(filename);
    }
  }

  if (missing.length === 0) {
    if (emptySkip.size > 0) {
      console.log(
        `[ClassTexts] All ${filenames.length} readings either ingested or on the skip list ` +
        `(${emptySkip.size} previously yielded no text — likely scanned PDFs needing OCR).`,
      );
    } else {
      console.log(`[ClassTexts] All ${filenames.length} readings already in store.`);
    }
    return { ingested: [], skipped };
  }

  if (!isRagAvailable()) {
    console.warn(
      `[ClassTexts] No embeddings configured (OPENAI_API_KEY or KAIROS_EMBED_BASE_URL) — cannot embed ${missing.length} missing readings. ` +
      `Run \`npm run seed:class-texts\` locally with keys set to commit embeddings.`
    );
    return { ingested: [], skipped };
  }

  console.log(`[ClassTexts] Ingesting ${missing.length} missing reading(s) from ${CLASS_TEXTS_DIR}...`);

  const ingested: string[] = [];
  let skipListDirty = false;
  for (const filename of missing) {
    const name = sourceNameFromFilename(filename);
    const filePath = path.join(CLASS_TEXTS_DIR, filename);
    try {
      const buffer = await readFile(filePath);
      const base64 = buffer.toString('base64');
      const fullText = await extractPdfText(base64, filename);

      if (!fullText.trim()) {
        console.warn(
          `[ClassTexts] No text extracted from "${filename}" — likely a scanned PDF. ` +
          `Adding to skip list so we don't retry every boot. ` +
          `OCR the PDF and delete data/class-texts-skip.json to retry.`,
        );
        emptySkip.add(filename);
        skipListDirty = true;
        continue;
      }

      const distillation = await distillWithClaude(name, fullText);
      await ingestBuiltInReading(name, fullText, distillation);
      ingested.push(name);
    } catch (err) {
      console.error(`[ClassTexts] Failed to ingest "${filename}":`, err);
    }
  }

  if (skipListDirty) {
    await saveSkipList(emptySkip);
  }

  if (writeSeed && ingested.length > 0) {
    // Write every source that belongs to this corpus folder — both newly ingested and
    // any previously-loaded ones — so the seed file is always a complete snapshot.
    const corpusSources = new Set([...ingested, ...skipped]);
    await writeSeedStoreScoped(CLASS_TEXTS_SEED_PATH, (chunk) => corpusSources.has(chunk.source));
  }

  console.log(
    `[ClassTexts] Done. Ingested ${ingested.length}, skipped ${skipped.length}. ` +
    (writeSeed ? `Seed updated at ${CLASS_TEXTS_SEED_PATH}.` : 'Seed NOT rewritten (runtime top-up only).')
  );

  return { ingested, skipped };
}
