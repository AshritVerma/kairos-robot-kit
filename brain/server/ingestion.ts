/**
 * Loop 1 — Ingestion.
 *
 * Holds an AssemblyAI streaming session per WebSocket. Pushes inbound PCM
 * frames to AAI; finalized utterances fire `onUtterance` so Loop 2
 * (sense-making) can react.
 *
 * Mirrors `an earlier prototype:backend/ingestion.py`.
 */

import { StreamingClient } from './assemblyaiV3.js';
import { courseReadingNames } from './rag.js';
import type { Utterance } from './state.js';

export type UtteranceCallback = (u: Utterance) => Promise<void> | void;

/** AssemblyAI takes at most 100 key terms, each 50 characters or fewer. */
const MAX_KEYTERMS = 100;
const MAX_KEYTERM_LENGTH = 50;

/** The authors' surnames in reading names like "Lindqvist and Moreau 2000 - What people need
 *  to stay motivated" or "Halvorsen et al 2026 - ...". Names without a year are skipped. */
export function readingAuthorNames(readingNames: string[]): string[] {
  const names = new Set<string>();
  for (const reading of readingNames) {
    const authors = reading.match(/^(.+?)\s+(?:19|20)\d{2}\b/)?.[1];
    if (!authors) continue;
    for (const part of authors.replace(/\bet al\b\.?/gi, '').split(/,|&|\band\b/)) {
      const name = part.trim();
      if (/^\p{Lu}[\p{L}'’-]*(?: \p{Lu}[\p{L}'’-]*){0,2}$/u.test(name)) names.add(name);
    }
  }
  return [...names];
}

/** Kairos's name, so "Kairos" isn't heard as "Cairo's" or "chiros"; any comma-separated terms in
 *  KAIROS_ASR_KEYTERMS; and the readings' authors, so their names are spelled the way the
 *  readings spell them (KAIROS_ASR_AUTHOR_KEYTERMS=0 leaves the authors out). */
export function transcriptionKeyterms(readingNames: string[] = courseReadingNames()): string[] {
  const extra = (process.env.KAIROS_ASR_KEYTERMS ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const authors = process.env.KAIROS_ASR_AUTHOR_KEYTERMS === '0' ? [] : readingAuthorNames(readingNames);
  return [...new Set(['Kairos', 'Hey Kairos', ...extra, ...authors])]
    .filter((t) => t.length <= MAX_KEYTERM_LENGTH)
    .slice(0, MAX_KEYTERMS);
}

/**
 * KAIROS_ASR: "assemblyai" (the default) streams each session's audio to AssemblyAI;
 * "none" never does, for setups where the client recognizes speech itself (it starts
 * its session with "asr":"client" and sends `utterance` messages) or lines are typed.
 */
export function serverAsrEnabled(): boolean {
  const mode = (process.env.KAIROS_ASR ?? '').trim().toLowerCase();
  if (mode === 'none') return false;
  if (mode && mode !== 'assemblyai') {
    console.warn(`[Ingestion] KAIROS_ASR=${mode} isn't "assemblyai" or "none"; using assemblyai.`);
  }
  return true;
}

export interface IngestionOptions {
  /** Mint the session-scoped utterance id at finalize time. Comes from
   *  SessionState so ids are monotonic across the session. */
  mintId: () => string;
  /** Resolve the active speaker label *at the moment* an utterance
   *  finalizes. We deliberately do not snapshot the label at start: the
   *  prof can change it mid-utterance and the latest value wins. */
  resolveSpeaker: () => string;
}

export class IngestionService {
  private client: StreamingClient | null = null;
  private startedAt = 0;

  constructor(
    private readonly apiKey: string | null,
    private readonly onUtterance: UtteranceCallback,
    private readonly opts: IngestionOptions,
  ) {}

  async start(sampleRate: number): Promise<void> {
    if (!this.apiKey) {
      console.warn('[Ingestion] ASSEMBLYAI_API_KEY missing — live transcription disabled');
      return;
    }
    this.startedAt = Date.now();
    const keyterms = transcriptionKeyterms();
    console.log(`[Ingestion] ${keyterms.length} key terms: ${keyterms.join(', ')}`);

    this.client = new StreamingClient({
      apiKey: this.apiKey,
      sampleRate,
      keyterms,
      onData: (r) => {
        if (!r.isFinal) return;
        const text = r.text.trim();
        if (!text) return;
        const elapsedMs = Date.now() - this.startedAt;
        const utt: Utterance = {
          id: this.opts.mintId(),
          speaker: this.opts.resolveSpeaker(),
          text,
          startMs: Math.max(0, elapsedMs - 2000),
          endMs: elapsedMs,
        };
        // Callback can be async; we don't await here so we don't block the AAI receive loop.
        Promise.resolve(this.onUtterance(utt)).catch((err) => {
          console.error('[Ingestion] onUtterance threw:', err);
        });
      },
      onError: (msg) => {
        console.error('[Ingestion] AAI error:', msg);
      },
    });

    await this.client.connect();
  }

  pushAudio(pcm: Buffer | Uint8Array | Int16Array): void {
    if (!this.client) return;
    let buf: Uint8Array;
    if (pcm instanceof Int16Array) {
      buf = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    } else if (pcm instanceof Buffer) {
      buf = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    } else {
      buf = pcm;
    }
    this.client.stream(buf);
  }

  async stop(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }
}
