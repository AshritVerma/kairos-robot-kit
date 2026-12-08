/**
 * /ws/audio — the live class session WebSocket. Mirrors the an earlier prototype wire
 * protocol so the unmodified vanilla-JS frontend works.
 *
 * Client → server:
 *   - first text frame:  {"type":"start","sample_rate":16000}, optionally with
 *                        "client" ("browser" | "bridge" | "replay"), "eval": true to
 *                        record the session (evalRecorder.ts) and "eval_run" to
 *                        continue a run after a reconnect
 *   - then binary frames: Int16 LE PCM at sample_rate, mono
 *   - JSON control:       {"type":"call_on"} | {"type":"dismiss"} | {"type":"stop"} |
 *                        {"type":"repeat"} (say the last line again) |
 *                        {"type":"condition","body","voice","body_description"} (what Kairos speaks through,
 *                        plus the per-session settings in docs/conditions.md) |
 *                        {"type":"playback","state":"start"|"end"|"stopped","line_id","voice","client_t"}
 *                        (when the client played one of Kairos's lines, for recorded runs) |
 *                        {"type":"set_eval","on"} | {"type":"end_eval"} |
 *                        {"type":"utterance","text","speaker","start_ms","end_ms"} (a line recognized by
 *                        the client, accepted when `start` said "asr":"client")
 *
 * Server → client:
 *   - {"type":"ready"}                              right after handshake
 *   - {"type":"state","state":<KairosState>}        on every state transition
 *   - {"type":"utterance","speaker","text","start_ms","end_ms"}
 *   - {"type":"agent_utterance","text","line_id","start_ms"} when Kairos self-logs ("repeat":
 *                                                   true when it says a line again; line_id numbers
 *                                                   its lines, fillers too, for playback reports)
 *   - {"type":"eval_status","on","run"}             after start and every eval change
 *   - {"type":"thread","hook","angle","preview"}
 *   - {"type":"condition_ack","settings"}          the condition settings in force, after each condition
 *   - {"type":"acknowledge","utterance_id","reason"} a silent nod: no hand, no turn
 *   - {"type":"gate","rule","detail"}              a condition rule held a move back (docs/conditions.md)
 *   - {"type":"speech_start"}                       begin TTS streaming
 *   - binary frames: MP3 audio chunks
 *   - {"type":"speech_end"}                         finish TTS streaming
 *   - {"type":"session_reset"}
 *   - {"type":"error","message"}
 *
 * In Stage 4 the inbound audio path is *received* but not yet forwarded to
 * AssemblyAI. That lands in Stage 5. The state machine, utterance broadcast,
 * call_on, and dismiss are wired now so the frontend can validate them.
 */

import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { RawData } from 'ws';
import { WebSocketServer, WebSocket } from 'ws';
import Anthropic from '@anthropic-ai/sdk';
import { SessionState, type KairosState, type Utterance, type Thread, type Draft } from './state.js';
import { IngestionService, serverAsrEnabled } from './ingestion.js';
import { SenseMakingService, resolveBaseRaiseThreshold, buildNumberedTranscript, buildTriggerRef } from './sensemaking.js';
import { DraftingService } from './drafting.js';
import { WakeState } from './wakeWord.js';
// Per-session condition settings and the code rules they turn on (docs/conditions.md).
import { applyCondition, conditionDefaults, type ConditionSettings } from './conditions.js';
import { ContributionClock, currentFloor, moveEffect, timingGate, type GateRule } from './gates.js';
import { localizeFixedLine } from './language.js';
import type { BalanceSnapshot } from './balance.js';
import type { SenseMakingResult } from './state.js';
import { classifyCallOn, answerDirectQuestion } from './classifier.js';
import { speak as ttsSpeak, playFiller, generateFillerAudio, type SpeakSink, type SpeakAttribution } from './speaking.js';
import { runCritic, isCriticEnabled, looksComplete } from './critic.js';
import { createLlmClient, describeServices } from './llm.js';
import { UsageMeter, describeUse, meteredClient, type UsageByModel } from './usage.js';
import { courseReadingNames } from './rag.js';
import { FAST_MODEL, SPEECH_MODEL } from './models.js';
import { MAX_WORDS, type AboutSession } from './prompts.js';
import { SessionRecorder } from './evalRecorder.js';
import { refusal, refuseUpgrade } from './access.js';
import { nameForClients } from './agentName.js';
import {
  auditRecentContributions,
  AUDIT_INTERVAL,
  RAISE_THRESHOLD_FLOOR,
} from './auditor.js';

interface WsSessionOptions {
  voiceId?: string | null;
  promptVersion?: 'v1' | 'v2';
}

/** Anthropic's client, or one with the same shape for another provider (llm.ts). */
const anthropicSingleton: Anthropic | null = createLlmClient();

const draftingModel = SPEECH_MODEL;

/** Build the readings-text slot used by the live-loop prompts. We surface
 *  the full text of any user-uploaded readings stored in the RAG layer.
 *  Stage 6: keep it simple — return an empty placeholder. The RAG retrieval
 *  step in each prompt does the heavy lifting. (The Python version of this
 *  was readings.get_readings_text(); the equivalent TS version isn't needed
 *  yet — the contribution check + retrieval already cover the use case.) */
