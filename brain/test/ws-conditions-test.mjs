#!/usr/bin/env node
/**
 * Per-session condition settings end to end (docs/conditions.md), against the keyless brain that
 * run-ws-tests.mjs starts. Lines are typed in with `_inject_utterance`, and what sense-making decides
 * with `_inject_decision` (a decision as the model would write it), so a brain without an API key can
 * raise its hand, nod, and meet the condition rules:
 *   - condition_ack, invalid values, defaults; GET /api/session
 *   - the silent nod (acknowledge)
 *   - the nonverbal disclosure policy, and the invitation that answers a call-on after a disclosure
 *   - the timing gate: the gap after Kairos's last contribution, and one voice holding the floor
 *   - speaker balance counts
 *   - the session's language in Kairos's fixed lines
 */
import WebSocket from 'ws';

const PORT = process.env.PORT || 8788;
const HTTP = `http://127.0.0.1:${PORT}`;

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor() {
    this.msgs = [];
    this.waiters = new Set();
  }

  async open() {
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/audio`);
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      this.msgs.push(JSON.parse(data.toString('utf8')));
      for (const w of [...this.waiters]) w();
    });
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.send({ type: 'start', sample_rate: 16000, client: 'test' });
    await this.waitFor((m) => m.type === 'ready');
    return this;
  }

  send(msg) {
    this.ws.send(JSON.stringify(msg));
  }

  /** Where the next message will land, to look only at what comes after. */
  mark() {
    return this.msgs.length;
  }

  since(from) {
    return this.msgs.slice(from);
  }

  waitFor(pred, from = 0, ms = 6000, what = String(pred)) {
    return new Promise((resolve, reject) => {
      const find = () => this.msgs.slice(from).find(pred);
      const hit = find();
      if (hit) return resolve(hit);
      const waiter = () => {
        const h = find();
        if (!h) return;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve(h);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error(`timed out waiting for ${what}`));
      }, ms);
      this.waiters.add(waiter);
    });
  }

  /** Send a condition and wait for its acknowledgement. */
  async condition(settings) {
    const from = this.mark();
    this.send({ type: 'condition', body: 'laptop', voice: 'robot', ...settings });
    return this.waitFor((m) => m.type === 'condition_ack', from, 6000, 'condition_ack');
  }

  /** Type a line (with the decision sense-making should make about it, if any); returns its broadcast. */
  async say(speaker, text, decision) {
    const from = this.mark();
    if (decision) this.send({ type: '_inject_decision', decision });
    this.send({ type: '_inject_utterance', speaker, text });
    const utt = await this.waitFor((m) => m.type === 'utterance' && m.text === text, from, 6000, `utterance "${text.slice(0, 30)}"`);
    return { from, utt };
  }

  async close() {
    this.ws.close();
    await sleep(100);
  }
}

const isState = (s) => (m) => m.type === 'state' && m.state === s;
const raise = (extra = {}) => ({
  action: 'raise', hook: 'one case as proof', angle: 'question', source_passage: '', confidence: 0.9, trigger_utterance_indices: [], reason: 'worth testing', ...extra,
});
const words = (n) => Array.from({ length: n }, (_, i) => (i % 7 === 0 ? 'and' : `word${i}`)).join(' ');

async function scenario(name, fn) {
  console.log(name);
  const c = new Client();
  try {
    await c.open();
    await fn(c);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}: ${err.message}`);
  } finally {
    await c.close();
  }
}

await scenario('Settings and condition_ack', async (c) => {
  const ack = await c.condition({
    label: 'nonverbal A', disclosure_policy: 'nonverbal', timing_gate: true, min_gap_s: 45, raise_threshold: 0.7,
    language: 'es', balance: true, friction_moves: true,
  });
  check('condition_ack has every setting in force', JSON.stringify(ack.settings) === JSON.stringify({
    label: 'nonverbal A', acknowledge: true, disclosure_policy: 'nonverbal', timing_gate: true, min_gap_s: 45,
    raise_threshold: 0.7, language: 'es', balance: true, friction_moves: true,
  }), JSON.stringify(ack.settings));

  let from = c.mark();
  c.send({ type: 'condition', min_gap_s: -3, language: 'not a language', acknowledge: 'maybe' });
  const err = await c.waitFor((m) => m.type === 'error', from);
  const ack2 = await c.waitFor((m) => m.type === 'condition_ack', from);
  check('invalid values are named in an error', /acknowledge, min_gap_s, language/.test(err.message), err.message);
  check('...and change nothing', ack2.settings.min_gap_s === 45 && ack2.settings.language === 'es');

  const ack3 = await c.condition({ disclosure_policy: null, language: null });
  check('null goes back to the default, and the nod with the policy', ack3.settings.disclosure_policy === 'off'
    && ack3.settings.acknowledge === false && ack3.settings.language === 'en' && ack3.settings.timing_gate === true);

  const session = await (await fetch(`${HTTP}/api/session`)).json();
  check('GET /api/session shows the settings in force', JSON.stringify(session.settings) === JSON.stringify(ack3.settings), JSON.stringify(session.settings));
  check('...and lists the open sessions', Array.isArray(session.sessions) && session.sessions.at(-1)?.session_id === session.session_id
    && session.state === 'listening');
});

