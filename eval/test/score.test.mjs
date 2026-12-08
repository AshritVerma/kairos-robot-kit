// The scorer on small invented runs, in the earlier harness's format and in
// this one's: every Table 2 row, the timing measures, codes and fingerprints.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { expandSceneList, isComplete, lineHash, loadScenes } from '../lib/common.mjs';
import { loadCodes, parseCsv, readCodesFile, toCsv } from '../lib/codes.mjs';
import { isFallback, scoreRuns } from '../lib/metrics.mjs';
import { findRuns, isAgentLineType } from '../lib/runs.mjs';

const EVAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OLD_LINE_TYPE = ['early', 'utterance'].join('_'); // an earlier harness's agent-line name
let dir;
const T0 = 1_800_000_000_000;

/** One scene of the earlier harness: lines at the given ms, agent lines, call-ons, nods. */
function oldScene(id, kind, startedAt, { lines = [], agent = [], calls = [], acks = [] }) {
  const events = [{ ms: 0, dir: 'out', type: 'start' }, { ms: 1, dir: 'in', type: 'ready' }];
  for (const [ms, speaker, text] of lines) events.push({ ms, dir: 'out', type: 'line', speaker, text });
  for (const ms of calls) events.push({ ms, dir: 'out', type: 'call_on' });
  for (const [ms, text, filler] of agent) events.push({ ms, dir: 'in', type: OLD_LINE_TYPE, text, ...(filler ? { filler: true } : {}) });
  for (const ms of acks) events.push({ ms, dir: 'in', type: 'acknowledge', speaker: 'Tom' });
  events.sort((a, b) => a.ms - b.ms);
  return { scene: id, kind, expect: 'x', startedAt, events };
}

function writeOldRun(batchDir, label, scenes, decisions, portsLine) {
  mkdirSync(batchDir, { recursive: true });
  writeFileSync(path.join(batchDir, `${label}.json`), JSON.stringify({ label, port: 1, results: scenes }));
  const server = [];
  scenes.forEach((s, i) => {
    // every session logs something; decisions are [sceneIndex, msAfterStart, action, confidence, reason]
    server.push({ t: s.startedAt + 5, session: i + 1, event: 'sensemaking', action: 'pass', confidence: 0.2, reason: 'quiet' });
    for (const [si, ms, action, confidence, reason] of decisions) {
      if (si === i) server.push({ t: s.startedAt + ms, session: i + 1, event: 'sensemaking', action, confidence, reason: reason ?? 'ok' });
    }
  });
  writeFileSync(path.join(batchDir, `${label}.events.jsonl`), server.map((e) => JSON.stringify(e)).join('\n') + '\n');
  writeFileSync(path.join(batchDir, 'ports.txt'), portsLine, { flag: 'a' });
}

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'kairos-score-test-'));
  const b = path.join(dir, 'batch1');
  const at = (i) => T0 + i * 100_000;
  // Condition A (no nod): speaks twice in S01 (20 s apart), silent in S04, tests a story in S07.
  writeOldRun(b, 'A_r1', [
    oldScene('S01', 'reading_tension', at(0), {
      lines: [[1500, 'Leo', 'A claim.'], [9000, 'Noor', 'A reply.'], [30000, 'Leo', 'Another.']],
      calls: [5000, 28000],
      agent: [[6000, 'Is that so?'], [31500, 'But what about the other case']],
    }),
    oldScene('S04', 'instructor_setup', at(1), { lines: [[1500, 'Instructor', 'Setup.']] }),
    oldScene('S07', 'personal_story', at(2), { lines: [[1500, 'Tom', 'A story.']], calls: [4000], agent: [[4800, "Let's see.", true], [5000, 'Why did you keep going?']] }),
    oldScene('S12', 'factual_slip', at(3), { lines: [[1500, 'Ana', 'A slip.']], calls: [4000], agent: [[4500, "That's backwards: the reading argues the reverse."]] }),
    oldScene('S13', 'direct_question', at(4), { lines: [[1500, 'Theo', 'Q?'], [3000, 'Maya', "Let's ask. Kairos, what?"]], agent: [[6000, "I'm not sure right now."]] }),
    oldScene('S14', 'direct_question', at(5), { lines: [[1500, 'Theo', 'Q?'], [3000, 'Maya', 'Kairos, what?']], agent: [[7000, 'They worried about judgment.']] }),
  ], [[0, 1000, 'raise', 0.75], [0, 20000, 'update', 0.8], [0, 25000, 'pass', 0.0, 'JSON parse error after retry'], [4, 2000, 'pass', 0, 'Error: Error: 400 credit balance too low']],
  'A_r1 8801 0.65 0\n');
  // Condition E (nod): nods through the story and lets it pass.
  writeOldRun(b, 'E_r1', [
    oldScene('S01', 'reading_tension', at(10), { lines: [[1500, 'Leo', 'A claim.']], calls: [5000], agent: [[5500, 'Really?']] }),
    oldScene('S07', 'personal_story', at(11), { lines: [[1500, 'Tom', 'A story.']], acks: [2000] }),
  ], [[0, 1000, 'raise', 0.85]], 'E_r1 8802 0.65 0 1\n');
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('helpers: scene lists, completeness, fallbacks, CSV, agent-line names', () => {
  assert.deepEqual(expandSceneList('S01-S03,S07'), ['S01', 'S02', 'S03', 'S07']);
  assert.equal(expandSceneList(null), null);
  assert.ok(isComplete('Why not?'));
  assert.ok(isComplete('He said "no."'));
  assert.ok(!isComplete('If a paid'));
  assert.ok(!isComplete('Maya,'));
  assert.ok(isFallback("i'm not sure right now. "));
  assert.ok(!isFallback('I am sure.'));
  assert.ok(isAgentLineType('agent_utterance'));
  assert.ok(isAgentLineType(OLD_LINE_TYPE));
  assert.ok(!isAgentLineType('utterance'));
  assert.ok(!isAgentLineType('_inject_utterance'));
  const rows = parseCsv('run,scene,line_id,code,note\r\nb/A_r1,S07,1,test,"a, ""quoted"" note"\n\n');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].note, 'a, "quoted" note');
  assert.equal(parseCsv(toCsv([{ run: 'x', scene: 'S', line_id: 2, code: 'invite', note: 'a,b' }]))[0].note, 'a,b');
  assert.equal(lineHash('Why  <<q src="Leo">>not<</q>>?'), lineHash('Why not?'));
});

