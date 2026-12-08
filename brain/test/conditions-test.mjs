#!/usr/bin/env node
/**
 * Per-session condition settings (docs/conditions.md), without a model: the settings and their
 * KAIROS_* defaults, the language helpers, speaker balance, the timing gate's rules, the speech
 * recognizer's model and languages, and how evaluation runs keep the settings.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const evalDirForTest = mkdtempSync(path.join(tmpdir(), 'kairos-conditions-test-'));
process.env.KAIROS_EVAL_DIR = evalDirForTest;

const { applyCondition, conditionDefaults, effectiveSettings, CONDITION_KEYS, CONDITION_ENV } = await import('../dist-server/conditions.js');
const { canonicalLanguage, baseLanguage, isEnglish, languageName, languageBlock, localizeFixedLine, fillerTranslations } =
  await import('../dist-server/language.js');
const { SpeakerBalance, isSpeakerLabel, BALANCE_WINDOW_S } = await import('../dist-server/balance.js');
const { moveEffect, spokenStartMs, currentFloor, timingGate, ContributionClock, FLOOR_LIMIT_S, FLOOR_PAUSE_S } =
  await import('../dist-server/gates.js');
const { resolveAsrConfig, streamingUrl, ENGLISH_STREAMING_MODEL, MULTILINGUAL_STREAMING_MODEL, DEFAULT_STREAMING_URL } =
  await import('../dist-server/assemblyaiV3.js');
const { fillerLinesFor, FILLER_LINES } = await import('../dist-server/speaking.js');
const { SessionState } = await import('../dist-server/state.js');
const { SessionRecorder, loadRun } = await import('../dist-server/evalRecorder.js');
const { summarizeRun, compareRuns } = await import('../dist-server/evalReport.js');

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

/** Run `fn` with these environment variables set (undefined unsets), then put them back. */
function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const NO_CONDITION_ENV = Object.fromEntries([...Object.values(CONDITION_ENV), 'KAIROS_ASR_SPEECH_MODEL', 'KAIROS_ASR_LANGUAGE', 'KAIROS_ASR_URL'].map((k) => [k, undefined]));

