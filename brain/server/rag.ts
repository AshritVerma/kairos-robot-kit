import OpenAI from 'openai';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { pdfToText, runTogetherShare, RUN_TOGETHER_LIMIT } from './pdfText.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

// ── Chunking ────────────────────────────────────────────────────

const CHUNK_SIZE = 1500;   // ~375 tokens
const CHUNK_OVERLAP = 300;

export type Chunk = {
  id: string;
  source: string;         // document name
  sourceType: 'reading' | 'transcript';
  text: string;
  embedding: number[];
  builtIn?: boolean;      // true ⇒ from Class Texts seed, cannot be UI-deleted
  kind?: 'full' | 'distillation';
};

export function splitIntoChunks(text: string, source: string, sourceType: 'reading' | 'transcript'): Omit<Chunk, 'embedding'>[] {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned) return [];

  const chunks: Omit<Chunk, 'embedding'>[] = [];
  let offset = 0;
  let idx = 0;

  while (offset < cleaned.length) {
    let end = Math.min(offset + CHUNK_SIZE, cleaned.length);

    // Try to break at a paragraph or sentence boundary
    if (end < cleaned.length) {
      const window = cleaned.slice(Math.max(end - 200, offset), end);
      const paraBreak = window.lastIndexOf('\n\n');
      if (paraBreak > 0) {
        end = Math.max(end - 200, offset) + paraBreak + 2;
      } else {
        const sentBreak = window.lastIndexOf('. ');
        if (sentBreak > 0) {
          end = Math.max(end - 200, offset) + sentBreak + 2;
        }
      }
    }

    const slice = cleaned.slice(offset, end).trim();
    if (slice.length > 20) {
      chunks.push({
        id: `${source}::${idx}`,
        source,
        sourceType,
        text: slice,
      });
      idx++;
    }

    offset = end - CHUNK_OVERLAP;
    if (offset >= cleaned.length) break;
    if (end >= cleaned.length) break;
  }

  return chunks;
}

// ── Embeddings ──────────────────────────────────────────────────

let openaiClient: OpenAI | null = null;

function getOpenAI(): OpenAI | null {
  if (openaiClient) return openaiClient;
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;
  openaiClient = new OpenAI({ apiKey: key });
  return openaiClient;
}

const EMBED_MODEL = 'text-embedding-3-small';
const EMBED_BATCH_SIZE = 96;

export async function embedTexts(texts: string[]): Promise<number[][]> {
  const client = getOpenAI();
  if (!client) throw new Error('OPENAI_API_KEY is not configured');

  const results: number[][] = [];

  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
    const response = await client.embeddings.create({
      model: EMBED_MODEL,
      input: batch,
    });
    for (const item of response.data) {
      results.push(item.embedding);
    }
  }

  return results;
}

// ── Vector Store ────────────────────────────────────────────────

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/** Neighbouring chunks of a document overlap, so each pair shares a key. */
function overlapKey(chunk: Chunk): string {
  return `${chunk.source}::${Math.floor(parseInt(chunk.id.split('::')[1] ?? '0') / 2)}`;
}

type PersistedStore = {
  version: 1;
  savedAt: string;
  chunks: Chunk[];
};

// Distillation chunks get a small score bonus so the one-paragraph gist
// reliably surfaces alongside passage-level matches for the same source.
const DISTILLATION_SCORE_BONUS = 0.05;

class VectorStore {
  private chunks: Chunk[] = [];
  private sources = new Set<string>();
  private protectedSources = new Set<string>();
  private _persistedAt: string | null = null;

  add(chunks: Chunk[]) {
    for (const chunk of chunks) {
      this.chunks.push(chunk);
      this.sources.add(chunk.source);
      if (chunk.builtIn) {
        this.protectedSources.add(chunk.source);
      }
    }
  }

  hasSource(source: string): boolean {
    return this.sources.has(source);
  }

  isProtected(source: string): boolean {
    return this.protectedSources.has(source);
  }

  removeSource(source: string) {
    this.chunks = this.chunks.filter((c) => c.source !== source);
    this.sources.delete(source);
    this.protectedSources.delete(source);
  }

  /** Non-builtIn chunks only — used when persisting the runtime store. */
  runtimeChunks(): Chunk[] {
    return this.chunks.filter((c) => !c.builtIn);
  }

