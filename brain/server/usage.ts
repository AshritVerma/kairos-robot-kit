/**
 * What a session used: language-model calls and tokens by model, and the
 * characters sent to the voice service. A session counts as it goes
 * (`UsageMeter`), a recorded run keeps the counts (`_usage` events), and the
 * after-class report adds them up and, given prices, estimates the cost.
 *
 * The kit ships no prices, because they change. Give your own, in US dollars
 * per million tokens in and out (the numbers here are placeholders):
 *
 *   KAIROS_MODEL_PRICES="my-fast-model=0.40/2.00, my-speech-model=4.00/20.00"
 *   npm run report -- <run> --prices "my-fast-model=0.40/2.00, my-speech-model=4.00/20.00"
 */

import type Anthropic from '@anthropic-ai/sdk';

export interface ModelUse {
  calls: number;
  input_tokens: number;
  output_tokens: number;
}

export type UsageByModel = Record<string, ModelUse>;

/** A count of at least zero from whatever a provider sent. */
function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * One call's tokens from a reply's `usage`. Input a provider read from or wrote
 * to its cache is input all the same, so it is counted with the rest.
 */
export function useOf(usage: unknown): ModelUse {
  const u = (usage && typeof usage === 'object' ? usage : {}) as Record<string, unknown>;
  return {
    calls: 1,
    input_tokens: count(u.input_tokens) + count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens),
    output_tokens: count(u.output_tokens),
  };
}

/** `more` added into `into`, model by model. Returns `into`. */
export function addUse(into: UsageByModel, more: unknown): UsageByModel {
  if (!more || typeof more !== 'object') return into;
  for (const [model, raw] of Object.entries(more as Record<string, unknown>)) {
    if (!model || !raw || typeof raw !== 'object') continue;
    const use = raw as Record<string, unknown>;
    const sum = (into[model] ??= { calls: 0, input_tokens: 0, output_tokens: 0 });
    sum.calls += count(use.calls);
    sum.input_tokens += count(use.input_tokens);
    sum.output_tokens += count(use.output_tokens);
  }
  return into;
}

/** Calls and tokens by model, counted as they happen. */
export class UsageMeter {
  private readonly models: UsageByModel = {};
  /** Characters sent to the voice service. */
  voiceCharacters = 0;

  /** Count one reply. Returns what it added. */
  add(model: string, usage: unknown): ModelUse {
    const use = useOf(usage);
    addUse(this.models, { [model || 'unknown']: use });
    return use;
  }

  get empty(): boolean {
    return Object.keys(this.models).length === 0 && this.voiceCharacters === 0;
  }

  /** A copy of the counts so far. */
  snapshot(): UsageByModel {
    return addUse({}, this.models);
  }
}

/** Totals over every model. */
export function totalUse(usage: UsageByModel): ModelUse {
  const total: ModelUse = { calls: 0, input_tokens: 0, output_tokens: 0 };
  for (const use of Object.values(usage)) {
    total.calls += use.calls;
    total.input_tokens += use.input_tokens;
    total.output_tokens += use.output_tokens;
  }
  return total;
}

const number = (n: number): string => n.toLocaleString('en-US');

/** "312 calls, 1,204,113 tokens in, 18,220 out" */
export function describeModelUse(use: ModelUse): string {
  return `${number(use.calls)} ${use.calls === 1 ? 'call' : 'calls'}, ${number(use.input_tokens)} tokens in, ${number(use.output_tokens)} out`;
}

/** One line for a log: each model and what it used, the busiest first. */
export function describeUse(usage: UsageByModel): string {
  return Object.entries(usage)
    .sort((a, b) => b[1].input_tokens + b[1].output_tokens - (a[1].input_tokens + a[1].output_tokens))
    .map(([model, use]) => `${model}: ${describeModelUse(use)}`)
    .join('; ');
}

/**
 * The same client, with every reply's tokens reported to `onUse` under the model
 * that was asked for (the name in your settings, which is also the name prices
 * are given under). Calls that fail report nothing.
 */
export function meteredClient(client: Anthropic | null, onUse: (model: string, usage: unknown) => void): Anthropic | null {
  if (!client) return null;
  const inner = client.messages;
  const messages = {
    create: async (body: { model: string }, options?: unknown) => {
      const reply = await (inner.create as (b: unknown, o?: unknown) => Promise<{ usage?: unknown }>)(body, options);
      try {
        onUse(body.model, reply?.usage);
      } catch {
        // Counting must never cost a reply.
      }
      return reply;
    },
    stream: (body: unknown, options?: unknown) => (inner.stream as (b: unknown, o?: unknown) => unknown)(body, options),
  };
  return { messages } as unknown as Anthropic;
}

// ── Prices ──────────────────────────────────────────────────────────────

/** US dollars per million tokens. */
export interface Price {
  input: number;
  output: number;
}

export type Prices = Record<string, Price>;

/**
 * Prices from text like "my-fast-model=0.40/2.00, my-speech-model=4.00/20.00": for each
 * model, dollars per million tokens in, a slash, dollars per million tokens out.
 * `problems` lists the entries that could not be read.
 */
export function parsePrices(text: string | undefined | null): { prices: Prices; problems: string[] } {
  const prices: Prices = {};
  const problems: string[] = [];
  for (const entry of (text ?? '').split(/[,;\n]/)) {
    const item = entry.trim();
    if (!item) continue;
    const m = item.match(/^(.+?)\s*=\s*\$?\s*([0-9]*\.?[0-9]+)\s*\/\s*\$?\s*([0-9]*\.?[0-9]+)$/);
    if (!m) {
      problems.push(item);
      continue;
    }
    prices[m[1].trim()] = { input: Number(m[2]), output: Number(m[3]) };
  }
  return { prices, problems };
}

export interface CostEstimate {
  /** US dollars, over the models that have a price. */
  dollars: number;
  /** Models that were used and have a price. */
  priced: string[];
  /** Models that were used and have none: their cost is not in `dollars`. */
  unpriced: string[];
}

/** What the language models cost at these prices; null when no model that was used has a price. */
export function estimateCost(usage: UsageByModel, prices: Prices): CostEstimate | null {
  const estimate: CostEstimate = { dollars: 0, priced: [], unpriced: [] };
  for (const [model, use] of Object.entries(usage)) {
    const price = prices[model];
    if (!price) {
      estimate.unpriced.push(model);
      continue;
    }
    estimate.priced.push(model);
    estimate.dollars += (use.input_tokens / 1e6) * price.input + (use.output_tokens / 1e6) * price.output;
  }
  return estimate.priced.length ? estimate : null;
}

/** "$1.47", or "less than $0.01". */
export function dollars(amount: number): string {
  return amount > 0 && amount < 0.005 ? 'less than $0.01' : `$${amount.toFixed(2)}`;
}
