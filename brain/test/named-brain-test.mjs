#!/usr/bin/env node
/**
 * End to end with a brain that goes by another name (KAIROS_NAME, and
 * KAIROS_NAME_HEARD_AS for how speech recognition writes it). A keyless brain,
 * so it answers with its fallback line: what is checked is who it answers to,
 * what it tells its clients, that the recorded run and its report carry the
 * name, and that a replay of the run answers to it. Then a brain with no name of
 * its own, which is Kairos as before.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BLANK_ENV, BRAIN_ROOT, check, connect, finish, ports, sleep, startBrain } from './platform-helpers.mjs';

const FALLBACK = "I had something to say, but I've lost the thread.";
const { brain: port } = ports();
const spoke = (m) => m.type === 'agent_utterance' && !m.filler;

/** Say one line, and report whether the brain answered it within `waitMs`. */
async function answers(s, text, waitMs = 1500) {
  const mark = s.messages.length;
  s.send({ type: 'utterance', speaker: 'Leo', text });
  try {
    const line = await s.waitFor(spoke, waitMs, mark);
    await s.waitFor((m) => m.type === 'state' && m.state === 'listening', 10_000, mark);
    return line.text;
  } catch {
    return null;
  }
}

console.log('A brain that goes by another name');

const dataDir = mkdtempSync(path.join(tmpdir(), 'kairos-named-'));
try {
  // ── Called Robin ──
  let run;
  let short;
  const brain = await startBrain({ port, dataDir, env: { KAIROS_NAME: 'Robin', KAIROS_NAME_HEARD_AS: 'robyn, Robbin' } });
  try {
    check('it says what it is called when it starts', /\[Name\] The participant is called Robin \(also heard as: robyn, Robbin\)\./.test(brain.log()), brain.log());
    const overview = await (await fetch(`http://127.0.0.1:${port}/api/session`)).json();
    check('GET /api/session gives its name', overview.name === 'Robin' && JSON.stringify(overview.heard_as) === '["robyn","Robbin"]', JSON.stringify(overview).slice(0, 200));

    const s = await connect(`ws://127.0.0.1:${port}/ws/audio`);
    s.send({ type: 'start', sample_rate: 16000, client: 'bridge', asr: 'client', eval: true });
    const ready = await s.waitFor((m) => m.type === 'ready');
    check('"ready" gives its name and how it is also heard', ready.name === 'Robin' && JSON.stringify(ready.heard_as) === '["robyn","Robbin"]', JSON.stringify(ready));
    run = (await s.waitFor((m) => m.type === 'eval_status' && m.on === true)).run;
    s.send({ type: 'utterance', speaker: 'Maya', text: 'I think loneliness is the real question here.' });
    await s.waitFor((m) => m.type === 'utterance' && m.speaker === 'Maya');

    check('"Robin, what do you make of that?" is answered', (await answers(s, 'Robin, what do you make of that?')) === FALLBACK);
    await sleep(300);
    check('and so is "hey robyn, go ahead", as speech recognition might write it', (await answers(s, 'hey robyn, go ahead')) === FALLBACK);
    await sleep(300);
    check('"Hey Kairos, what do you make of that?" is not: that is no longer its name', (await answers(s, 'Hey Kairos, what do you make of that?')) === null);
    check('nor is a line that only mentions it', (await answers(s, 'I think Robin missed the point there.')) === null);
    check('"What do you think, Robbin?" is', (await answers(s, 'What do you think, Robbin?')) === FALLBACK);

    s.send({ type: 'end_eval' });
    await s.waitFor((m) => m.type === 'eval_status' && m.on === false);
    await s.close();

    // A second, short run to replay below: one line that calls on it.
    const again = await connect(`ws://127.0.0.1:${port}/ws/audio`);
    again.send({ type: 'start', sample_rate: 16000, client: 'bridge', asr: 'client', eval: true });
    short = (await again.waitFor((m) => m.type === 'eval_status' && m.on === true)).run;
    again.send({ type: 'utterance', speaker: 'Maya', text: 'I think loneliness is the real question here.' });
    await again.waitFor((m) => m.type === 'utterance' && m.speaker === 'Maya');
    await sleep(300);
    check('a second recorded session is answered too', (await answers(again, 'hey robyn, what do you make of that?')) === FALLBACK);
    again.send({ type: 'end_eval' });
    await again.waitFor((m) => m.type === 'eval_status' && m.on === false);
    await again.close();
  } finally {
    await brain.stop();
  }

  const meta = JSON.parse(readFileSync(path.join(dataDir, 'eval-runs', run, 'meta.json'), 'utf8'));
  check('the recorded run keeps the name with its other settings',
    meta.settings?.env?.KAIROS_NAME === 'Robin' && meta.settings?.env?.KAIROS_NAME_HEARD_AS === 'robyn, Robbin', JSON.stringify(meta.settings?.env));
  // The report is made later, and by then the brain may go by another name: it uses the run's.
  const report = spawnSync(process.execPath, ['dist-server/scripts/sessionReport.js', run], {
    cwd: BRAIN_ROOT, env: { ...process.env, DATA_DIR: dataDir, KAIROS_NAME: 'Someone Else' }, encoding: 'utf8',
  });
  check('its after-class report names it', report.status === 0 && /\| Name \| Robin \|/.test(report.stdout)
    && (report.stdout.match(/\| Called on \(wake word\) \|/g) ?? []).length === 3, report.stdout + report.stderr);

  // A replay starts its own brain, under the name the run was recorded with and not this computer's now.
  const replay = spawnSync(process.execPath, ['--import', 'tsx', 'server/scripts/evalReplay.ts', short, '--speed', '4'], {
    cwd: BRAIN_ROOT, env: { ...process.env, ...BLANK_ENV, DATA_DIR: dataDir, KAIROS_NAME: 'Someone Else' }, encoding: 'utf8', timeout: 120_000,
  });
  check('a replay of the run answers to the name it was recorded under',
    replay.status === 0 && /wake word, provocation\s+1\s+1\b/.test(replay.stdout) && !/KAIROS_NAME/.test(replay.stdout), replay.stdout + replay.stderr);
  check('its brain said so', /The participant is called Robin \(also heard as: robyn, Robbin\)\./.test(readFileSync(path.join(dataDir, 'eval-runs', 'replay-kairos.log'), 'utf8')));

  // ── No name of its own ──
  const plain = await startBrain({ port, dataDir });
  try {
    check('a brain with no name of its own says nothing about one', !/\[Name\]/.test(plain.log()));
    const overview = await (await fetch(`http://127.0.0.1:${port}/api/session`)).json();
    const s = await connect(`ws://127.0.0.1:${port}/ws/audio`);
    s.send({ type: 'start', sample_rate: 16000, client: 'bridge', asr: 'client' });
    const ready = await s.waitFor((m) => m.type === 'ready');
    check('and tells its clients it is Kairos', ready.name === 'Kairos' && !('heard_as' in ready) && overview.name === 'Kairos' && !('heard_as' in overview), JSON.stringify(ready));
    check('it answers to Kairos', (await answers(s, 'Hey Kairos, what do you make of that?')) === FALLBACK);
    await sleep(300);
    check('and not to Robin', (await answers(s, 'Robin, what do you make of that?')) === null);
    await s.close();
  } finally {
    await plain.stop();
  }
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}

finish('named brain');