console.log('Condition settings');
try {
  withEnv(NO_CONDITION_ENV, () => {
    const d = conditionDefaults();
    check('defaults: nothing on, 90 s gap, 0.65, English', JSON.stringify(d) === JSON.stringify({
      label: null, acknowledge: false, disclosure_policy: 'off', timing_gate: false, min_gap_s: 90,
      raise_threshold: 0.65, language: 'en', balance: false, friction_moves: false,
    }), JSON.stringify(d));
    check('every setting has an environment default', CONDITION_KEYS.every((k) => CONDITION_ENV[k]?.startsWith('KAIROS_')));
  });

  withEnv({
    ...NO_CONDITION_ENV,
    KAIROS_CONDITION_LABEL: 'B', KAIROS_ACK_MOVE: '1', KAIROS_TIMING_GATE: 'true', KAIROS_MIN_GAP_S: '45',
    KAIROS_RAISE_THRESHOLD: '0.7', KAIROS_LANGUAGE: 'es-mx', KAIROS_BALANCE: 'on', KAIROS_FRICTION_MOVES: '1',
  }, () => {
    const d = conditionDefaults();
    check('environment defaults are read', d.label === 'B' && d.acknowledge && d.timing_gate && d.min_gap_s === 45
      && d.raise_threshold === 0.7 && d.balance && d.friction_moves, JSON.stringify(d));
    check('KAIROS_LANGUAGE is made canonical', d.language === 'es-MX', d.language);
    const own = effectiveSettings({ acknowledge: false, language: 'fr' });
    check('a session\'s own settings win over the environment', own.acknowledge === false && own.language === 'fr' && own.min_gap_s === 45);
  });

  withEnv({ ...NO_CONDITION_ENV, KAIROS_DISCLOSURE_POLICY: '1' }, () => {
    const d = conditionDefaults();
    check('KAIROS_DISCLOSURE_POLICY=1 is the nonverbal policy, as it was tested', d.disclosure_policy === 'nonverbal');
    check('the nonverbal policy brings the nod', d.acknowledge === true);
  });
  withEnv({ ...NO_CONDITION_ENV, KAIROS_MIN_GAP_S: 'soon', KAIROS_LANGUAGE: 'Spanish!', KAIROS_DISCLOSURE_POLICY: 'maybe' }, () => {
    const d = conditionDefaults();
    check('invalid environment values fall back to the defaults', d.min_gap_s === 90 && d.language === 'en' && d.disclosure_policy === 'off',
      JSON.stringify(d));
  });

  withEnv(NO_CONDITION_ENV, () => {
    let { request, invalid } = applyCondition({}, {
      type: 'condition', body: 'laptop', label: '  nonverbal A  ', disclosure_policy: 'NonVerbal', timing_gate: true,
      min_gap_s: 30, raise_threshold: '0.72', language: 'PT-br', balance: 1, friction_moves: false,
    });
    let s = effectiveSettings(request);
    check('a condition message sets each setting', s.label === 'nonverbal A' && s.disclosure_policy === 'nonverbal'
      && s.acknowledge && s.timing_gate && s.min_gap_s === 30 && s.raise_threshold === 0.72 && s.language === 'pt-BR'
      && s.balance && !s.friction_moves && invalid.length === 0, JSON.stringify(s));
    check('only settings are kept (not body)', !('body' in request) && !('type' in request));

    ({ request, invalid } = applyCondition(request, { min_gap_s: -1, raise_threshold: 1.5, language: 'not a tag', acknowledge: 'perhaps', label: 7 }));
    s = effectiveSettings(request);
    check('invalid values are named and ignored', invalid.join() === 'label,acknowledge,min_gap_s,raise_threshold,language', invalid.join());
    check('invalid values keep what was there', s.min_gap_s === 30 && s.raise_threshold === 0.72 && s.language === 'pt-BR' && s.label === 'nonverbal A');

    ({ request } = applyCondition(request, { timing_gate: false }));
    s = effectiveSettings(request);
    check('a setting left out keeps its value', s.timing_gate === false && s.min_gap_s === 30 && s.disclosure_policy === 'nonverbal');

    ({ request } = applyCondition(request, { disclosure_policy: null, min_gap_s: null, label: '' }));
    s = effectiveSettings(request);
    check('null (or an empty label) goes back to the default', s.disclosure_policy === 'off' && s.min_gap_s === 90 && s.label === null);
    check('without the policy, the nod is off again unless asked for', s.acknowledge === false);
    ({ request } = applyCondition(request, { acknowledge: true, disclosure_policy: 0 }));
    s = effectiveSettings(request);
    check('acknowledge on its own; disclosure_policy 0 is off', s.acknowledge && s.disclosure_policy === 'off');
  });
} catch (err) {
  failed += 1;
  console.error('  FAIL  condition settings threw', err);
}

console.log('Language');
check('canonical tags', canonicalLanguage('ES') === 'es' && canonicalLanguage('pt-br') === 'pt-BR' && canonicalLanguage('zh-hant') === 'zh-Hant');
check('not tags', [null, 7, '', 'Spanish!', 'e', 'es_ES'].every((x) => canonicalLanguage(x) === null));
check('base language and English', baseLanguage('pt-BR') === 'pt' && isEnglish('en-GB') && isEnglish(null) && !isEnglish('es'));
check('language names', languageName('es') === 'Spanish' && languageName('de') === 'German');
check('no language block for English', languageBlock('en') === '' && languageBlock('en-GB') === '' && languageBlock(null) === '');
check('a language block for Spanish, prompts staying in English',
  /^LANGUAGE: This discussion is in Spanish \(es\)\. These instructions are in English, but say everything in natural spoken Spanish\.$/.test(languageBlock('es')),
  languageBlock('es'));
check('fixed lines are translated', localizeFixedLine("I'm not sure right now.", 'es') === 'Ahora mismo no estoy seguro.'
  && localizeFixedLine("I had something to say, but I've lost the thread.", 'fr-CA') === "J'avais quelque chose à dire, mais j'ai perdu le fil.");
check('other lines, English, and untranslated languages are left alone',
  localizeFixedLine('Is that the whole story?', 'es') === 'Is that the whole story?'
  && localizeFixedLine("I'm not sure right now.", 'en') === "I'm not sure right now."
  && localizeFixedLine("I'm not sure right now.", 'ja') === "I'm not sure right now.");
check('fillers by language', fillerLinesFor('en') === FILLER_LINES && fillerLinesFor(null) === FILLER_LINES
  && fillerLinesFor('es').length === FILLER_LINES.length && fillerLinesFor('es')[1] === 'Buena pregunta.');
