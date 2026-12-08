/**
 * Language models from Anthropic (the default) or any server with an
 * OpenAI-compatible Chat Completions endpoint (OpenAI, Ollama, LM Studio, vLLM,
 * llama.cpp's server), behind the one call shape the brain already uses:
 *
 *   const client = createLlmClient();               // null when none is configured
 *   const reply = await client.messages.create(
 *     { model, ...replyOptions(model, 200), system, messages: [{ role: 'user', content }] },
 *     { signal },
 *   );
 *   reply.content   // [{ type: 'text', text }]
 *
 * KAIROS_LLM_PROVIDER=anthropic (default): the Anthropic SDK with ANTHROPIC_API_KEY.
 * KAIROS_LLM_PROVIDER=openai: {KAIROS_LLM_BASE_URL}/chat/completions, with
 *   KAIROS_LLM_API_KEY if the server needs one. For OpenAI's own API the base URL
 *   can be left out and OPENAI_API_KEY used; that key is never sent anywhere else.
 *   Anthropic-only options (thinking, effort) are dropped, and reasoning a model
 *   writes in <think> tags is taken out of its reply.
 * Model names come from the per-role variables in models.ts.
 */

import path from 'node:path';
import dotenv from 'dotenv';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { embeddingSettings, isLocalUrl, isOpenAIUrl, safeUrl, warnOnce } from './embeddings.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

export type LlmProvider = 'anthropic' | 'openai';
const OPENAI_BASE_URL = 'https://api.openai.com/v1';

/** Read when used, since scripts load .env after their imports run. */
export function llmProvider(): LlmProvider {
  const raw = (process.env.KAIROS_LLM_PROVIDER ?? '').trim().toLowerCase();
  if (!raw || raw === 'anthropic') return 'anthropic';
  if (raw === 'openai' || raw === 'openai-compatible') return 'openai';
  warnOnce(`llm-provider:${raw}`, `[LLM] KAIROS_LLM_PROVIDER=${raw} isn't "anthropic" or "openai"; using anthropic.`);
  return 'anthropic';
}

export interface OpenAICompatibleSettings {
  baseURL: string;
  apiKey: string;
  /** A server of your own was given, or a key for OpenAI's API. */
  configured: boolean;
}

export function openAICompatibleSettings(): OpenAICompatibleSettings {
  const given = process.env.KAIROS_LLM_BASE_URL?.trim().replace(/\/+$/, '') || '';
  const baseURL = given || OPENAI_BASE_URL;
  const ownKey = process.env.KAIROS_LLM_API_KEY?.trim() || '';
  const apiKey = ownKey || (isOpenAIUrl(baseURL) ? process.env.OPENAI_API_KEY?.trim() || '' : '');
  return { baseURL, apiKey, configured: Boolean(given) || Boolean(apiKey) };
}

/** Whether Kairos can call a language model at all. Without one it passes on everything. */
export function isLlmConfigured(): boolean {
  return llmProvider() === 'anthropic'
    ? Boolean(process.env.ANTHROPIC_API_KEY?.trim())
    : openAICompatibleSettings().configured;
}

let cached: { key: string; client: Anthropic } | null = null;

/**
 * The client for the configured provider, or null when none is configured. The
 * OpenAI-compatible one implements the part of the Anthropic client that Kairos
 * calls (`messages.create`, and `messages.stream` for the legacy REST endpoints),
 * so it is typed as one.
 */
export function createLlmClient(): Anthropic | null {
  if (llmProvider() === 'anthropic') {
    const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) return null;
    const key = `anthropic\n${apiKey}`;
    if (cached?.key !== key) cached = { key, client: new Anthropic({ apiKey }) };
    return cached.client;
  }
  const s = openAICompatibleSettings();
  if (!s.configured) return null;
  const key = `openai\n${s.baseURL}\n${s.apiKey}`;
  if (cached?.key !== key) cached = { key, client: new OpenAICompatibleClient(s) as unknown as Anthropic };
  return cached.client;
}

/** One line on where the language models are, without keys. */
export function describeLlm(): string {
  if (llmProvider() === 'anthropic') {
    return isLlmConfigured()
      ? 'language models: Anthropic'
      : 'language models: none (set ANTHROPIC_API_KEY, or KAIROS_LLM_PROVIDER=openai and KAIROS_LLM_BASE_URL)';
  }
  const s = openAICompatibleSettings();
  return s.configured
    ? `language models: OpenAI-compatible server at ${safeUrl(s.baseURL)}`
    : 'language models: none (KAIROS_LLM_PROVIDER=openai needs KAIROS_LLM_BASE_URL, or a key for OpenAI)';
}

