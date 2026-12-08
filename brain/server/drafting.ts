/**
 * Loop 3 — Drafting.
 *
 * Generates Kairos's actual spoken contribution given a thread. Uses
 * the speech model (Opus, the biggest) because the answer must be terse,
 * witty, and land within MAX_WORDS (prompts.ts).
 *
 * Mirrors `an earlier prototype:backend/drafting.py`. Supports both fresh
 * drafts and "evolution" drafts that revise a prior draft when the
 * conversation has shifted slightly.
 */

import Anthropic from '@anthropic-ai/sdk';
import { retrieveContext, isRagPopulated } from './rag.js';
import {
  draftingUserFresh,
  draftingUserEvolution,
  buildDraftingSystem,
  resolveCourseContext,
  speechOptionsFor,
} from './prompts.js';
import { retrieveMoments, isMomentIndexPopulated } from './momentIndex.js';
import { parseAndVerifyQuotes, stripQuoteMarkup, buildSpeakerCorpus } from './quotes.js';
import { SPEECH_MODEL, replyOptions } from './models.js';
import type { SessionState, Thread, Draft, DraftQuote } from './state.js';

const FALLBACK_DRAFT_TEXT = "I had something to say, but I've lost the thread.";

/** Render the trigger ref for the prompt. Empty string when the thread
 *  has no trigger metadata (cold call without recent utterances). */
function formatTriggerBlock(thread: Thread): string {
  const t = thread.trigger;
  if (!t) return '';
  const speakers = t.speakers.length > 0 ? t.speakers.join(' + ') : '(unattributed)';
  return `Trigger speaker(s): ${speakers}\nTrigger snippet: "${t.snippet}"`;
}

export interface DraftRequest {
  thread: Thread;
  previousDraft?: string;
  /** If supplied, the draft is treated as a critic-driven revision: the
   *  user message embeds the critic's "REVISE: <reason>" verdict and asks
   *  the drafter to fix the specific problem. */
  criticFeedback?: string;
  /** Optional AbortSignal to cancel an in-flight draft when the thread
   *  is updated/replaced. Mirrors the asyncio.cancel() pattern from an earlier prototype. */
  signal?: AbortSignal;
}

export class DraftingService {
  constructor(
    private readonly state: SessionState,
    private readonly anthropic: Anthropic | null,
    private readonly readingsText: () => string,
    private readonly draftingModel = SPEECH_MODEL,
  ) {}