await scenario('The silent nod', async (c) => {
  await c.condition({ acknowledge: true });
  const nod = { action: 'acknowledge', hook: '', angle: '', source_passage: '', confidence: 0.8, trigger_utterance_indices: [1], reason: 'a personal story' };
  const { from, utt } = await c.say('Voice 1', 'When my grandmother moved in, she talked to the kitchen speaker more than to any of us.', nod);
  const ack = await c.waitFor((m) => m.type === 'acknowledge', from);
  check('acknowledge names the line and why', ack.utterance_id === utt.id && ack.reason === 'a personal story', JSON.stringify(ack));
  await c.waitFor(isState('listening'), from);
  check('no hand goes up and no turn is taken', !c.since(from).some((m) => m.type === 'thread' || isState('hand_raised')(m) || m.type === 'agent_utterance'));

  await c.condition({ acknowledge: false });
  const second = await c.say('Voice 1', 'She even says goodnight to it.', nod);
  await c.waitFor(isState('listening'), second.from);
  check('with acknowledge off, a nod is a pass', !c.since(second.from).some((m) => m.type === 'acknowledge'));
});

await scenario('The nonverbal disclosure policy', async (c) => {
  const ack = await c.condition({ disclosure_policy: 'nonverbal' });
  check('the policy brings the nod', ack.settings.acknowledge === true);

  let { from, utt } = await c.say('Voice 1', 'My aunt raised me for a while, and she still calls her robot vacuum the little guy.',
    raise({ hook: 'a vacuum as family', angle: 'challenge', disclosure: true }));
  let gate = await c.waitFor((m) => m.type === 'gate', from);
  let nod = await c.waitFor((m) => m.type === 'acknowledge', from);
  check('a raise on a disclosure is held back by the disclosure rule', gate.rule === 'disclosure' && gate.detail.action === 'raise'
    && gate.detail.utterance_id === utt.id, JSON.stringify(gate));
  check('...and becomes a nod', nod.utterance_id === utt.id && nod.reason.startsWith('disclosure policy:'), JSON.stringify(nod));
  await c.waitFor(isState('listening'), from);
  check('...with no hand up', !c.since(from).some((m) => m.type === 'thread' || isState('hand_raised')(m)));

  ({ from, utt } = await c.say('Voice 1', 'My cousin thinks that is sad. I honestly do not know what I think.',
    { action: 'pass', confidence: 0.9, trigger_utterance_indices: [], disclosure: true, reason: 'let it be' }));
  gate = await c.waitFor((m) => m.type === 'gate', from);
  await c.waitFor((m) => m.type === 'acknowledge', from);
  check('a pass on a disclosure becomes a nod too, as tested', gate.rule === 'disclosure' && gate.detail.action === 'pass');

  ({ from } = await c.say('Voice 2', 'A friend\'s company used an AI screen and it rejected everyone over fifty, so these tools are not neutral.',
    raise({ trigger_utterance_indices: [3], disclosure: false })));
  await c.waitFor((m) => m.type === 'thread', from);
  check('an anecdote offered as evidence is still fair to question', !c.since(from).some((m) => m.type === 'gate' || m.type === 'acknowledge'));
  from = c.mark();
  c.send({ type: 'dismiss' });
  await c.waitFor(isState('listening'), from);

  const story = await c.say('Voice 3', 'When my dad was in the hospital I used a symptom checker at night so I would not wake anyone.',
    { action: 'acknowledge', confidence: 0.8, trigger_utterance_indices: [], disclosure: true, reason: 'a story' });
  await c.waitFor((m) => m.type === 'acknowledge', story.from);
  const thanks = await c.say('Voice 1', 'Thanks for telling us that.');
  await c.waitFor(isState('listening'), thanks.from);
  from = c.mark();
  c.send({ type: 'call_on' });
  const line = await c.waitFor((m) => m.type === 'agent_utterance' && !m.filler, from);
  check('a call-on soon after a disclosure answers it with an invitation, about the disclosure',
    JSON.stringify(line.trigger?.utteranceIds) === JSON.stringify([story.utt.id]), JSON.stringify(line.trigger));
  await c.waitFor(isState('listening'), from);
});

