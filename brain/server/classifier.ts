/**
 * Loop 4 — Mode classifier + direct-question answering.
 *
 * When a student calls on Kairos (button press or wake word), we have ~500ms
 * to decide whether they want a provocation (Kairos speaks its own current
 * thought) or a direct factual answer.
 *
 * Mirrors `an earlier prototype:backend/classifier.py`:
 * - classifyCallOn(): fast model (Haiku), max_tokens=10, returns 'provocation' | 'direct_question'.
 * - answerDirectQuestion(): speech model (Opus), max_tokens=200, RAG-enriched, returns the
 *   spoken answer text.
 */

import Anthropic from '@anthropic-ai/sdk';
import { retrieveForRequest, isRagPopulated } from './rag.js';
import {
  modeClassifierUser,
  MODE_CLASSIFIER_SYSTEM,
  directQuestionUser,
  buildDirectQuestionSystem,
  resolveCourseContext,
  type AboutSession,
} from './prompts.js';
import { FAST_MODEL, replyOptions } from './models.js';

const CLASSIFIER_MODEL = FAST_MODEL;

export type CallOnMode = 'provocation' | 'direct_question';

export async function classifyCallOn(
  anthropic: Anthropic | null,
  recentTranscriptTail: string,
  signal?: AbortSignal,
): Promise<CallOnMode> {
  if (!anthropic) return 'provocation';
  if (signal?.aborted) return 'provocation';
  try {
    const response = await anthropic.messages.create(
      {
        model: CLASSIFIER_MODEL,
        ...replyOptions(CLASSIFIER_MODEL, 10),
        system: MODE_CLASSIFIER_SYSTEM,
        messages: [{ role: 'user', content: modeClassifierUser(recentTranscriptTail) }],
      },
      signal ? { signal } : undefined,
    );
    const text = response.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')
      .trim()
      .toLowerCase();
    if (text.includes('direct_question') || text.includes('direct question')) return 'direct_question';
    return 'provocation';
  } catch (err) {
    if (signal?.aborted) return 'provocation';
    console.warn('[Classifier] error, defaulting to provocation:', err);
    return 'provocation';
  }
}

export interface AnswerDirectQuestionOpts {
  questionText: string;
  /** The request alone (what people said since Kairos last spoke), to find passages for it first. */
  request?: string;
  recentTranscript: string;
  readingsText: string;
  draftingModel: string;
  /** What Kairos may say about itself in this session. */
  about?: AboutSession;
  signal?: AbortSignal;
}

export async function answerDirectQuestion(
  anthropic: Anthropic | null,
  opts: AnswerDirectQuestionOpts,
): Promise<string> {
  if (!anthropic) return "I'm not sure right now.";
  if (opts.signal?.aborted) return '';

  let ragContext = '';
  if (isRagPopulated()) {
    try {
      ragContext = await retrieveForRequest(
        opts.request ?? opts.questionText,
        `${opts.questionText}\n${opts.recentTranscript}`.trim(),
      );
    } catch (err) {
      console.warn('[Classifier] RAG retrieval failed:', err);
    }
  }
  if (!ragContext) {
    ragContext = '(No retrieved passages — answer from general knowledge.)';
  }
  if (opts.signal?.aborted) return '';

  try {
    // One retry, with more room, if the model returns no text at all; the
    // fallback line below is a last resort, not an answer.
    let text = '';
    for (const replyTokens of [200, 500]) {
      const response = await anthropic.messages.create(
        {
          model: opts.draftingModel,
          ...replyOptions(opts.draftingModel, replyTokens),
          system: buildDirectQuestionSystem(resolveCourseContext(), opts.about),
          messages: [
            {
              role: 'user',
              content: directQuestionUser({
                question_text: opts.questionText,
                recent_transcript: opts.recentTranscript,
                readings_text: opts.readingsText,
                rag_context: ragContext,
              }),
            },
          ],
        },
        opts.signal ? { signal: opts.signal } : undefined,
      );
      text = response.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
        .trim();
      if (text) break;
      if (opts.signal?.aborted) return '';
      console.warn(
        `[Classifier] direct answer came back empty (stop_reason=${response.stop_reason}, reply tokens=${replyTokens})${replyTokens < 500 ? '; retrying' : ''}`,
      );
    }
    if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
    else if (text.startsWith("'") && text.endsWith("'")) text = text.slice(1, -1);
    return text || "I'm not sure right now.";
  } catch (err) {
    if (opts.signal?.aborted) return '';
    console.error('[Classifier] direct-question error:', err);
    return "I'm not sure right now.";
  }
}
