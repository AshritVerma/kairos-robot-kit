/**
 * Stage 8 test: call_on triggers classifier → provocation → cold-draft path.
 * Without ANTHROPIC_API_KEY, classifier defaults to provocation and the cold
 * draft fallback fires ("I had something to say, but I've lost the thread.").
 * The pipeline must produce a agent_utterance broadcast and settle in listening.
 */

import WebSocket from 'ws';

const PORT = process.env.PORT || 8788;
const url = `ws://127.0.0.1:${PORT}/ws/audio?prompt_version=v2`;
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';

const events = [];
const startTime = Date.now();
const log = (...a) => console.log(`[+${Date.now() - startTime}ms]`, ...a);

ws.on('open', () => {
  log('OPEN');
  ws.send(JSON.stringify({ type: 'start', sample_rate: 16000 }));

  setTimeout(() => {
    ws.send(JSON.stringify({ type: '_inject_utterance', text: 'Hey Kairos, what about the Okafor-Lind reading?' }));
    log('-> wake-word + question');
  }, 200);

  // Real-API budget: classifier (~0.5s) + answerDirectQuestion (~1-2s) +
  // critic (~0.5s) + ElevenLabs first chunk (~0.5s). 95th percentile is
  // ~6s, so wait 18s before closing to allow tail latency + critic revise.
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
  const kairosUtt = events.filter((e) => e.type === 'agent_utterance');
  console.log('\nstates:', states.join(' -> '));
  console.log('agent_utterances:', kairosUtt.length);
  for (const u of kairosUtt) console.log('  ', u.text);
  if (kairosUtt.length === 0) {
    console.error('FAIL: expected at least one agent_utterance');
    process.exit(1);
  }
  if (states[states.length - 1] !== 'listening') {
    console.error('FAIL: expected final state listening; got', states[states.length - 1]);
    process.exit(1);
  }
  console.log('OK');
  process.exit(0);
});

ws.on('error', (err) => { log('ERROR', err.message); process.exit(1); });
setTimeout(() => { log('HARD TIMEOUT'); process.exit(2); }, 22000);