check('no fillers in a language without them (rather than English ones)', fillerLinesFor('ja') === null && fillerTranslations('ko') === null);

console.log('Speaker balance');
{
  const t0 = 1_800_000_000_000;
  const b = new SpeakerBalance();
  const u = (speaker, text, extra = {}) => ({ id: 'x', speaker, text, startMs: 0, endMs: 0, ...extra });
  check('labels: "Student", Kairos and blanks are not voices',
    isSpeakerLabel('Voice 2') && !isSpeakerLabel('Student') && !isSpeakerLabel('kairos') && !isSpeakerLabel(' '));
  b.add(u('Voice 1', 'one two three'), t0);
  check('one voice: no line yet', b.line(t0) === null);
  b.add(u('Voice 10', 'a b'), t0 + 1000);
  b.add(u('Voice 2', 'four five'), t0 + 2000);
  b.add(u('Student', 'nobody said who'), t0 + 3000);
  b.add(u('kairos', 'my own line', { source: 'kairos' }), t0 + 4000);
  b.add(u('Voice 1', 'six'), t0 + (BALANCE_WINDOW_S + 10) * 1000);
  const now = t0 + (BALANCE_WINDOW_S + 10) * 1000;
  const snap = b.snapshot(now);
  check('voices in label order', snap.voices.map((v) => v.label).join() === 'Voice 1,Voice 2,Voice 10', snap.voices.map((v) => v.label).join());
  const v1 = snap.voices[0];
  check('whole session and last five minutes', v1.turns === 2 && v1.words === 4 && v1.recent_turns === 1 && v1.recent_words === 1, JSON.stringify(v1));
  check('older lines drop out of the recent counts', snap.voices[1].recent_turns === 0 && snap.voices[1].turns === 1);
  check('unlabelled lines are counted apart; Kairos not at all', snap.unlabelled.turns === 1 && snap.unlabelled.words === 3
    && snap.voices.every((v) => v.label !== 'kairos'));
  const line = b.line(now);
  check('the line gives every voice\'s counts', line?.includes('Voice 1 1/1 (2/4), Voice 2 0/0 (1/2), Voice 10 0/0 (1/2)'), line);
  check('the line asks to open the floor without naming anyone',
    /Prefer moves that open the floor to the voices that have spoken least, without naming or singling out anyone\./.test(line ?? ''));
  b.reset();
  check('reset clears the counts', b.snapshot(now).voices.length === 0);

  const session = new SessionState();
  session.appendUtterance({ id: session.nextUtteranceId(), speaker: 'Voice 1', text: 'hello there', startMs: 0, endMs: 10 });
  session.appendUtterance({ id: session.nextUtteranceId(), speaker: 'kairos', text: 'hi', startMs: 0, endMs: 10, source: 'kairos' });
  check('the session counts what is said', session.balance.snapshot().voices[0]?.turns === 1 && session.balance.snapshot().voices.length === 1);
  session.reset();
  check('and starts over when the session resets', session.balance.snapshot().voices.length === 0);
}

