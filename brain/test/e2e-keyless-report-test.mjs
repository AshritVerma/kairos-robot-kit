#!/usr/bin/env node
/**
 * End to end with a keyless brain (no model at all: Kairos passes on everything
 * and answers with its fallback line). A session with client-side speech
 * recognition is recorded; then `npm run report` turns the run into a report, and
 * the run's files are checked for names. Then again with KAIROS_RECORD_TEXT=0,
 * where nothing anyone said may be written, and the report says so.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BRAIN_ROOT, check, connect, filesUnder, finish, ports, startBrain } from './platform-helpers.mjs';

const FALLBACK = "I had something to say, but I've lost the thread.";
const { brain: port } = ports();

/** Start a keyless brain, record one session, and return the run's folder and the report's Markdown. */
async function recordSession(dataDir, env) {
  const brain = await startBrain({ port, dataDir, env: { KAIROS_REDACT_NAMES: 'Noor', ...env } });
  let run;
  try {
    const s = await connect(`ws://127.0.0.1:${port}/ws/audio`);
    s.send({ type: 'start', sample_rate: 16000, client: 'bridge', asr: 'client', eval: true });
    run = (await s.waitFor((m) => m.type === 'eval_status' && m.on === true)).run;
    s.send({ type: 'condition', body: 'laptop', voice: 'robot', body_description: 'you speak through a laptop on the table' });
    s.send({ type: 'set_speaker', label: 'Maya' });
    s.send({ type: 'utterance', text: 'I think Noor was right about loneliness and health.', start_ms: 0, end_ms: 2500 });
    await s.waitFor((m) => m.type === 'state' && m.state === 'listening', 5000, 2);
    let mark = s.messages.length;
    s.send({ type: 'utterance', speaker: 'Leo', text: 'Hey Kairos, what do you make of that?' });
    const first = await s.waitFor((m) => m.type === 'agent_utterance' && !m.filler, 10_000, mark);
    await s.waitFor((m) => m.type === 'state' && m.state === 'listening', 10_000, mark);
    mark = s.messages.length;
    s.send({ type: 'call_on' });
    const second = await s.waitFor((m) => m.type === 'agent_utterance' && !m.filler, 10_000, mark);
    await s.waitFor((m) => m.type === 'state' && m.state === 'listening', 10_000, mark);
    s.send({ type: 'dismiss' });
    s.send({ type: 'end_eval' });
    await s.waitFor((m) => m.type === 'eval_status' && m.on === false);
    await s.close();
    check('a keyless brain answers the wake word and a call-on with its fallback line', first.text === FALLBACK && second.text === FALLBACK);
  } finally {
    await brain.stop();
  }
  const report = spawnSync(process.execPath, ['dist-server/scripts/sessionReport.js', run], {
    cwd: BRAIN_ROOT, env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8',
  });
  check('npm run report reads the recorded run', report.status === 0, report.stderr);
  return { runDir: path.join(dataDir, 'eval-runs', run), md: report.stdout };
}

console.log('End to end: a keyless brain, a recorded run and its report');

