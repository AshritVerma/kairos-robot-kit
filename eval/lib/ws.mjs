// A small WebSocket client: Node's built-in WebSocket (Node 22 and later), or
// the `ws` package from brain/node_modules on older Node versions.
import { createRequire } from 'node:module';
import path from 'node:path';
import { REPO_DIR, brainToken, withToken } from './common.mjs';

// A refused connection looks the same as a brain that isn't there, so the message says what to try.
const tokenHint = () => (brainToken() ? ' (is it running, and is KAIROS_TOKEN the brain\'s?)'
  : ' (is it running? if it was started with KAIROS_TOKEN, set the same KAIROS_TOKEN here)');

/**
 * Open a socket and resolve once it is open. The returned object has
 * send(obj), close(), and onMessage/onClose/onError(fn). Text frames reach
 * onMessage parsed as JSON (or as {type: '_unparsed', raw}); binary frames as
 * {type: '_binary', bytes}.
 */
export async function connect(address, { timeoutMs = 10_000 } = {}) {
  // `address` is what messages show; `url` may also carry the brain's token (KAIROS_TOKEN).
  const url = withToken(address);
  const handlers = { message: [], close: [], error: [] };
  const emit = (kind, arg) => handlers[kind].forEach((fn) => fn(arg));
  const parse = (data) => {
    if (typeof data !== 'string') {
      const bytes = data?.byteLength ?? data?.length ?? data?.size ?? 0;
      return { type: '_binary', bytes };
    }
    try {
      return JSON.parse(data);
    } catch {
      return { type: '_unparsed', raw: data.slice(0, 200) };
    }
  };

  let socket;
  let opened;
  // The same words whichever client is used: the client's own error can be as bare as a status code.
  const refused = () => new Error(`could not connect to ${address}${tokenHint()}`);
  if (typeof globalThis.WebSocket === 'function') {
    socket = new globalThis.WebSocket(url);
    socket.binaryType = 'arraybuffer';
    opened = new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(refused()), { once: true });
    });
    socket.addEventListener('message', (ev) => emit('message', parse(ev.data)));
    socket.addEventListener('close', (ev) => emit('close', { code: ev.code }));
    socket.addEventListener('error', () => emit('error', new Error('socket error')));
  } else {
    const require = createRequire(path.join(REPO_DIR, 'brain', 'package.json'));
    const WS = require('ws');
    socket = new WS(url);
    opened = new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', () => reject(refused()));
    });
    socket.on('message', (data, isBinary) => emit('message', isBinary ? { type: '_binary', bytes: data.length } : parse(data.toString('utf8'))));
    socket.on('close', (code) => emit('close', { code }));
    socket.on('error', (err) => emit('error', err));
  }

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out connecting to ${address}`)), timeoutMs);
  });
  try {
    await Promise.race([opened, timeout]);
  } finally {
    clearTimeout(timer);
  }

  return {
    send(obj) {
      if (socket.readyState === 1) socket.send(JSON.stringify(obj));
    },
    close() {
      try {
        socket.close();
      } catch {
        // already closed
      }
    },
    get open() {
      return socket.readyState === 1;
    },
    onMessage: (fn) => handlers.message.push(fn),
    onClose: (fn) => handlers.close.push(fn),
    onError: (fn) => handlers.error.push(fn),
  };
}
