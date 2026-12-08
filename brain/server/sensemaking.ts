/**
 * Loop 2 — Sense-making.
 *
 * Triggered after each finalized utterance. Calls Claude Haiku with a
 * strict-JSON prompt to decide one of: pass / raise / update / replace.
 *
 * Mirrors `an earlier prototype:backend/sensemaking.py`. Single-flight via
 * a per-session queue: if a call is in flight, the latest utterance is
 * stashed as `pending`; older queued utterances are dropped (freshness
 * over completeness).
 */

import Anthropic from '@anthropic-ai/sdk';
import { retrieveContext, isRagPopulated } from './rag.js';
import { sensemakingUser, buildSensemakingSystem, resolveCourseContext } from './prompts.js';
import { FAST_MODEL, replyOptions } from './models.js';
import type { SessionState, SenseMakingResult, TriggerRef, Utterance } from './state.js';

// Per-session condition settings (docs/conditions.md).
import { heldThreadNote, senseOptionsFor } from './prompts.js';

/** Build a numbered transcript window for the sense-making prompt and
 *  return the parallel index→utterance map so the caller can resolve
 *  trigger indices back to ids/speakers.
 *
 *  Lines look like `[N] Speaker: text`, where N is 1-based. We always
 *  include the utterance that just finalized as the last line (it might
 *  have already been pushed into state.utterances by the broadcast path,
 *  so we dedupe by id).
 */
export function buildNumberedTranscript(
  state: SessionState,
  trailing: Utterance,
  windowSeconds = 90,
): { text: string; mapping: Utterance[] } {
  const window = state.recentUtterances(windowSeconds);
  const haveTrailing = window.some((u) => u.id === trailing.id);
  const mapping = haveTrailing ? window : [...window, trailing];
  if (mapping.length === 0) {
    return { text: `[1] ${trailing.speaker}: ${trailing.text}`, mapping: [trailing] };
  }
  const lines = mapping.map((u, i) => `[${i + 1}] ${u.speaker}: ${u.text}`);
  return { text: lines.join('\n'), mapping };
}

/** Map sense-making's `triggerIndices` (1-based, into the prompt window)
 *  back to a TriggerRef the rest of the pipeline can consume. Falls back
 *  to a single-trigger ref pointing at the just-finalized utterance when
 *  the model returns no indices but the action is non-pass. */
export function buildTriggerRef(
  indices: number[],
  mapping: Utterance[],
  fallback: Utterance,
): TriggerRef {
  const valid: Utterance[] = [];
  for (const i of indices) {
    if (!Number.isInteger(i) || i < 1 || i > mapping.length) continue;
    const u = mapping[i - 1];
    if (u && !valid.some((v) => v.id === u.id)) valid.push(u);
  }
  if (valid.length === 0) valid.push(fallback);
  const ids = valid.map((u) => u.id);
  const speakers: string[] = [];
  for (const u of valid) {
    if (!speakers.includes(u.speaker)) speakers.push(u.speaker);
  }
  const primary = valid[0];
  const snippet = primary.text.length <= 90 ? primary.text : primary.text.slice(0, 87) + '…';
  return { utteranceIds: ids, speakers, snippet };
}

const SENSEMAKING_MODEL = FAST_MODEL;

/** Default minimum self-reported confidence required to actually
 *  raise/update/replace. Below this, the action is downgraded to "pass". */
export const DEFAULT_RAISE_THRESHOLD = 0.65;

/** Resolve the *baseline* raise threshold from env, falling back to the
 *  default. Session-scoped drift overrides are applied by the caller (see
 *  `gate()` and the auditor). Exported so the auditor uses the same
 *  starting point when it bumps the threshold up. */
export function resolveBaseRaiseThreshold(): number {
  const raw = process.env.KAIROS_RAISE_THRESHOLD;
  if (!raw) return DEFAULT_RAISE_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_RAISE_THRESHOLD;
  return Math.min(1, Math.max(0, parsed));
}

