#!/usr/bin/env node
/**
 * Swappable models (server/llm.ts, server/embeddings.ts, server/models.ts): which
 * provider is used and when it counts as configured; that the OpenAI-compatible
 * client sends a plain Chat Completions request (no Anthropic-only options) and
 * gives back the Anthropic shape the brain reads; keys going only where they belong;
 * cleaning up replies (reasoning, code fences, prose around JSON); what Kairos says
 * about where words go; and passages from another embedding model being left out.
 */
import { spawnSync } from 'node:child_process';
import { BLANK_ENV, BRAIN_ROOT, check, finish } from './platform-helpers.mjs';

Object.assign(process.env, BLANK_ENV);
const llm = await import('../dist-server/llm.js');
const emb = await import('../dist-server/embeddings.js');
const { stripCodeFence } = await import('../dist-server/sensemaking.js');
const { aboutKairos } = await import('../dist-server/prompts.js');
const rag = await import('../dist-server/rag.js');

const setEnv = (vars) => Object.assign(process.env, BLANK_ENV, vars);

console.log('Model providers and embeddings');

// ── Which provider, and whether it's configured ──
setEnv({});
check('default provider is Anthropic', llm.llmProvider() === 'anthropic');
check('no key: no language model, no client', !llm.isLlmConfigured() && llm.createLlmClient() === null);
setEnv({ ANTHROPIC_API_KEY: 'test-anthropic-key' });
check('an Anthropic key gives the Anthropic SDK client', llm.isLlmConfigured() && llm.createLlmClient()?.constructor?.name === 'Anthropic');
setEnv({ KAIROS_LLM_PROVIDER: ' OpenAI ' });
check('provider names are read loosely', llm.llmProvider() === 'openai');
check('openai provider with nothing set: not configured', !llm.isLlmConfigured() && llm.createLlmClient() === null);
setEnv({ KAIROS_LLM_PROVIDER: 'openai', KAIROS_LLM_BASE_URL: 'http://localhost:11434/v1/' });
check('a local server needs no key', llm.isLlmConfigured());
check('trailing slashes are trimmed', llm.openAICompatibleSettings().baseURL === 'http://localhost:11434/v1');
check('the client has the call shape the brain uses', typeof llm.createLlmClient()?.messages?.create === 'function');
setEnv({ KAIROS_LLM_PROVIDER: 'openai', KAIROS_LLM_BASE_URL: 'http://localhost:11434/v1', OPENAI_API_KEY: 'openai-key-for-openai-only' });
check('the OpenAI key is not sent to another server', llm.openAICompatibleSettings().apiKey === '');
setEnv({ KAIROS_LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'openai-key-for-openai-only' });
check('without a base URL it is OpenAI, with OPENAI_API_KEY',
  llm.openAICompatibleSettings().baseURL === 'https://api.openai.com/v1' && llm.openAICompatibleSettings().apiKey === 'openai-key-for-openai-only');
setEnv({ KAIROS_LLM_PROVIDER: 'openai', KAIROS_LLM_BASE_URL: 'https://models.example.com/v1', KAIROS_LLM_API_KEY: 'own-key' });
check('KAIROS_LLM_API_KEY is used for the server', llm.openAICompatibleSettings().apiKey === 'own-key');
setEnv({ KAIROS_LLM_PROVIDER: 'something-else', ANTHROPIC_API_KEY: 'k' });
check('an unknown provider falls back to Anthropic', llm.llmProvider() === 'anthropic');

