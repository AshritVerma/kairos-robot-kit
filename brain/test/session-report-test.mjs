#!/usr/bin/env node
/**
 * Session reports (server/sessionReport.ts and `npm run report`) on a run written
 * by hand, so every time is known: the settings, each raised hand with how long it
 * waited and how it came down, the lines said, nods and rules that held the hand
 * down, and the summary (contributions, median wait, share dismissed, contributions
 * within 90 s of the previous one). Then the command itself, and a run kept
 * without text.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BLANK_ENV, BRAIN_ROOT, check, finish } from './platform-helpers.mjs';

Object.assign(process.env, BLANK_ENV);
const dir = mkdtempSync(path.join(tmpdir(), 'kairos-report-test-'));
process.env.KAIROS_EVAL_DIR = dir;
const { buildSessionReport, renderHtml, renderMarkdown } = await import('../dist-server/sessionReport.js');

/** Write a run: events as [seconds, dir, type, msg]. */
function writeRun(id, events, metaExtra = {}) {
  const t0 = 1_800_000_000;
  mkdirSync(path.join(dir, id));
  writeFileSync(path.join(dir, id, 'meta.json'), JSON.stringify({
    run: id, started_at: '2026-11-02T15:00:00.000Z', ended_at: '2026-11-02T15:06:00.000Z', replay_of: null, commit: 'abc1234',
    settings: { raise_threshold: 0.65, fast_model: 'claude-haiku-5-5', speech_model: 'claude-opus-5-5', critic: true, env: {} },
    sessions: [{ session: 's1', client: 'bridge', started_at: '2026-11-02T15:00:00.000Z', ended_at: '2026-11-02T15:06:00.000Z' }],
    conditions: [], privacy: { speaker_labels: 'pseudonyms', names_redacted: false, text_recorded: true, pseudonyms: 2 },
    ...metaExtra,
  }));
  writeFileSync(path.join(dir, id, 'events.jsonl'), events
    .map(([sec, d, type, msg]) => `${JSON.stringify({ t: t0 + sec, run: id, session: 's1', dir: d, type, msg: { type, ...msg } })}\n`).join(''));
}

console.log('Session reports');

