/**
 * Embeddings for finding passages in the readings, from OpenAI (the default) or
 * any server with an OpenAI-compatible /v1/embeddings endpoint (Ollama, LM Studio,
 * vLLM, llama.cpp's server):
 *
 *   KAIROS_EMBED_BASE_URL   e.g. http://localhost:11434/v1 (unset: OpenAI)
 *   KAIROS_EMBED_MODEL      e.g. nomic-embed-text (default text-embedding-3-small)
 *   KAIROS_EMBED_API_KEY    if the server needs one. With OpenAI's own API,
 *                           OPENAI_API_KEY works too; it is never sent anywhere else.
 *
 * Vectors from different models don't mix: after changing the model, rebuild the
 * reading index (`npm run seed:class-texts -- --force`).
 */

import path from 'node:path';
import dotenv from 'dotenv';
import OpenAI from 'openai';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

export const DEFAULT_EMBED_MODEL = 'text-embedding-3-small';
const OPENAI_API_HOST = 'api.openai.com';
const BATCH_SIZE = 96;

/** True for OpenAI's own API. Its key may go there and nowhere else. */
export function isOpenAIUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === OPENAI_API_HOST;
  } catch {
    return false;
  }
}

/** True for a server on this computer (or the computer running Docker). */
export function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return ['localhost', '127.0.0.1', '::1', '0.0.0.0', 'host.docker.internal'].includes(host) || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

/** A base URL without any user name or password in it, for logs. */
export function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return '(not a URL)';
  }
}

export interface EmbeddingSettings {
  /** null: OpenAI's API. */
  baseURL: string | null;
  apiKey: string;
  model: string;
  /** Embeddings can be made: a key for OpenAI, or a server of your own. */
  configured: boolean;
}

/** Read when used, since scripts load .env after their imports run. */
export function embeddingSettings(): EmbeddingSettings {
  const baseURL = process.env.KAIROS_EMBED_BASE_URL?.trim().replace(/\/+$/, '') || null;
  const ownKey = process.env.KAIROS_EMBED_API_KEY?.trim() || '';
  const openaiKey = !baseURL || isOpenAIUrl(baseURL) ? process.env.OPENAI_API_KEY?.trim() || '' : '';
  const apiKey = ownKey || openaiKey;
  const model = process.env.KAIROS_EMBED_MODEL?.trim() || DEFAULT_EMBED_MODEL;
  return { baseURL, apiKey, model, configured: Boolean(baseURL) || Boolean(apiKey) };
}

export function embeddingsConfigured(): boolean {
  return embeddingSettings().configured;
}

export function embedModel(): string {
  return embeddingSettings().model;
}

/** One line on where embeddings come from, without keys. */
export function describeEmbeddings(): string {
  const s = embeddingSettings();
  if (!s.configured) return 'embeddings: none (set OPENAI_API_KEY or KAIROS_EMBED_BASE_URL)';
  return `embeddings: ${s.model} at ${s.baseURL ? safeUrl(s.baseURL) : 'OpenAI'}`;
}

let cached: { key: string; client: OpenAI } | null = null;

function client(s: EmbeddingSettings): OpenAI {
  const key = `${s.baseURL ?? ''}\n${s.apiKey}`;
  if (cached?.key !== key) {
    cached = {
      key,
      // Local servers take no key, but the SDK wants one to send.
      client: new OpenAI({ apiKey: s.apiKey || 'none', ...(s.baseURL ? { baseURL: s.baseURL } : {}) }),
    };
  }
  return cached.client;
}

/** Embed texts in batches, in order. Throws when no embeddings are configured. */
export async function embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
  const s = embeddingSettings();
  if (!s.configured) throw new Error('No embeddings configured: set OPENAI_API_KEY, or KAIROS_EMBED_BASE_URL for a server of your own');
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const response = await client(s).embeddings.create(
      {
        model: s.model,
        input: batch,
        // The SDK otherwise asks for base64 and decodes it, which servers that
        // only send plain numbers would turn into garbage.
        ...(s.baseURL && !isOpenAIUrl(s.baseURL) ? { encoding_format: 'float' as const } : {}),
      },
      signal ? { signal } : undefined,
    );
    const data = [...response.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (data.length !== batch.length) {
      throw new Error(`The embeddings server returned ${data.length} vectors for ${batch.length} texts`);
    }
    for (const item of data) out.push(Array.from(item.embedding as ArrayLike<number>));
  }
  return out;
}

const warned = new Set<string>();

/** Log a message once per process. */
export function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}
