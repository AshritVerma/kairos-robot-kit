/**
 * One-shot builder: embeds every transcript in Class Transcripts/ and writes the
 * result to server/seeds/class-transcripts-store.json so fresh clones can boot
 * without paying for embeddings or distillations again.
 *
 * Usage:
 *   npm run seed:class-transcripts
 *
 * Requires OPENAI_API_KEY (for embeddings) and ANTHROPIC_API_KEY (for distillations)
 * in your local .env. If ANTHROPIC_API_KEY is missing, seeds are built with
 * full-text chunks only (no distillation chunk per transcript).
 *
 * Pass --force to rebuild every transcript even if it's already in the seed.
 */

import path from 'node:path';
import dotenv from 'dotenv';
import { CLASS_TRANSCRIPTS_SEED_PATH, loadSeedStore, store } from '../rag.js';
import { ensureClassTranscriptsIngested } from '../classTranscripts.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

async function main(): Promise<void> {
  const forceRebuild = process.argv.includes('--force');

  if (!process.env.OPENAI_API_KEY) {
    console.error('[seed] OPENAI_API_KEY is required to embed Class Transcripts.');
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