  query(queryEmbedding: number[], topK: number): Chunk[] {
    if (this.chunks.length === 0) return [];

    const scored = this.chunks.map((chunk) => {
      const base = cosineSimilarity(queryEmbedding, chunk.embedding);
      const bonus = chunk.kind === 'distillation' ? DISTILLATION_SCORE_BONUS : 0;
      return { chunk, score: base + bonus };
    });

    scored.sort((a, b) => b.score - a.score);

    // Deduplicate: avoid returning overlapping chunks from the same doc
    const seen = new Set<string>();
    const results: Chunk[] = [];
    for (const { chunk } of scored) {
      if (results.length >= topK) break;
      const dedupeKey = overlapKey(chunk);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      results.push(chunk);
    }

    return results;
  }

  stats() {
    const bySource: Record<string, number> = {};
    const sourceTypes: Record<string, 'reading' | 'transcript'> = {};
    for (const chunk of this.chunks) {
      bySource[chunk.source] = (bySource[chunk.source] ?? 0) + 1;
      if (!sourceTypes[chunk.source]) {
        sourceTypes[chunk.source] = chunk.sourceType;
      }
    }
    return {
      totalChunks: this.chunks.length,
      totalSources: this.sources.size,
      sources: Array.from(this.sources),
      sourceDetails: Array.from(this.sources).map((name) => ({
        name,
        sourceType: sourceTypes[name] ?? 'reading',
        chunks: bySource[name] ?? 0,
        builtIn: this.protectedSources.has(name),
      })),
      chunksBySource: bySource,
      persistedAt: this._persistedAt,
    };
  }

  get size() {
    return this.chunks.length;
  }

  /** Serializes only non-builtIn chunks. Used for the runtime store. */
  serialize(): PersistedStore {
    return {
      version: 1,
      savedAt: new Date().toISOString(),
      chunks: this.runtimeChunks(),
    };
  }

  /** Serializes only builtIn chunks. Used for the committed Class Texts seed. */
  serializeBuiltIn(): PersistedStore {
    return {
      version: 1,
      savedAt: new Date().toISOString(),
      chunks: this.chunks.filter((c) => c.builtIn),
    };
  }

  /** Replaces all chunks with the loaded data. Used at boot for the runtime store. */
  loadFrom(data: PersistedStore) {
    this.chunks = data.chunks;
    this.sources = new Set(data.chunks.map((c) => c.source));
    this.protectedSources = new Set(data.chunks.filter((c) => c.builtIn).map((c) => c.source));
    this._persistedAt = data.savedAt;
    console.log(`[RAG] Loaded ${this.chunks.length} chunks from ${this.sources.size} sources (saved ${data.savedAt})`);
  }

  /**
   * Merges external chunks into the current store without clobbering existing sources.
   * Sources already present (e.g. runtime-added before seed loaded) are skipped.
   * Returns the number of newly-added sources.
   */
  merge(data: PersistedStore): number {
    let added = 0;
    const incomingBySource = new Map<string, Chunk[]>();
    for (const chunk of data.chunks) {
      const list = incomingBySource.get(chunk.source) ?? [];
      list.push(chunk);
      incomingBySource.set(chunk.source, list);
    }
    for (const [source, chunks] of incomingBySource) {
      if (this.sources.has(source)) continue;
      this.add(chunks);
      added++;
    }
    return added;
  }
}

// ── Persistence ─────────────────────────────────────────────────

const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
const RAG_STORE_PATH = path.join(DATA_DIR, 'rag-store.json');
export const CLASS_TEXTS_SEED_PATH = path.resolve(process.cwd(), 'server', 'seeds', 'class-texts-store.json');
export const CLASS_TRANSCRIPTS_SEED_PATH = path.resolve(process.cwd(), 'server', 'seeds', 'class-transcripts-store.json');

export async function saveStoreToDisk(): Promise<void> {
  try {
    await mkdir(path.dirname(RAG_STORE_PATH), { recursive: true });
    // Runtime store never persists builtIn chunks — those live in the seed file.
    const serialized = JSON.stringify(store.serialize());
    await writeFile(RAG_STORE_PATH, serialized, 'utf8');
    const runtimeCount = store.runtimeChunks().length;
    console.log(`[RAG] Runtime store saved to disk (${runtimeCount} chunks)`);
  } catch (err) {
    console.error('[RAG] Failed to save store to disk:', err);
  }
}

