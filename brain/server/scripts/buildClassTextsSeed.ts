/**
 * One-shot builder: embeds every PDF in Class Texts/ and writes the result to
 * server/seeds/class-texts-store.json so fresh clones can boot without paying
 * for embeddings or distillations again.
 *
 * Usage:
 *   npm run seed:class-texts
 *
 * Requires embeddings (OPENAI_API_KEY, or KAIROS_EMBED_BASE_URL for a server of your
 * own) and, for distillations, a language model (ANTHROPIC_API_KEY or another
 * provider, see docs/models.md) in your local .env. Without a language model, seeds
 * are built with full-text chunks only (no distillation chunk per source).
 *
 * Pass --force to rebuild every source even if it's already in the seed.
 * Pass --only "<part of a reading's name>" (repeatable) to rebuild just the
 * matching readings, e.g. after replacing a PDF or improving extraction:
 *   npm run seed:class-texts -- --only Halvorsen --only "Castillo et al"
 */

import path from 'node:path';
import dotenv from 'dotenv';
import { loadSeedStore, store } from '../rag.js';
import { ensureClassTextsIngested } from '../classTexts.js';
import { embeddingsConfigured } from '../embeddings.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

async function main(): Promise<void> {
  const forceRebuild = process.argv.includes('--force');
  const only = process.argv.flatMap((arg, i, argv) =>
    arg === '--only' && argv[i + 1] ? [argv[i + 1].toLowerCase()] : [],
  );

  if (!embeddingsConfigured()) {
    console.error('[seed] Embeddings are required to index Class Texts: set OPENAI_API_KEY, or KAIROS_EMBED_BASE_URL and KAIROS_EMBED_MODEL.');
    process.exit(1);
  }

  if (forceRebuild) {
    console.log('[seed] --force specified: rebuilding all Class Texts seed chunks.');
    // Clear any existing builtIn sources so ensureClassTextsIngested re-embeds them all.
    for (const source of [...store.stats().sources]) {
      if (store.isProtected(source)) {
        store.removeSource(source);
      }
    }
  } else {
    // Pick up any existing seed so we only re-embed genuinely new PDFs.
    await loadSeedStore();
    if (only.length > 0) {
      const targets = store.stats().sources.filter((source) =>
        only.some((part) => source.toLowerCase().includes(part)),
      );
      if (targets.length === 0) {
        console.error(`[seed] --only matched no readings in the seed: ${only.join(', ')}`);
        process.exit(1);
      }
      for (const source of targets) {
        console.log(`[seed] --only: rebuilding "${source}"`);
        store.removeSource(source);
      }
    }
  }

  const { ingested, skipped } = await ensureClassTextsIngested({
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
