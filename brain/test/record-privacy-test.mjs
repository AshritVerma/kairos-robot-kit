#!/usr/bin/env node
/**
 * Privacy in recordings (server/recordPrivacy.ts, through server/evalRecorder.ts):
 * speaker labels become stable pseudonyms wherever they appear, listed names are
 * redacted, KAIROS_RECORD_TEXT=0 keeps only timing and decisions, labels said
 * before anyone had them are caught when the run closes, and none of the original
 * labels or names is anywhere in the files written.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BLANK_ENV, check, filesUnder, finish } from './platform-helpers.mjs';

Object.assign(process.env, BLANK_ENV);
const dir = mkdtempSync(path.join(tmpdir(), 'kairos-privacy-test-'));
process.env.KAIROS_EVAL_DIR = dir;
const { RecordingPrivacy, privacySettings } = await import('../dist-server/recordPrivacy.js');
const { SessionRecorder, loadRun } = await import('../dist-server/evalRecorder.js');

console.log('Privacy in recordings');

try {
  // ── Settings from the environment ──
  Object.assign(process.env, { KAIROS_REDACT_NAMES: ' Noor, Dr. Moreau ,', KAIROS_RECORD_TEXT: '' });
  check('names are read from a comma-separated list', JSON.stringify(privacySettings().redactNames) === JSON.stringify(['Noor', 'Dr. Moreau']));
  check('text is recorded by default', privacySettings().recordText === true);
  for (const off of ['0', 'false', 'off', 'no']) {
    process.env.KAIROS_RECORD_TEXT = off;
    check(`KAIROS_RECORD_TEXT=${off} keeps no text`, privacySettings().recordText === false);
  }
  process.env.KAIROS_RECORD_TEXT = '';

  // ── Pseudonyms and redaction, message by message ──
  const p = new RecordingPrivacy({ redactNames: ['Noor', 'Dr. Moreau'], recordText: true });
  const ev = (m) => p.event(m);
  check('a set_speaker label becomes P1', ev({ type: 'set_speaker', label: 'Maya Okafor' }).label === 'P1');
  const u1 = ev({ type: 'utterance', id: 'u1', speaker: 'Maya Okafor', text: 'Noor and I think okafor-style data is old. Moreau agrees.' });
  check('the same label keeps its pseudonym (case and spacing aside)', u1.speaker === 'P1' && ev({ type: 'utterance', speaker: ' maya  okafor', text: 'x' }).speaker === 'P1');
  check('labels and their names inside text, any case', u1.text === '[name] and I think P1-style data is old. [name] agrees.', u1.text);
  const u2 = ev({ type: 'utterance', id: 'u2', speaker: 'Leo', text: "Maya's point stands, says Dr. Moreau." });
  check('a second speaker is P2; possessives keep their ending', u2.speaker === 'P2' && u2.text === "P1's point stands, says [name].", u2.text);
  const line = ev({
    type: 'agent_utterance', text: 'Leo, what would Maya say?', line_id: 2,
    trigger: { utteranceIds: ['u2'], speakers: ['Leo', 'Maya Okafor'], snippet: 'Maya is right' },
    quotes: [{ source: 'Leo', verbatim: 'a mirror', kind: 'current' }, { source: '3/4 class', verbatim: 'Leo said it', kind: 'past' }],
  });
  check("Kairos's lines, their triggers and quotes",
    line.text === 'P2, what would P1 say?' && JSON.stringify(line.trigger.speakers) === '["P2","P1"]' && line.trigger.snippet === 'P1 is right'
    && line.quotes[0].source === 'P2' && line.quotes[1].source === '3/4 class' && line.quotes[1].verbatim === 'P2 said it', JSON.stringify(line));
  check('a condition label is not a speaker label', ev({ type: 'condition', label: 'nod only', body: 'laptop' }).label === 'nod only');
  const generic = ev({ type: 'utterance', speaker: 'Student', text: 'A student said Voice 2 was right; I will.' });
  check('generic labels get pseudonyms but stay words in text', generic.speaker === 'P3' && generic.text === 'A student said Voice 2 was right; I will.', JSON.stringify(generic));
  const gate = ev({ type: 'gate', rule: 'balance', detail: { 'Maya Okafor': 12, Leo: 3, text: 'kept' } });
  check('labels used as keys are renamed, protocol keys are not', JSON.stringify(gate.detail) === '{"P1":12,"P2":3,"text":"kept"}', JSON.stringify(gate));
  check('Kairos keeps its own name', ev({ type: 'utterance', speaker: 'kairos', text: 'hi' }).speaker === 'kairos');
  check('a replayed pseudonym keeps its number', ev({ type: 'utterance', speaker: 'P9', text: 'x' }).speaker === 'P9'
    && ev({ type: 'utterance', speaker: 'Tom', text: 'x' }).speaker === 'P4');
  check('names outside ASCII are whole words too',
    new RecordingPrivacy({ redactNames: ['Zoë'], recordText: true }).redact('Zoë said Zoëlle was right.') === '[name] said Zoëlle was right.');
  const meta = p.meta({
    run: 'x', settings: { env: { KAIROS_REDACT_NAMES: 'Noor, Dr. Moreau', KAIROS_COURSE_CONTEXT: 'Taught by Dr. Moreau' } },
    conditions: [{ body: 'robot', body_description: 'you speak through Noor, a robot' }],
  });
  check('meta: the list of names is never written', !('KAIROS_REDACT_NAMES' in meta.settings.env));
  check('meta: names in settings and conditions are redacted',
    meta.settings.env.KAIROS_COURSE_CONTEXT === 'Taught by [name]' && meta.conditions[0].body_description === 'you speak through [name], a robot');
  check('meta: says how the run was written',
    JSON.stringify(meta.privacy) === JSON.stringify({ speaker_labels: 'pseudonyms', names_redacted: true, text_recorded: true, pseudonyms: 9 }), JSON.stringify(meta.privacy));

  // ── Timing and decisions only ──
  const q = new RecordingPrivacy({ redactNames: [], recordText: false });
  const said = q.event({ type: 'utterance', id: 'u1', speaker: 'Leo', text: 'one two three', start_ms: 0, end_ms: 900 });
  check('no text: an utterance keeps who, when and how many words',
    JSON.stringify(said) === '{"type":"utterance","id":"u1","speaker":"P1","words":3,"start_ms":0,"end_ms":900}', JSON.stringify(said));
  const thread = q.event({ type: 'thread', hook: 'a hook', angle: 'challenge', preview: 'what Leo said' });
  check('no text: a raised hand keeps its angle only', JSON.stringify(thread) === '{"type":"thread","angle":"challenge"}');
  const sense = q.event({ type: '_eval.sense', action: 'raise', confidence: 0.8, hook: 'h', reason: 'Leo objected', triggers: [2] });
  check('no text: decisions keep action, confidence and triggers', JSON.stringify(sense) === '{"type":"_eval.sense","action":"raise","confidence":0.8,"triggers":[2]}', JSON.stringify(sense));
  const spoken = q.event({ type: 'agent_utterance', text: 'Hi there Leo', line_id: 3, trigger: { utteranceIds: ['u1'], speakers: ['Leo'], snippet: 's' },
    quotes: [{ source: 'Leo', verbatim: 'v', kind: 'current' }] });
  check("no text: Kairos's lines keep their length, triggers and quote sources",
    JSON.stringify(spoken) === '{"type":"agent_utterance","words":3,"line_id":3,"trigger":{"utteranceIds":["u1"],"speakers":["P1"]},"quotes":[{"source":"P1","kind":"current"}]}', JSON.stringify(spoken));
  check('no text: an _eval.line keeps its own word count', JSON.stringify(q.event({ type: '_eval.line', kind: 'answer', text: 'a b c', words: 3 })) === '{"type":"_eval.line","kind":"answer","words":3}');

  // ── Through the recorder: what ends up on disk ──
  Object.assign(process.env, { KAIROS_REDACT_NAMES: 'Noor', KAIROS_RECORD_TEXT: '1' });
  const rec = new SessionRecorder();
  rec.start({ client: 'bridge', sampleRate: 16000, settings: { raise_threshold: 0.65, env: { KAIROS_REDACT_NAMES: 'Noor', KAIROS_RECORD_TEXT: '1' } } });
  const id = rec.runId;
  rec.condition({ body: 'laptop', jibo: null, voice: 'robot' });
  rec.record('in', { type: 'utterance', speaker: 'Maya', text: 'I agree with Leo and Noor.' }); // Leo has no label yet
  rec.record('out', { type: 'utterance', id: 'u1', speaker: 'Maya', text: 'I agree with Leo and Noor.' });
  rec.record('in', { type: 'set_speaker', label: 'Leo' });
  rec.record('out', { type: 'speaker', label: 'Leo' });
  rec.record('out', { type: 'utterance', id: 'u2', speaker: 'Leo', text: 'Maya, a chatbot only mirrors you.' });
  rec.event('_eval.sense', { utterance: 'u2', action: 'raise', reason: 'Leo answered Maya', hook: "Leo's mirror" });
  rec.record('out', { type: 'thread', hook: "Leo's mirror", angle: 'challenge', preview: 'Maya, a chatbot only mirrors you.' });
  rec.event('_eval.line', { kind: 'provocation', text: 'Maya, is a mirror a listener?', words: 6 });
  rec.record('out', { type: 'gate', rule: 'balance', detail: { Ana: 2 } }); // Ana isn't a label yet
  rec.record('out', { type: 'utterance', id: 'u3', speaker: 'Ana', text: 'Hello.' });
  rec.end();
  const files = filesUnder(path.join(dir, id));
  const all = files.map((f) => f.text).join('\n');
  check('the run has its events and metadata', files.length === 2 && all.includes('P1') && all.includes('P2'));
  for (const original of ['Maya', 'Leo', 'Noor', 'Ana']) {
    const where = files.filter((f) => new RegExp(original, 'i').test(f.text)).map((f) => path.basename(f.path));
    check(`"${original}" is nowhere on disk`, where.length === 0, `found in ${where.join(', ')}`);
  }
  const { meta: written, events } = loadRun(id);
  check('a label said before anyone had it is caught when the run closes',
    events[0].msg.text === 'I agree with P2 and [name].', events[0].msg.text);
  check('so is a label used as a key before it was a label', JSON.stringify(events.find((e) => e.type === 'gate')?.msg.detail) === '{"P3":2}');
  check('meta.json says the run uses pseudonyms', written.privacy?.speaker_labels === 'pseudonyms' && written.privacy.pseudonyms === 3);

  const again = new SessionRecorder();
  again.start({ client: 'bridge', sampleRate: 16000, resume: id, settings: {} });
  again.record('out', { type: 'utterance', id: 'u3', speaker: 'Tom', text: 'Late, sorry.' });
  again.end();
  const resumed = loadRun(id).events.at(-1).msg;
  check('a run continued later numbers new speakers on from where it was', resumed.speaker === 'P4', JSON.stringify(resumed));

  process.env.KAIROS_RECORD_TEXT = '0';
  const quiet = new SessionRecorder();
  quiet.start({ client: 'bridge', sampleRate: 16000, settings: {} });
  const quietId = quiet.runId;
  quiet.record('out', { type: 'utterance', id: 'u1', speaker: 'Maya', text: 'Something personal about my brother.' });
  quiet.event('_eval.line', { kind: 'provocation', text: 'What would count as listening?', words: 5 });
  quiet.end();
  const quietFiles = filesUnder(path.join(dir, quietId)).map((f) => f.text).join('\n');
  check('KAIROS_RECORD_TEXT=0: nothing anyone said is on disk',
    !/brother|listening|Maya/.test(quietFiles) && /"words":5/.test(quietFiles) && /"text_recorded": false/.test(quietFiles), quietFiles);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

finish('privacy');