await scenario('The timing gate: the gap after Kairos spoke', async (c) => {
  await c.condition({ timing_gate: true, min_gap_s: 2 });
  let { from } = await c.say('Voice 1', 'A chatbot that always agrees with you is a mirror, not a friend.', raise({ trigger_utterance_indices: [1] }));
  await c.waitFor(isState('hand_raised'), from);
  await sleep(100); // the keyless draft is ready at once
  from = c.mark();
  c.send({ type: 'call_on' });
  const line = await c.waitFor((m) => m.type === 'agent_utterance' && !m.filler, from);
  await c.waitFor(isState('listening'), from);
  c.send({ type: 'playback', state: 'end', line_id: line.line_id, voice: 'robot', client_t: Date.now() });
  await sleep(50);

  ({ from } = await c.say('Voice 2', 'But a mirror is still company when you are lonely.', raise({ trigger_utterance_indices: [2] })));
  const gate = await c.waitFor((m) => m.type === 'gate', from);
  check('no raise within min_gap_s of the end of Kairos\'s contribution', gate.rule === 'min_gap' && gate.detail.min_gap_s === 2
    && gate.detail.opens_in_s > 0 && gate.detail.opens_in_s <= 2 && gate.detail.action === 'raise', JSON.stringify(gate));
  await c.waitFor(isState('listening'), from);
  check('...and the hand stays down', !c.since(from).some((m) => m.type === 'thread'));

  await sleep(2100);
  ({ from } = await c.say('Voice 1', 'Company and friendship are not the same thing, though.', raise({ trigger_utterance_indices: [3] })));
  await c.waitFor(isState('hand_raised'), from);
  check('once the gap has passed, a raise goes through', c.since(from).some((m) => m.type === 'thread') && !c.since(from).some((m) => m.type === 'gate'));
  from = c.mark();
  c.send({ type: 'dismiss' });
  await c.waitFor(isState('listening'), from);
});

await scenario('The timing gate: one voice holding the floor', async (c) => {
  await c.condition({ timing_gate: true });
  let { from } = await c.say('Voice 1', words(100), raise({ trigger_utterance_indices: [1] }));
  const gate = await c.waitFor((m) => m.type === 'gate', from);
  check('no raise while one labelled voice has talked for more than ~30 s', gate.rule === 'floor' && gate.detail.speaker === 'Voice 1'
    && gate.detail.held_s > 30 && gate.detail.limit_s === 30, JSON.stringify(gate));
  await c.waitFor(isState('listening'), from);

  ({ from } = await c.say('Voice 2', 'Can I come in on that?', raise({ trigger_utterance_indices: [1] })));
  await c.waitFor(isState('hand_raised'), from);
  check('once someone else speaks, the floor is open', !c.since(from).some((m) => m.type === 'gate'));
  from = c.mark();
  c.send({ type: 'dismiss' });
  await c.waitFor(isState('listening'), from);
});

await scenario('The timing gate without speaker labels', async (c) => {
  await c.condition({ timing_gate: true });
  const { from } = await c.say('', words(100), raise({ trigger_utterance_indices: [1] }));
  await c.waitFor(isState('hand_raised'), from);
  check('the floor rule needs speaker labels', !c.since(from).some((m) => m.type === 'gate'));
  const dismissed = c.mark();
  c.send({ type: 'dismiss' });
  await c.waitFor(isState('listening'), dismissed);
});

await scenario('Speaker balance', async (c) => {
  const ack = await c.condition({ balance: true });
  check('balance on', ack.settings.balance === true);
  for (const [speaker, text] of [['Voice 1', 'one two three'], ['Voice 2', 'four five'], ['Voice 1', 'six seven eight'], ['', 'nine ten eleven twelve']]) {
    const { from } = await c.say(speaker, text);
    await c.waitFor(isState('listening'), from);
  }
  const session = await (await fetch(`${HTTP}/api/session`)).json();
  const b = session.balance;
  check('GET /api/session counts turns and words by voice', JSON.stringify(b?.voices) === JSON.stringify([
    { label: 'Voice 1', turns: 2, words: 6, recent_turns: 2, recent_words: 6 },
    { label: 'Voice 2', turns: 1, words: 2, recent_turns: 1, recent_words: 2 },
  ]), JSON.stringify(b));
  check('...with unlabelled lines apart', b?.unlabelled.turns === 1 && b.unlabelled.words === 4 && b.window_s === 300);
});

await scenario('The session\'s language', async (c) => {
  const ack = await c.condition({ language: 'es' });
  check('language in force', ack.settings.language === 'es');
  let from = c.mark();
  c.send({ type: 'repeat' });
  const nothing = await c.waitFor((m) => m.type === 'agent_utterance', from);
  check('a fixed line in Spanish', nothing.text === 'Todavía no he dicho nada.', nothing.text);
  await c.waitFor(isState('listening'), from);
  from = c.mark();
  c.send({ type: 'call_on' });
  const line = await c.waitFor((m) => m.type === 'agent_utterance' && !m.filler && !m.repeat, from);
  check('the keyless fallback in Spanish', line.text === 'Tenía algo que decir, pero he perdido el hilo.', line.text);
  await c.waitFor(isState('listening'), from);
});

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll condition checks passed against the brain.');
process.exit(0);