function readingsTextForLoops(): string {
  return '(Readings are available via the retrieved passages section below.)';
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** A short string from a client message, or null. */
function shortString(value: unknown, max = 40): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

/** KAIROS_* settings that don't change what Kairos does, left out of a run's settings. */
const NOT_BEHAVIOR_ENV = new Set([
  'KAIROS_EVAL_DIR', 'KAIROS_EVAL_IDLE_MIN', 'KAIROS_HOST', 'KAIROS_ALLOWED_ORIGINS', 'KAIROS_ALLOW_INJECT',
]);

/** Under the nonverbal disclosure policy, a call-on this soon after a personal disclosure gets an
 *  invitation to say more rather than a test (docs/conditions.md). */
const DISCLOSURE_RECENT_MS = 90_000;
/** How many decisions the `_inject_decision` test hook can queue. */
const MAX_INJECTED_DECISIONS = 20;

/** What GET /api/session shows about an open session. */
export interface SessionDescription {
  session_id: string;
  client: string;
  state: KairosState;
  elapsed_minutes: number;
  has_thread: boolean;
  has_draft: boolean;
  muted: boolean;
  utterance_count: number;
  recording_run: string | null;
  body: string | null;
  voice: string | null;
  /** The condition settings in force (docs/conditions.md). */
  settings: ConditionSettings;
  /** The raise threshold now: the persona-drift auditor's, if it raised it, else the setting. */
  raise_threshold_now: number;
  /** Turns and words by anonymous voice. */
  balance: BalanceSnapshot;
  /** Silent nods sent, and moves each code rule held back. */
  acknowledged: number;
  gated: Record<GateRule, number>;
  /** Language-model calls and tokens so far, by model, and characters sent to the voice service (usage.ts). */
  usage: { models: UsageByModel; voice_characters: number };
}

export class WsSession {
  readonly state = new SessionState();
  private startReceived = false;
  private sampleRate = 16000;
  /** Who connected, from `start`: "browser", "bridge" or "replay". */
  private client = 'unknown';
  /** Who turns speech into text, from `start`: the brain ("server"), or the client, which sends `utterance` messages. */
  private asr: 'server' | 'client' = 'server';
  /** Records the session when the client turns evaluation on. */
  private readonly eval = new SessionRecorder();
  /** What this session has used: model calls and tokens, and characters sent to the voice service. */
  private readonly usage = new UsageMeter();
  /** The model client for this session's calls, which counts what each reply used (usage.ts). */
  private readonly llm = meteredClient(anthropicSingleton, (model, used) => {
    this.eval.countUsage(model, this.usage.add(model, used));
  });
  /** What the client last said Kairos speaks through, and the condition settings then in force, for a
   *  recording started later. */
  private condition: { body: string | null; jibo: string | null; voice: string | null; settings?: ConditionSettings } | null = null;
  /** Kairos's last real line, for "say that again". */
  private lastLine: { text: string; attribution?: SpeakAttribution } | null = null;
  /** How many lines Kairos has sent, fillers too. Each agent_utterance carries its number,
   *  so a client can report when that line played. */
  private linesSent = 0;
  /** This session's id in GET /api/session. */
  readonly id = `ws${++sessionsOpened}`;
  /** When Kairos's last spoken contribution ends, for the timing gate's minimum gap. */
  private readonly contributionClock = new ContributionClock();
  /** The latest line sense-making called a personal disclosure, until Kairos makes a contribution. */
  private lastDisclosure: { utteranceId: string; at: number } | null = null;
  /** Decisions from the `_inject_decision` test hook, used in place of asking the model. */
  private injectedDecisions: string[] = [];
  /** Silent nods sent, and moves each code rule held back, this session. */
  private acknowledged = 0;
  private gated: Record<GateRule, number> = { min_gap: 0, floor: 0, disclosure: 0 };
  private ingestion: IngestionService | null = null;
  private sensemaking: SenseMakingService;
  private drafting: DraftingService;
  private draftingAbort: AbortController | null = null;
  /** Session-scoped abort fired in `onClose()`. All LLM/TTS calls take a
   *  signal derived from this so they cancel upstream when the client
   *  disconnects, instead of running to completion against a closed socket. */
  private sessionAbort = new AbortController();
  private wake = new WakeState();
  /** Call-ons still working on their answer. While any are, sense-making
   *  finishing doesn't put the state back to `listening`. */
  private callOnsInFlight = 0;
  /** Aborted (and replaced) by `dismiss`, so call-ons in flight drop their answer. */
  private callOnAbort = new AbortController();
  /** When the hand is raised, we ping the user every 15s for 4 reminders
   *  (15/30/45/60 s after raise) and then drop the hand at 70 s if the user
   *  never called on Kairos. Both timers are torn down on any state
   *  transition out of `hand_raised`. Override via env for integration tests:
   *    KAIROS_HAND_REMINDER_MS, KAIROS_HAND_REMINDER_COUNT, KAIROS_HAND_DROP_MS. */
  private handRaisedReminderTimer: NodeJS.Timeout | null = null;
  private handRaisedDropTimer: NodeJS.Timeout | null = null;
  private readonly handRaisedReminderMs =
    Number(process.env.KAIROS_HAND_REMINDER_MS) || 15_000;
  private readonly handRaisedReminderCount =
    Number(process.env.KAIROS_HAND_REMINDER_COUNT) || 4;
  private readonly handRaisedDropAfterMs =
    Number(process.env.KAIROS_HAND_DROP_MS) || 70_000;

  constructor(
    private readonly ws: WebSocket,
    opts: WsSessionOptions,
  ) {
    this.state.voiceId = opts.voiceId ?? null;
    this.state.promptVersion = opts.promptVersion ?? 'v2';
    this.sensemaking = new SenseMakingService(
      this.state,
      this.llm,
      readingsTextForLoops,
      this.sessionAbort.signal,
    );
    this.drafting = new DraftingService(this.state, this.llm, readingsTextForLoops, draftingModel);
  }

  /** Send a JSON control frame. */
  sendJson(obj: Record<string, unknown>): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (obj.type === 'agent_utterance') obj = { ...obj, line_id: ++this.linesSent };
    this.ws.send(JSON.stringify(obj));
    this.eval.record('out', obj);
  }

  /** Send a binary frame (used for streaming MP3). */
  sendBinary(chunk: Buffer | Uint8Array): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(chunk, { binary: true });
    this.eval.countAudio('out', chunk.length);
  }

  setState(next: KairosState): void {
    if (this.state.state === next) return;
    const prev = this.state.state;
    this.state.state = next;
    this.sendJson({ type: 'state', state: next });
    // Hand-raise lifecycle: arm reminder/drop timers when entering
    // `hand_raised`; tear them down when leaving.
    if (next === 'hand_raised' && prev !== 'hand_raised') {
      this.armHandRaisedTimers();
    } else if (prev === 'hand_raised' && next !== 'hand_raised') {
      this.cancelHandRaisedTimers();
    }
  }

  /** Schedule the 4 reminder pings (every 15s) and the 70s auto-drop.
   *  Idempotent — clears any previous timers before scheduling fresh ones. */
  private armHandRaisedTimers(): void {
    this.cancelHandRaisedTimers();
    let pingsSent = 0;
    this.handRaisedReminderTimer = setInterval(() => {
      pingsSent += 1;
      this.sendJson({
        type: 'hand_raised_reminder',
        count: pingsSent,
        total: this.handRaisedReminderCount,
      });
      if (pingsSent >= this.handRaisedReminderCount && this.handRaisedReminderTimer) {
        clearInterval(this.handRaisedReminderTimer);
        this.handRaisedReminderTimer = null;
      }
    }, this.handRaisedReminderMs);
    this.handRaisedDropTimer = setTimeout(() => {
      if (this.state.state !== 'hand_raised') return;
      console.log('[WS] hand_raised timed out — dropping back to listening');
      this.state.thread = null;
      this.state.currentDraft = null;
      this.cancelDrafting();
      this.sendJson({ type: 'hand_raised_dropped', reason: 'timeout' });
      this.setState('listening');
    }, this.handRaisedDropAfterMs);
  }

  private cancelHandRaisedTimers(): void {
    if (this.handRaisedReminderTimer) {
      clearInterval(this.handRaisedReminderTimer);
      this.handRaisedReminderTimer = null;
    }
    if (this.handRaisedDropTimer) {
      clearTimeout(this.handRaisedDropTimer);
      this.handRaisedDropTimer = null;
    }
  }

  broadcastUtterance(u: Utterance): void {
    this.state.appendUtterance(u);
    if (u.source === 'kairos') {
      this.sendJson({ type: 'agent_utterance', text: u.text, start_ms: u.startMs });
    } else {
      this.sendJson({
        type: 'utterance',
        // `id` is what the frontend uses to attach trigger badges to the
        // exact utterance Kairos was responding to.
        id: u.id,
        speaker: u.speaker,
        text: u.text,
        start_ms: u.startMs,
        end_ms: u.endMs,
      });
    }
  }

  broadcastThread(t: Thread): void {
    this.state.thread = t;
    this.sendJson({
      type: 'thread',
      hook: t.hook,
      angle: t.angle,
      preview: t.preview,
    });
  }

  broadcastSessionReset(): void {
    this.state.reset();
    this.sendJson({ type: 'session_reset' });
    this.setState('idle');
  }

  /** Hook called for every inbound PCM frame from the browser. */
  onPcmFrame(pcm: Int16Array | Buffer): void {
    if (this.ingestion) this.ingestion.pushAudio(pcm);
  }

  /** Called by the WebSocketServer connection handler when the socket closes.
   *  Aborts any in-flight LLM / TTS work so we stop spending tokens against a
   *  socket that no one is listening to. */
  async onClose(): Promise<void> {
    if (!this.sessionAbort.signal.aborted) {
      this.sessionAbort.abort();
    }
    this.cancelDrafting();
    this.cancelHandRaisedTimers();
    this.eval.stop();
    if (!this.usage.empty) {
      const voice = this.usage.voiceCharacters ? `; synthesized voice: ${this.usage.voiceCharacters.toLocaleString('en-US')} characters` : '';
      console.log(`[WS] this session used ${describeUse(this.usage.snapshot()) || 'no language model'}${voice}`);
    }
    if (this.ingestion) {
      await this.ingestion.stop();
      this.ingestion = null;
    }
  }

  // ── handlers for inbound frames ────────────────────────────────

  handleTextFrame(raw: string): void {
    let msg: Record<string, unknown> & { type?: string; sample_rate?: number };
    try {
      msg = JSON.parse(raw);
    } catch {
      this.sendJson({ type: 'error', message: 'Could not parse JSON frame' });
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    // These two can turn recording on, so they record themselves.
    if (msg.type !== 'start' && msg.type !== 'set_eval') this.eval.record('in', msg);
    switch (msg.type) {
      case 'start':
        this.startReceived = true;
        if (typeof msg.sample_rate === 'number' && msg.sample_rate > 0) {
          this.sampleRate = msg.sample_rate;
        }
        this.client = shortString(msg.client, 20) ?? 'unknown';
        this.asr = msg.asr === 'client' ? 'client' : 'server';
        if (msg.eval === true) this.startEval(msg.eval_run, msg.replay_of);
        this.eval.record('in', msg);
        this.startIngestion().catch((err) => {
          console.error('[WS] ingestion start failed:', err);
          this.sendJson({ type: 'error', message: `ASR failed to start: ${String(err)}` });
        });
        // Acknowledge handshake; frontend flips to "listening" on this. It also says what the
        // participant is called here, so a client listens for the same name (agentName.ts).
        this.sendJson({ type: 'ready', ...nameForClients() });
        this.setState('listening');
        this.sendEvalStatus();
        console.log(
          `[WS] session start (client=${this.client}, sr=${this.sampleRate}, voice=${this.state.voiceId ?? 'default'}, ` +
          `prompt=${this.state.promptVersion}${this.eval.on ? `, recording run ${this.eval.runId}` : ''})`,
        );
        break;
      case 'call_on':
        console.log('[WS] call_on received');
        this.handleCallOn('button').catch((err) => console.error('[WS] handleCallOn threw:', err));
        break;
      case 'repeat':
        this.repeatLastLine('button').catch((err) => console.error('[WS] repeat threw:', err));
        break;
      case 'condition': {
        const body = shortString(msg.body);
        const voice = shortString(msg.voice);
        // Any robot can describe itself in a sentence, for answers about what Kairos speaks through.
        const bodyDescription = shortString(msg.body_description, 300);
        this.state.condition = { body, voice, bodyDescription };
        const settings = this.applyConditionSettings(msg);
        this.condition = { body, jibo: shortString(msg.jibo, 80), voice, settings };
        this.eval.condition(this.condition);
        console.log(`[WS] condition: ${body ?? '?'}, ${voice ?? '?'} voice; settings ${JSON.stringify(settings)}`);
        break;
      }
      case 'set_eval':
        if (msg.on === true) {
          this.startEval(msg.eval_run);
          this.eval.record('in', msg);
        } else {
          this.eval.record('in', msg);
          this.eval.stop();
        }
        this.sendEvalStatus();
        break;
      case 'end_eval':
        this.eval.end();
        this.sendEvalStatus();
        break;
      case 'playback':
        // Recorded above. Evaluation runs use it to time Kairos's lines (evalReport.ts), and the
        // timing gate to know when Kairos's last contribution ended.
        this.contributionClock.played(Number(msg.line_id), String(msg.state ?? ''));
        break;
      case '_inject_decision':
        // Test affordance: the next sense-making decision, written as the model would write it, so a
        // brain without an API key can be driven through raises, nods and the condition rules.
        if (process.env.KAIROS_ALLOW_INJECT === '1') {
          const decision = (msg as { decision?: unknown }).decision;
          if (this.injectedDecisions.length < MAX_INJECTED_DECISIONS) {
            this.injectedDecisions.push(typeof decision === 'string' ? decision : JSON.stringify(decision ?? {}));
          }
        } else {
          this.sendJson({ type: 'error', message: '_inject_decision disabled' });
        }
        break;
      case 'dismiss':
        console.log('[WS] dismiss received');
        this.callOnAbort.abort();
        this.callOnAbort = new AbortController();
        this.state.thread = null;
        this.state.currentDraft = null;
        this.setState('listening');
        break;
      case 'stop':
        console.log('[WS] stop received');
        this.setState('listening');
        break;
      case 'set_speaker': {
        // Live speaker tagging. The frontend pill posts the active label
        // here; subsequent utterances inherit it. Echoed back so the UI
        // can confirm the canonical (trimmed/defaulted) value.
        const m = msg as unknown as { label?: string };
        this.state.setCurrentSpeakerLabel(m.label ?? '');
        this.sendJson({ type: 'speaker', label: this.state.currentSpeakerLabel });
        console.log(`[WS] set_speaker → "${this.state.currentSpeakerLabel}"`);
        break;
      }
      case 'utterance':
        this.handleClientUtterance(msg);
        break;
      case '_inject_utterance':
        // Test affordance: synthesize an utterance as if AAI had finalized it.
        // Gated so production deployments can't be poisoned by random clients.
        if (process.env.KAIROS_ALLOW_INJECT === '1') {
          const m = msg as unknown as { text?: string; speaker?: string };
          const text = (m.text ?? '').trim();
          if (text) {
            const elapsed = Date.now() - this.state.startedAt;
            const speaker = (m.speaker ?? '').trim() || this.state.currentSpeakerLabel;
            const utt: Utterance = {
              id: this.state.nextUtteranceId(),
              speaker,
              text,
              startMs: Math.max(0, elapsed - 2000),
              endMs: elapsed,
            };
            this.broadcastUtterance(utt);
            // Also trigger the sense-making → drafting pipeline.
            this.handleNewUtterance(utt).catch((err) =>
              console.error('[WS] handleNewUtterance from inject threw:', err),
            );
          }
        } else {
          this.sendJson({ type: 'error', message: '_inject_utterance disabled' });
        }
        break;
      default:
        console.log(`[WS] unknown text frame: ${msg.type ?? '(none)'}`);
    }
  }

  private startEval(resume?: unknown, replayOf?: unknown): void {
    if (this.eval.on) return;
    this.eval.start({
      client: this.client,
      sampleRate: this.sampleRate,
      resume: shortString(resume),
      replayOf: shortString(replayOf),
      settings: {
        raise_threshold: this.state.drift.raiseThreshold ?? this.state.settings.raise_threshold,
        condition: this.state.settings,
        fast_model: FAST_MODEL,
        speech_model: SPEECH_MODEL,
        critic: isCriticEnabled(),
        max_words: MAX_WORDS,
        prompt_version: this.state.promptVersion,
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            ([k]) => k.startsWith('KAIROS_') && !/(KEY|SECRET|TOKEN|PASSWORD)$/.test(k) && !NOT_BEHAVIOR_ENV.has(k),
          ),
        ),
      },
    });
    if (this.condition) this.eval.condition(this.condition);
  }

  private sendEvalStatus(): void {
    this.sendJson({ type: 'eval_status', on: this.eval.on, run: this.eval.runId });
  }

  /** What Kairos may say about itself: its body and voice, and whether it's being recorded. */
  private aboutSession(): AboutSession {
    const settings = this.state.settings;
    return {
      ...this.state.condition,
      recording: this.eval.on,
      language: settings.language,
      frictionMoves: settings.friction_moves,
      services: describeServices(this.asr, [FAST_MODEL, SPEECH_MODEL]),
    };
  }

  handleBinaryFrame(buf: Buffer): void {
    if (!this.startReceived) {
      console.warn('[WS] binary frame received before start — dropping');
      return;
    }
    this.eval.countAudio('in', buf.length);
    // Forward as a Buffer; AssemblyAI expects raw Int16 LE PCM bytes.
    this.onPcmFrame(buf);
  }

  /**
   * A finalized line from the client's own speech recognition (`"asr":"client"` in
   * `start`). It takes the same path as a line AssemblyAI finalized. Its timing is
   * the brain's clock when it arrives, keeping the length the client measured,
   * since the transcript windows count back from now.
   */
  private handleClientUtterance(msg: Record<string, unknown>): void {
    if (!this.startReceived || this.asr !== 'client') {
      this.sendJson({ type: 'error', message: 'utterance messages need a session started with "asr":"client"' });
      return;
    }
    const text = typeof msg.text === 'string' ? msg.text.trim().slice(0, 2000) : '';
    if (!text) return;
    const speaker = shortString(msg.speaker) ?? this.state.currentSpeakerLabel;
    const measured = Number(msg.end_ms) - Number(msg.start_ms);
    const length = Number.isFinite(measured) && measured >= 0 && measured <= 120_000 ? measured : 2000;
    const endMs = Date.now() - this.state.startedAt;
    const utt: Utterance = {
      id: this.state.nextUtteranceId(),
      speaker,
      text,
      startMs: Math.max(0, endMs - length),
      endMs,
    };
    this.broadcastUtterance(utt);
    this.handleNewUtterance(utt).catch((err) => console.error('[WS] handleNewUtterance from the client threw:', err));
  }

  private async startIngestion(): Promise<void> {
    if (this.ingestion) return;
    if (this.asr === 'client') {
      console.log('[WS] the client recognizes speech itself; expecting utterance messages');
      return;
    }
    if (!serverAsrEnabled()) {
      console.log('[WS] KAIROS_ASR=none: no speech recognition here; this session hears only typed lines');
      return;
    }
    const apiKey = process.env.ASSEMBLYAI_API_KEY?.trim() || null;
    this.ingestion = new IngestionService(
      apiKey,
      async (utt) => {
        this.broadcastUtterance(utt);
        await this.handleNewUtterance(utt);
      },
      {
        mintId: () => this.state.nextUtteranceId(),
        resolveSpeaker: () => this.state.currentSpeakerLabel,
        language: () => this.state.settings.language,
      },
    );
    await this.ingestion.start(this.sampleRate);
  }

  /**
   * Wire from utterance broadcast → wake-word check → sense-making →
   * optional thread/draft. Wake-word handling shorts the sense-making path:
   * a substantive wake-utterance, or a substantive follow-up inside the
   * 4.5s window, fires call_on instead of sense-making.
   */
  async handleNewUtterance(utt: Utterance): Promise<void> {
    // Wake-word evaluation first — it can short-circuit sense-making.
    const elapsed = Date.now() - this.state.startedAt;
    const wakeAction = this.wake.evaluate(utt.text, elapsed);
    if (wakeAction.kind === 'trigger_call_on') {
      console.log(`[WS] wake-word triggered call_on (${wakeAction.reason}): "${utt.text.slice(0, 60)}"`);
      this.handleCallOn('wake_word').catch((err) => console.error('[WS] handleCallOn threw:', err));
      return;
    }
    if (wakeAction.kind === 'repeat') {
      this.repeatLastLine('wake_word').catch((err) => console.error('[WS] repeat threw:', err));
      return;
    }
    if (wakeAction.kind === 'open_followup_window') {
      console.log(`[WS] wake-word opened follow-up window until +${wakeAction.until - elapsed}ms`);
      // No state transition; remain in listening so the user knows we're waiting.
      return;
    }
    if (wakeAction.kind === 'in_window_silent_drop') {
      console.log('[WS] wake follow-up window: dropping non-substantive utterance');
      return;
    }
    // Otherwise: normal sense-making path.

    if (this.state.state !== 'thinking' && this.state.state !== 'speaking' && this.state.state !== 'hand_raised') {
      this.setState('thinking');
    }
    let result;
    const senseStarted = Date.now();
    try {
      result = this.injectedDecision() ?? await this.sensemaking.run(utt);
    } catch (err) {
      console.error('[WS] sense-making threw:', err);
      this.settleAfterSensemaking();
      return;
    }
    // The condition's code rules (docs/conditions.md) can turn the move into a nod or hold it back.
    const ruled = this.applyConditionRules(result, utt);
    result = ruled.result;
    this.eval.event('_eval.sense', {
      utterance: utt.id,
      action: result.action,
      confidence: result.confidence,
      threshold: result.threshold ?? null,
      gated_from: result.gatedFrom ?? null,
      blocked_by: ruled.rule,
      blocked_action: ruled.heldBack,
      // Only the disclosure policy asks sense-making whether its trigger is a disclosure.
      disclosure: this.state.settings.disclosure_policy === 'nonverbal' ? Boolean(result.disclosure) : null,
      hook: result.hook,
      angle: result.angle,
      triggers: result.triggerIndices,
      reason: result.reason,
      ms: Date.now() - senseStarted,
    });

    if (result.action === 'acknowledge') {
      // A silent nod toward the speaker: no hand, no turn. Bodies without a nod can ignore it.
      console.log(`[WS] sensemaking: acknowledge — ${result.reason}`);
      this.acknowledged += 1;
      this.sendJson({ type: 'acknowledge', utterance_id: utt.id, reason: result.reason });
      this.settleAfterSensemaking();
      return;
    }

    // Decision routing.
    if (result.action === 'pass') {
      console.log(`[WS] sensemaking: pass — ${result.reason}`);
      // Restore listening only if we're not currently mid-draft or raised.
      this.settleAfterSensemaking();
      return;
    }

    // Resolve trigger indices to a TriggerRef using the same numbered
    // window the model saw. We rebuild the mapping here rather than
    // round-tripping it via the result so the result type stays a clean
    // strict-JSON descriptor.
    const trigger = (result.action === 'raise' || result.action === 'update' || result.action === 'replace')
      ? buildTriggerRef(
          result.triggerIndices,
          buildNumberedTranscript(this.state, utt, 90).mapping,
          utt,
        )
      : undefined;

    if (result.action === 'raise' && !this.state.thread) {
      const thread: Thread = {
        hook: result.hook,
        angle: result.angle,
        preview: this.previewFromUtterance(utt),
        sourcePassage: result.sourcePassage || undefined,
        basedOnTranscriptMs: utt.endMs,
        trigger,
      };
      this.state.thread = thread;
      this.broadcastThread(thread);
      // Kick off drafting in the background.
      this.kickOffDrafting(thread);
      this.setState('hand_raised');
      return;
    }

    if (result.action === 'update' && this.state.thread) {
      const thread: Thread = {
        ...this.state.thread,
        hook: result.hook || this.state.thread.hook,
        angle: result.angle || this.state.thread.angle,
        sourcePassage: result.sourcePassage || this.state.thread.sourcePassage,
        basedOnTranscriptMs: utt.endMs,
        trigger: trigger ?? this.state.thread.trigger,
      };
      this.state.thread = thread;
      this.broadcastThread(thread);
      // Cancel and restart drafting with the previous draft as evolution seed.
      const prev = this.state.currentDraft?.text;
      this.cancelDrafting();
      this.kickOffDrafting(thread, prev);
      return;
    }

    if (result.action === 'replace') {
      this.cancelDrafting();
      const thread: Thread = {
        hook: result.hook,
        angle: result.angle,
        preview: this.previewFromUtterance(utt),
        sourcePassage: result.sourcePassage || undefined,
        basedOnTranscriptMs: utt.endMs,
        trigger,
      };
      this.state.thread = thread;
      this.state.currentDraft = null;
      this.broadcastThread(thread);
      this.kickOffDrafting(thread);
      this.setState('hand_raised');
      return;
    }

    // Fallback (rare): unrecognised action treated as pass.
    this.settleAfterSensemaking();
  }

  private settleAfterSensemaking(): void {
    if (this.state.state === 'thinking' && this.callOnsInFlight === 0) this.setState('listening');
  }

  private previewFromUtterance(utt: Utterance): string {
    const t = utt.text.trim();
    if (t.length <= 100) return t;
    return t.slice(0, 100) + '…';
  }

  // ── Per-session condition settings and their code rules (docs/conditions.md) ──

  /** The next decision queued by the `_inject_decision` test hook, read like the model's; null if none. */
  private injectedDecision(): SenseMakingResult | null {
    const raw = this.injectedDecisions.shift();
    return raw === undefined ? null : this.sensemaking.decideFrom(raw);
  }

  /** Apply a condition message's settings and answer with the values in force. Invalid values are
   *  ignored, and named in an error message. */
  private applyConditionSettings(msg: Record<string, unknown>): ConditionSettings {
    const before = this.state.settings;
    const { request, invalid } = applyCondition(this.state.conditionRequest, msg);
    this.state.conditionRequest = request;
    const settings = this.state.settings;
    if (invalid.length) {
      this.sendJson({ type: 'error', message: `condition: ignored invalid ${invalid.join(', ')} (see docs/conditions.md)` });
    }
    // A new raise threshold starts over: the persona-drift auditor bumps up from it again.
    if (settings.raise_threshold !== before.raise_threshold) this.state.drift.raiseThreshold = null;
    // Another language may need another speech-recognition model.
    if (settings.language !== before.language) void this.ingestion?.reconfigure();
    this.sendJson({ type: 'condition_ack', settings });
    return settings;
  }

  /**
   * The code rules for a sense-making decision:
   *   - the nonverbal disclosure policy turns any decision about a personal disclosure (a raise, update,
   *     replace or pass) into a nod, as it was tested;
   *   - the timing gate keeps the hand down within min_gap_s of the end of Kairos's last contribution, and
   *     while one labelled speaker has held the floor for more than ~30 s (gates.ts).
   * Each sends a `gate` event with what sense-making had decided. Also notes disclosures, for a call-on
   * that follows one.
   */
  private applyConditionRules(result: SenseMakingResult, utt: Utterance): {
    result: SenseMakingResult;
    rule: GateRule | null;
    heldBack: SenseMakingResult['action'] | null;
  } {
    const settings = this.state.settings;
    const policy = settings.disclosure_policy === 'nonverbal';
    if (policy && result.disclosure) {
      // The disclosure itself: the newest line the decision names, or the newest line.
      const trigger = buildTriggerRef(result.triggerIndices, buildNumberedTranscript(this.state, utt, 90).mapping, utt);
      this.lastDisclosure = { utteranceId: trigger.utteranceIds[trigger.utteranceIds.length - 1] ?? utt.id, at: Date.now() };
      if (result.action !== 'acknowledge') {
        this.sendGate('disclosure', {
          action: result.action,
          utterance_id: utt.id,
          triggers: trigger.utteranceIds,
          hook: result.hook,
          angle: result.angle,
        });
        return {
          result: { ...result, action: 'acknowledge', reason: `disclosure policy: ${result.reason}` },
          rule: 'disclosure',
          heldBack: result.action,
        };
      }
    }
    const effect = moveEffect(result.action, Boolean(this.state.thread));
    if (settings.timing_gate && effect === 'raise') {
      const block = timingGate({
        now: Date.now(),
        lastContributionEnd: this.contributionClock.endMs,
        minGapS: settings.min_gap_s,
        floor: currentFloor(this.state.utterances),
      });
      if (block) {
        // Sense-making hears about the held-back thought, so it can raise it again once the gate opens.
        this.state.heldRaise = { hook: result.hook, angle: result.angle, rule: block.rule, at: Date.now() };
        this.sendGate(block.rule, { ...block.detail, action: result.action, utterance_id: utt.id, hook: result.hook });
        return {
          result: { ...result, action: 'pass', reason: `held back by the ${block.rule} rule: ${result.reason}` },
          rule: block.rule,
          heldBack: result.action,
        };
      }
    }
    if (effect === 'raise' || effect === 'replace') this.state.heldRaise = null;
    return { result, rule: null, heldBack: null };
  }

  /** Tell the client a code rule held a move back (informational; evaluation runs keep it too). */
  private sendGate(rule: GateRule, detail: Record<string, unknown>): void {
    this.gated[rule] += 1;
    console.log(`[WS] gate ${rule}: ${JSON.stringify(detail)}`);
    this.sendJson({ type: 'gate', rule, detail });
  }

  /** Under the nonverbal disclosure policy: a personal disclosure from the last DISCLOSURE_RECENT_MS that
   *  Kairos hasn't contributed after, which a call-on with no hand up answers with an invitation. */
  private recentDisclosure(): Utterance | null {
    if (this.state.settings.disclosure_policy !== 'nonverbal' || !this.lastDisclosure) return null;
    if (Date.now() - this.lastDisclosure.at > DISCLOSURE_RECENT_MS) return null;
    const id = this.lastDisclosure.utteranceId;
    return this.state.utterances.find((u) => u.id === id) ?? null;
  }

  /** The thought behind an invitation to say more about a personal disclosure (the invite move). */
  private inviteThread(story: Utterance): Thread {
    console.log(`[WS] call_on soon after a personal disclosure (${story.id}): inviting, not testing`);
    this.eval.event('_eval.invite', { utterance: story.id });
    return {
      hook: 'the personal experience someone just shared',
      angle: 'invite',
      preview: this.previewFromUtterance(story),
      basedOnTranscriptMs: Date.now() - this.state.startedAt,
      trigger: buildTriggerRef([], [story], story),
    };
  }

  /** Kairos starts saying a contribution: the timing gate's gap runs from its end, and a held-back
   *  raise or a disclosure waiting for an invitation is over. */
  private noteContribution(text: string): void {
    // It goes out in the next agent_utterance, so it gets the next line number.
    this.contributionClock.spoke(this.linesSent + 1, wordCount(text));
    this.state.heldRaise = null;
    this.lastDisclosure = null;
  }

  /** What GET /api/session shows about this session. */
  describe(): SessionDescription {
    const settings = this.state.settings;
    return {
      session_id: this.id,
      client: this.client,
      state: this.state.state,
      elapsed_minutes: Math.round(((Date.now() - this.state.startedAt) / 60000) * 10) / 10,
      has_thread: Boolean(this.state.thread),
      has_draft: Boolean(this.state.currentDraft),
      muted: this.state.muted,
      utterance_count: this.state.utterances.filter((u) => u.source !== 'kairos').length,
      recording_run: this.eval.runId,
      body: this.state.condition.body,
      voice: this.state.condition.voice,
      settings,
      raise_threshold_now: this.state.drift.raiseThreshold ?? settings.raise_threshold,
      balance: this.state.balance.snapshot(),
      acknowledged: this.acknowledged,
      gated: { ...this.gated },
      usage: { models: this.usage.snapshot(), voice_characters: this.usage.voiceCharacters },
    };
  }

  /** Characters of a line that went to the voice service. */
  private countVoice(characters: number): void {
    if (!characters) return;
    this.usage.voiceCharacters += characters;
    this.eval.countVoice(characters);
  }

  private cancelDrafting(): void {
    if (this.draftingAbort) {
      this.draftingAbort.abort();
      this.draftingAbort = null;
    }
  }

  /**
   * Handle call_on (button press OR wake word).
   *
   * Stage 9 wiring (final for the live loop):
   *   1. Classify the recent transcript tail into provocation vs direct_question.
   *   2. direct_question → RAG-enriched answer from the speech model → speak via TTS.
   *   3. provocation:
   *        - warm:  speak existing draft.
   *        - cold:  parallel filler audio + cold-draft → speak.
   */
  async handleCallOn(source: 'button' | 'wake_word'): Promise<void> {
    this.callOnsInFlight++;
    // Dismiss aborts this too, so an answer still in the works is dropped.
    const signal = AbortSignal.any([this.callOnAbort.signal, this.sessionAbort.signal]);
    try {
      await this.answerCallOn(source, signal);
    } catch (err) {
      if (!signal.aborted) throw err;
      console.log('[WS] call_on cancelled before Kairos spoke');
    } finally {
      this.callOnsInFlight--;
    }
  }

  private async answerCallOn(source: 'button' | 'wake_word', signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.setState('thinking');

    const recentTranscript = this.state.recentTranscript(30);
    // Speech recognition splits one request across short lines, so the classifier
    // and the answer get the last few, with who said them.
    const tail = this.state.recentLines(30, 4);

    let mode: 'provocation' | 'direct_question' = 'provocation';
    const classifyStarted = Date.now();
    try {
      mode = await classifyCallOn(this.llm, tail || recentTranscript, signal);
    } catch (err) {
      console.warn('[WS] classifier error, defaulting to provocation:', err);
    }
    if (signal.aborted) return;
    console.log(`[WS] call_on classified: ${mode}`);
    this.eval.event('_eval.call', {
      source,
      mode,
      draft_ready: Boolean(this.state.currentDraft && this.state.thread),
      ms: Date.now() - classifyStarted,
    });

    if (mode === 'direct_question') {
      const questionText = tail || recentTranscript || '(no recent transcript)';
      const request = this.state.linesSinceKairos(30, 2);
      const answer = await answerDirectQuestion(this.llm, {
        questionText,
        request,
        recentTranscript,
        readingsText: readingsTextForLoops(),
        draftingModel,
        about: this.aboutSession(),
        signal,
      });
      if (signal.aborted) return;
      // Even direct-question answers get attribution — point at the
      // most recent human utterance (the question itself, typically).
      const recentDQ = this.state.recentUtterances(60);
      const lastHumanDQ = recentDQ[recentDQ.length - 1];
      const dqAttribution: SpeakAttribution | undefined = lastHumanDQ
        ? { trigger: buildTriggerRef([], [lastHumanDQ], lastHumanDQ), quotes: [] }
        : undefined;
      // Direct-question regen path: re-ask with the critic feedback inlined.
      await this.criticAndSpeak(answer, async (feedback) => {
        const revised = await answerDirectQuestion(this.llm, {
          questionText: `${questionText}\n\n[Self-editor note: rephrase. Previous answer rejected because: ${feedback}]`,
          request,
          recentTranscript,
          readingsText: readingsTextForLoops(),
          draftingModel,
          about: this.aboutSession(),
          signal,
        });
        return revised;
      }, dqAttribution, 'answer', signal);
      if (!signal.aborted) this.setState('listening');
      return;
    }

    // Provocation branch.
    if (this.state.currentDraft && this.state.thread) {
      // Warm path: speak the queued draft.
      const draftText = this.state.currentDraft.text;
      const draftQuotes = this.state.currentDraft.quotes ?? [];
      const warmThread = this.state.thread;
      const warmAttribution: SpeakAttribution = {
        trigger: warmThread.trigger,
        quotes: draftQuotes,
      };
      this.state.currentDraft = null;
      this.state.thread = null;
      await this.criticAndSpeak(draftText, async (feedback) => {
        const revised = await this.drafting.draft({
          thread: warmThread,
          previousDraft: draftText,
          criticFeedback: feedback,
          signal,
        });
        return revised.text;
      }, warmAttribution, 'provocation', signal);
      if (!signal.aborted) this.setState('listening');
      return;
    }

    // Cold path: filler in parallel with cold-draft.
    // Even on a cold call (no queued thread), we want attribution to
    // point at *something* the user can verify — namely, the most recent
    // human utterance. That gives the Why-panel a real anchor instead of
    // an empty "triggered by ?" chip.
    const recent = this.state.recentUtterances(60);
    const lastHuman = recent[recent.length - 1];
    const coldTrigger = lastHuman
      ? buildTriggerRef([], [lastHuman], lastHuman)
      : undefined;
    // Under the nonverbal disclosure policy, a call-on soon after a personal disclosure gets an
    // invitation to say more (the invite move), not a test, and no filler ("Good question.") first.
    const story = this.recentDisclosure();
    const coldThread: Thread = story ? this.inviteThread(story) : {
      hook: 'general thoughts on the current discussion',
      angle: 'surface',
      preview: 'general thoughts',
      basedOnTranscriptMs: Date.now() - this.state.startedAt,
      trigger: coldTrigger,
    };
    const sink = this.speakSink();
    const fillerTask = (story ? Promise.resolve() : playFiller(sink, this.state.settings.language)).catch((err) =>
      console.warn('[WS] filler playback error:', err),
    );
    let draftedText: string;
    let coldQuotes: SpeakAttribution['quotes'] = [];
    try {
      const draft = await this.drafting.draft({
        thread: coldThread,
        signal,
      });
      draftedText = draft.text;
      coldQuotes = draft.quotes ?? [];
    } catch (err) {
      if (signal.aborted) return;
      console.error('[WS] cold drafting error:', err);
      draftedText = "I had something to say, but I've lost the thread.";
    }
    if (signal.aborted) return;
    // Make sure filler finished before main TTS starts so the user hears them in order.
    await fillerTask;
    if (signal.aborted) return;
    const coldAttribution: SpeakAttribution = {
      trigger: coldThread.trigger,
      quotes: coldQuotes,
    };
    await this.criticAndSpeak(draftedText, async (feedback) => {
      const revised = await this.drafting.draft({
        thread: coldThread,
        previousDraft: draftedText,
        criticFeedback: feedback,
        signal,
      });
      return revised.text;
    }, coldAttribution, 'provocation', signal);
    if (!signal.aborted) this.setState('listening');
  }

  /**
   * Self-critique gate. Runs Haiku critic against the candidate `text`. On
   * SHIP, speaks immediately. On REVISE, calls the supplied regenerator
   * once with the critic's feedback and ships the result without a second
   * critic pass (one-shot to bound latency). On any error or with the
   * critic disabled, ships the original.
   *
   * Optional `attribution` (trigger ref + verified quotes) is broadcast
   * alongside the spoken text so the UI can render inline trigger/quote
   * chips and append the entry to the Why panel.
   */
  private async criticAndSpeak(
    text: string,
    regenerate: (feedback: string) => Promise<string>,
    attribution?: SpeakAttribution,
    kind: 'provocation' | 'answer' = 'provocation',
    signal: AbortSignal = this.sessionAbort.signal,
  ): Promise<void> {
    if (signal.aborted) return;
    if (!isCriticEnabled()) {
      await this.speakContribution(text, attribution, kind, signal);
      return;
    }
    const criticStarted = Date.now();
    const verdict = await runCritic(this.llm, {
      proposedContribution: text,
      kind,
      recentTranscript: this.state.recentTranscript(60),
      recentKairosContributions: this.state.recentKairosContributions(3),
      courseReadings: courseReadingNames(),
      signal,
    });
    if (signal.aborted) return;
    this.eval.event('_eval.critic', {
      verdict: verdict.ship ? 'ship' : 'revise',
      rubric: kind,
      text,
      reason: verdict.reason,
      ms: Date.now() - criticStarted,
    });
    if (verdict.ship) {
      console.log(`[WS] critic SHIP (${verdict.reason}): ${text.slice(0, 60)}`);
      await this.speakContribution(text, attribution, kind, signal);
      return;
    }
    console.log(`[WS] critic REVISE (${verdict.reason}); regenerating once`);
    let revised = text;
    try {
      const next = await regenerate(verdict.reason);
      const trimmed = next.trim();
      // A revision that stops mid-sentence (the model ran out of room) is worse
      // than the line the critic flagged, so the original ships instead.
      if (trimmed && looksComplete(trimmed)) revised = trimmed;
      else if (trimmed) {
        console.warn(`[WS] critic revision looks cut off, shipping the original: "${trimmed.slice(-40)}"`);
        this.eval.event('_eval.revision_incomplete', { revised: trimmed, kept: text });
      }
    } catch (err) {
      if (signal.aborted) return;
      console.warn('[WS] critic regenerate failed, shipping original:', err);
    }
    if (signal.aborted) return;
    await this.speakContribution(revised, attribution, kind, signal);
  }

  /**
   * Stream `text` via ElevenLabs to the client. Logs it as a agent_utterance
   * for the transcript UI (speaking.ts also sends agent_utterance + speech_start
   * + chunks + speech_end on the wire).
   *
   * `attribution` is the trigger + quotes payload broadcast on the
   * agent_utterance frame so the frontend can render inline chips and
   * the Why panel entry. It does not affect the audio.
   */
  private async speakContribution(
    text: string,
    attribution?: SpeakAttribution,
    kind: 'provocation' | 'answer' = 'provocation',
    signal: AbortSignal = this.sessionAbort.signal,
  ): Promise<void> {
    // A fixed line (a fallback without a model) in the session's language.
    const trimmed = localizeFixedLine(text.trim(), this.state.settings.language);
    if (!trimmed) return;
    if (signal.aborted) return;
    this.setState('speaking');
    console.log(`[WS] speaking: ${trimmed.slice(0, 120)}`);
    // Log Kairos's self-utterance into the transcript dedupe (speaking.ts
    // also sends agent_utterance over the wire, which is what the UI picks up).
    this.state.appendUtterance({
      id: this.state.nextUtteranceId(),
      speaker: 'kairos',
      text: trimmed,
      startMs: Date.now() - this.state.startedAt,
      endMs: Date.now() - this.state.startedAt,
      source: 'kairos',
    });
    this.state.appendSpokenHook(trimmed, Date.now(), kind);
    this.recordContribution(trimmed, attribution);
    this.lastLine = { text: trimmed, attribution };
    if (kind === 'provocation') this.noteContribution(trimmed);
    this.eval.event('_eval.line', {
      kind,
      text: trimmed,
      words: wordCount(trimmed),
      triggers: attribution?.trigger?.utteranceIds ?? [],
      quotes: attribution?.quotes?.length ?? 0,
    });
    this.runDriftAudit();
    this.countVoice(await ttsSpeak(this.speakSink(), trimmed, this.state.voiceId, signal, attribution));
  }

  /**
   * Say Kairos's last line again, without a model call. It isn't a new
   * contribution, so the auditor, the contribution log and the list of things
   * Kairos mustn't repeat don't count it. It does go in the transcript, so a
   * later answer doesn't take "say that again" as a request nobody answered.
   */
  private async repeatLastLine(source: 'button' | 'wake_word'): Promise<void> {
    const last = this.lastLine;
    const text = last?.text ?? localizeFixedLine("I haven't said anything yet.", this.state.settings.language);
    console.log(`[WS] repeating the last line (${source}): ${text.slice(0, 80)}`);
    const now = Date.now() - this.state.startedAt;
    this.state.appendUtterance({
      id: this.state.nextUtteranceId(),
      speaker: 'kairos',
      text,
      startMs: now,
      endMs: now,
      source: 'kairos',
    });
    this.eval.event('_eval.call', { source, mode: 'repeat' });
    this.eval.event('_eval.line', { kind: 'repeat', text, words: wordCount(text), triggers: [], quotes: 0 });
    const before = this.state.state;
    this.setState('speaking');
    this.countVoice(await ttsSpeak(this.speakSink(), text, this.state.voiceId, this.sessionAbort.signal, last?.attribution, true));
    if (this.state.state === 'speaking') this.setState(before === 'speaking' || before === 'idle' ? 'listening' : before);
  }

  /** Append to the contribution log used by the Why-panel REST endpoint
   *  and the auditor's downstream consumers. */
  private recordContribution(text: string, attribution?: SpeakAttribution): void {
    this.state.contributionLog.push({
      at: Date.now(),
      text,
      trigger: attribution?.trigger,
      quotes: attribution?.quotes ? attribution.quotes.slice() : [],
    });
    // Bound the log so a long session doesn't grow it unboundedly.
    const MAX_CONTRIBUTIONS = 200;
    if (this.state.contributionLog.length > MAX_CONTRIBUTIONS) {
      this.state.contributionLog.splice(0, this.state.contributionLog.length - MAX_CONTRIBUTIONS);
    }
  }

  /**
   * Persona-drift auditor. After each spoken contribution, scan the last
   * AUDIT_INTERVAL outputs for jargon/length/question-rate drift. If
   * drift is detected, tighten the session's raise-threshold so subsequent
   * sense-making calls require higher confidence to raise. Capped at 0.85
   * so we never silence Kairos entirely.
   */
  private runDriftAudit(): void {
    if (this.state.recentlySpokenHooks.length < AUDIT_INTERVAL) return;
    const contribs = this.state.recentlySpokenHooks.map((c) => ({
      text: c.hook,
      spokenAt: c.spokenAt,
      kind: c.kind,
    }));
    // The starting point for drift bumps is whichever is highest:
    //   1) the session's existing drift override
    //   2) the baseline: the session's raise_threshold setting, else KAIROS_RAISE_THRESHOLD
    //   3) the hard floor
    // This keeps the auditor consistent with the gate in sensemaking.ts.
    const baseline = Math.max(this.state.settings.raise_threshold, RAISE_THRESHOLD_FLOOR);
    const current = this.state.drift.raiseThreshold ?? baseline;
    const report = auditRecentContributions(contribs, current);
    this.state.drift.auditCount += 1;
    if (!report.driftDetected) return;
    this.eval.event('_eval.drift', {
      flags: report.flags,
      threshold_before: current,
      threshold_after: report.newRaiseThreshold ?? current,
    });
    if (report.newRaiseThreshold !== null) {
      this.state.drift.raiseThreshold = report.newRaiseThreshold;
      console.log(
        `[Auditor] drift: ${report.flags.join('; ')}. ` +
        `raise_threshold ${current.toFixed(2)} → ${report.newRaiseThreshold.toFixed(2)}`,
      );
    } else {
      console.log(`[Auditor] drift at cap (${current.toFixed(2)}): ${report.flags.join('; ')}`);
    }
    this.state.drift.reasons.push({
      at: Date.now(),
      flags: report.flags,
      newRaiseThreshold: report.newRaiseThreshold,
    });
  }

  private speakSink(): SpeakSink {
    return {
      sendJson: (obj) => this.sendJson(obj),
      sendBinary: (buf) => this.sendBinary(buf),
    };
  }

  private kickOffDrafting(thread: Thread, previousDraft?: string): void {
    this.cancelDrafting();
    const ac = new AbortController();
    this.draftingAbort = ac;
    // Fold the session-scoped abort in so an onClose() during a fresh draft
    // also cancels the upstream Anthropic call.
    const combined = AbortSignal.any([ac.signal, this.sessionAbort.signal]);
    const started = Date.now();
    const revision = previousDraft !== undefined;
    void this.drafting
      .draft({ thread, previousDraft, signal: combined })
      .then((draft: Draft) => {
        // Discard if a newer draft has been kicked off in the meantime.
        if (this.draftingAbort !== ac) return;
        if (this.sessionAbort.signal.aborted) return;
        this.state.currentDraft = draft;
        console.log(`[WS] draft ready (${draft.text.length} chars): ${draft.text.slice(0, 80)}…`);
        this.eval.event('_eval.draft', {
          event: 'done', hook: thread.hook, revision, text: draft.text, words: wordCount(draft.text), ms: Date.now() - started,
        });
      })
      .catch((err) => {
        if ((err as { name?: string }).name === 'AbortError') {
          this.eval.event('_eval.draft', { event: 'cancelled', hook: thread.hook, revision, ms: Date.now() - started });
          return;
        }
        if (this.sessionAbort.signal.aborted) return;
        console.error('[WS] drafting threw:', err);
      });
  }
}

