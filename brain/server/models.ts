/**
 * Model choices, in one place. Each can be overridden from the environment.
 *
 * - FAST_MODEL: quick judgments on every turn (sense-making, call-on classifier, critic).
 * - SPEECH_MODEL: everything Kairos says aloud (drafted contributions and direct answers).
 * - GENERAL_MODEL: offline work (distilling readings and transcripts, extracting
 *   past-class moments) and the legacy paper endpoint.
 *
 * KAIROS_LLM_MODEL names one model for every role whose own variable isn't set,
 * which is the usual setup with another provider (llm.ts).
 */

import path from 'node:path';
import dotenv from 'dotenv';
import type Anthropic from '@anthropic-ai/sdk';

// Read .env here too: ES modules evaluate imports before index.ts runs its own dotenv.config().
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

/** A setting from the environment; empty counts as unset. */
const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const ONE_MODEL = env('KAIROS_LLM_MODEL');

export const FAST_MODEL = env('ANTHROPIC_CHECK_MODEL') ?? ONE_MODEL ?? 'claude-haiku-5-5';
export const SPEECH_MODEL = env('KAIROS_DRAFTING_MODEL') ?? ONE_MODEL ?? 'claude-opus-5-5';
export const GENERAL_MODEL = env('ANTHROPIC_MODEL') ?? ONE_MODEL ?? 'claude-sonnet-5-5';
export const DISTILL_MODEL = env('ANTHROPIC_DISTILL_MODEL') ?? GENERAL_MODEL;

type ReplyOptions = Pick<Anthropic.MessageCreateParamsNonStreaming, 'max_tokens' | 'thinking' | 'output_config'>;

/** Thinking tokens count against max_tokens, so Opus gets this much on top of the reply. */
const OPUS_THINKING_ROOM = 2048;
const OPUS_EFFORT = (process.env.KAIROS_OPUS_EFFORT ?? 'low') as NonNullable<Anthropic.OutputConfig['effort']>;

/**
 * max_tokens and thinking settings for a reply of up to `replyTokens`. The 5.5
 * models reject `temperature`, and left to themselves they may spend the whole
 * budget thinking and return no text. Haiku and Sonnet 5.5 can skip thinking
 * (each spells it differently); Opus 5.5 always thinks, so it gets an effort
 * level (KAIROS_OPUS_EFFORT, default low) and room for the thinking.
 */
export function replyOptions(model: string, replyTokens: number): ReplyOptions {
  if (model.startsWith('claude-opus-5-5')) {
    return {
      max_tokens: replyTokens + OPUS_THINKING_ROOM,
      thinking: { type: 'adaptive' },
      output_config: { effort: OPUS_EFFORT },
    };
  }
  if (model.startsWith('claude-sonnet-5-5')) {
    // The SDK's types predate `between_tools`.
    return { max_tokens: replyTokens, thinking: { type: 'between_tools' } as unknown as Anthropic.ThinkingConfigParam };
  }
  if (model.startsWith('claude-haiku-5-5')) {
    return { max_tokens: replyTokens, thinking: { type: 'disabled' } };
  }
  return { max_tokens: replyTokens };
}