const dataDir = mkdtempSync(path.join(tmpdir(), 'kairos-e2e-keyless-'));
try {
  // ── With text ──
  const { runDir, md } = await recordSession(dataDir, {});
  check('the report shows the wake word, then the button, and the lines said',
    /\| Called on \(wake word\) \| no hand was up \|/.test(md) && /\| Called on \(button\) \| no hand was up \|/.test(md)
    && (md.match(new RegExp(`\\| Said \\(10 words\\) \\| "${FALLBACK.replace(/[.?]/g, '\\$&')}" \\|`, 'g')) ?? []).length === 2, md);
  check('and the summary', /\| Contributions \| 2 \(2 of its own\) \|/.test(md) && /\| Hands raised \| 0 \|/.test(md)
    && /\| Contributions within 90 s of the previous one \| 1 of 1 \|/.test(md) && /\| Lines heard \| 2 \|/.test(md), md);
  check('and the condition the bridge reported', /\| Body \| laptop \|/.test(md) && /\| Voice \| robot \|/.test(md) && /\| Speech recognition \| on the client \|/.test(md), md);
  const all = filesUnder(runDir).map((f) => f.text).join('\n') + md;
  for (const name of ['Maya', 'Leo', 'Noor']) check(`"${name}" is in neither the run nor the report`, !all.includes(name));
  check('what was said is kept, under pseudonyms', all.includes('I think [name] was right about loneliness and health.') && all.includes('"speaker":"P2"'));

  // ── Timing and decisions only ──
  const quietDir = mkdtempSync(path.join(tmpdir(), 'kairos-e2e-notext-'));
  try {
    const quiet = await recordSession(quietDir, { KAIROS_RECORD_TEXT: '0' });
    const files = filesUnder(quiet.runDir);
    const events = readFileSync(path.join(quiet.runDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const withText = events.filter((e) => ['text', 'preview', 'hook', 'reason', 'snippet'].some((k) => k in e.msg));
    check('KAIROS_RECORD_TEXT=0: no event keeps any text', withText.length === 0, JSON.stringify(withText.slice(0, 3)));
    const disk = files.map((f) => f.text).join('\n');
    check('nothing said is anywhere on disk', !/loneliness|make of that|lost the thread|Maya|Leo|Noor/.test(disk));
    check('but who spoke when, and how much, is', events.some((e) => e.type === 'utterance' && e.dir === 'out' && e.msg.speaker === 'P1' && e.msg.words === 9));
    check('the report says the run kept no text', /This run kept timing and decisions only/.test(quiet.md)
      && /\| Said \(10 words\) \| \(text not recorded\) \|/.test(quiet.md) && /\| Contributions \| 2 \(2 of its own\) \|/.test(quiet.md), quiet.md);
    const replay = spawnSync(process.execPath, ['--import', 'tsx', 'server/scripts/evalReplay.ts', path.basename(quiet.runDir)], {
      cwd: BRAIN_ROOT, env: { ...process.env, DATA_DIR: quietDir }, encoding: 'utf8', timeout: 60_000,
    });
    check("a run without text can't be replayed, and says why", replay.status === 1 && /KAIROS_RECORD_TEXT=0/.test(replay.stderr), replay.stdout + replay.stderr);
  } finally {
    rmSync(quietDir, { recursive: true, force: true });
  }

  // ── Stopped mid-session: the run still closes, and names said before anyone had them are caught ──
  const stopDir = mkdtempSync(path.join(tmpdir(), 'kairos-e2e-stop-'));
  try {
    const brain = await startBrain({ port, dataDir: stopDir });
    const s = await connect(`ws://127.0.0.1:${port}/ws/audio`);
    s.send({ type: 'start', sample_rate: 16000, client: 'bridge', asr: 'client', eval: true });
    const run = (await s.waitFor((m) => m.type === 'eval_status' && m.on === true)).run;
    s.send({ type: 'utterance', speaker: 'Maya', text: 'I agree with Leo about this.' });
    s.send({ type: 'utterance', speaker: 'Leo', text: 'Thanks.' });
    await s.waitFor((m) => m.type === 'utterance' && m.speaker === 'Leo');
    await brain.stop(); // SIGTERM, with the session still open
    const runDir = path.join(stopDir, 'eval-runs', run);
    const meta = JSON.parse(readFileSync(path.join(runDir, 'meta.json'), 'utf8'));
    const events = readFileSync(path.join(runDir, 'events.jsonl'), 'utf8');
    check('stopping the brain closes the open run', typeof meta.ended_at === 'string', JSON.stringify(meta.sessions));
    check('and catches a name said before it was a label', !/Leo|Maya/.test(events) && events.includes('I agree with P2 about this.'), events);
  } finally {
    rmSync(stopDir, { recursive: true, force: true });
  }
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}

finish('keyless end-to-end');