export async function loadStoreFromDisk(): Promise<void> {
  try {
    const raw = await readFile(RAG_STORE_PATH, 'utf8');
    const data = JSON.parse(raw) as PersistedStore;
    if (data.version === 1 && Array.isArray(data.chunks)) {
      store.loadFrom(data);
    }
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      console.log('[RAG] No persisted store found — starting fresh.');
    } else {
      console.error('[RAG] Failed to load store from disk:', err);
    }
  }
}

/**
 * Merge committed seed embeddings (e.g. Class Texts) into the running store.
 * Does not replace existing sources — safe to call after loadStoreFromDisk().
 */
export async function loadSeedStore(seedPath: string = CLASS_TEXTS_SEED_PATH): Promise<number> {
  try {
    const raw = await readFile(seedPath, 'utf8');
    const data = JSON.parse(raw) as PersistedStore;
    if (data.version !== 1 || !Array.isArray(data.chunks)) {
      console.warn(`[RAG] Seed at ${seedPath} has unexpected shape; skipping.`);
      return 0;
    }
    const added = store.merge(data);
    console.log(`[RAG] Merged seed from ${path.basename(seedPath)} — ${added} new sources, ${data.chunks.length} chunks (saved ${data.savedAt}).`);
    return added;
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      console.log(`[RAG] No seed found at ${seedPath} — will build on demand.`);
      return 0;
    }
    console.error('[RAG] Failed to load seed store:', err);
    return 0;
  }
}

/**
 * Write only the builtIn chunks to a seed file — used by the offline builder script.
 */
export async function writeSeedStore(seedPath: string = CLASS_TEXTS_SEED_PATH): Promise<void> {
  try {
    await mkdir(path.dirname(seedPath), { recursive: true });
    const serialized = JSON.stringify(store.serializeBuiltIn());
    await writeFile(seedPath, serialized, 'utf8');
    const builtInCount = store.serializeBuiltIn().chunks.length;
    console.log(`[RAG] Seed written to ${seedPath} (${builtInCount} chunks).`);
  } catch (err) {
    console.error('[RAG] Failed to write seed store:', err);
    throw err;
  }
}

/**
 * Write a filtered subset of builtIn chunks to a seed file. Used when multiple
 * built-in corpora (Class Texts, Class Transcripts) live in separate seed files.
 */
export async function writeSeedStoreScoped(
  seedPath: string,
  predicate: (chunk: Chunk) => boolean,
): Promise<void> {
  try {
    await mkdir(path.dirname(seedPath), { recursive: true });
    const all = store.serializeBuiltIn();
    const filtered: PersistedStore = {
      version: 1,
      savedAt: all.savedAt,
      chunks: all.chunks.filter(predicate),
    };
    const serialized = JSON.stringify(filtered);
    await writeFile(seedPath, serialized, 'utf8');
    console.log(`[RAG] Seed written to ${seedPath} (${filtered.chunks.length} chunks).`);
  } catch (err) {
    console.error('[RAG] Failed to write scoped seed store:', err);
    throw err;
  }
}

// ── Public API ──────────────────────────────────────────────────

export const store = new VectorStore();

export function isRagAvailable(): boolean {
  return !!process.env.OPENAI_API_KEY;
}

export function isRagPopulated(): boolean {
  return store.size > 0;
}

/** Names of the readings in the index, without past-session transcripts. */
export function courseReadingNames(): string[] {
  return store
    .stats()
    .sourceDetails.filter((s) => s.sourceType === 'reading')
    .map((s) => s.name);
}

export async function extractPdfText(base64: string, name = 'PDF'): Promise<string> {
  const text = await pdfToText(Buffer.from(base64, 'base64'));
  const share = runTogetherShare(text);
  if (share > RUN_TOGETHER_LIMIT) {
    console.warn(
      `[RAG] "${name}" looks run together after extraction: ${(share * 100).toFixed(1)}% of its words ` +
      `are 20+ letters. Check the PDF (or re-export it) before relying on quotes from it.`,
    );
  }
  return text;
}

export async function ingestDocument(
  name: string,
  content: string,
  sourceType: 'reading' | 'transcript'
): Promise<{ chunksAdded: number }> {
  // Re-ingest replaces old chunks for this source (but never a protected source)
  if (store.isProtected(name)) {
    console.warn(`[RAG] Refused to re-ingest protected source "${name}".`);
    return { chunksAdded: 0 };
  }
  if (store.hasSource(name)) {
    store.removeSource(name);
  }

  const rawChunks = splitIntoChunks(content, name, sourceType);
  if (rawChunks.length === 0) return { chunksAdded: 0 };

  const embeddings = await embedTexts(rawChunks.map((c) => c.text));

  const fullChunks: Chunk[] = rawChunks.map((c, i) => ({
    ...c,
    embedding: embeddings[i],
    kind: 'full',
  }));

  store.add(fullChunks);
  console.log(`[RAG] Ingested "${name}" (${sourceType}): ${fullChunks.length} chunks`);

  // Persist after every ingest so the store survives server restarts
  saveStoreToDisk().catch(() => {});

  return { chunksAdded: fullChunks.length };
}

