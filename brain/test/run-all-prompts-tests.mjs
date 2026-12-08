#!/usr/bin/env node
/**
 * Aggregate runner for all prompt-overhaul unit tests (Stages 1-7).
 *
 * Use this as a single entry point in CI or smoke-test scripts:
 *   node test/run-all-prompts-tests.mjs
 *
 * Exit code 0 if every test passes; 1 if any fails.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const tests = [
  ['snapshot diff', 'prompts-snapshot.test.mjs'],
  ['course-context resolver', 'course-context-test.mjs'],
  ['sensemaking gating', 'sensemaking-gating-test.mjs'],
  ['condition settings, balance, timing gate, ASR language', 'conditions-test.mjs'],
  ['condition prompts: nod, disclosure policy, friction moves, language', 'condition-prompts-test.mjs'],
  ['drafting angle + word caps', 'drafting-angle-test.mjs'],
  ['critic gate', 'critic-test.mjs'],
  ['persona-drift auditor', 'auditor-test.mjs'],
  ['wake word', 'wake-word-test.mjs'],
  ['direct answers + what Kairos is', 'about-kairos-test.mjs'],
  ['reading authors as key terms', 'keyterms-test.mjs'],
  ['a name of its own', 'agent-name-test.mjs'],
  ['evaluation runs', 'eval-recorder-test.mjs'],
  ['what a session used: tokens by model, prices', 'usage-test.mjs'],
  ['readings as files, and the six sample readings', 'readings-test.mjs'],
];

let failed = 0;
console.log(`Running ${tests.length} prompt-overhaul tests…\n`);
for (const [label, file] of tests) {
  const path = resolve(__dirname, file);
  const t0 = Date.now();
  // The tests are written for the kit's own name, whatever a brain/.env here says (an empty value wins over .env).
  const env = { ...process.env, KAIROS_NAME: '', KAIROS_NAME_HEARD_AS: '' };
  const proc = spawnSync('node', [path], { stdio: 'pipe', encoding: 'utf8', env });
  const dt = Date.now() - t0;
  if (proc.status === 0) {
    console.log(`  PASS  ${label} (${dt}ms)`);
  } else {
    failed += 1;
    console.error(`  FAIL  ${label} (${dt}ms)`);
    console.error(proc.stdout || '');
    console.error(proc.stderr || '');
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${tests.length} test file(s) failed.`);
  process.exit(1);
}
console.log(`\nAll ${tests.length} prompt-overhaul tests passed.`);
