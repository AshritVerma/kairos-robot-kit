/**
 * Stage 9 test: cold-call call_on triggers filler + speak. Without
 * ELEVENLABS_API_KEY, both are no-ops (filler skip, ttsSpeak warn-and-return)
 * but the state machine MUST still cleanly settle in listening, and we
 * MUST NOT crash mid-pipeline.
 *
 * With ELEVENLABS_API_KEY + filler files, expect: speech_start, binary
 * frames, speech_end (twice if cold path with filler).
 */
import WebSocket from 'ws';

const PORT = process.env.PORT || 8788;
const url = `ws://127.0.0.1:${PORT}/ws/audio?prompt_version=v2`;
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';

const events = [];
let binaryFrames = 0;
const startTime = Date.now();
const log = (...a) => console.log(`[+${Date.now() - startTime}ms]`, ...a);

ws.on('open', () => {
  log('OPEN');
  ws.send(JSON.stringify({ type: 'start', sample_rate: 16000 }));
  setTimeout(() => {
    ws.send(JSON.stringify({ type: '_inject_utterance', text: 'Hey Kairos, what about Okafor-Lind?' }));
    log('-> wake-word + question');
  }, 200);
  setTimeout(() => ws.close(), 8000);
});

ws.on('message', (data, isBinary) => {
  if (isBinary) {
    binaryFrames += 1;
    return;
  }
  const txt = data.toString('utf8');
  log(`<- ${txt.slice(0, 150)}`);
  events.push(JSON.parse(txt));
});

ws.on('close', () => {
  log('CLOSE');
  const states = events.filter((e) => e.type === 'state').map((e) => e.state);
  const types = events.map((e) => e.type);
  console.log('\nstates:        ', states.join(' -> '));
  console.log('event types:   ', types.join(', '));
  console.log('binary frames: ', binaryFrames);

  // The pipeline MUST settle in listening regardless of API key state.
  if (states[states.length - 1] !== 'listening') {
    console.error('FAIL: did not settle in listening');
    process.exit(1);
  }
  // Must have at least one agent_utterance (TTS broadcasts it before audio).
  if (!types.includes('agent_utterance')) {
    console.error('FAIL: no agent_utterance broadcast');
    process.exit(1);
  }
  console.log('OK');
  process.exit(0);
});

ws.on('error', (err) => { log('ERROR', err.message); process.exit(1); });
setTimeout(() => { log('HARD TIMEOUT'); process.exit(2); }, 12000);
