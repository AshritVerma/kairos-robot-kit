/**
 * AssemblyAI Universal Streaming v3 client.
 *
 * Ported from `an earlier prototype:backend/assemblyai_v3.py` because the
 * official @assemblyai SDK didn't ship v3 streaming support at the time.
 *
 * Wire protocol (text frames in JSON):
 *   {"type":"SessionBegins","session_id":...}
 *   {"type":"Turn","utterance":"<accumulating text>","end_of_turn":true|false}
 *   {"type":"Error","error":"..."}
 *   {"type":"SessionTerminated"}
 *
 * Audio is sent as raw binary PCM frames (Int16 LE mono at sample_rate).
 */

import WebSocket from 'ws';
import { baseLanguage } from './language.js';

/*
 * Speech models and languages. Checked against AssemblyAI's v3 streaming docs (December 2026):
 *   https://www.assemblyai.com/docs/streaming/api-spec/streaming-websocket
 *   https://www.assemblyai.com/docs/streaming/multilingual-transcription
 *   https://www.assemblyai.com/docs/streaming/select-the-speech-model
 * The `speech_model` query parameter picks the model, and `language_codes` (a JSON list, like
 * `keyterms_prompt`) steers a multilingual model toward the listed languages ("a bias, not a
 * filter"). Unknown parameters are ignored rather than rejected, so the `Begin` message's
 * `configuration.model` is checked against the model asked for.
 */

export const DEFAULT_STREAMING_URL = 'wss://streaming.assemblyai.com/v3/ws';
/** English only; what Kairos has always used, and still the default for English sessions. */
export const ENGLISH_STREAMING_MODEL = 'universal-streaming-english';
/** AssemblyAI's multilingual streaming model, for sessions in other languages. */
export const MULTILINGUAL_STREAMING_MODEL = 'universal-3-6-pro';
/** The languages AssemblyAI's multilingual streaming models take in `language_codes`. */
export const STREAMING_LANGUAGES = new Set([
  'af', 'ar', 'yue', 'ca', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'gl', 'de', 'he', 'hi', 'it', 'ja',
  'ko', 'zh', 'mr', 'no', 'nn', 'fa', 'pt', 'ro', 'ru', 'es', 'sv', 'tr', 'ur', 'vi', 'xh', 'zu',
]);

export interface AsrConfig {
  /** `speech_model`. */
  speechModel: string;
  /** `language_codes`; empty sends none. */
  languageCodes: string[];
}

