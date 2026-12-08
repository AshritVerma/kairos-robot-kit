#!/usr/bin/env node
/**
 * Who can reach the brain (server/access.ts): by default only this computer,
 * never another website's page, and with KAIROS_TOKEN only clients that send
 * the token. Also checks that the token never lands in a recorded run.
 *
 *   node test/access-test.mjs        (after `npm run build`; no API keys)
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as tcpConnect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { check, filesUnder, finish, ports, sleep, startBrain } from './platform-helpers.mjs';

const { brain: PORT } = ports();
const HTTP = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}/ws/audio`;
const OTHER_SITE = 'https://example.org';
const TOKEN = 'a token with spaces & signs';

/** An IPv4 address of this computer that other computers could use, if it has one. */
const lanAddress = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address ?? null;

/** Whether anything accepts a TCP connection at host:port. */
function accepts(host, port) {
  return new Promise((done) => {
    const socket = tcpConnect({ host, port, timeout: 2000 });
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('timeout', () => { socket.destroy(); done(false); });
    socket.once('error', () => done(false));
  });
}

const post = (path, body, headers = {}) => fetch(`${HTTP}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const context = async (headers = {}) => (await (await fetch(`${HTTP}/api/session/context`, { headers })).json()).course_context;

/** Open a session socket: resolves with { open: true, ws } or { open: false, status } when the brain refuses. */
function open(url, headers = {}) {
  return new Promise((done) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => done({ open: true, ws }));
    ws.once('unexpected-response', (_req, res) => { res.resume(); done({ open: false, status: res.statusCode }); });
    ws.once('error', () => done({ open: false, status: null }));
  });
}

/** Start a session on an open socket and wait for the brain's `ready`. */
function ready(ws, start = {}) {
  return new Promise((done) => {
    const timer = setTimeout(() => done(false), 5000);
    ws.on('message', (data, isBinary) => {
      if (!isBinary && JSON.parse(data.toString('utf8')).type === 'ready') { clearTimeout(timer); done(true); }
    });
    ws.send(JSON.stringify({ type: 'start', sample_rate: 16000, client: 'test', asr: 'client', ...start }));
  });
}

const close = (ws) => new Promise((done) => { ws.once('close', done); ws.close(); });

const dataDir = mkdtempSync(join(tmpdir(), 'kairos-access-'));
let brain;
try {
  // ── By default: this computer only, and no other website ─────────────────
  console.log('The default: this computer only');
  brain = await startBrain({ port: PORT, dataDir: join(dataDir, 'default'), env: { KAIROS_HOST: '' } });
  check('the log says only this computer can reach it', /listening on port \d+ \(127\.0\.0\.1 only: this computer/.test(brain.log()), brain.log().slice(0, 300));
  if (lanAddress) check(`nothing answers on this computer's network address (${lanAddress})`, !(await accepts(lanAddress, PORT)));
  else console.log('  (this computer has no network address besides loopback; skipped the check that it is closed)');
  check('the liveness check answers', (await fetch(`${HTTP}/api/health`)).ok);

  const before = await context();
  const plain = await post('/api/session/context', { course_context: 'set by a local tool' });
  check('a local tool (no Origin) may set the course context', plain.status === 200 && (await context()) === 'set by a local tool');
  const foreign = await post('/api/session/context', { course_context: 'set by another website' }, { origin: OTHER_SITE });
  const foreignBody = await foreign.json();
  check('a request from another website is refused (403)', foreign.status === 403 && /KAIROS_ALLOWED_ORIGINS/.test(foreignBody.error ?? ''), `${foreign.status} ${JSON.stringify(foreignBody)}`);
  check('and gets no CORS header', !foreign.headers.get('access-control-allow-origin'));
  check('and changed nothing', (await context()) === 'set by a local tool');
  const simple = await fetch(`${HTTP}/api/session/context`, { method: 'POST', headers: { 'content-type': 'text/plain', origin: OTHER_SITE }, body: '{"course_context":""}' });
  check('also as a form-style request that needs no preflight', simple.status === 403 && (await context()) === 'set by a local tool');
  const preflight = await fetch(`${HTTP}/api/session/context`, { method: 'OPTIONS', headers: { origin: OTHER_SITE, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
  check("another website's preflight is refused", preflight.status === 403 && !preflight.headers.get('access-control-allow-origin'), String(preflight.status));
  const own = await post('/api/session/context', { course_context: '' }, { origin: HTTP });
  check("the brain's own page may call it", own.status === 200 && (await context()) === before);
  check('a page that reports no site ("null") is refused', (await post('/api/session/context', {}, { origin: 'null' })).status === 403);

  const local = await open(WS);
  check('a local client (no Origin) opens a session', local.open && (await ready(local.ws)));
  if (local.open) await close(local.ws);
  const cross = await open(WS, { origin: OTHER_SITE });
  check("another website's page can't open a session (403)", !cross.open && cross.status === 403, JSON.stringify({ open: cross.open, status: cross.status }));
  if (cross.open) await close(cross.ws);
  const page = await open(WS, { origin: HTTP });
  check("the brain's own page opens a session", page.open && (await ready(page.ws)));
  if (page.open) await close(page.ws);
  check('the refusal is in the log', /\[WS\] refused a connection \(403\)/.test(brain.log()));
  await brain.stop();

  // ── With a token, and one other website allowed ───────────────────────────
  console.log('\nWith KAIROS_TOKEN and KAIROS_ALLOWED_ORIGINS');
  const tokenDir = join(dataDir, 'token');
  brain = await startBrain({ port: PORT, dataDir: tokenDir, env: { KAIROS_HOST: '', KAIROS_TOKEN: TOKEN, KAIROS_ALLOWED_ORIGINS: `${OTHER_SITE}/` } });
  check('the log says a token is required, without showing it', /A token is required/.test(brain.log()) && !brain.log().includes(TOKEN));
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const none = await fetch(`${HTTP}/api/session`);
  check('no token: 401, and the answer says how to send one', none.status === 401 && none.headers.get('www-authenticate') === 'Bearer' && /KAIROS_TOKEN/.test((await none.json()).error ?? ''));
  check('a wrong token: 401', (await fetch(`${HTTP}/api/session`, { headers: { authorization: 'Bearer not-it' } })).status === 401);
  check('a token of the same length but wrong: 401', (await fetch(`${HTTP}/api/session`, { headers: { authorization: `Bearer ${'x'.repeat(TOKEN.length)}` } })).status === 401);
  check('the token as a Bearer header: 200', (await fetch(`${HTTP}/api/session`, { headers: bearer })).status === 200);
  check('the token in the address: 200', (await fetch(`${HTTP}/api/session?token=${encodeURIComponent(TOKEN)}`)).status === 200);
  check('the liveness check needs none', (await fetch(`${HTTP}/api/health`)).ok);
  check("the page itself needs none (it can't start a session without the token)", (await fetch(`${HTTP}/`)).status === 200);

  const allowed = await post('/api/session/context', { course_context: '' }, { origin: OTHER_SITE, ...bearer });
  check('the listed website may call it, with the token', allowed.status === 200 && allowed.headers.get('access-control-allow-origin') === OTHER_SITE, `${allowed.status} ${allowed.headers.get('access-control-allow-origin')}`);
  check('the listed website without the token: 401', (await post('/api/session/context', {}, { origin: OTHER_SITE })).status === 401);
  const okPreflight = await fetch(`${HTTP}/api/session/context`, { method: 'OPTIONS', headers: { origin: OTHER_SITE, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,authorization' } });
  check("its preflight passes (browsers send no token with one)", okPreflight.status === 204 && okPreflight.headers.get('access-control-allow-origin') === OTHER_SITE, String(okPreflight.status));
  check('a website that is not listed is still refused, token or not', (await post('/api/session/context', {}, { origin: 'https://example.com', ...bearer })).status === 403);

  const bare = await open(WS);
  check('a session without the token is refused (401)', !bare.open && bare.status === 401, JSON.stringify({ open: bare.open, status: bare.status }));
  if (bare.open) await close(bare.ws);
  const wrong = await open(`${WS}?token=not-it`);
  check('and with a wrong one', !wrong.open && wrong.status === 401);
  if (wrong.open) await close(wrong.ws);
  const byHeader = await open(WS, bearer);
  check('a session with the token as a header opens', byHeader.open && (await ready(byHeader.ws)));
  if (byHeader.open) await close(byHeader.ws);

  // A recorded session: neither the token nor the allowed site is written to the run.
  const byQuery = await open(`${WS}?token=${encodeURIComponent(TOKEN)}`);
  const recorded = byQuery.open && (await ready(byQuery.ws, { eval: true }));
  check('a session with the token in the address opens, and can be recorded', Boolean(recorded));
  if (byQuery.open) {
    byQuery.ws.send(JSON.stringify({ type: 'utterance', text: 'A line for the record.' }));
    await sleep(500);
    byQuery.ws.send(JSON.stringify({ type: 'end_eval' }));
    await sleep(500);
    await close(byQuery.ws);
  }
  await brain.stop(); // closes the run
  const written = filesUnder(tokenDir);
  const meta = written.find((f) => f.path.endsWith('meta.json'));
  check('the run was written', Boolean(meta), written.map((f) => f.path).join(', '));
  check('the token is in no file of the run', written.every((f) => !f.text.includes(TOKEN)));
  check('nor is the allowed website (not a setting of what Kairos does)', written.every((f) => !f.text.includes('example.org')));

  // ── Opened to the network without a token: it works, and says so ─────────
  console.log('\nKAIROS_HOST=0.0.0.0 without a token');
  brain = await startBrain({ port: PORT, dataDir: join(dataDir, 'open'), env: { KAIROS_HOST: '0.0.0.0' } });
  check('the log warns that anyone who can reach the port can use it', /every network interface/.test(brain.log()) && /No KAIROS_TOKEN is set/.test(brain.log()), brain.log().slice(0, 400));
  if (lanAddress) check(`it answers on this computer's network address (${lanAddress})`, await accepts(lanAddress, PORT));
  await brain.stop();
  brain = await startBrain({ port: PORT, dataDir: join(dataDir, 'open-token'), env: { KAIROS_HOST: '0.0.0.0', KAIROS_TOKEN: TOKEN } });
  check('with a token there is no warning', /every network interface/.test(brain.log()) && !/No KAIROS_TOKEN is set/.test(brain.log()));
} finally {
  await brain?.stop();
  rmSync(dataDir, { recursive: true, force: true });
}

finish('access');