  async draft(req: DraftRequest): Promise<Draft> {
    if (!this.anthropic) {
      return { text: FALLBACK_DRAFT_TEXT, basedOnTranscriptMs: this.elapsedMs() };
    }

    const transcriptText = this.state.recentTranscript(60);

    let ragContext = '';
    if (isRagPopulated()) {
      const query = `${req.thread.hook}\n${req.thread.angle}\n${transcriptText}`.trim();
      try {
        ragContext = await retrieveContext(query);
      } catch (err) {
        console.warn('[Drafting] RAG retrieval failed:', err);
      }
    }
    if (!ragContext) {
      ragContext = '(No retrieved passages — relying on live transcript and readings above.)';
    }

    // Pull verbatim past-class moments scoped to the current thread.
    // The drafter may pick at most one; we cap retrieval at 3 candidates
    // to keep the prompt short and the choice forced.
    const pastMomentsBlock = await this.buildPastMomentsBlock(req.thread, transcriptText);
    const triggerBlock = formatTriggerBlock(req.thread);

    let userMessage: string;
    if (req.previousDraft) {
      userMessage = draftingUserEvolution({
        recent_transcript: transcriptText,
        hook: req.thread.hook,
        angle: req.thread.angle,
        previous_draft_text: req.previousDraft,
        readings_text: this.readingsText(),
        rag_context: ragContext,
        trigger_block: triggerBlock,
        past_moments_block: pastMomentsBlock,
      });
    } else {
      const sourcePassageLine = req.thread.sourcePassage
        ? `Passage you want to use: ${req.thread.sourcePassage}`
        : '';
      userMessage = draftingUserFresh({
        recent_transcript: transcriptText,
        hook: req.thread.hook,
        angle: req.thread.angle,
        source_passage_line: sourcePassageLine,
        readings_text: this.readingsText(),
        rag_context: ragContext,
        trigger_block: triggerBlock,
        past_moments_block: pastMomentsBlock,
      });
    }

    if (req.criticFeedback) {
      // Critic regen path. Tail-append the verdict so the drafter sees the
      // rejected attempt and the specific objection.
      const rejected = req.previousDraft ?? '(see previous attempt above)';
      userMessage += `\n\n## Self-editor feedback\n\nYour previous attempt was rejected because: ${req.criticFeedback}\n\nRejected attempt:\n"${rejected}"\n\nWrite a new contribution that fixes that specific problem. Do not repeat the rejected attempt.`;
    }

    // The session's language and friction moves (docs/conditions.md).
    const systemPrompt = buildDraftingSystem(resolveCourseContext(), req.thread.angle, speechOptionsFor(this.state.settings));
    try {
      const response = await this.anthropic.messages.create(
        {
          model: this.draftingModel,
          ...replyOptions(this.draftingModel, 200),
          system: systemPrompt,
          messages: [{ role: 'user', content: userMessage }],
        },
        req.signal ? { signal: req.signal } : undefined,
      );
      let raw = response.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
        .trim();
      if (raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1);
      else if (raw.startsWith("'") && raw.endsWith("'")) raw = raw.slice(1, -1);

      // Post-process <<q src="...">>...<</q>> blocks. Verified quotes
      // are returned as structured metadata; unverified ones have their
      // wrappers stripped so we never speak the literal markers.
      const { text, quotes, rejected: rejectedQuotes } = this.processQuotes(raw);
      if (rejectedQuotes.length > 0) {
        for (const r of rejectedQuotes) {
          console.warn(`[Drafting] dropped unverifiable quote (src="${r.source}"): ${r.reason}`);
        }
      }
      return {
        text,
        basedOnTranscriptMs: this.elapsedMs(),
        quotes: quotes.length > 0 ? quotes : undefined,
      };
    } catch (err) {
      // AbortError is the expected outcome when sense-making cancels in-flight drafting.
      if (req.signal?.aborted) {
        throw err;
      }
      console.error('[Drafting] error:', err);
      return { text: FALLBACK_DRAFT_TEXT, basedOnTranscriptMs: this.elapsedMs() };
    }
  }

  /** Pull top-3 verbatim past-class moments matching the current thread.
   *  Returns a pre-formatted block ready to drop into the prompt slot. */
  private async buildPastMomentsBlock(thread: Thread, transcriptText: string): Promise<string> {
    if (!isMomentIndexPopulated()) return '';
    const query = [thread.hook, thread.angle, transcriptText].filter(Boolean).join('\n').trim();
    if (!query) return '';
    let moments;
    try {
      moments = await retrieveMoments(query, 3);
    } catch (err) {
      console.warn('[Drafting] retrieveMoments failed:', err);
      return '';
    }
    if (moments.length === 0) return '';
    return moments
      .map((m, i) => `${i + 1}. [${m.classDate} class] "${m.verbatim}"\n   (gist: ${m.gloss})`)
      .join('\n\n');
  }

  /** Verify any <<q>> blocks against the moment index + recent live
   *  transcript. Falls back to plain markup-stripping when the moment
   *  index is empty (degraded mode). */
  private processQuotes(raw: string): { text: string; quotes: DraftQuote[]; rejected: Array<{ source: string; verbatim: string; reason: string }> } {
    const speakerCorpus = buildSpeakerCorpus(this.state.utterances, this.state.startedAt, 600);
    if (!isMomentIndexPopulated() && speakerCorpus.size === 0) {
      return { text: stripQuoteMarkup(raw), quotes: [], rejected: [] };
    }
    return parseAndVerifyQuotes(raw, { speakerCorpus });
  }

  private elapsedMs(): number {
    return Date.now() - this.state.startedAt;
  }
}