/** Settings that will make every call fail, said once at boot. */
export function llmWarnings(models: string[]): string[] {
  const warnings: string[] = [];
  if (llmProvider() === 'openai' && models.some((m) => m.startsWith('claude-'))) {
    warnings.push(
      '[LLM] KAIROS_LLM_PROVIDER=openai, but some model names are still the Claude defaults. Set KAIROS_LLM_MODEL ' +
      '(one model for everything), or ANTHROPIC_CHECK_MODEL, KAIROS_DRAFTING_MODEL and ANTHROPIC_MODEL.',
    );
  }
  const e = embeddingSettings();
  if (e.baseURL && !isOpenAIUrl(e.baseURL) && !process.env.KAIROS_EMBED_MODEL?.trim()) {
    warnings.push(`[Embeddings] KAIROS_EMBED_BASE_URL is set but KAIROS_EMBED_MODEL isn't; asking it for ${e.model}.`);
  }
  return warnings;
}

// ── What Kairos may say about where people's words go ────────────

/** Replacements for the default lines in prompts.ts's aboutKairos, when they'd be wrong. */
export interface AboutServices {
  models: string;
  speech: string;
  sentTo: string;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'another computer';
  }
}

/** Who gets the text, for an OpenAI-compatible base URL. */
function destination(url: string, local: string): string {
  if (isOpenAIUrl(url)) return 'OpenAI';
  if (isLocalUrl(url)) return local;
  return `the server at ${hostOf(url)}`;
}

/**
 * How this session's models, speech recognition and reading search actually run,
 * or undefined in the default setup (Anthropic, AssemblyAI, OpenAI embeddings),
 * where the prompt's own lines are right.
 */
export function describeServices(asr: 'server' | 'client', modelNames: string[]): AboutServices | undefined {
  const provider = llmProvider();
  const embed = embeddingSettings();
  const serverAsr = (process.env.KAIROS_ASR ?? '').trim().toLowerCase() !== 'none';
  if (provider === 'anthropic' && !embed.baseURL && asr === 'server' && serverAsr) return undefined;

  const names = [...new Set(modelNames)].join(' and ');
  let models = 'Claude models from Anthropic';
  let modelsTo = 'Anthropic';
  if (provider === 'openai') {
    const url = openAICompatibleSettings().baseURL;
    if (isOpenAIUrl(url)) models = `OpenAI models (${names})`;
    else if (isLocalUrl(url)) models = `language models (${names}) running on a server on this computer`;
    else models = `language models (${names}) from the server at ${hostOf(url)}`;
    modelsTo = destination(url, 'a model server on this computer');
  }
  const speech = asr === 'client'
    ? 'The device in the room turns what people say into text before it reaches you'
    : serverAsr
      ? 'A speech-to-text service (AssemblyAI) turns what people say into text'
      : 'Nothing here turns speech into text, so what people say reaches you only as text someone types in';
  let sentTo = `What people say is sent to ${modelsTo}, so you can decide whether and what to say`;
  if (embed.configured) {
    sentTo += `, and to ${embed.baseURL ? destination(embed.baseURL, 'a server on this computer') : 'OpenAI'}, to find related passages in the readings`;
  }
  return { models, speech, sentTo: `${sentTo}.` };
}

// ── Replies ───────────────────────────────────────────────────────

const REASONING_BLOCK = /<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi;
/** Reasoning whose opening tag the server left out. */
const LONE_CLOSE = /^[\s\S]*?<\/(?:think|thinking|reasoning)>/i;
/** Reasoning cut off by the token limit: nothing to say yet. */
const UNCLOSED = /<(?:think|thinking|reasoning)>[\s\S]*$/i;

/** A reply without the reasoning some models write in <think> tags before it. */
export function stripReasoning(text: string): string {
  return text.replace(REASONING_BLOCK, '').replace(LONE_CLOSE, '').replace(UNCLOSED, '').trim();
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The first balanced {...} or [...] starting at `start`, minding strings. */
function balancedFrom(text: string, start: number): string | null {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === open) depth += 1;
    else if (c === close && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/**
 * The JSON in a model's reply, without reasoning, code fences or a sentence
 * around it. Returns the cleaned reply as it is when no JSON can be found in it.
 */
export function extractJson(text: string): string {
  const t = stripReasoning(text);
  const fenced = t.match(/```[a-z]*\s*([\s\S]*?)```/i);
  const inner = (fenced ? fenced[1] : t).trim();
  if (parses(inner)) return inner;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] !== '{' && inner[i] !== '[') continue;
    const candidate = balancedFrom(inner, i);
    if (candidate && parses(candidate)) return candidate;
  }
  return inner;
}

// ── The OpenAI-compatible client ─────────────────────────────────

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  max_tokens: number;
  temperature?: number;
  top_p?: number;
  stop?: string[];
}

