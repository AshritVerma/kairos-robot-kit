#!/usr/bin/env node
/**
 * Tests for swappable models, client-side speech recognition, setup, session
 * reports, privacy in recordings, who can reach the brain and a name of its own. None needs an API key:
 * model servers are stand-ins started here. Needs `npm run build` first.
 *
 *   node test/run-platform-tests.mjs        PORT=8820 node test/run-platform-tests.mjs
 *
 * The end-to-end tests start a brain on PORT+1 and a stand-in model server on PORT+2,
 * one test at a time.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8788);
const env = { ...process.env, PORT: String(PORT), BRAIN_PORT: String(PORT + 1), FAKE_PORT: String(PORT + 2) };

const tests = [
  ['model providers and embeddings', 'llm-provider-test.mjs'],
  ['privacy in recordings', 'record-privacy-test.mjs'],
  ['session reports', 'session-report-test.mjs'],
  ['setup wizard', 'setup-wizard-test.mjs'],
  ['docker compose file', 'compose-test.mjs'],
  ['who can reach the brain: this computer, other websites, the token', 'access-test.mjs'],
  ['end to end: OpenAI-compatible models, client speech recognition', 'e2e-openai-provider-test.mjs'],
  ['end to end: keyless brain, recorded run, report', 'e2e-keyless-report-test.mjs'],
  ['end to end: a brain that goes by another name', 'named-brain-test.mjs'],
];

let failed = 0;
console.log(`Running ${tests.length} platform tests (brain on port ${PORT + 1}, stand-in servers on ${PORT + 2})…\n`);
for (const [label, file] of tests) {
  const t0 = Date.now();
  const proc = spawnSync(process.execPath, [resolve(here, file)], { env, encoding: 'utf8', timeout: 180_000 });
  const dt = Date.now() - t0;
  if (proc.status === 0) {
    console.log(`  PASS  ${label} (${dt}ms)`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label} (${dt}ms)`);
    console.log((proc.stdout || '') + (proc.stderr || '') + (proc.error ? String(proc.error) : ''));
  }
}
console.log(failed ? `\n${failed} failed.` : '\nAll passed.');
process.exit(failed ? 1 : 0);
