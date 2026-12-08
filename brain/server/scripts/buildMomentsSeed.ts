/**
 * One-shot builder for the past-class moment index.
 *
 * Walks `Class Transcripts/`, asks Claude to extract 25-35 verbatim
 * quotable moments per transcript, embeds each moment's gloss, and writes
 * the result to `server/seeds/moments-store.json`. Subsequent boots load
 * the seed in `loadMomentsFromSeed()` and never call Claude or OpenAI on
 * cold start.
 *
 * Usage:
 *   npm run seed:moments              # incremental: skip transcripts already in seed
 *   npm run seed:moments -- --force   # rebuild everything
 *
 * Requires embeddings (OPENAI_API_KEY or KAIROS_EMBED_BASE_URL) and a language
 * model for extraction (ANTHROPIC_API_KEY or another provider, see docs/models.md).
 */

import path from 'node:path';
import dotenv from 'dotenv';
import { buildMomentsSeed } from '../momentIndex.js';
import { embeddingsConfigured } from '../embeddings.js';
import { isLlmConfigured } from '../llm.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

async function main(): Promise<void> {
  const forceRebuild = process.argv.includes('--force');

  if (!embeddingsConfigured()) {
    console.error('[seed] Embeddings are required to index moments: set OPENAI_API_KEY, or KAIROS_EMBED_BASE_URL and KAIROS_EMBED_MODEL.');
    process.exit(1);
  }
  if (!isLlmConfigured()) {
    console.error('[seed] A language model is required to extract moments: set ANTHROPIC_API_KEY, or see docs/models.md.');
    process.exit(1);
  }

  const { ingested, skipped } = await buildMomentsSeed({ forceRebuild });

  console.log(`[seed] Ingested transcripts: ${ingested.length}`);
  for (const n of ingested) console.log(`  + ${n}`);
  console.log(`[seed] Skipped (already in seed): ${skipped.length}`);
  for (const n of skipped) console.log(`  · ${n}`);

  if (ingested.length === 0 && !forceRebuild) {
    console.log('[seed] Nothing new to extract. Use --force to rebuild everything.');
  }
}

main().catch((err) => {
  console.error('[seed] Fatal error:', err);
  process.exit(1);
});