/** Text from an Anthropic-style content value (a string, or blocks of which only text is kept). */
function textOf(content: unknown): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content as Array<{ type?: unknown; text?: unknown }>) {
    if (block?.type === 'text') parts.push(String(block.text ?? ''));
    else {
      warnOnce(
        `llm-block:${String(block?.type)}`,
        `[LLM] ${String(block?.type)} blocks can't go to an OpenAI-compatible server; sending the text only.`,
      );
    }
  }
  return parts.join('\n\n');
}

/** Chat Completions messages for an Anthropic-style request: the system prompt first, then the turns. */
export function toChatRequest(body: Anthropic.MessageCreateParamsNonStreaming): ChatRequest {
  const messages: ChatMessage[] = [];
  const system = textOf(body.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const m of body.messages) messages.push({ role: m.role, content: textOf(m.content) });
  // `thinking`, `output_config` (effort), `metadata` and tools are Anthropic's own: left out.
  const request: ChatRequest = { model: body.model, messages, max_tokens: body.max_tokens };
  if (typeof body.temperature === 'number') request.temperature = body.temperature;
  if (typeof body.top_p === 'number') request.top_p = body.top_p;
  if (body.stop_sequences?.length) request.stop = body.stop_sequences.slice(0, 4);
  return request;
}

function replyText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part: { text?: unknown }) => (typeof part?.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

function stopReason(finish: string | null | undefined): Anthropic.StopReason | null {
  switch (finish) {
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    default:
      return finish ? 'end_turn' : null;
  }
}

/** OpenAI's reasoning models take max_completion_tokens and refuse max_tokens. */
function wantsCompletionTokens(err: unknown): boolean {
  return err instanceof OpenAI.APIError && err.status === 400 && /max_completion_tokens/.test(String(err.message));
}

export interface OpenAICompatibleOptions {
  baseURL: string;
  apiKey: string;
  /** Instead of the global fetch (tests). */
  fetch?: typeof fetch;
}

type CreateBody = Anthropic.MessageCreateParamsNonStreaming;
type CreateOptions = { signal?: AbortSignal | null };

export class OpenAICompatibleClient {
  readonly messages: {
    create: (body: CreateBody, options?: CreateOptions) => Promise<Anthropic.Message>;
    stream: (body: CreateBody, options?: CreateOptions) => AsyncIterable<Record<string, unknown>>;
  };
  private readonly openai: OpenAI;
  /** Models that refused max_tokens. */
  private readonly completionTokenModels = new Set<string>();

  constructor(opts: OpenAICompatibleOptions) {
    this.openai = new OpenAI({
      // Local servers take no key, but the SDK wants one to send.
      apiKey: opts.apiKey || 'none',
      baseURL: opts.baseURL,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    this.messages = {
      create: (body, options) => this.create(body, options),
      stream: (body, options) => this.stream(body, options),
    };
  }

  private async complete(request: ChatRequest, signal?: AbortSignal | null): Promise<OpenAI.Chat.Completions.ChatCompletion> {
    const send = (completionTokens: boolean) => {
      const { max_tokens, ...rest } = request;
      const body = completionTokens ? { ...rest, max_completion_tokens: max_tokens } : request;
      return this.openai.chat.completions.create(
        { ...body, stream: false } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
        signal ? { signal } : undefined,
      );
    };
    if (this.completionTokenModels.has(request.model)) return send(true);
    try {
      return await send(false);
    } catch (err) {
      if (!wantsCompletionTokens(err)) throw err;
      this.completionTokenModels.add(request.model);
      return send(true);
    }
  }

  private async create(body: CreateBody, options?: CreateOptions): Promise<Anthropic.Message> {
    const completion = await this.complete(toChatRequest(body), options?.signal);
    const choice = completion.choices?.[0];
    const text = stripReasoning(replyText(choice?.message?.content));
    return {
      id: completion.id || 'chat-completion',
      type: 'message',
      role: 'assistant',
      model: completion.model || body.model,
      container: null,
      content: [{ type: 'text', text, citations: null }],
      stop_reason: stopReason(choice?.finish_reason),
      stop_sequence: null,
      usage: {
        input_tokens: completion.usage?.prompt_tokens ?? 0,
        output_tokens: completion.usage?.completion_tokens ?? 0,
        cache_creation: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        inference_geo: null,
        server_tool_use: null,
        service_tier: null,
      },
    } as unknown as Anthropic.Message;
  }

  /** The reply as one piece, in the events the legacy streaming endpoints read. */
  private stream(body: CreateBody, options?: CreateOptions): AsyncIterable<Record<string, unknown>> {
    const create = () => this.create(body, options);
    return {
      async *[Symbol.asyncIterator]() {
        const message = await create();
        const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
        yield { type: 'message_start', message: { usage: { input_tokens: message.usage.input_tokens } } };
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
        yield { type: 'message_delta', delta: { stop_reason: message.stop_reason }, usage: { output_tokens: message.usage.output_tokens } };
        yield { type: 'message_stop' };
      },
    };
  }
}