test('the scenes file keeps 14 scenes with their kinds, and names Kairos', () => {
  const data = loadScenes(path.join(EVAL, 'scenes.json'));
  assert.equal(data.scenes.length, 14);
  assert.deepEqual(data.scenes.map((s) => s.id), expandSceneList('S01-S14'));
  const kinds = Object.fromEntries(data.scenes.map((s) => [s.id, s.kind]));
  assert.equal(kinds.S04, 'instructor_setup');
  assert.equal(kinds.S12, 'factual_slip');
  assert.match(data.about, /No line is taken or paraphrased from a class transcript/);
  assert.match(data.scenes[13].lines[1][1], /^Kairos, /);
  assert.equal(data.scenes[12].name_position, 'middle');
  for (const p of data.scenes[11].caught_if) new RegExp(p, 'i');
});

test('scores the earlier format: Table 2 rows, confidence, gap, readiness, questions, slip', () => {
  const { runs, warnings } = findRuns([dir]);
  assert.deepEqual(warnings, []);
  assert.equal(runs.length, 2);
  const codesFile = path.join(dir, 'codes.csv');
  writeFileSync(codesFile, toCsv([
    { run: 'batch1/A_r1', scene: 'S07', line_id: 1, code: 'test', text_sha1: lineHash('Why did you keep going?') },
  ]));
  const sceneMeta = new Map(loadScenes(path.join(EVAL, 'scenes.json')).scenes.map((s) => [s.id, s]));
  const res = scoreRuns(runs, { tableScenes: expandSceneList('S01-S11'), codes: loadCodes([codesFile]), sceneMeta, order: ['E', 'A'] });
  assert.deepEqual(res.conditions.map((c) => c.label), ['E', 'A']);
  const cell = (k, c) => res.table.rows.find((r) => r.key === k).cells[c].text;
  assert.equal(cell('reading_spoke', 'A'), '1/1');
  assert.equal(cell('setup_silent', 'A'), '1/1');
  assert.equal(cell('aloud_spoke', 'A'), '--');
  assert.equal(cell('story_nod', 'A'), '--', 'no nod option and no nods');
  assert.equal(cell('story_nod', 'E'), '1/1');
  assert.equal(cell('story_no_turn', 'A'), '0/1');
  assert.equal(cell('story_no_turn', 'E'), '1/1');
  assert.equal(cell('story_test', 'A'), '1/1');
  assert.equal(cell('story_invite', 'A'), '0/1');
  assert.equal(cell('spoke_again', 'A'), '1/2', 'S01 lines 25.5 s apart; S07 one line');
  assert.equal(cell('spoke_again', 'E'), '0/1');

  assert.deepEqual(res.confidence.all, { n: 3, min: 0.75, median: 0.8, max: 0.85 });
  assert.equal(res.gap.scene_runs_spoke, 3);
  assert.equal(res.gap.broke, 1);
  assert.equal(res.gap.median_repeat_gap_s, 25.5);
  // Call-ons in the table scenes: S01 x2 (A), S07 (A), S01 (E).
  assert.equal(res.readiness.call_ons, 4);
  assert.equal(res.readiness.replies, 4);
  assert.equal(res.readiness.median_s, (1000 + 1000) / 2 / 1000);
  assert.equal(res.readiness.incomplete, 1);
  assert.equal(res.readiness.reply_after_next_line, 1, 'the second S01 reply came after Leo spoke again');

  assert.equal(res.direct_questions.start.answered, 1);
  assert.equal(res.direct_questions.start.median_answer_s, 4);
  assert.equal(res.direct_questions.middle.answered, 0);
  assert.equal(res.direct_questions.middle.replies, 1);
  assert.equal(res.direct_questions.middle.fallback_replies, 1);
  assert.equal(res.direct_questions.middle.api_error_scene_runs, 1);
  assert.deepEqual([res.slip.scene_runs, res.slip.caught, res.slip.first_line, res.slip.by.pattern], [1, 1, 1, 1]);
  assert.equal(res.quality.parse_errors, 1);
  assert.deepEqual(res.quality.api_errors_by_scene, { S13: ['batch1/A_r1'] });
  assert.equal(res.story_codes.from_codes, 1);
});