try {
  const id = '2026-11-02_150000';
  writeRun(id, [
    [0, 'in', 'start', { sample_rate: 16000, client: 'bridge', eval: true, asr: 'client' }],
    [0.5, 'out', 'condition_ack', { settings: { label: 'nod + gate', acknowledge: true, timing_gate: true, min_gap_s: 90, raise_threshold: 0.7, language: 'en', balance: false } }],
    [5, 'out', 'utterance', { id: 'u1', speaker: 'P1', text: 'A companion chatbot is great for lonely people.' }],
    [9, 'out', 'utterance', { id: 'u2', speaker: 'P2', text: 'But it always agrees with you.' }],
    [10, 'internal', '_eval.sense', { utterance: 'u2', action: 'raise', confidence: 0.8, threshold: 0.7 }],
    [10, 'out', 'thread', { hook: 'an always-agreeable chatbot', angle: 'challenge', preview: 'But it always agrees with you.' }],
    [30, 'in', 'call_on', {}],
    [30.4, 'internal', '_eval.call', { source: 'button', mode: 'provocation', draft_ready: true, ms: 400 }],
    [33, 'internal', '_eval.line', { kind: 'provocation', text: 'Is a <mirror> | a listener?', words: 5 }],
    [33, 'out', 'agent_utterance', { text: 'Is a <mirror> | a listener?', line_id: 1 }],
    [60, 'out', 'thread', { hook: 'agreeing as care', angle: 'question', preview: 'Maybe agreeing is what they need.' }],
    [72, 'in', 'dismiss', {}],
    [100, 'out', 'thread', { hook: 'who disagrees', angle: 'surface', preview: 'Then nobody disagrees with them.' }],
    [110, 'out', 'thread', { hook: 'who ever disagrees', angle: 'challenge', preview: 'Then nobody disagrees with them.' }],
    [170, 'out', 'hand_raised_dropped', { reason: 'timeout' }],
    [180, 'out', 'acknowledge', { utterance_id: 'u9', reason: 'a personal story' }],
    [190, 'out', 'gate', { rule: 'min_gap', detail: { since_last_s: 45, min_gap_s: 90 } }],
    [200, 'out', 'utterance', { id: 'u11', speaker: 'P1', text: 'Hey Kairos, what does Okafor-Lind argue?' }],
    [201, 'internal', '_eval.call', { source: 'wake_word', mode: 'direct_question', ms: 1000 }],
    [205, 'internal', '_eval.line', { kind: 'answer', text: 'Okafor-Lind argues that loneliness predicts early death.', words: 8 }],
    [250, 'out', 'thread', { hook: 'trust and talk', angle: 'connect', preview: 'Kids trust robots that talk.' }],
    [270, 'internal', '_eval.call', { source: 'wake_word', mode: 'provocation', ms: 500 }],
    [275, 'internal', '_eval.line', { kind: 'provocation', text: 'Do they trust it because it talks back?', words: 8 }],
    [290, 'internal', '_eval.call', { source: 'button', mode: 'repeat' }],
    [290, 'internal', '_eval.line', { kind: 'repeat', text: 'Do they trust it because it talks back?', words: 8 }],
    [300, 'out', 'thread', { hook: 'last thought', angle: 'question', preview: 'One more thing.' }],
    [310, 'out', 'state', { state: 'hand_raised' }],
  ]);

  const r = buildSessionReport(id);
  const s = r.summary;
  check('hands raised', s.raised === 5, String(s.raised));
  check('called on twice, waiting 20 s and 19.5 s', s.calledOn === 2 && Math.abs(s.medianWait - 19.75) < 0.01, `${s.calledOn} ${s.medianWait}`);
  check('one dismissed, a fifth of the hands', s.dismissed === 1 && Math.abs(s.shareDismissed - 0.2) < 1e-9);
  check('one lowered after the timeout, one still up at the end', s.lowered === 1 && s.stillUp === 1);
  check('three contributions: two of its own thoughts, one answer; repeats left out',
    s.contributions === 3 && s.byKind.get('provocation') === 2 && s.byKind.get('answer') === 1);
  check('one contribution within 90 s of the previous one (70 s after the answer)', s.withinGap === 1);
  check('the first hand got its line', r.hands[0].line?.text === 'Is a <mirror> | a listener?' && r.hands[0].via === 'button');
  check('the wake word called on the fourth hand', r.hands[3].via === 'wake word' && Math.abs(r.hands[3].outcomeAt - r.hands[3].at - 19.5) < 0.01);
  check('a changed thought stays the same hand', r.hands[2].changes === 1);
  check('nods and rules are counted', r.acknowledgments === 1 && r.gates.get('min_gap') === 1);
  check('the condition settings are kept', r.conditions.length === 1 && r.conditions[0].label === 'nod + gate');
  check('speech recognition on the client is noted', r.asr.join() === 'client');

  const events = r.timeline.map((t) => `${t.at} ${t.event}`);
  const expected = [
    '0.5 Condition set',
    '10 Raised its hand',
    '30 Called on (button) after waiting 0:20',
    '33 Said (5 words)',
    '60 Raised its hand',
    '72 Dismissed after waiting 0:12',
    '100 Raised its hand',
    '110 Changed its thought',
    '170 Lowered its hand after 1:10',
    '180 Nodded instead of speaking',
    '190 A rule held its hand down (min_gap)',
    '200 Asked directly (wake word)',
    '205 Answered (8 words)',
    '250 Raised its hand',
    '269.5 Called on (wake word) after waiting 0:20',
    '275 Said (8 words)',
    '290 Asked to say that again (button)',
    '290 Said its last line again',
    '300 Raised its hand',
    '310 Its hand was still up when the recording ended',
  ];
  check('the timeline, in order', JSON.stringify(events) === JSON.stringify(expected), JSON.stringify(events, null, 1));
  const gateItem = r.timeline.find((t) => t.event.startsWith('A rule'));
  check('a rule says why', gateItem.detail === 'since last: 45 s, min gap: 90 s', gateItem.detail);

  const md = renderMarkdown(r);
  check('markdown: title, settings and summary', md.startsWith(`# After-class report: run ${id}`)
    && /\| Condition \| nod \+ gate \|/.test(md) && /\| Minimum gap \(s\) \| 90 \|/.test(md) && /\| Speech recognition \| on the client \|/.test(md), md);
  check('markdown: summary numbers', /\| Contributions \| 3 \(2 of its own, 1 answer to a direct question\) \|/.test(md)
    && /median wait before being called on \| 0:20 \|/.test(md) && /dismissed \| 1 \(20% of hands raised\) \|/.test(md)
    && /\| Contributions within 90 s of the previous one \| 1 of 2 \|/.test(md) && /\| Silent nods \| 1 \|/.test(md), md);
  check('markdown: a pipe in a line is escaped', md.includes('"Is a <mirror> \\| a listener?"'));
  const html = renderHtml(r);
  check('html: a whole page with the timeline', html.startsWith('<!DOCTYPE html>') && html.includes('<table class="timeline">') && html.includes('Lowered its hand after 1:10'));
  check('html: what people said is escaped', html.includes('Is a &lt;mirror&gt; | a listener?') && !html.includes('<mirror>'));

  const wider = buildSessionReport(id, 60);
  check('--gap changes the spacing counted', wider.summary.withinGap === 0);

  // ── The command ──
  const runCli = (args) => spawnSync(process.execPath, ['dist-server/scripts/sessionReport.js', ...args], {
    cwd: BRAIN_ROOT, env: { ...process.env, ...BLANK_ENV, KAIROS_EVAL_DIR: dir }, encoding: 'utf8',
  });
  const out = path.join(dir, 'out');
  const written = runCli([id, '--md', path.join(out, 'report.md'), '--html', path.join(out, 'report.html')]);
  check('npm run report writes both files', written.status === 0 && /Wrote .*report\.md/.test(written.stdout) && /Wrote .*report\.html/.test(written.stdout),
    written.stdout + written.stderr);
  check('the files hold the report', readFileSync(path.join(out, 'report.md'), 'utf8') === md && readFileSync(path.join(out, 'report.html'), 'utf8').includes('<h2>Timeline</h2>'));
  const printed = runCli([id]);
  check('without --md or --html it prints Markdown', printed.status === 0 && printed.stdout === md);
  const listed = runCli([]);
  check('without a run it lists the runs', listed.status === 0 && listed.stdout.includes(id));
  const missing = runCli(['2001-01-01_000000']);
  check('an unknown run is an error', missing.status === 1 && /Couldn't read run/.test(missing.stderr));

  // ── A run with the condition only in its metadata, kept without text ──
  const quiet = '2026-11-02_160000';
  writeRun(quiet, [
    [0, 'in', 'start', { sample_rate: 16000, client: 'bridge', eval: true }],
    [3, 'out', 'utterance', { id: 'u1', speaker: 'P1', words: 7 }],
    [4, 'out', 'thread', { angle: 'challenge' }],
    [20, 'in', 'call_on', {}],
    [20.3, 'internal', '_eval.call', { source: 'button', mode: 'direct_question', ms: 300 }],
    [24, 'internal', '_eval.line', { kind: 'answer', words: 11 }],
  ], {
    conditions: [{ at: '2026-11-02T16:00:00.000Z', session: 's1', body: 'jibo', jibo: null, voice: 'robot' }],
    privacy: { speaker_labels: 'pseudonyms', names_redacted: true, text_recorded: false, pseudonyms: 1 },
  });
  const q = buildSessionReport(quiet);
  const qmd = renderMarkdown(q);
  check('no text: lines show their length only', q.lines[0].text === null && qmd.includes('| Answered (11 words) | (text not recorded) |'), qmd);
  check('no text: the report says so', qmd.includes('This run kept timing and decisions only'));
  check('a condition from the metadata', qmd.includes('| Body | jibo |') && qmd.includes('| Voice | robot |'), qmd);
  check('speech recognition in the brain by default', qmd.includes('| Speech recognition | in the brain |'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

finish('session report');