// ── Model names per role ──
function models(vars) {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e',
    "const m = await import('./dist-server/models.js'); console.log(JSON.stringify([m.FAST_MODEL, m.SPEECH_MODEL, m.GENERAL_MODEL, m.DISTILL_MODEL]))"],
  { cwd: BRAIN_ROOT, env: { ...process.env, ...BLANK_ENV, ...vars }, encoding: 'utf8' });
  return JSON.parse(out.stdout.trim());
}
check('Claude defaults', JSON.stringify(models({})) === JSON.stringify(['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-5']));
check('KAIROS_LLM_MODEL for every role, role variables first',
  JSON.stringify(models({ KAIROS_LLM_MODEL: 'llama3.1:8b', ANTHROPIC_CHECK_MODEL: 'qwen2.5:3b' })) ===
  JSON.stringify(['qwen2.5:3b', 'llama3.1:8b', 'llama3.1:8b', 'llama3.1:8b']));
setEnv({ KAIROS_LLM_PROVIDER: 'openai', KAIROS_LLM_BASE_URL: 'http://localhost:11434/v1' });
check('a warning when the openai provider still has Claude names', llm.llmWarnings(['claude-haiku-5-5']).length === 1);
check('no warning with real names', llm.llmWarnings(['llama3.1:8b']).length === 0);

// ── The OpenAI-compatible client, against a fetch that answers like a server ──
function fakeFetch(answer) {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const headers = new Headers(init.headers);
    calls.push({ url: String(url), body, auth: headers.get('authorization') });
    const { status = 200, json } = answer(body, calls.length);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls };
}
const completion = (content, finish_reason = 'stop') => ({
  json: {
    id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'local-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason }],
    usage: { prompt_tokens: 30, completion_tokens: 7, total_tokens: 37 },
  },
});

