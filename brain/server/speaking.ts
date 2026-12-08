/**
 * Loop 4 — Speaking. Streams MP3 audio from ElevenLabs to the WebSocket
 * client as binary chunks, framed by `speech_start` / `speech_end` JSON.
 *
 * Mirrors `an earlier prototype:backend/speaking.py`. We talk to the
 * ElevenLabs `/v1/text-to-speech/:voice/stream` endpoint directly via
 * fetch (same approach as the existing /api/tts route) so we don't
 * depend on the SDK.
 */

import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { baseLanguage, canonicalLanguage, fillerTranslations, isEnglish } from './language.js';

export const FILLER_DELAY_MS = 1000;
export const FILLER_AUDIO_VERSION = 'v2_short';
export const FILLER_LINES = ["Let's see.", 'Good question.', 'Hmm.'];

/** The filler lines for a session's language (language.ts has the translations); null if it has none. */
export function fillerLinesFor(language?: string | null): string[] | null {
  return isEnglish(language) ? FILLER_LINES : fillerTranslations(language);
}

const STATIC_DIR = path.resolve(process.cwd(), 'static');
const ELEVENLABS_MODEL = process.env.ELEVENLABS_MODEL_ID ?? 'eleven_turbo_v2_5';
const ELEVENLABS_DEFAULT_VOICE = process.env.ELEVENLABS_VOICE_ID ?? 'EXAVITQu4vr4xnSDxMaL';

let _fillerIndex = 0;
function nextFillerIndex(): number {
  const idx = _fillerIndex;
  _fillerIndex = (_fillerIndex + 1) % FILLER_LINES.length;
  return idx;
}

function fillerPath(idx: number, language?: string | null): string {
  if (isEnglish(language)) return path.join(STATIC_DIR, `filler_audio_${FILLER_AUDIO_VERSION}_${idx}.mp3`);
  return path.join(STATIC_DIR, `filler_audio_${FILLER_AUDIO_VERSION}_${baseLanguage(language!)}_${idx}.mp3`);
}

const VOICE_SETTINGS = {
  stability: 0.5,
  similarity_boost: 0.75,
  style: 0.0,
  use_speaker_boost: true,
} as const;

/** Callbacks the speaking layer uses to push to the WS session. */
export interface SpeakSink {
  sendJson: (obj: Record<string, unknown>) => void;
  sendBinary: (buf: Uint8Array) => void;
}

/** Optional attribution metadata broadcast alongside the spoken text.
 *  Drives the inline trigger + quote chips on the Kairos utterance and
 *  the entry in the Why panel. Pure metadata — no effect on TTS. */
export interface SpeakAttribution {
  trigger?: { utteranceIds: string[]; speakers: string[]; snippet: string };
  quotes?: Array<{ source: string; verbatim: string; kind: 'past' | 'current' }>;
}

/** Stream a TTS response into the sink. Honors `signal` so that a session
 *  close (or any caller-driven cancellation) aborts the upstream fetch and
 *  stops emitting frames. `repeat` marks a line said again on request.
 *  Returns the number of characters the voice service took on for
 *  synthesis: 0 when there is no key (the line went out as text only) or the
 *  service refused the request. A line cut short after that still counts whole:
 *  the service was sent all of it. */
export async function speak(
  sink: SpeakSink,
  text: string,
  voiceId?: string | null,
  signal?: AbortSignal,
  attribution?: SpeakAttribution,
  repeat = false,
): Promise<number> {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  if (signal?.aborted) return 0;

  // Always broadcast the spoken text — the transcript UI relies on this
  // even when ElevenLabs is unavailable. Attribution is included when
  // available so the frontend can render trigger/quote chips inline.
  const payload: Record<string, unknown> = { type: 'agent_utterance', text: trimmed };
  if (attribution?.trigger) payload.trigger = attribution.trigger;
  if (attribution?.quotes && attribution.quotes.length > 0) payload.quotes = attribution.quotes;
  if (repeat) payload.repeat = true;
  sink.sendJson(payload);

  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    console.warn('[Speaking] ELEVENLABS_API_KEY missing — skipping TTS audio');
    return 0;
  }

  const effectiveVoice = (voiceId || ELEVENLABS_DEFAULT_VOICE).trim();
  sink.sendJson({ type: 'speech_start' });

  let accepted = 0;
  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(effectiveVoice)}/stream?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          accept: 'audio/mpeg',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          text: trimmed,
          model_id: ELEVENLABS_MODEL,
          voice_settings: VOICE_SETTINGS,
        }),
        signal,
      },
    );

    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '');
      console.error('[Speaking] ElevenLabs error', response.status, detail);
      sink.sendJson({ type: 'error', message: `TTS failed (${response.status})` });
      sink.sendJson({ type: 'speech_end' });
      return 0; // refused: nothing was synthesized
    }

    accepted = trimmed.length;
    const reader = response.body.getReader();
    while (true) {
      if (signal?.aborted) {
        try { await reader.cancel(); } catch { /* ignore */ }
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length) sink.sendBinary(value);
    }
    sink.sendJson({ type: 'speech_end' });
    return accepted;
  } catch (err) {
    if (signal?.aborted) return accepted;
    console.error('[Speaking] error:', err);
    sink.sendJson({ type: 'error', message: `TTS exception: ${String(err)}` });
    sink.sendJson({ type: 'speech_end' });
    return accepted;
  }
}