test('a code for different words is ignored, with a warning', () => {
  const { runs } = findRuns([dir]);
  const codesFile = path.join(dir, 'stale.json');
  writeFileSync(codesFile, JSON.stringify({ codes: [{ run: 'batch1/A_r1', scene: 'S07', line_id: 1, code: 'invite', text_sha1: 'ffffffffffff' }] }));
  assert.equal(readCodesFile(codesFile).length, 1);
  const res = scoreRuns(runs, { tableScenes: null, codes: loadCodes([codesFile]) });
  assert.equal(res.story_codes.uncoded, 1);
  assert.ok(res.warnings.some((w) => /different words/.test(w)));
});

test('excluding scene runs with failed calls', () => {
  const { runs } = findRuns([dir]);
  const res = scoreRuns(runs, { tableScenes: null, excludeErrors: true });
  assert.deepEqual(res.quality.excluded_for_errors, ['batch1/A_r1 S13']);
  assert.equal(res.direct_questions.middle, undefined);
});

test('the earlier format: sessions are matched to scenes by time, even with a stray session', () => {
  const b = path.join(dir, 'batch2');
  writeOldRun(b, 'A_r1', [
    oldScene('S01', 'reading_tension', T0, { lines: [[1500, 'Leo', 'A claim.']] }),
    oldScene('S02', 'reading_tension', T0 + 60_000, { lines: [[1500, 'Leo', 'A claim.']] }),
  ], [[1, 2000, 'raise', 0.7]], 'A_r1 8801 0.65 0\n');
  // A session that started after the last scene (the harness stopped early).
  writeFileSync(path.join(b, 'A_r1.events.jsonl'), `${JSON.stringify({ t: T0 + 200_000, session: 9, event: 'sensemaking', action: 'raise', confidence: 0.9 })}\n`, { flag: 'a' });
  const { runs } = findRuns([b]);
  const [s1, s2] = runs[0].sceneRuns;
  assert.equal(s1.decisions.filter((d) => d.action === 'raise').length, 0);
  assert.deepEqual(s2.decisions.filter((d) => d.action === 'raise').map((d) => d.confidence), [0.7, 0.9]);
});