{
  const { fetch, calls } = fakeFetch(() => completion('<think>They disagree.</think>\nWhat would count as listening?'));
  const client = new llm.OpenAICompatibleClient({ baseURL: 'http://127.0.0.1:9/v1', apiKey: 'own-key', fetch });
  const reply = await client.messages.create({
    model: 'local-model',
    max_tokens: 250,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'low' },
    system: 'You are Kairos.',
    messages: [{ role: 'user', content: 'Two students disagree.' }],
  });
  const sent = calls[0]?.body ?? {};
  check('posts to /chat/completions under the base URL', calls[0]?.url === 'http://127.0.0.1:9/v1/chat/completions', calls[0]?.url);
  check('the system prompt goes first, then the turns',
    JSON.stringify(sent.messages) === JSON.stringify([{ role: 'system', content: 'You are Kairos.' }, { role: 'user', content: 'Two students disagree.' }]));
  check('model and max_tokens are kept', sent.model === 'local-model' && sent.max_tokens === 250);
  check('thinking and effort are dropped', !('thinking' in sent) && !('output_config' in sent) && !('reasoning_effort' in sent), JSON.stringify(sent));
  check('its key is sent', calls[0]?.auth === 'Bearer own-key');
  check('the reply comes back as Anthropic text blocks, reasoning removed',
    reply.content.length === 1 && reply.content[0].type === 'text' && reply.content[0].text === 'What would count as listening?', JSON.stringify(reply.content));
  check('stop reason and usage are translated', reply.stop_reason === 'end_turn' && reply.usage.input_tokens === 30 && reply.usage.output_tokens === 7);
}
{
  const { fetch, calls } = fakeFetch(() => completion('cut off', 'length'));
  const client = new llm.OpenAICompatibleClient({ baseURL: 'http://127.0.0.1:9/v1', apiKey: '', fetch });
  const reply = await client.messages.create({
    model: 'm', max_tokens: 10,
    system: [{ type: 'text', text: 'Part one.' }, { type: 'text', text: 'Part two.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Read this.' }, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBE' } }] }],
  });
  check('text blocks are joined, other blocks left out',
    calls[0].body.messages[0].content === 'Part one.\n\nPart two.' && calls[0].body.messages[1].content === 'Read this.', JSON.stringify(calls[0].body.messages));
  check('a reply cut off by the limit says max_tokens', reply.stop_reason === 'max_tokens');
  check('a server without a key still gets a placeholder, not another key', calls[0].auth === 'Bearer none');
}
{
  // OpenAI's reasoning models refuse max_tokens; the client switches to max_completion_tokens and remembers.
  const { fetch, calls } = fakeFetch((body) => ('max_tokens' in body
    ? { status: 400, json: { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", type: 'invalid_request_error' } } }
    : completion('ok')));
  const client = new llm.OpenAICompatibleClient({ baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', fetch });
  const first = await client.messages.create({ model: 'reasoner', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] });
  const second = await client.messages.create({ model: 'reasoner', max_tokens: 60, messages: [{ role: 'user', content: 'again' }] });
  check('retries with max_completion_tokens', first.content[0].text === 'ok' && calls[1]?.body.max_completion_tokens === 50 && !('max_tokens' in calls[1].body));
  check('and asks that way from then on', second.content[0].text === 'ok' && calls.length === 3 && calls[2].body.max_completion_tokens === 60);
}
{
  const { fetch } = fakeFetch(() => completion('Streamed as one piece.'));
  const client = new llm.OpenAICompatibleClient({ baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', fetch });
  const events = [];
  for await (const e of client.messages.stream({ model: 'm', max_tokens: 20, messages: [{ role: 'user', content: 'hi' }] })) events.push(e);
  const delta = events.find((e) => e.type === 'content_block_delta');
  check('stream() gives the events the legacy endpoints read', delta?.delta?.type === 'text_delta' && delta.delta.text === 'Streamed as one piece.'
    && events[0].type === 'message_start' && events.at(-1).type === 'message_stop');
}
{
  const { fetch, calls } = fakeFetch(() => completion('never'));
  const client = new llm.OpenAICompatibleClient({ baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', fetch });
  const ac = new AbortController();
  ac.abort();
  let threw = false;
  try {
    await client.messages.create({ model: 'm', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }, { signal: ac.signal });
  } catch {
    threw = true;
  }
  check('a cancelled call stops without a request', threw && calls.length === 0);
}

// ── Cleaning replies ──
check('reasoning blocks are removed', llm.stripReasoning('<think>a\nb</think> Answer.') === 'Answer.');
check('reasoning without its opening tag is removed', llm.stripReasoning('hmm, let me see</think>\nAnswer.') === 'Answer.');
check('reasoning cut off by the limit leaves nothing', llm.stripReasoning('<think>still going') === '');
check('plain replies are untouched', llm.stripReasoning('Is a mirror a listener?') === 'Is a mirror a listener?');
const obj = '{"action":"raise","reason":"a {brace} in a string"}';
check('JSON: as it is', llm.extractJson(obj) === obj);
check('JSON: in a fence after a sentence', llm.extractJson(`Here you go:\n\`\`\`json\n${obj}\n\`\`\`\nHope that helps.`) === obj);
check('JSON: prose around a bare object', llm.extractJson(`Decision: ${obj} (that's all)`) === obj);
check('JSON: an array after reasoning', llm.extractJson('<think>x</think>[{"verbatim":"a","gloss":"b"}]') === '[{"verbatim":"a","gloss":"b"}]');
check('JSON: nothing to find returns the text', llm.extractJson('no json here') === 'no json here');
check('sense-making: clean JSON unchanged', stripCodeFence(obj) === obj);
check('sense-making: a fence at the start', JSON.parse(stripCodeFence(`\`\`\`json\n${obj}\n\`\`\``)).action === 'raise');
check('sense-making: a sentence, then a fence', JSON.parse(stripCodeFence(`My decision:\n\`\`\`json\n${obj}\n\`\`\``)).action === 'raise');
check('sense-making: a sentence around a bare object', JSON.parse(stripCodeFence(`I'll raise. ${obj} Thanks.`)).action === 'raise');

// ── What Kairos says about where people's words go ──
setEnv({ ANTHROPIC_API_KEY: 'k' });
check('default setup: the prompt keeps its own lines', llm.describeServices('server', ['a', 'b']) === undefined);
setEnv({ KAIROS_LLM_PROVIDER: 'openai', KAIROS_LLM_BASE_URL: 'http://localhost:11434/v1', KAIROS_EMBED_BASE_URL: 'http://127.0.0.1:11434/v1', KAIROS_EMBED_MODEL: 'nomic-embed-text' });
{
  const s = llm.describeServices('client', ['llama3.1:8b', 'llama3.1:8b']);
  check('local models are named, once each', s?.models === 'language models (llama3.1:8b) running on a server on this computer', s?.models);
  check('client speech recognition is described', /device in the room turns what people say into text/.test(s?.speech ?? ''));
  check('words go to servers on this computer', s?.sentTo === 'What people say is sent to a model server on this computer, so you can decide whether and what to say, and to a server on this computer, to find related passages in the readings.', s?.sentTo);
  const about = aboutKairos({ body: 'laptop', voice: 'robot', recording: false, services: s });
  check('the about-Kairos text uses them', about.includes('running on a server on this computer') && !about.includes('Anthropic') && !about.includes('AssemblyAI'));
}
setEnv({ KAIROS_LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k', KAIROS_ASR: 'none' });
{
  const s = llm.describeServices('server', ['gpt-4.1-mini', 'gpt-4.1']);
  check('OpenAI models are named as such', s?.models === 'OpenAI models (gpt-4.1-mini and gpt-4.1)' && /sent to OpenAI/.test(s.sentTo));
  check('KAIROS_ASR=none: nothing turns speech into text here', /^Nothing here turns speech into text/.test(s?.speech ?? ''));
}

// ── Embeddings ──
setEnv({});
check('no embeddings without a key or a server', !emb.embeddingsConfigured() && !rag.isRagAvailable());
setEnv({ OPENAI_API_KEY: 'openai-key-for-openai-only' });
check('OpenAI by default, with its model', emb.embeddingsConfigured() && emb.embeddingSettings().baseURL === null && emb.embedModel() === 'text-embedding-3-small');
setEnv({ OPENAI_API_KEY: 'openai-key-for-openai-only', KAIROS_EMBED_BASE_URL: 'http://localhost:11434/v1', KAIROS_EMBED_MODEL: 'nomic-embed-text' });
check('a server of your own needs no key, and never gets the OpenAI one',
  emb.embeddingsConfigured() && emb.embeddingSettings().apiKey === '' && emb.embedModel() === 'nomic-embed-text');
setEnv({ KAIROS_EMBED_BASE_URL: 'http://localhost:11434/v1', KAIROS_EMBED_API_KEY: 'embed-key' });
check('KAIROS_EMBED_API_KEY is used for it', emb.embeddingSettings().apiKey === 'embed-key');
const withLogin = new URL('http://127.0.0.1:1/v1');
withLogin.username = 'user';
withLogin.password = 'pw';
check('logs show no keys or logins', !emb.describeEmbeddings().includes('embed-key') && emb.safeUrl(withLogin.toString()) === 'http://127.0.0.1:1/v1');
setEnv({});
let threw = '';
try {
  await emb.embed(['x']);
} catch (err) {
  threw = err.message;
}
check('embedding without a configuration says what to set', /OPENAI_API_KEY/.test(threw) && /KAIROS_EMBED_BASE_URL/.test(threw));
{
  rag.store.add([
    { id: 'Old 2020 - A::0', source: 'Old 2020 - A', sourceType: 'reading', text: 'from the old model', embedding: [1, 0, 0, 0] },
    { id: 'New 2024 - B::0', source: 'New 2024 - B', sourceType: 'reading', text: 'from the new model', embedding: [1, 0] },
  ]);
  const found = rag.store.query([1, 0], 5);
  check('passages embedded by another model are left out of searches', found.length === 1 && found[0].source === 'New 2024 - B', JSON.stringify(found.map((c) => c.source)));
}

finish('model provider');
