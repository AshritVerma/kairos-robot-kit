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
    const keyterms = (this.opts.keyterms ?? []).filter((t) => t && t.length <= 50).slice(0, 100);
    const url =
      'wss://streaming.assemblyai.com/v3/ws' +
      `?token=${encodeURIComponent(this.opts.apiKey)}` +
      '&speech_model=universal-streaming-english' +
      `&sample_rate=${this.opts.sampleRate}` +
      '&encoding=pcm_s16le' +
      (keyterms.length ? `&keyterms_prompt=${encodeURIComponent(JSON.stringify(keyterms))}` : '');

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
      let msg: { type?: string; session_id?: string; utterance?: string; end_of_turn?: boolean; error?: string };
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