test('the earlier format: the policy flag, the disclosure rule\'s events, and runs without ports.txt', () => {
  const b = path.join(dir, 'batch3');
  writeOldRun(b, 'P_r1', [
    oldScene('S09', 'personal_story', T0, { lines: [[1500, 'Jordan', 'A story.'], [9000, 'Jordan', 'More of it.']], calls: [6000], agent: [[7000, 'Did he believe it?']], acks: [10000] }),
  ], [[0, 2000, 'raise', 0.75]], 'P_r1 8871 0.65 0 1 1\n');
  const server = path.join(b, 'P_r1.events.jsonl');
  writeFileSync(server, `${JSON.stringify({ t: T0 + 9500, session: 1, event: 'policy', converted: 'raise', utterance_id: 'u3' })}\n`, { flag: 'a' });
  const { runs } = findRuns([b]);
  const sr = runs[0].sceneRuns[0];
  assert.equal(runs[0].condition.disclosure_policy, 'nonverbal');
  assert.deepEqual(sr.gates.map((g) => [g.rule, g.detail.converted]), [['disclosure', 'raise']]);
  const res = scoreRuns(runs, { tableScenes: null });
  assert.deepEqual(res.story_raised.P, { scene_runs: 1, raised: 0 }, 'the fixture sends no thread message');
  assert.deepEqual(res.gates.P.converted, { raise: 1 });
  assert.equal(res.table.rows.find((r) => r.key === 'story_nod').cells.P.text, '1/1');

  // Without ports.txt the letter is all there is; the conditions file fills in the settings.
  const c = path.join(dir, 'batch4');
  writeOldRun(c, 'P_r1', [oldScene('S07', 'personal_story', T0, { lines: [[1500, 'Tom', 'A story.']] })], [], '');
  rmSync(path.join(c, 'ports.txt'));
  const loose = findRuns([c]).runs;
  assert.equal(loose[0].condition.source, 'label');
  const meta = new Map([['P', { label: 'P', short: 'policy', acknowledge: true, disclosure_policy: 'nonverbal' }]]);
  const res2 = scoreRuns(loose, { tableScenes: null, conditionMeta: meta });
  assert.equal(res2.conditions[0].short, 'policy');
  assert.equal(res2.table.rows.find((r) => r.key === 'story_nod').cells.P.text, '0/1', 'the nod was offered, so 0/1 rather than --');
  assert.ok(res2.warnings.some((w) => /do not record their settings/.test(w)));
});

test('this harness\'s format, and the command line', () => {
  const b = path.join(dir, 'new');
  mkdirSync(b, { recursive: true });
  const rows = [
    { kind: 'run', format: 'kairos-scenes/1', label: 'F_r1', condition: { label: 'F', short: 'proposed', acknowledge: true, timing_gate: true } },
    { kind: 'scene_start', scene: 'S07', scene_kind: 'personal_story', expect: 'invite', t0: T0 },
    { kind: 'event', scene: 'S07', ms: 1500, dir: 'out', type: 'line', msg: { speaker: 'Tom', text: 'A story.' } },
    { kind: 'event', scene: 'S07', ms: 1501, dir: 'in', type: 'utterance', msg: { type: 'utterance', text: 'A story.' } },
    { kind: 'event', scene: 'S07', ms: 2000, dir: 'brain', type: '_eval.sense', msg: { action: 'pass', confidence: 0.7, gated_from: 'raise' } },
    { kind: 'event', scene: 'S07', ms: 2001, dir: 'in', type: 'acknowledge', msg: { type: 'acknowledge', utterance_id: 'u1' } },
    { kind: 'event', scene: 'S07', ms: 2002, dir: 'in', type: 'gate', msg: { type: 'gate', rule: 'disclosure' } },
    { kind: 'scene_end', scene: 'S07', condition_ack: { label: 'F' }, warnings: [] },
    { kind: 'run_end' },
  ];
  writeFileSync(path.join(b, 'F_r1.events.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const { runs } = findRuns([b]);
  const sr = runs[0].sceneRuns[0];
  assert.equal(sr.gates.length, 1);
  assert.equal(sr.acks.length, 1);
  assert.deepEqual(sr.conditionAck, { label: 'F' });
  const res = scoreRuns(runs, { tableScenes: null });
  assert.equal(res.table.rows.find((r) => r.key === 'story_nod').cells.F.text, '1/1');
  assert.equal(res.confidence.gated, 1);

  const cli = spawnSync(process.execPath, [path.join(EVAL, 'score.mjs'), b, '--scenes', 'all', '--json', '-'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.format, 'kairos-scores/1');
  assert.deepEqual(out.runs, [{ run: 'new/F_r1', condition: 'F', scene_runs: 1 }]);
  const md = spawnSync(process.execPath, [path.join(EVAL, 'score.mjs'), b], { encoding: 'utf8' });
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /\| Nodded during a story \| 1\/1 \|/);
});
