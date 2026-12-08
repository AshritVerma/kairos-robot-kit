/**
 * Shared pieces for the platform tests (test/run-platform-tests.mjs): starting a
 * brain from dist-server with a clean environment, a WebSocket client that waits
 * for messages, checks, and a tiny PDF writer.
 */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

export const BRAIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Every setting that could make a test brain reach a real service, blanked (a .env can't fill a set variable). */
export const BLANK_ENV = Object.fromEntries([
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ASSEMBLYAI_API_KEY', 'ELEVENLABS_API_KEY',
  'KAIROS_LLM_PROVIDER', 'KAIROS_LLM_BASE_URL', 'KAIROS_LLM_API_KEY', 'KAIROS_LLM_MODEL',
  'ANTHROPIC_CHECK_MODEL', 'KAIROS_DRAFTING_MODEL', 'ANTHROPIC_MODEL', 'ANTHROPIC_DISTILL_MODEL',
  'KAIROS_EMBED_BASE_URL', 'KAIROS_EMBED_MODEL', 'KAIROS_EMBED_API_KEY', 'KAIROS_ASR',
  'KAIROS_REDACT_NAMES', 'KAIROS_RECORD_TEXT', 'KAIROS_ALLOW_INJECT', 'KAIROS_COURSE_CONTEXT',
  'KAIROS_TOKEN', 'KAIROS_ALLOWED_ORIGINS', 'KAIROS_NAME', 'KAIROS_NAME_HEARD_AS',
].map((k) => [k, '']));

let failed = 0;
export function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${String(detail).slice(0, 1500)}` : ''}`);
    failed += 1;
  }
}

export function finish(label) {
  if (failed) {
    console.error(`\n${failed} check(s) failed in ${label}.`);
    process.exit(1);
  }
  console.log(`\nAll ${label} checks passed.`);
  process.exit(0);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The ports the runner hands each test: PORT+1 for a brain, PORT+2 for a fake server. */
export function ports() {
  const base = Number(process.env.PORT || 8788);
  return { brain: Number(process.env.BRAIN_PORT || base + 1), fake: Number(process.env.FAKE_PORT || base + 2) };
}

/** Start the built brain on `port` with `env` on top of BLANK_ENV; resolves once /api/health answers. */
export async function startBrain({ port, env = {}, dataDir }) {
  const base = { ...process.env };
  delete base.KAIROS_EVAL_DIR; // runs go under DATA_DIR
  const proc = spawn(process.execPath, ['dist-server/index.js'], {
    cwd: BRAIN_ROOT,
    env: { ...base, ...BLANK_ENV, PORT: String(port), KAIROS_HOST: '127.0.0.1', DATA_DIR: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const stop = () => new Promise((done) => {
    if (proc.exitCode !== null) return done();
    proc.once('exit', () => done());
    proc.kill();
    setTimeout(() => { proc.kill('SIGKILL'); done(); }, 3000).unref();
  });
  for (let i = 0; i < 80; i += 1) {
    if (proc.exitCode !== null) break;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return { proc, log: () => log, stop };
    } catch { /* not up yet */ }
    await sleep(250);
  }
  await stop();
  throw new Error(`the brain did not start on port ${port}:\n${log}`);
}

/** A session client that keeps every JSON message and can wait for one. */
export async function connect(url) {
  const ws = new WebSocket(url);
  const messages = [];
  const waiters = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(data.toString('utf8'));
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.match(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  await new Promise((ok, fail) => {
    ws.once('open', ok);
    ws.once('error', fail);
  });
  return {
    messages,
    send: (msg) => ws.send(JSON.stringify(msg)),
    /** The next message (after `since`, an index into messages) for which `match` holds. */
    waitFor(match, timeoutMs = 10_000, since = 0) {
      const seen = messages.slice(since).find(match);
      if (seen) return Promise.resolve(seen);
      return new Promise((ok, fail) => {
        const w = { match, resolve: (m) => { clearTimeout(timer); ok(m); } };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          fail(new Error(`timed out waiting; last messages: ${JSON.stringify(messages.slice(-6))}`));
        }, timeoutMs);
        waiters.push(w);
      });
    },
    close: () => new Promise((done) => {
      if (ws.readyState === WebSocket.CLOSED) return done();
      ws.once('close', done);
      ws.close();
    }),
  };
}

/** Every file under `dir`, with its text. */
export function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push({ path: p, text: readFileSync(p, 'utf8') });
  }
  return out;
}

/** A one-page PDF with `text` in Helvetica, enough for pdf.js to extract. */
export function minimalPdf(text) {
  const escaped = text.replace(/[\\()]/g, (c) => `\\${c}`);
  const content = `BT /F1 11 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = Buffer.byteLength(pdf, 'latin1');
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