/** The JSON object in a reply, also when a model puts it in a code fence or a sentence around it. */
export function stripCodeFence(text: string): string {
  let t = text.trim();
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)(?:```|$)/i);
  if (fenced) t = fenced[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) t = t.slice(start, end + 1);
  return t;
}

export class SenseMakingService {
  private inFlight = false;
  private pending: Utterance | null = null;

  constructor(
    private readonly state: SessionState,
    private readonly anthropic: Anthropic | null,
    private readonly readingsText: () => string,
    /** Session-scoped abort signal. When the WS closes, this fires and any
     *  in-flight LLM call is cancelled upstream. Optional for tests. */
    private readonly sessionSignal?: AbortSignal,
  ) {}

  /** Triggered by ingestion when an utterance finalizes. Returns when
   *  the resulting decision (or the pass-because-queued result) is ready. */
  async run(utt: Utterance): Promise<SenseMakingResult> {
    if (this.sessionSignal?.aborted) {
      return { action: 'pass', hook: '', angle: '', sourcePassage: '', confidence: 0, reason: 'session aborted', triggerIndices: [] };
    }
    if (this.inFlight) {
      this.pending = utt;
      return { action: 'pass', hook: '', angle: '', sourcePassage: '', confidence: 0, reason: 'queued for later', triggerIndices: [] };
    }
    this.inFlight = true;
    try {
      let result = await this.runOne(utt);
      while (this.pending && !this.sessionSignal?.aborted) {
        const queued = this.pending;
        this.pending = null;
        result = await this.runOne(queued);
      }
      return result;
    } finally {
      this.inFlight = false;
    }
  }

  private async runOne(utt: Utterance): Promise<SenseMakingResult> {
    if (!this.anthropic) {
      return { action: 'pass', hook: '', angle: '', sourcePassage: '', confidence: 0, reason: 'ANTHROPIC_API_KEY missing', triggerIndices: [] };
    }
    if (this.sessionSignal?.aborted) {
      return { action: 'pass', hook: '', angle: '', sourcePassage: '', confidence: 0, reason: 'session aborted', triggerIndices: [] };
    }

    const numbered = buildNumberedTranscript(this.state, utt, 90);
    const transcriptText = numbered.text;
    // Note: caller (handleNewUtterance) rebuilds the same mapping itself
    // via buildNumberedTranscript() to resolve trigger indices. Keeping
    // the result type a clean strict-JSON descriptor.

    let ragContext = '';
    if (isRagPopulated()) {
      const query = `${transcriptText}\n${utt.text}`.trim();
      try {
        ragContext = await retrieveContext(query);
      } catch (err) {
        console.warn('[Sensemaking] RAG retrieval failed:', err);
      }
    }
    if (!ragContext) {
      ragContext = '(No retrieved passages — relying on live transcript and readings above.)';
    }

    const threadDesc = this.state.thread
      ? `Hook: ${this.state.thread.hook}\nAngle: ${this.state.thread.angle}${
          this.state.thread.sourcePassage ? `\nSource passage: ${this.state.thread.sourcePassage}` : ''
        }`
      : (heldThreadNote(this.state.heldRaise) ?? 'None');

    const settings = this.state.settings;
    const userMessage = sensemakingUser({
      recent_transcript: transcriptText,
      current_thread_description: threadDesc,
      recent_kairos_contributions: this.state.recentKairosContributions(3),
      readings_text: this.readingsText(),
      rag_context: ragContext,
      speaker_balance: settings.balance ? this.state.balance.line() ?? undefined : undefined,
    });

    const systemPrompt = buildSensemakingSystem(resolveCourseContext(), senseOptionsFor(settings));
    const reqOpts = this.sessionSignal ? { signal: this.sessionSignal } : undefined;
    try {
      const response = await this.anthropic.messages.create(
        {
          model: SENSEMAKING_MODEL,
          ...replyOptions(SENSEMAKING_MODEL, 250),
          system: systemPrompt,
          messages: [{ role: 'user', content: userMessage }],
        },
        reqOpts,
      );
      const responseText = response.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
        .trim();
      const cleaned = stripCodeFence(responseText);
      const parsed = this.parse(cleaned);
      if (parsed) return this.gate(parsed);

      if (this.sessionSignal?.aborted) {
        return { action: 'pass', hook: '', angle: '', sourcePassage: '', confidence: 0, reason: 'session aborted', triggerIndices: [] };
      }
      console.warn('[Sensemaking] First parse failed, retrying. Response was:', cleaned.slice(0, 200));
      const retry = await this.anthropic.messages.create(
        {
          model: SENSEMAKING_MODEL,
          ...replyOptions(SENSEMAKING_MODEL, 250),
          system: systemPrompt,
          messages: [{ role: 'user', content: userMessage }],
        },
        reqOpts,
      );
      const retryText = retry.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
        .trim();
      const retryParsed = this.parse(stripCodeFence(retryText));
      if (retryParsed) return this.gate(retryParsed);
      return { action: 'pass', hook: '', angle: '', sourcePassage: '', confidence: 0, reason: 'JSON parse error after retry', triggerIndices: [] };
    } catch (err) {
      if (this.sessionSignal?.aborted) {
        return { action: 'pass', hook: '', angle: '', sourcePassage: '', confidence: 0, reason: 'session aborted', triggerIndices: [] };
      }
      console.error('[Sensemaking] error:', err);
      return { action: 'pass', hook: '', angle: '', sourcePassage: '', confidence: 0, reason: `Error: ${String(err)}`, triggerIndices: [] };
    }
  }

  /**
   * Confidence-gate the model's decision. If the model wants to raise / update
   * / replace but its self-reported confidence is below the threshold,
   * downgrade to pass and annotate the reason.
   *
   * Threshold precedence: session-scoped drift override > the session's
   * raise_threshold setting > KAIROS_RAISE_THRESHOLD env > 0.65 default. The
   * session drift override is bumped up by the persona-drift auditor when it
   * detects jargon/length creep or falling question-rate. A nod isn't gated.
   */
  private gate(r: SenseMakingResult): SenseMakingResult {
    if (r.action === 'pass' || r.action === 'acknowledge') return r;
    const threshold = this.state.drift.raiseThreshold ?? this.state.settings.raise_threshold;
    if (r.confidence >= threshold) return { ...r, threshold };
    return {
      action: 'pass',
      hook: '',
      angle: '',
      sourcePassage: '',
      confidence: r.confidence,
      reason: `gated: ${r.action} below threshold ${threshold.toFixed(2)} (conf=${r.confidence.toFixed(2)}); original reason: ${r.reason}`,
      triggerIndices: [],
      gatedFrom: r.action,
      threshold,
    };
  }

  private parse(text: string): SenseMakingResult | null {
    try {
      const data = JSON.parse(text) as Record<string, unknown>;
      const actionRaw = String(data.action ?? 'pass');
      // A nod only when the session offers it (the acknowledge setting); otherwise it's a pass.
      const action: SenseMakingResult['action'] =
        actionRaw === 'raise' || actionRaw === 'update' || actionRaw === 'replace' ? actionRaw
          : actionRaw === 'acknowledge' && this.state.settings.acknowledge ? 'acknowledge'
          : 'pass';
      const confidenceRaw = Number(data.confidence ?? 0);
      const confidence = Number.isFinite(confidenceRaw)
        ? Math.min(1, Math.max(0, confidenceRaw))
        : 0;
      const idxRaw = data.trigger_utterance_indices;
      const triggerIndices: number[] = Array.isArray(idxRaw)
        ? idxRaw
            .map((x: unknown) => Number(x))
            .filter((n: number) => Number.isInteger(n) && n > 0)
            .slice(0, 5)
        : [];
      return {
        action,
        hook: String(data.hook ?? '').trim(),
        angle: String(data.angle ?? '').trim(),
        sourcePassage: String(data.source_passage ?? '').trim(),
        confidence,
        reason: String(data.reason ?? '').trim(),
        triggerIndices,
        // Asked for only under the disclosure policy (DISCLOSURE POLICY in prompts.ts).
        disclosure: data.disclosure === true || data.disclosure === 'true',
      };
    } catch {
      return null;
    }
  }

  /**
   * A decision written as the model writes one (the JSON the sense-making prompt asks for), read and
   * confidence-gated like the model's. The `_inject_decision` test hook uses it, so a brain without an
   * API key can be driven through raises, nods and the condition rules.
   */
  decideFrom(raw: string): SenseMakingResult {
    const parsed = this.parse(stripCodeFence(raw));
    if (parsed) return this.gate(parsed);
    return { action: 'pass', hook: '', angle: '', sourcePassage: '', confidence: 0, reason: 'injected decision is not JSON', triggerIndices: [] };
  }
}
