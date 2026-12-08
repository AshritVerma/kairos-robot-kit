/**
 * Stage 6 test: utterance → sense-making → (optional) thread broadcast.
 *
 * Without ANTHROPIC_API_KEY, sense-making returns "pass" immediately and the
 * pipeline should produce: utterance → state:thinking → state:listening.
 *
 * With ANTHROPIC_API_KEY, an obviously-discussible injection should usually
 * (but not deterministically) produce a "raise" action. We don't *require*
 * that the model raises its hand — only that the pipeline doesn't crash and
 * either pass or thread broadcasts arrive within 12 seconds.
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
    ws.send(
      JSON.stringify({
        type: '_inject_utterance',
        text: "I think Lindqvist and Moreau's whole point is that relatedness is a basic human need. The hesitation is whether a robot could ever meet it.",
      }),
    );
    log('-> injected long discussible utterance');
  }, 200);

  setTimeout(() => ws.close(), 12000);
});

ws.on('message', (data, isBinary) => {
  if (isBinary) return;
  const txt = data.toString('utf8');
  log(`<- ${txt.slice(0, 200)}${txt.length > 200 ? '…' : ''}`);
  events.push(JSON.parse(txt));
});

ws.on('close', () => {
  log('CLOSE');
  const states = events.filter((e) => e.type === 'state').map((e) => e.state);
  const utterances = events.filter((e) => e.type === 'utterance');
  const threads = events.filter((e) => e.type === 'thread');

  console.log('\nTimeline summary:');
  console.log('  states:    ', states.join(' -> '));
  console.log('  utterances:', utterances.length);
  console.log('  threads:   ', threads.length);

  if (utterances.length !== 1) {
    console.error('FAIL: expected 1 utterance broadcast');
    process.exit(1);
  }
  if (!states.includes('thinking')) {
    console.error('FAIL: expected at least one transition to thinking');
    process.exit(1);
  }
  // Acceptable terminal: settled in listening (pass) or hand_raised (raise/replace).
  const tail = states[states.length - 1];
  if (tail !== 'listening' && tail !== 'hand_raised') {
    console.error('FAIL: pipeline never settled; final state =', tail);
    process.exit(1);
  }
  console.log('OK — pipeline settled in', tail);
  process.exit(0);
});

ws.on('error', (err) => {
  log('ERROR', err.message);
  process.exit(1);
});

setTimeout(() => {
  log('HARD TIMEOUT');
  process.exit(2);
}, 15000);
