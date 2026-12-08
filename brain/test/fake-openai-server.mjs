/**
 * A stand-in for an OpenAI-compatible server (what Ollama, LM Studio, vLLM and
 * OpenAI serve at /v1), for tests: canned chat replies and fixed embeddings, and a
 * record of every request.
 *
 * Chat replies go by role: the speech model drafts, the critic ships, the call-on
 * classifier says "provocation" (or "direct_question" when someone asks where their
 * words go), the fast model otherwise decides to raise its hand,
 * and any other model (summaries of readings) gets a short summary. If the prompts
 * change so a role isn't recognized, the brain still copes: a critic that can't
 * read its verdict ships, and a classifier without "direct_question" provokes.
 */
import { createServer } from 'node:http';

export const SENSE_REPLY =
  '<think>Two people disagree and nobody has answered the second.</think>\n' +
  '```json\n' +
  JSON.stringify({
    action: 'raise',
    hook: 'an always-agreeable chatbot as a companion',
    angle: 'challenge',
    source_passage: '',
    confidence: 0.9,
    trigger_utterance_indices: [2],
    reason: 'Leo raised an objection nobody has answered yet.',
  }) +
  '\n```';
export const DRAFT_REPLY = 'Leo, if a chatbot always agrees with you, is it listening at all?';
export const SUMMARY_REPLY = 'A short summary of the reading: loneliness predicts poorer health.';
export const EMBED_DIMS = 8;

/** A fixed unit-ish vector per text, so similar calls give the same numbers. */
function vectorFor(text) {
  const v = Array.from({ length: EMBED_DIMS }, (_, i) => ((text.length + i * 7) % 11) / 11 + 0.05);
  return v;
}

export function startFakeModelServer({ port, fastModel = 'fake-fast', speechModel = 'fake-speech', senseReply = SENSE_REPLY, draftReply = DRAFT_REPLY } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch { /* left empty */ }
      requests.push({ method: req.method, path: req.url, headers: req.headers, body });
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const system = String((body.messages ?? []).find((m) => m.role === 'system')?.content ?? '');
        let content;
        if (body.model === speechModel) content = draftReply;
        else if (/self-editor/i.test(system)) content = 'SHIP';
        else if (/classify the intent/i.test(system)) {
          const asked = String((body.messages ?? []).at(-1)?.content ?? '');
          content = /where do our words go/i.test(asked) ? 'direct_question' : 'provocation';
        }
        else if (body.model === fastModel) content = senseReply;
        else content = SUMMARY_REPLY;
        send(200, {
          id: `chatcmpl-${requests.length}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        });
      } else if (req.method === 'POST' && req.url === '/v1/embeddings') {
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        send(200, {
          object: 'list',
          model: body.model,
          data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: vectorFor(String(text)) })),
          usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
        });
      } else {
        send(404, { error: { message: `no route for ${req.method} ${req.url}` } });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        requests,
        chats: () => requests.filter((r) => r.path === '/v1/chat/completions'),
        embeddings: () => requests.filter((r) => r.path === '/v1/embeddings'),
        close: () => new Promise((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}
