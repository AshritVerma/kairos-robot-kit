#!/usr/bin/env node
/**
 * Runs the WebSocket pipeline tests against a real brain started here with no
 * API keys (it hears nothing, decides "pass", answers with the fallback line)
 * and the typing hook on. Needs `npm run build` first.
 *
 *   node test/run-ws-tests.mjs        PORT=8799 node test/run-ws-tests.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const PORT = process.env.PORT || '8788';
const dataDir = mkdtempSync(join(tmpdir(), 'kairos-ws-tests-'));

const env = { ...process.env, PORT, KAIROS_ALLOW_INJECT: '1', DATA_DIR: dataDir };
for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ASSEMBLYAI_API_KEY', 'ELEVENLABS_API_KEY',
  'KAIROS_LLM_PROVIDER', 'KAIROS_LLM_BASE_URL', 'KAIROS_LLM_API_KEY', 'KAIROS_EMBED_BASE_URL', 'KAIROS_EMBED_API_KEY',
  'KAIROS_TOKEN', 'KAIROS_ALLOWED_ORIGINS', 'KAIROS_NAME', 'KAIROS_NAME_HEARD_AS']) env[key] = '';

const server = spawn('node', ['dist-server/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
server.stdout.on('data', (d) => { log += d; });
server.stderr.on('data', (d) => { log += d; });

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`brain did not start on port ${PORT}:\n${log}`);
}

const tests = [
  ['transcript utterances', 'ws-utterance-test.mjs'],
  ['sense-making settles', 'ws-sensemaking-test.mjs'],
  ['call-on answers', 'ws-callon-test.mjs'],
  ['condition settings, nods, gates, balance, language', 'ws-conditions-test.mjs'],
  ['conditions from the environment, ASR language, recorded runs (own brain on PORT+1)', 'ws-conditions-env-test.mjs'],
  ['speaking without a voice', 'ws-speaking-test.mjs'],
  ['wake word', 'ws-wake-word-test.mjs'],
  ['quote verification', 'quotes-test.mjs'],
];

let failed = 0;
try {
  await waitForServer();
  console.log(`Running ${tests.length} WebSocket tests against a keyless brain on port ${PORT}…\n`);
  for (const [label, file] of tests) {
    const t0 = Date.now();
    const proc = spawnSync('node', [resolve(here, file)], { env: { ...process.env, PORT }, encoding: 'utf8', timeout: 90_000 });
    const dt = Date.now() - t0;
    if (proc.status === 0) {
      console.log(`  PASS  ${label} (${dt}ms)`);
    } else {
      failed += 1;
      console.log(`  FAIL  ${label} (${dt}ms)`);
      console.log((proc.stdout || '') + (proc.stderr || ''));
    }
  }
} catch (err) {
  failed += 1;
  console.error(String(err));
} finally {
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed.` : '\nAll passed.');
process.exit(failed ? 1 : 0);
