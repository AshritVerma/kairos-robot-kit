// A minimal chat client for the judge and the simulated seminar: the Anthropic
// Messages API or any OpenAI-compatible chat-completions API, over fetch.
//
//   provider anthropic: ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL (default https://api.anthropic.com)
//   provider openai:    OPENAI_API_KEY, OPENAI_BASE_URL (default https://api.openai.com/v1)
// Keys missing from the environment are read from brain/.env if it exists.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { REPO_DIR, sleep } from './common.mjs';

const ENV_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'];

function fromDotEnv(name) {
  const file = path.join(REPO_DIR, 'brain', '.env');
  if (!ENV_KEYS.includes(name) || !existsSync(file)) return undefined;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && m[1] === name) return m[2].replace(/^["']|["']$/g, '') || undefined;
  }
  return undefined;
}

const env = (name) => process.env[name] || fromDotEnv(name);

export const DEFAULT_MODELS = { anthropic: 'claude-sonnet-5-5', openai: 'gpt-4o-mini' };

/** Request settings the 5.5 models need so they answer in text (as in brain/server/models.ts). */
function anthropicOptions(model, replyTokens) {
  if (model.startsWith('claude-opus-5-5')) return { max_tokens: replyTokens + 2048, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } };
  if (model.startsWith('claude-sonnet-5-5')) return { max_tokens: replyTokens, thinking: { type: 'between_tools' } };
  if (model.startsWith('claude-haiku-5-5')) return { max_tokens: replyTokens, thinking: { type: 'disabled' } };
  return { max_tokens: replyTokens };
}

/**
 * Make a chat client. opts: provider ('anthropic' | 'openai'), model, baseUrl, apiKey, maxTokens.
 * client.complete(system, user) resolves to the reply text.
 */
export function makeClient(opts = {}) {
  const provider = opts.provider ?? 'anthropic';
  if (!['anthropic', 'openai'].includes(provider)) throw new Error(`unknown provider ${provider} (anthropic or openai)`);
  const model = opts.model ?? DEFAULT_MODELS[provider];
  const apiKey = opts.apiKey ?? (provider === 'anthropic' ? env('ANTHROPIC_API_KEY') : env('OPENAI_API_KEY'));
  const baseUrl = (opts.baseUrl ?? (provider === 'anthropic' ? env('ANTHROPIC_BASE_URL') ?? 'https://api.anthropic.com' : env('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1')).replace(/\/+$/, '');
  if (!apiKey) throw new Error(`${provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'} is not set`);
  const maxTokens = opts.maxTokens ?? 400;

  async function once(system, user) {
    if (provider === 'anthropic') {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, ...anthropicOptions(model, maxTokens), system, messages: [{ role: 'user', content: user }] }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`), { status: res.status });
      return (body.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
    }
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`), { status: res.status });
    return String(body.choices?.[0]?.message?.content ?? '').trim();
  }

  return {
    provider,
    model,
    async complete(system, user) {
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const text = await once(system, user);
          if (text) return text;
          lastErr = new Error('empty reply');
        } catch (err) {
          lastErr = err;
          if (err.status && err.status < 500 && err.status !== 429) break;
        }
        await sleep(500 * 2 ** attempt);
      }
      throw lastErr;
    },
  };
}

/** The first JSON object in a reply. */
export function parseJsonReply(text) {
  const s = String(text ?? '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
}