/**
 * Play a pre-generated filler clip with a 1s delay so cold-call responses
 * don't feel abrupt. Returns once the filler finishes playing. Silently
 * skips if the file is missing, or the session's language has no fillers.
 * Fillers in a language other than English are made the first time it needs them.
 */
export async function playFiller(sink: SpeakSink, language?: string | null): Promise<void> {
  const lines = fillerLinesFor(language);
  if (!lines) return;
  const delay = new Promise((r) => setTimeout(r, FILLER_DELAY_MS));
  const idx = nextFillerIndex();
  const text = lines[idx];
  const filePath = fillerPath(idx, language);
  if (!isEnglish(language)) await makeFiller(text, filePath);
  let bytes: Buffer;
  try {
    const s = await stat(filePath);
    if (s.size <= 100) {
      console.warn(`[Speaking] filler ${filePath} too small (${s.size} bytes), skipping`);
      return;
    }
    bytes = await readFile(filePath);
  } catch {
    console.warn(`[Speaking] filler audio not found at ${filePath}, skipping`);
    return;
  }
  await delay;
  // Tag filler utterances so consumers (and tests) can distinguish them
  // from the real contribution that follows. Filler never carries
  // trigger/quote attribution.
  sink.sendJson({ type: 'agent_utterance', text, filler: true });
  sink.sendJson({ type: 'speech_start' });
  // Send in 4096-byte chunks to match the web frontend buffering pattern.
  for (let off = 0; off < bytes.length; off += 4096) {
    sink.sendBinary(bytes.subarray(off, Math.min(off + 4096, bytes.length)));
  }
  sink.sendJson({ type: 'speech_end' });
}

async function fillerExists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).size > 100;
  } catch {
    return false;
  }
}

/** Make one filler clip with ElevenLabs unless it's there already. Without a key it does nothing. */
async function makeFiller(text: string, filePath: string): Promise<void> {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey || (await fillerExists(filePath))) return;
  try {
    await mkdir(STATIC_DIR, { recursive: true });
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(ELEVENLABS_DEFAULT_VOICE)}/stream?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          accept: 'audio/mpeg',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          text,
          model_id: ELEVENLABS_MODEL,
          voice_settings: VOICE_SETTINGS,
        }),
      },
    );
    if (!response.ok || !response.body) {
      console.warn(`[Speaking] failed to generate filler "${text}": ${response.status}`);
      return;
    }
    const buf = Buffer.from(await response.arrayBuffer());
    await writeFile(filePath, buf);
    console.log(`[Speaking] saved filler "${text}" -> ${filePath} (${buf.length} bytes)`);
  } catch (err) {
    console.warn(`[Speaking] error generating filler "${text}":`, err);
  }
}

/**
 * Generate any missing filler MP3 files on startup: the English ones, and
 * KAIROS_LANGUAGE's if Kairos speaks another language by default. Idempotent.
 * If ElevenLabs key is missing we just log and continue — `playFiller`
 * gracefully no-ops on missing files.
 */
export async function generateFillerAudio(): Promise<void> {
  if (!process.env.ELEVENLABS_API_KEY) {
    console.log('[Speaking] ELEVENLABS_API_KEY missing — skipping filler audio generation');
    return;
  }
  const defaultLanguage = canonicalLanguage(process.env.KAIROS_LANGUAGE);
  for (const language of [null, ...(isEnglish(defaultLanguage) ? [] : [defaultLanguage])]) {
    const lines = fillerLinesFor(language) ?? [];
    const missing: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (!(await fillerExists(fillerPath(i, language)))) missing.push(i);
    }
    if (lines.length && missing.length === 0) {
      console.log(`[Speaking] filler audio variants already exist${language ? ` (${language})` : ''}`);
      continue;
    }
    if (missing.length) console.log(`[Speaking] generating ${missing.length} filler variant(s)${language ? ` (${language})` : ''}…`);
    for (const idx of missing) await makeFiller(lines[idx], fillerPath(idx, language));
  }
}