/** Open sessions, oldest first, for GET /api/session. */
const liveSessions = new Set<WsSession>();
let sessionsOpened = 0;

/** For GET /api/session: every open session (the newest last), and the condition settings a new
 *  session gets (the server's KAIROS_* defaults). */
export function liveSessionOverview(): { sessions: SessionDescription[]; defaults: ConditionSettings } {
  return { sessions: [...liveSessions].map((s) => s.describe()), defaults: conditionDefaults() };
}

export function attachWsAudio(httpServer: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    if (!req.url) {
      socket.destroy();
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws/audio') {
      // Not our route — let other upgrade handlers (if any) deal with it.
      // None registered today, so we can safely close.
      socket.destroy();
      return;
    }
    // Another website's page, or a client without the token when one is set (access.ts).
    const no = refusal(req.headers, url.searchParams.get('token'));
    if (no) {
      console.warn(`[WS] refused a connection (${no.status}): ${no.status === 401 ? 'no token' : `origin ${req.headers.origin}`}`);
      refuseUpgrade(socket, no);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, url);
    });
  });

  wss.on('connection', (ws: WebSocket, _req: IncomingMessage, url: URL) => {
    const voiceId = url.searchParams.get('voice_id');
    const pvRaw = url.searchParams.get('prompt_version');
    const promptVersion: 'v1' | 'v2' = pvRaw === 'v1' ? 'v1' : 'v2';

    const session = new WsSession(ws, { voiceId, promptVersion });
    liveSessions.add(session);
    console.log(`[WS] connection opened (voice=${voiceId ?? '(default)'}, prompt=${promptVersion})`);

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        // RawData can be Buffer | Buffer[] | ArrayBuffer; normalize to Buffer.
        const buf = Array.isArray(data)
          ? Buffer.concat(data)
          : data instanceof ArrayBuffer
            ? Buffer.from(data)
            : (data as Buffer);
        session.handleBinaryFrame(buf);
      } else {
        const buf = Array.isArray(data)
          ? Buffer.concat(data)
          : data instanceof ArrayBuffer
            ? Buffer.from(data)
            : (data as Buffer);
        session.handleTextFrame(buf.toString('utf8'));
      }
    });

    ws.on('close', () => {
      liveSessions.delete(session);
      console.log('[WS] connection closed');
      session.onClose().catch((err) => console.error('[WS] cleanup error:', err));
    });

    ws.on('error', (err: Error) => {
      console.error('[WS] error', err);
    });
  });

  return wss;
}
