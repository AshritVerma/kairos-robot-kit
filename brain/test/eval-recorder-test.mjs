#!/usr/bin/env node
/**
 * Evaluation runs (server/evalRecorder.ts and server/evalReport.ts): nothing
 * is written unless a session turns recording on; a run keeps messages and
 * Kairos's decisions but never audio; a reconnect carries on with the same
 * run; and the report counts what happened, and times Kairos's lines from the
 * client's playback reports.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'kairos-eval-test-'));
process.env.KAIROS_EVAL_DIR = dir;
const { SessionRecorder, loadRun, RUN_ID_RE } = await import('../dist-server/evalRecorder.js');
const { compareRuns, listRuns, summarizeRun } = await import('../dist-server/evalReport.js');

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

console.log('Evaluation runs');

try {
  {
    const off = new SessionRecorder();
    off.record('in', { type: 'call_on' });
    off.event('_eval.sense', { action: 'raise' });
    off.countAudio('in', 3200);
    off.condition({ body: 'laptop', jibo: null, voice: 'elevenlabs' });
    off.stop();
    check('nothing is written while recording is off', readdirSync(dir).length === 0);
    check('no run while off', off.on === false && off.runId === null);
  }

  const rec = new SessionRecorder();
  rec.start({ client: 'browser', sampleRate: 16000, settings: { raise_threshold: 0.65 } });
  const id = rec.runId;
  check('a run starts with a dated id', rec.on && RUN_ID_RE.test(id ?? ''), String(id));
  rec.condition({ body: 'laptop', jibo: null, voice: 'elevenlabs' });
  rec.record('out', { type: 'utterance', speaker: 'Maya', text: 'Tanaka says kids trust robots.' });
  rec.event('_eval.sense', { action: 'raise', confidence: 0.8, threshold: 0.65 });
  rec.event('_eval.sense', { action: 'pass', confidence: 0.6, threshold: 0.65, gated_from: 'raise' });
  rec.event('_eval.sense', { action: 'pass', confidence: 0, reason: 'queued for later' });
  rec.record('in', { type: 'call_on' });
  rec.event('_eval.call', { source: 'button', mode: 'provocation' });
  rec.event('_eval.critic', { verdict: 'ship' });
  rec.event('_eval.line', { kind: 'contribution', text: 'Do kids trust it because it talks?', words: 7 });
  rec.record('out', { type: 'agent_utterance', text: 'Do kids trust it because it talks?' });
  rec.countAudio('in', 32000);
  rec.countAudio('out', 5000);
  rec.stop();
  check('stopping leaves the run', !rec.on && rec.runId === null);

  const again = new SessionRecorder();
  again.start({ client: 'browser', sampleRate: 16000, resume: id, settings: {} });
  check('a reconnect carries on with the run', again.runId === id, String(again.runId));
  again.event('_eval.call', { source: 'wake_word', mode: 'repeat' });
  again.event('_eval.line', { kind: 'repeat', text: 'Do kids trust it because it talks?', words: 7 });
  again.end();
  check('ending closes the run', !again.on);

  const { meta, events } = loadRun(id);
  check('both sessions are in the run, ended', meta.sessions.length === 2 && meta.sessions.every((s) => s.ended_at),
    JSON.stringify(meta.sessions));
  check('the run has ended', typeof meta.ended_at === 'string');
  check('the condition is kept', meta.conditions.length === 1 && meta.conditions[0].body === 'laptop');
  check('the settings are kept', meta.settings.raise_threshold === 0.65);
  const audio = events.filter((e) => e.type.startsWith('_audio'));
  check('audio is counted, never stored',
    audio.length === 2 && audio.every((e) => Object.keys(e.msg).every((k) => ['type', 'bytes', 'rate'].includes(k))),
    JSON.stringify(audio));
  check('the count is right', audio.find((e) => e.type === '_audio_in')?.msg.bytes === 32000);
  check('events are in time order', events.every((e, i) => i === 0 || e.t >= events[i - 1].t));
  check('events name their session', events.filter((e) => e.session === 's2').length === 2);

  const other = new SessionRecorder();
  other.start({ client: 'replay', sampleRate: 16000, resume: '../../etc', replayOf: id, settings: { raise_threshold: 0.75 } });
  const otherId = other.runId;
  check('a bad run id starts a new run', otherId !== id && RUN_ID_RE.test(otherId ?? ''), String(otherId));
  other.event('_eval.line', { kind: 'contribution', text: 'Short?', words: 1 });
  other.end();
  check('a replay names its original', loadRun(otherId).meta.replay_of === id);

  const s = summarizeRun(id);
  check('report: lines heard', s.heard === 1);
  check('report: decisions, and the ones skipped while busy', s.decisions === 2 && s.busy === 1);
  check('report: hands raised', s.raises === 1);
  check('report: turned down, and a near miss', s.gated === 1 && s.nearMisses === 1);
  check('report: call-ons by source and kind',
    s.calls.get('button, provocation') === 1 && s.calls.get('wake word, repeat') === 1, JSON.stringify([...s.calls]));
  check('report: Kairos\'s lines', s.lines.length === 2);
  const text = compareRuns(id, otherId);
  check('compare names both runs', text.includes(`A: ${id}`) && text.includes(`B: ${otherId}`));
  check('compare lists the settings that differ', /raise_threshold: 0\.65 -> 0\.75/.test(text), text);
  check('repeats don\'t count toward average words', /average words\s+7\.0\s+1\.0/.test(text), text);
  check('both runs are listed', listRuns().length === 2);
  check('no playback rows without playback reports', !text.includes('lines played'), text);

  // A run through the bridge, written by hand so the times are known: a call-on answered after
  // a filler, a question whose answer was cut off, and a repeat that never played.
  const playedId = '2026-11-02_100000';
  const t0 = 1_800_000_000;
  const bridgeEvents = [];
  const at = (sec, dir, type, msg) => bridgeEvents.push({ t: t0 + sec, run: playedId, session: 's1', dir, type, msg });
  const sent = (sec, line_id, text, extra = {}) =>
    at(sec, 'out', 'agent_utterance', { type: 'agent_utterance', text, line_id, ...extra });
  const playback = (sec, state, line_id) =>
    at(sec, 'in', 'playback', { type: 'playback', state, line_id, voice: 'elevenlabs', client_t: t0 * 1000 + Math.round(sec * 1000) });
  at(0, 'out', 'utterance', { type: 'utterance', speaker: 'Maya', text: 'Is a chatbot friend better than nothing?' });
  at(10, 'in', 'call_on', { type: 'call_on' });
  at(10.5, 'internal', '_eval.call', { source: 'button', mode: 'provocation', ms: 500 });
  sent(11, 1, "Let's see.", { filler: true });
  playback(11.4, 'start', 1);
  playback(12, 'end', 1);
  at(14, 'internal', '_eval.line', { kind: 'provocation', text: 'Better than nothing for whom?', words: 5 });
  sent(14, 2, 'Better than nothing for whom?');
  playback(14.8, 'start', 2);
  playback(16.9, 'end', 2);
  at(30, 'out', 'utterance', { type: 'utterance', speaker: 'Leo', text: 'Hey Kairos, what does Tanaka argue?' });
  at(31, 'internal', '_eval.call', { source: 'wake_word', mode: 'direct_question', ms: 1000 });
  const answer = 'Tanaka argues that children trust robots that talk with them, more than ones that only answer.';
  at(36, 'internal', '_eval.line', { kind: 'answer', text: answer, words: 20 });
  sent(36, 3, answer);
  playback(37.2, 'start', 3);
  playback(39, 'stopped', 3);
  at(50, 'internal', '_eval.call', { source: 'button', mode: 'repeat' });
  at(50, 'internal', '_eval.line', { kind: 'repeat', text: answer, words: 20 });
  sent(50, 4, answer, { repeat: true });
  mkdirSync(path.join(dir, playedId));
  writeFileSync(path.join(dir, playedId, 'meta.json'), JSON.stringify({
    run: playedId, started_at: '2026-11-02T15:00:00.000Z', ended_at: '2026-11-02T15:01:00.000Z', replay_of: null,
    commit: null, settings: { raise_threshold: 0.65 }, conditions: [],
    sessions: [{ session: 's1', client: 'bridge', started_at: '2026-11-02T15:00:00.000Z', ended_at: '2026-11-02T15:01:00.000Z' }],
  }));
  writeFileSync(path.join(dir, playedId, 'events.jsonl'), bridgeEvents.map((e) => `${JSON.stringify(e)}\n`).join(''));

  const p = summarizeRun(playedId);
  const near = (xs, want) => xs.length === want.length && xs.every((x, i) => Math.abs(x - want[i]) < 0.01);
  check('playback: reports are matched to their lines', p.playback && p.lines.filter((l) => l.sent?.start).length === 2,
    JSON.stringify(p.lines.map((l) => l.sent)));
  check('playback: call-on to first sound, the filler included', near(p.toFirstSound, [1.4, 7.2]), JSON.stringify(p.toFirstSound));
  check('playback: call-on to the answer', near(p.toAnswer, [4.8, 7.2]), JSON.stringify(p.toAnswer));
  const played = compareRuns(playedId, otherId);
  check('compare: lines played and cut off', /Kairos's lines played\s+2\s+-\n\s+cut off\s+1\s+-/.test(played), played);
  check('compare: median waits', /sent to sound, median\s+1\.0 s\s+-/.test(played) &&
    /Call-on to first sound, median\s+4\.3 s\s+-/.test(played) && /Call-on to the answer, median\s+6\.0 s\s+-/.test(played), played);
  check('compare: each line as played', /played 2\.1 s in Kairos's voice, starting 0\.8 s after it was sent/.test(played) &&
    /cut off after 1\.8 s in Kairos's voice, starting 1\.2 s after it was sent/.test(played) &&
    /\(~8 s, not played\)/.test(played), played);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll evaluation run checks passed.');
}