const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[AAI] ${message}`);
}

/** KAIROS_ASR_LANGUAGE: comma-separated language codes, or "auto" for none; null when unset. */
function asrLanguagesFromEnv(): string[] | null {
  const raw = process.env.KAIROS_ASR_LANGUAGE?.trim();
  if (!raw) return null;
  if (raw.toLowerCase() === 'auto') return [];
  return [...new Set(raw.split(',').map((code) => baseLanguage(code.trim())).filter(Boolean))];
}

/**
 * The speech model and languages to ask for, for a session that speaks `language` (BCP-47):
 *   - KAIROS_ASR_SPEECH_MODEL, when set, is always the model.
 *   - Otherwise English sessions keep ENGLISH_STREAMING_MODEL, and sessions in another language
 *     (or with another language in KAIROS_ASR_LANGUAGE) get MULTILINGUAL_STREAMING_MODEL.
 *   - KAIROS_ASR_LANGUAGE, when set, is `language_codes` ("auto": none, so the model detects the
 *     language); otherwise a session in another language steers the model toward it. The English
 *     model takes none.
 */
export function resolveAsrConfig(language: string | null | undefined): AsrConfig {
  const lang = language ? baseLanguage(language) : 'en';
  const fromEnv = asrLanguagesFromEnv();
  const otherLanguage = lang !== 'en' || (fromEnv ?? []).some((code) => code !== 'en');
  const speechModel = process.env.KAIROS_ASR_SPEECH_MODEL?.trim()
    || (otherLanguage ? MULTILINGUAL_STREAMING_MODEL : ENGLISH_STREAMING_MODEL);
  if (speechModel === ENGLISH_STREAMING_MODEL) {
    if (otherLanguage) warnOnce(`${ENGLISH_STREAMING_MODEL} only hears English, but the session speaks ${language}`);
    return { speechModel, languageCodes: [] };
  }
  const wanted = fromEnv ?? (lang !== 'en' ? [lang] : []);
  const languageCodes = wanted.filter((code) => STREAMING_LANGUAGES.has(code));
  for (const code of wanted) {
    if (!languageCodes.includes(code)) warnOnce(`AssemblyAI's streaming models don't list language "${code}"; not steering toward it`);
  }
  return { speechModel, languageCodes };
}

/** The streaming URL for these options (KAIROS_ASR_URL points it somewhere else, e.g. a local stand-in). */
export function streamingUrl(opts: Pick<StreamingClientOptions, 'apiKey' | 'sampleRate' | 'keyterms' | 'speechModel' | 'languageCodes' | 'url'>): string {
  const keyterms = (opts.keyterms ?? []).filter((t) => t && t.length <= 50).slice(0, 100);
  const languages = opts.languageCodes ?? [];
  return (
    (opts.url ?? (process.env.KAIROS_ASR_URL?.trim() || DEFAULT_STREAMING_URL)) +
    `?token=${encodeURIComponent(opts.apiKey)}` +
    `&speech_model=${encodeURIComponent(opts.speechModel ?? ENGLISH_STREAMING_MODEL)}` +
    `&sample_rate=${opts.sampleRate}` +
    '&encoding=pcm_s16le' +
    (languages.length ? `&language_codes=${encodeURIComponent(JSON.stringify(languages))}` : '') +
    (keyterms.length ? `&keyterms_prompt=${encodeURIComponent(JSON.stringify(keyterms))}` : '')
  );
}

export interface SessionOpened {
  sessionId: string;
}

export interface TranscriptResult {
  text: string;
  isFinal: boolean;
}

export interface StreamingClientOptions {
  apiKey: string;
  sampleRate: number;
  /** Words to recognise more readily (AssemblyAI allows up to 100, each 50 characters or fewer). */
  keyterms?: string[];
  /** `speech_model`; ENGLISH_STREAMING_MODEL by default (resolveAsrConfig picks one for a language). */
  speechModel?: string;
  /** `language_codes`: languages to steer a multilingual model toward. */
  languageCodes?: string[];
  /** The streaming endpoint; KAIROS_ASR_URL, else AssemblyAI's. */
  url?: string;
  onOpen?: (s: SessionOpened) => void;
  onData?: (r: TranscriptResult) => void;
  onError?: (msg: string) => void;
  onClose?: () => void;
}

export class StreamingClient {
  private ws: WebSocket | null = null;
  private running = false;
  private currentUtterance = '';

  constructor(private readonly opts: StreamingClientOptions) {}

  async connect(): Promise<void> {
    const url = streamingUrl(this.opts);

    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { maxPayload: 0 });
      this.ws = ws;

      const cleanup = () => {
        ws.removeAllListeners();
      };

      ws.once('open', () => {
        this.running = true;
        console.log('[AAI] connected');
        cleanup();
        // Re-attach the long-lived handlers.
        this.attachHandlers(ws);
        resolve();
      });

      ws.once('error', (err: Error) => {
        cleanup();
        const msg = err.message || String(err);
        console.error('[AAI] connect failed:', msg);
        if (this.opts.onError) this.opts.onError(msg);
        reject(err);
      });
    });
  }

  private attachHandlers(ws: WebSocket): void {
    ws.on('message', (raw) => {
      let msg: {
        type?: string;
        session_id?: string;
        id?: string;
        configuration?: { model?: string };
        utterance?: string;
        end_of_turn?: boolean;
        error?: string;
      };
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        console.warn('[AAI] non-JSON frame ignored');
        return;
      }
      switch (msg.type) {
        case 'SessionBegins':
          if (this.opts.onOpen && typeof msg.session_id === 'string') {
            this.opts.onOpen({ sessionId: msg.session_id });
          }
          break;
        case 'Begin': {
          // v3's session start, with the configuration AssemblyAI applied.
          const asked = this.opts.speechModel ?? ENGLISH_STREAMING_MODEL;
          const model = msg.configuration?.model;
          if (model && model !== asked) console.warn(`[AAI] asked for speech model ${asked}, but the session uses ${model}`);
          if (this.opts.onOpen && typeof msg.id === 'string') this.opts.onOpen({ sessionId: msg.id });
          break;
        }
        case 'Turn': {
          const utterance = msg.utterance ?? '';
          const endOfTurn = msg.end_of_turn === true;
          if (utterance) {
            this.currentUtterance = utterance;
            if (!endOfTurn && this.opts.onData) {
              this.opts.onData({ text: utterance, isFinal: false });
            }
          }
          if (endOfTurn && this.currentUtterance && this.opts.onData) {
            console.log(`[AAI] finalized: ${this.currentUtterance.slice(0, 80)}...`);
            this.opts.onData({ text: this.currentUtterance, isFinal: true });
            this.currentUtterance = '';
          }
          break;
        }
        case 'Error':
          if (this.opts.onError) this.opts.onError(msg.error ?? 'Unknown error');
          break;
        case 'SessionTerminated':
          console.log('[AAI] session terminated by server');
          ws.close();
          break;
        default:
          // Unknown — ignore.
          break;
      }
    });

    ws.on('close', () => {
      this.running = false;
      console.log('[AAI] socket closed');
      if (this.opts.onClose) this.opts.onClose();
    });

    ws.on('error', (err: Error) => {
      console.error('[AAI] error:', err.message || err);
      if (this.opts.onError) this.opts.onError(err.message || String(err));
    });
  }

  /** Send a chunk of PCM audio. Drops the chunk if not connected. */
  stream(audio: Buffer | Uint8Array): void {
    if (!this.ws || !this.running) return;
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(audio, { binary: true });
  }

  async close(): Promise<void> {
    this.running = false;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
