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
    ws.send(JSON.stringify({ type: '_inject_utterance', text: 'Okafor-Lind describes loneliness as a risk factor for early death.' }));
    log('-> injected utterance');
  }, 200);

  setTimeout(() => {
    ws.send(JSON.stringify({ type: '_inject_utterance', text: 'But who counts as the agent in such a system?' }));
    log('-> injected second utterance');
  }, 600);

  setTimeout(() => ws.close(), 1500);
});

ws.on('message', (data, isBinary) => {
  if (isBinary) return;
  const txt = data.toString('utf8');
  log(`<- ${txt}`);
  events.push(JSON.parse(txt));
});

ws.on('close', () => {
  log('CLOSE');
  const utterances = events.filter((e) => e.type === 'utterance');
  console.log(`\n${utterances.length} utterance broadcasts received`);
  for (const u of utterances) console.log(`  [${u.start_ms}-${u.end_ms}ms] ${u.text}`);
  if (utterances.length !== 2) {
    console.error('FAIL: expected 2 utterance broadcasts');
    process.exit(1);
  }
  console.log('OK');
  process.exit(0);
});

ws.on('error', (err) => {
  log('ERROR', err.message);
  process.exit(1);
});

setTimeout(() => {
  log('TIMEOUT');
  process.exit(2);
}, 5000);
