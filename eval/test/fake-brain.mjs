// A stand-in brain for the harness tests: an HTTP server with /api/health,
// /api/session (its name) and /api/session/context, and a minimal WebSocket
// endpoint (text frames only) that follows a script. No dependencies.
//
// Behaviour per injected line:
//   contains "RAISE" -> thinking, a thread, hand_raised (decision recorded with confidence 0.8)
//   contains "NOD"   -> an acknowledge message
//   contains "Kairos," at the start -> answers at once, as the wake word does
// A call_on gets a filler line and then "What would change your mind?".
// With evalDir set, each session's start and decisions are written there the way
// the real brain records an evaluation run.
import { appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(text, opcode = 0x1) {
  const data = Buffer.from(text, 'utf8');
  let header;
  if (data.length < 126) header = Buffer.from([0x80 | opcode, data.length]);
  else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

class Conn {
  constructor(socket, onText) {
    this.socket = socket;
    this.open = true;
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 0x0f;
        const masked = buf[1] & 0x80;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskAt = off;
        if (masked) off += 4;
        if (buf.length < off + len) return;
        let payload = buf.subarray(off, off + len);
        if (masked) {
          const mask = buf.subarray(maskAt, maskAt + 4);
          payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
        }
        buf = buf.subarray(off + len);
        if (op === 0x8) {
          this.close();
          return;
        }
        if (op === 0x9) socket.write(frame(payload.toString('utf8'), 0xa));
        if (op === 0x1) onText(payload.toString('utf8'));
      }
    });
    socket.on('close', () => { this.open = false; });
    socket.on('error', () => { this.open = false; });
  }

  send(obj) {
    if (this.open) this.socket.write(frame(JSON.stringify(obj)));
  }

  close() {
    if (!this.open) return;
    this.open = false;
    try {
      this.socket.write(Buffer.from([0x88, 0x00]));
      this.socket.end();
    } catch {
      // gone
    }
  }
}

/**
 * Start the fake brain. opts: port (0 = any), evalDir, ackCondition (send condition_ack),
 * replyText, delays {sense, reply} in ms, token (asked of every client, as a brain started
 * with KAIROS_TOKEN does). Resolves to {port, url, close(), received, context}.
 */
export async function startFakeBrain(opts = {}) {
  const received = [];
  const state = { context: null, sessions: 0 };
  const delays = { sense: 30, reply: 60, ...(opts.delays ?? {}) };
  const runId = 'fake-run';
  const record = (session, dir, type, msg) => {
    if (!opts.evalDir) return;
    mkdirSync(path.join(opts.evalDir, runId), { recursive: true });
    appendFileSync(path.join(opts.evalDir, runId, 'events.jsonl'), `${JSON.stringify({ t: Date.now() / 1000, run: runId, session, dir, type, msg })}\n`);
  };

  const hasToken = (req) => !opts.token
    || req.headers.authorization === `Bearer ${opts.token}`
    || new URL(req.url, 'http://localhost').searchParams.get('token') === opts.token;

  const server = createServer((req, res) => {
    // One request per connection: a client must not keep one open and try it again on the next stand-in
    // started on this port, which is how some Node versions' fetch fails ("fetch failed").
    res.setHeader('connection', 'close');
    if (req.url === '/api/health') {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
      return;
    }
    if (!hasToken(req)) {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end('{"error":"this brain needs its token"}');
      return;
    }
    if (req.url === '/api/session/context' && req.method === 'POST') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        try {
          state.context = JSON.parse(body).course_context ?? null;
        } catch {
          state.context = null;
        }
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true}');
      });
      return;
    }
    if (req.url === '/api/session' && req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: opts.name ?? 'Kairos', state: 'idle' }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    if (!hasToken(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const session = `s${++state.sessions}`;
    let uttN = 0;
    let lineId = 0;
    let recording = false;
    let handUp = false;
    const conn = new Conn(socket, (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      received.push({ session, ...msg });
      if (recording || msg.type === 'start') record(session, 'in', msg.type, msg);
      const say = (t, extra = {}) => conn.send({ type: 'agent_utterance', text: t, line_id: ++lineId, ...extra });
      if (msg.type === 'start') {
        recording = Boolean(msg.eval);
        conn.send({ type: 'ready' });
        conn.send({ type: 'state', state: 'listening' });
        conn.send({ type: 'eval_status', on: recording, run: recording ? runId : null });
      } else if (msg.type === 'condition') {
        if (opts.ackCondition) {
          const { type: _t, body: _b, voice: _v, body_description: _d, ...settings } = msg;
          conn.send({ type: 'condition_ack', settings });
        }
      } else if (msg.type === '_inject_utterance' || msg.type === 'utterance') {
        const id = `u${++uttN}`;
        conn.send({ type: 'utterance', id, speaker: msg.speaker ?? '', text: msg.text, start_ms: 0, end_ms: 0 });
        if (/^Kairos,/.test(msg.text)) {
          setTimeout(() => {
            conn.send({ type: 'state', state: 'thinking' });
            say(opts.replyText ?? 'They worried we would hand our judgment to machines.');
            conn.send({ type: 'state', state: 'listening' });
          }, delays.reply);
          return;
        }
        // Like the real brain: a raised hand stays up while later lines are weighed.
        if (!handUp) conn.send({ type: 'state', state: 'thinking' });
        setTimeout(() => {
          if (/RAISE/.test(msg.text) && !handUp) {
            record(session, 'internal', '_eval.sense', { utterance: id, action: 'raise', confidence: 0.8, reason: 'a tension worth naming' });
            conn.send({ type: 'thread', hook: 'a tension', angle: 'question', preview: msg.text.slice(0, 40) });
            handUp = true;
            conn.send({ type: 'state', state: 'hand_raised' });
          } else {
            record(session, 'internal', '_eval.sense', { utterance: id, action: 'pass', confidence: 0.3, reason: 'nothing to add' });
            if (/NOD/.test(msg.text)) conn.send({ type: 'acknowledge', utterance_id: id, reason: 'a personal story' });
            if (!handUp) conn.send({ type: 'state', state: 'listening' });
          }
        }, delays.sense);
      } else if (msg.type === 'call_on') {
        handUp = false;
        conn.send({ type: 'state', state: 'thinking' });
        record(session, 'internal', '_eval.call', { source: 'button', mode: 'provocation' });
        setTimeout(() => {
          say("Let's see.", { filler: true });
          conn.send({ type: 'state', state: 'speaking' });
          say(opts.replyText ?? 'What would change your mind?');
          conn.send({ type: 'state', state: 'listening' });
        }, delays.reply);
      }
    });
  });

  await new Promise((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    url: `ws://127.0.0.1:${port}/ws/audio`,
    received,
    get context() {
      return state.context;
    },
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
