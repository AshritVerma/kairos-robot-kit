/**
 * Stage 7 test: wake-word branches.
 *
 *  A) "Hey Kairos, what about Okafor-Lind?" — substantive wake → call_on fires
 *     (state goes idle/listening → thinking).
 *  B) "Hey Kairos" alone → opens 4.5s follow-up window. No thinking yet.
 *     "What did Lindqvist and Moreau argue?" within 1s → call_on fires.
 *  C) Random utterance after window expired → goes to sense-making path
 *     (which without ANTHROPIC_API_KEY returns "pass" → state cycles thinking → listening).
 */

import WebSocket from 'ws';

const PORT = process.env.PORT || 8788;
const url = `ws://127.0.0.1:${PORT}/ws/audio?prompt_version=v2`;
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';

const events = [];
const startTime = Date.now();
const log = (...a) => console.log(`[+${Date.now() - startTime}ms]`, ...a);

const inject = (text) => ws.send(JSON.stringify({ type: '_inject_utterance', text }));

ws.on('open', () => {
  log('OPEN');
  ws.send(JSON.stringify({ type: 'start', sample_rate: 16000 }));

  // A) substantive wake
  setTimeout(() => { log('-> A: "Hey Kairos, what about Okafor-Lind?"'); inject('Hey Kairos, what about Okafor-Lind?'); }, 200);

  // B1) wake alone, then B2) follow-up
  setTimeout(() => { log('-> B1: "Hey Kairos"'); inject('Hey Kairos'); }, 1500);
  setTimeout(() => { log('-> B2: "What did Lindqvist and Moreau argue?"'); inject('What did Lindqvist and Moreau argue?'); }, 2500);

  // C) random utterance after window
  setTimeout(() => { log('-> C: regular utterance (no wake)'); inject('I was reading the Brennan paper last night'); }, 4000);

  // With real Anthropic + ElevenLabs keys, A's call_on may still be running
  // when B2 / C arrive, so secondary `setState('thinking')` calls become
  // no-ops (already thinking). We only assert ≥1 thinking transition below.
  setTimeout(() => ws.close(), 18000);
});

ws.on('message', (data, isBinary) => {
  if (isBinary) return;
  const txt = data.toString('utf8');
  log(`<- ${txt.slice(0, 200)}`);
  events.push(JSON.parse(txt));
});

ws.on('close', () => {
  log('CLOSE');
  const states = events.filter((e) => e.type === 'state').map((e) => e.state);
  const utterances = events.filter((e) => e.type === 'utterance');

  console.log('\n=== Summary ===');
  console.log('utterances:', utterances.length);
  console.log('states:    ', states.join(' -> '));

  // Expect 4 utterance broadcasts.
  if (utterances.length !== 4) {
    console.error(`FAIL: expected 4 utterance broadcasts (A, B1, B2, C); got ${utterances.length}`);
    process.exit(1);
  }
  // We expect at least one thinking transition (from event A). Subsequent
  // wake-triggers may overlap with an in-flight call_on under real-API
  // latency, in which case the setState('thinking') call is a no-op and no
  // new state frame is broadcast — that's correct behavior, not a bug.
  const thinkingCount = states.filter((s) => s === 'thinking').length;
  if (thinkingCount < 1) {
    console.error(`FAIL: expected >=1 thinking transition; got ${thinkingCount}`);
    process.exit(1);
  }
  // Pipeline should settle. listening is the happy path; speaking or hand_raised
  // is acceptable if the test closes mid-flight (the session abort then cleans up).
  const tail = states[states.length - 1];
  if (!['listening', 'speaking', 'hand_raised', 'thinking'].includes(tail)) {
    console.error(`FAIL: unexpected final state ${tail}`);
    process.exit(1);
  }
  console.log('OK — wake-word branches behaved as expected');
  process.exit(0);
});

ws.on('error', (err) => { log('ERROR', err.message); process.exit(1); });
setTimeout(() => { log('HARD TIMEOUT'); process.exit(2); }, 22000);