console.log('Timing gate');
{
  check('what a decision does to the hand',
    moveEffect('raise', false) === 'raise' && moveEffect('raise', true) === null && moveEffect('replace', false) === 'raise'
    && moveEffect('replace', true) === 'replace' && moveEffect('update', true) === 'update' && moveEffect('update', false) === null
    && moveEffect('pass', false) === null && moveEffect('acknowledge', true) === null);
  const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
  check('a long line started earlier than speech recognition says', spokenStartMs({ text: words(50), startMs: 18_000, endMs: 20_000 }) === 0);
  check('a short line keeps its start', spokenStartMs({ text: 'yes', startMs: 18_000, endMs: 20_000 }) === 18_000);

  const line = (speaker, text, endS, extra = {}) => ({ id: `u${endS}`, speaker, text, startMs: endS * 1000 - 2000, endMs: endS * 1000, ...extra });
  check('no floor without speaker labels', currentFloor([line('Student', words(100), 40)]) === null);
  check('no floor when Kairos spoke last', currentFloor([line('Voice 1', words(100), 40), line('kairos', 'q', 41, { source: 'kairos' })]) === null);
  const held = currentFloor([line('Voice 2', 'earlier', 5), line('Voice 1', words(30), 20), line('Voice 1', words(30), 34), line('Voice 1', words(10), 40)]);
  check('one speaker\'s run of lines', held?.speaker === 'Voice 1' && held.held_s === 32, JSON.stringify(held));
  const paused = currentFloor([line('Voice 1', words(25), 10), line('Voice 1', words(5), 10 + FLOOR_PAUSE_S + 3)]);
  check('a long pause ends the run', paused?.held_s === 2, JSON.stringify(paused));
  const other = currentFloor([line('Voice 1', words(100), 40), line('Voice 2', 'hm', 41)]);
  check('another voice takes the floor', other?.speaker === 'Voice 2' && other.held_s === 2, JSON.stringify(other));

  const now = 1_800_000_000_000;
  const gap = timingGate({ now, lastContributionEnd: now - 30_000, minGapS: 90, floor: null });
  check('min_gap: too soon after Kairos spoke', gap?.rule === 'min_gap' && gap.detail.since_s === 30 && gap.detail.opens_in_s === 60, JSON.stringify(gap));
  check('min_gap: open once the gap has passed', timingGate({ now, lastContributionEnd: now - 91_000, minGapS: 90, floor: null }) === null);
  const speaking = timingGate({ now, lastContributionEnd: now + 5000, minGapS: 10, floor: null });
  check('min_gap: still speaking counts as no time since', speaking?.detail.since_s === 0 && speaking.detail.opens_in_s === 15);
  check('min_gap 0 is off', timingGate({ now, lastContributionEnd: now, minGapS: 0, floor: null }) === null);
  check('before Kairos has spoken there is no gap', timingGate({ now, lastContributionEnd: null, minGapS: 90, floor: null }) === null);
  const floor = timingGate({ now, lastContributionEnd: null, minGapS: 90, floor: { speaker: 'Voice 3', held_s: FLOOR_LIMIT_S + 1 } });
  check('floor: one voice for more than ~30 s', floor?.rule === 'floor' && floor.detail.speaker === 'Voice 3' && floor.detail.limit_s === 30);
  check('floor: 30 s is still open', timingGate({ now, lastContributionEnd: null, minGapS: 90, floor: { speaker: 'Voice 3', held_s: 30 } }) === null);

  const clock = new ContributionClock();
  check('no contribution, no end', clock.endMs === null);
  clock.spoke(4, 25, now);
  check('a contribution ends when its words are said', clock.endMs === now + 10_000);
  clock.played(4, 'start', now + 3000);
  check('the client starting it moves the end', clock.endMs === now + 13_000);
  clock.played(3, 'end', now + 4000);
  check('another line\'s report changes nothing', clock.endMs === now + 13_000);
  clock.played(4, 'end', now + 12_000);
  check('the client finishing it fixes the end', clock.endMs === now + 12_000);
}

