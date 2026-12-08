/**
 * One-shot builder: embeds every transcript in Class Transcripts/ and writes the
 * result to server/seeds/class-transcripts-store.json so fresh clones can boot
 * without paying for embeddings or distillations again.
 *
 * Usage:
 *   npm run seed:class-transcripts
 *
 * Requires embeddings (OPENAI_API_KEY, or KAIROS_EMBED_BASE_URL for a server of your
 * own) and, for distillations, a language model (ANTHROPIC_API_KEY or another
 * provider, see docs/models.md) in your local .env. Without a language model, seeds
 * are built with full-text chunks only (no distillation chunk per transcript).
 *
 * Pass --force to rebuild every transcript even if it's already in the seed.
 */

import path from 'node:path';
import dotenv from 'dotenv';
import { CLASS_TRANSCRIPTS_SEED_PATH, loadSeedStore, store } from '../rag.js';
import { ensureClassTranscriptsIngested } from '../classTranscripts.js';
import { embeddingsConfigured } from '../embeddings.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

async function main(): Promise<void> {
  const forceRebuild = process.argv.includes('--force');

  if (!embeddingsConfigured()) {
    console.error('[seed] Embeddings are required to index Class Transcripts: set OPENAI_API_KEY, or KAIROS_EMBED_BASE_URL and KAIROS_EMBED_MODEL.');
    process.exit(1);
  }

  if (forceRebuild) {
    console.log('[seed] --force specified: rebuilding all Class Transcripts seed chunks.');
    for (const src of [...store.stats().sources]) {
      if (store.isProtected(src)) {
        store.removeSource(src);
      }
    }
  } else {
    await loadSeedStore(CLASS_TRANSCRIPTS_SEED_PATH);
  }

  const { ingested, skipped } = await ensureClassTranscriptsIngested({
    writeSeed: true,
    forceRebuild,
  });

  console.log(`[seed] Ingested: ${ingested.length}`);
  for (const name of ingested) console.log(`  + ${name}`);
  console.log(`[seed] Skipped (already embedded): ${skipped.length}`);
  for (const name of skipped) console.log(`  · ${name}`);

  if (ingested.length === 0 && !forceRebuild) {
    console.log('[seed] Nothing new to embed. Use --force to rebuild everything.');
  }
}

main().catch((err) => {
  console.error('[seed] Fatal error:', err);
  process.exit(1);
});