/**
 * Ingest a built-in source: full-text chunks PLUS an optional distillation chunk.
 * All chunks are marked builtIn = true and cannot be deleted via the UI.
 * Does NOT persist to the runtime data/rag-store.json — builtIn chunks live in a seed file.
 */
export async function ingestBuiltInSource(
  name: string,
  fullText: string,
  distillationText: string | null,
  sourceType: 'reading' | 'transcript' = 'reading',
): Promise<{ chunksAdded: number }> {
  // Replace any prior version of this builtIn source (rebuild scenarios).
  if (store.hasSource(name)) {
    store.removeSource(name);
  }

  const rawChunks = splitIntoChunks(fullText, name, sourceType);
  const textsToEmbed: string[] = rawChunks.map((c) => c.text);

  const distillationRaw = distillationText?.trim();
  if (distillationRaw) {
    textsToEmbed.push(distillationRaw);
  }

  if (textsToEmbed.length === 0) return { chunksAdded: 0 };

  const embeddings = await embedTexts(textsToEmbed);

  const builtChunks: Chunk[] = rawChunks.map((c, i) => ({
    ...c,
    embedding: embeddings[i],
    kind: 'full',
    builtIn: true,
  }));

  if (distillationRaw) {
    builtChunks.push({
      id: `${name}::distillation`,
      source: name,
      sourceType,
      text: distillationRaw,
      embedding: embeddings[embeddings.length - 1],
      kind: 'distillation',
      builtIn: true,
    });
  }

  store.add(builtChunks);
  console.log(`[RAG] Ingested built-in "${name}" (${sourceType}): ${rawChunks.length} full + ${distillationRaw ? 1 : 0} distillation chunk(s)`);

  return { chunksAdded: builtChunks.length };
}

/** Back-compat alias (older call sites use this name). */
export const ingestBuiltInReading = ingestBuiltInSource;

export async function ingestPdf(
  name: string,
  base64: string,
  sourceType: 'reading' | 'transcript' = 'reading'
): Promise<{ chunksAdded: number }> {
  const text = await extractPdfText(base64, name);
  return ingestDocument(name, text, sourceType);
}

const RETRIEVAL_TOP_K = 10;
/** How many of an answer's passages are picked for the request itself. */
const REQUEST_PASSAGES = 6;

function formatPassages(results: Chunk[]): string {
  const sections: string[] = [];
  for (const chunk of results) {
    const label = chunk.sourceType === 'transcript'
      ? `[Past Discussion: ${chunk.source}]`
      : `[Reading: ${chunk.source}]`;
    sections.push(`${label}\n${chunk.text}`);
  }

  return sections.join('\n\n---\n\n');
}

export async function retrieveContext(query: string, topK: number = RETRIEVAL_TOP_K): Promise<string> {
  if (store.size === 0) return '';

  const [queryEmbedding] = await embedTexts([query]);
  return formatPassages(store.query(queryEmbedding, topK));
}

/**
 * Passages for answering a request: the ones closest to the request come
 * first, then the ones closest to the discussion around it. Searching on both
 * together lets a few minutes of talk about other readings drown out the
 * reading the request names.
 */
export async function retrieveForRequest(
  request: string,
  discussion: string,
  topK: number = RETRIEVAL_TOP_K,
): Promise<string> {
  if (!request.trim()) return retrieveContext(discussion, topK);
  if (store.size === 0) return '';

  const [requestEmbedding, discussionEmbedding] = await embedTexts([request, discussion.trim() || request]);
  const picked = new Map<string, Chunk>();
  for (const chunk of store.query(requestEmbedding, Math.min(REQUEST_PASSAGES, topK))) {
    picked.set(overlapKey(chunk), chunk);
  }
  for (const chunk of store.query(discussionEmbedding, topK)) {
    if (picked.size >= topK) break;
    if (!picked.has(overlapKey(chunk))) picked.set(overlapKey(chunk), chunk);
  }
  return formatPassages([...picked.values()]);
}