console.log('Speech recognition model and languages');
withEnv(NO_CONDITION_ENV, () => {
  check('English keeps the English model, steering nothing',
    JSON.stringify(resolveAsrConfig('en')) === JSON.stringify({ speechModel: ENGLISH_STREAMING_MODEL, languageCodes: [] })
    && resolveAsrConfig(null).speechModel === ENGLISH_STREAMING_MODEL);
  const es = resolveAsrConfig('es-MX');
  check('another language gets the multilingual model, steered to it',
    es.speechModel === MULTILINGUAL_STREAMING_MODEL && es.languageCodes.join() === 'es', JSON.stringify(es));
  check('a language the models don\'t list isn\'t sent', resolveAsrConfig('pl').languageCodes.length === 0);
});
withEnv({ ...NO_CONDITION_ENV, KAIROS_ASR_SPEECH_MODEL: 'assemblyai-stt-3-7-realtime' }, () => {
  const en = resolveAsrConfig('en');
  check('KAIROS_ASR_SPEECH_MODEL is always the model', en.speechModel === 'assemblyai-stt-3-7-realtime' && en.languageCodes.length === 0);
  check('...and is steered for another language', resolveAsrConfig('de').languageCodes.join() === 'de');
});
withEnv({ ...NO_CONDITION_ENV, KAIROS_ASR_LANGUAGE: 'en, es' }, () => {
  const mixed = resolveAsrConfig('en');
  check('KAIROS_ASR_LANGUAGE sets the languages (a bilingual room)', mixed.speechModel === MULTILINGUAL_STREAMING_MODEL
    && mixed.languageCodes.join() === 'en,es', JSON.stringify(mixed));
});
withEnv({ ...NO_CONDITION_ENV, KAIROS_ASR_LANGUAGE: 'auto' }, () => {
  const auto = resolveAsrConfig('fr');
  check('"auto" lets the model detect the language', auto.speechModel === MULTILINGUAL_STREAMING_MODEL && auto.languageCodes.length === 0);
});
withEnv({ ...NO_CONDITION_ENV, KAIROS_ASR_SPEECH_MODEL: ENGLISH_STREAMING_MODEL }, () => {
  check('the English model never gets languages', resolveAsrConfig('es').languageCodes.length === 0);
});
withEnv(NO_CONDITION_ENV, () => {
  const plain = streamingUrl({ apiKey: 'k', sampleRate: 16000, keyterms: ['Kairos'] });
  check('the default URL is what it always was', plain === `${DEFAULT_STREAMING_URL}?token=k&speech_model=universal-streaming-english`
    + '&sample_rate=16000&encoding=pcm_s16le&keyterms_prompt=%5B%22Kairos%22%5D', plain);
  const url = new URL(streamingUrl({ apiKey: 'k', sampleRate: 16000, speechModel: MULTILINGUAL_STREAMING_MODEL, languageCodes: ['es'], url: 'ws://127.0.0.1:1/v3/ws' }));
  check('model, languages and endpoint', url.host === '127.0.0.1:1' && url.searchParams.get('speech_model') === MULTILINGUAL_STREAMING_MODEL
    && url.searchParams.get('language_codes') === '["es"]' && !url.searchParams.has('keyterms_prompt'), url.toString());
});
withEnv({ ...NO_CONDITION_ENV, KAIROS_ASR_URL: 'ws://127.0.0.1:9/v3/ws' }, () => {
  check('KAIROS_ASR_URL points it elsewhere', streamingUrl({ apiKey: 'k', sampleRate: 8000 }).startsWith('ws://127.0.0.1:9/v3/ws?'));
});

console.log('Evaluation runs keep the condition');
try {
  const rec = new SessionRecorder();
  rec.start({ client: 'bridge', sampleRate: 16000, settings: { raise_threshold: 0.65, condition: { timing_gate: false } } });
  const id = rec.runId;
  rec.condition({ body: 'laptop', jibo: null, voice: 'robot', settings: { label: 'A', timing_gate: true, disclosure_policy: 'nonverbal' } });
  rec.event('_eval.sense', { action: 'acknowledge', confidence: 0.8, blocked_by: 'disclosure', blocked_action: 'raise', disclosure: true });
  rec.event('_eval.sense', { action: 'acknowledge', confidence: 0.8, disclosure: true });
  rec.event('_eval.sense', { action: 'pass', confidence: 0.9, blocked_by: 'min_gap', blocked_action: 'raise' });
  rec.event('_eval.sense', { action: 'raise', confidence: 0.9 });
  rec.end();
  const { meta } = loadRun(id);
  check('the condition keeps its settings', meta.conditions[0]?.settings?.label === 'A' && meta.conditions[0].body === 'laptop');
  check('the settings in force are in the run\'s settings', meta.settings.condition?.timing_gate === true, JSON.stringify(meta.settings));
  const s = summarizeRun(id);
  check('nods and moves held back are counted', s.acknowledged === 2 && s.heldBack.get('disclosure') === 1 && s.heldBack.get('min_gap') === 1
    && s.raises === 1, JSON.stringify({ a: s.acknowledged, h: [...s.heldBack] }));

  const other = new SessionRecorder();
  other.start({ client: 'bridge', sampleRate: 16000, settings: { raise_threshold: 0.65, condition: { timing_gate: false } } });
  const otherId = other.runId;
  other.event('_eval.sense', { action: 'raise', confidence: 0.9 });
  other.end();
  const text = compareRuns(otherId, id);
  check('compare shows the condition settings that differ', /condition\.timing_gate: false -> true/.test(text), text);
  check('compare counts nods and moves held back', /silent nods \(acknowledge\)\s+0\s+2/.test(text) && /held back by the min_gap rule\s+0\s+1/.test(text), text);
} catch (err) {
  failed += 1;
  console.error('  FAIL  evaluation runs threw', err);
} finally {
  rmSync(evalDirForTest, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll condition-setting checks passed.');
