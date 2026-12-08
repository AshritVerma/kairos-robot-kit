import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { mkdir, appendFile, readFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import Anthropic from '@anthropic-ai/sdk';
import { CLASS_TRANSCRIPTS_SEED_PATH, ingestDocument, ingestPdf, isRagAvailable, isRagPopulated, loadSeedStore, loadStoreFromDisk, retrieveContext, saveStoreToDisk, store } from './rag.js';
import { ensureClassTextsIngested, readingTextFromFile, sourceNameFromFilename } from './classTexts.js';
import { ensureClassTranscriptsIngested } from './classTranscripts.js';
import { loadMomentsFromSeed, momentIndexStats } from './momentIndex.js';
import { attachWsAudio, liveSessionOverview } from './wsAudio.js';
import { describeAccess, guardApi, listenHost, originListed } from './access.js';
import { AGENT_NAME, HEARD_AS, IS_DEFAULT_NAME, nameForClients } from './agentName.js';
import { generateFillerAudio } from './speaking.js';
import { FAST_MODEL, GENERAL_MODEL, SPEECH_MODEL, replyOptions } from './models.js';
import { createLlmClient, describeLlm, llmWarnings } from './llm.js';
import { describeEmbeddings } from './embeddings.js';
import {
  buildContributionCheckSystem,
  buildContributionStreamSystem,
} from './legacyPrompts.js';
import {
  resolveCourseContext,
  setCourseContextOverride,
  getCourseContextOverride,
  COURSE_CONTEXT_DEFAULT,
} from './prompts.js';

// Multer for multipart PDF uploads from the web frontend (`POST /api/readings/upload`).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const app = express();
const port = Number(process.env.PORT ?? 8787);
export const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
const anthropicModel = GENERAL_MODEL;
const anthropicCheckModel = FAST_MODEL;
const elevenLabsVoiceId = process.env.ELEVENLABS_VOICE_ID ?? 'EXAVITQu4vr4xnSDxMaL';
const elevenLabsModelId = process.env.ELEVENLABS_MODEL_ID ?? 'eleven_turbo_v2_5';

// Other websites get CORS headers only when they are listed in KAIROS_ALLOWED_ORIGINS;
// guardApi then refuses requests from sites that aren't, and asks for the token if one is set.
app.use(cors({ origin: (origin, done) => done(null, originListed(origin)) }));
app.use(guardApi);
app.use(express.json({ limit: '50mb' }));

// Anthropic's client, or one with the same shape for another provider (llm.ts).
const anthropicClient = createLlmClient();

function getTextContent(content: Anthropic.MessageParam['content'] | Anthropic.Message['content']): string {
  if (typeof content === 'string') {
    return content;
  }

  return content
    .map((block) => {
      if (block.type === 'text') {
        return block.text;
      }
      return '';
    })
    .join('')
    .trim();
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    return null;
  }

  try {
    return JSON.parse(match[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function requireAnthropic(res: Response): Anthropic | null {
  if (!anthropicClient) {
    res.status(500).json({ error: 'No language model configured: set ANTHROPIC_API_KEY in .env, or see docs/models.md' });
    return null;
  }
  return anthropicClient;
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

/**
 * Legacy REST endpoints from the earlier web prototypes.
 * The web frontend talks to `/ws/audio` for the live loop and only uses the
 * RAG/readings/session admin routes for the side panel. Everything below is
 * kept for backwards compatibility with external scripts but is gated off by
 * default — set KAIROS_ENABLE_LEGACY_REST=1 to expose them. Without the flag
 * they 404 with JSON, which means the unauthenticated AAI temp-token mint
 * (`/api/realtime-token`), the unused contribution/paper/feedback endpoints,
 * and the redundant `/api/intent-check` are not reachable from a public
 * deploy.
 */
const LEGACY_REST_ENABLED = process.env.KAIROS_ENABLE_LEGACY_REST === '1';
const LEGACY_REST_PATHS = new Set<string>([
  '/api/realtime-token',
  '/api/diarize',
  '/api/contribution/check',
  '/api/contribution/stream',
  '/api/intent-check',
  '/api/tts',
  '/api/paper',
  '/api/paper/save',
  '/api/paper/generate',
  '/api/feedback',
]);
app.use((req, res, next) => {
  if (!LEGACY_REST_ENABLED && LEGACY_REST_PATHS.has(req.path)) {
    res.status(404).json({
      error: `Legacy endpoint disabled. Set KAIROS_ENABLE_LEGACY_REST=1 to enable ${req.path}.`,
    });
    return;
  }
  next();
});
if (LEGACY_REST_ENABLED) {
  console.log('[Server] Legacy REST endpoints enabled (KAIROS_ENABLE_LEGACY_REST=1)');
}

app.post('/api/realtime-token', async (_req, res) => {
  const apiKey = process.env.ASSEMBLYAI_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: 'ASSEMBLYAI_API_KEY is missing in .env' });
    return;
  }

  try {
    const tokenResponse = await fetch('https://streaming.assemblyai.com/v3/token?expires_in_seconds=60', {
      method: 'GET',
      headers: {
        authorization: apiKey
      }
    });

    const data = await tokenResponse.json();

    if (!tokenResponse.ok) {
      res.status(tokenResponse.status).json(data);
      return;
    }

    res.json(data);
  } catch (error) {
    res.status(500).json({ error: 'Unable to create AssemblyAI realtime token', detail: String(error) });
  }
});

// Diarize audio via AssemblyAI async transcription
app.post('/api/diarize', async (req: Request, res: Response) => {
  const apiKey = process.env.ASSEMBLYAI_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: 'ASSEMBLYAI_API_KEY is missing' });
    return;
  }

  const audioBase64 = String(req.body.audioBase64 ?? '').trim();
  const contentType = String(req.body.contentType ?? 'audio/webm').trim();
  if (!audioBase64) {
    res.status(400).json({ error: 'audioBase64 is required' });
    return;
  }

  try {
    // Step 1: Upload the audio file
    const audioBuffer = Buffer.from(audioBase64, 'base64');
    const uploadRes = await fetch('https://api.assemblyai.com/v2/upload', {
      method: 'POST',
      headers: { authorization: apiKey, 'content-type': contentType },
      body: audioBuffer,
    });
    if (!uploadRes.ok) {
      const err = await uploadRes.text();
      res.status(uploadRes.status).json({ error: 'Upload failed', detail: err });
      return;
    }
    const { upload_url } = (await uploadRes.json()) as { upload_url: string };

    // Step 2: Request transcription with speaker diarization
    const transcriptRes = await fetch('https://api.assemblyai.com/v2/transcript', {
      method: 'POST',
      headers: { authorization: apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        audio_url: upload_url,
        speaker_labels: true,
      }),
    });
    if (!transcriptRes.ok) {
      const err = await transcriptRes.text();
      res.status(transcriptRes.status).json({ error: 'Transcription request failed', detail: err });
      return;
    }
    const { id: transcriptId } = (await transcriptRes.json()) as { id: string };

    // Step 3: Poll until complete
    const POLL_INTERVAL = 3000;
    const MAX_POLLS = 200; // ~10 minutes max
    for (let i = 0; i < MAX_POLLS; i++) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL));
      const pollRes = await fetch(`https://api.assemblyai.com/v2/transcript/${transcriptId}`, {
        headers: { authorization: apiKey },
      });
      const result = (await pollRes.json()) as {
        status: string;
        text?: string;
        utterances?: Array<{ speaker: string; text: string; start: number; end: number }>;
        error?: string;
      };

      if (result.status === 'completed') {
        const utterances = (result.utterances ?? []).map((u) => ({
          speaker: u.speaker,
          text: u.text,
          startMs: u.start,
          endMs: u.end,
        }));
        const diarizedText = utterances
          .map((u) => `[Speaker ${u.speaker}] ${u.text}`)
          .join('\n');

        res.json({
          ok: true,
          transcript: result.text ?? '',
          diarizedTranscript: diarizedText,
          utterances,
          speakerCount: new Set(utterances.map((u) => u.speaker)).size,
        });
        return;
      }

      if (result.status === 'error') {
        res.status(500).json({ error: 'Transcription failed', detail: result.error });
        return;
      }
    }

    res.status(504).json({ error: 'Transcription timed out' });
  } catch (error) {
    console.error('[/api/diarize]', error);
    res.status(500).json({ error: 'Diarization failed', detail: String(error) });
  }
});

app.post('/api/contribution/check', async (req: Request, res: Response) => {
  const client = requireAnthropic(res);
  if (!client) {
    return;
  }

  const sourceText = String(req.body.sourceText ?? '').trim();
  const sourcePdfsBase64: string[] = Array.isArray(req.body.sourcePdfsBase64)
    ? req.body.sourcePdfsBase64.filter((s: unknown) => typeof s === 'string' && s)
    : [];
  const backgroundReadingsBase64: string[] = Array.isArray(req.body.backgroundReadingsBase64)
    ? req.body.backgroundReadingsBase64.filter((s: unknown) => typeof s === 'string' && s)
    : [];
  const pastTranscripts: string[] = Array.isArray(req.body.pastTranscripts)
    ? req.body.pastTranscripts.filter((s: unknown) => typeof s === 'string' && s)
    : [];
  const recentTranscript = String(req.body.recentTranscript ?? '').trim();
  const conversationHistory = Array.isArray(req.body.conversationHistory)
    ? req.body.conversationHistory.map((item: unknown) => String(item))
    : [];

  const isTestMode = Boolean(req.body.testMode);

  if (!recentTranscript) {
    res.status(400).json({ error: 'recentTranscript is required' });
    return;
  }

  const useRag = !isTestMode && isRagPopulated();
  let ragContext = '';
  if (useRag) {
    try {
      ragContext = await retrieveContext(recentTranscript + ' ' + conversationHistory.slice(-3).join(' '));
    } catch (ragErr) {
      console.error('[RAG retrieval failed, falling back to full context]', ragErr);
    }
  }

  const discussionParts: string[] = [
    'RECENT DISCUSSION:',
    recentTranscript,
    '',
    'HISTORY:',
    conversationHistory.join('\n'),
  ];

  if (ragContext) {
    discussionParts.push('', 'RELEVANT PASSAGES (retrieved from readings and past discussions):', ragContext);
  } else if (pastTranscripts.length > 0) {
    discussionParts.push('', 'PAST CLASS DISCUSSIONS (excerpts from previous sessions):', pastTranscripts.join('\n\n---\n\n'));
  }

  discussionParts.push(
    '',
    `Decide if ${AGENT_NAME} should signal it has something worth exploring right now.`,
    'The live conversation is your primary material. Invoke a reading or past discussion only if the connection is genuinely illuminating — but a strong contribution can stand on the discussion alone.',
    'Return strict JSON with keys: shouldSpeak (boolean), rationale (string), confidence (number 0-1), suggestedAngle (string).'
  );
  const discussionText = discussionParts.join('\n');

  // Hybrid mode: full-context PDFs (marked "Full") + RAG-retrieved passages coexist
  const contentBlocks: any[] = [];

  if (sourcePdfsBase64.length > 0) {
    for (const data of sourcePdfsBase64) {
      contentBlocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
    }
    if (sourceText) {
      contentBlocks.push({ type: 'text', text: `TODAY'S READING TEXT:\n${sourceText}` });
    }
  }

  if (backgroundReadingsBase64.length > 0) {
    contentBlocks.push({ type: 'text', text: 'BACKGROUND READINGS (full context — reference only when genuinely relevant):' });
    for (const data of backgroundReadingsBase64) {
      contentBlocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
    }
  }

  contentBlocks.push({ type: 'text', text: discussionText });

  let userContent: Anthropic.MessageParam['content'];
  if (contentBlocks.length === 1 && contentBlocks[0].type === 'text') {
    userContent = contentBlocks[0].text;
  } else {
    userContent = contentBlocks as Anthropic.MessageParam['content'];
  }

  try {
    const response = await client.messages.create({
      model: anthropicCheckModel,
      ...replyOptions(anthropicCheckModel, 300),
      system: buildContributionCheckSystem(resolveCourseContext()),
      messages: [{ role: 'user', content: userContent }]
    });

    const responseText = getTextContent(response.content);
    const parsed = extractJsonObject(responseText);

    const shouldSpeak = Boolean(parsed?.shouldSpeak);
    const rationale = String(parsed?.rationale ?? 'No rationale returned');
    const confidence = Number(parsed?.confidence ?? 0);
    const suggestedAngle = String(parsed?.suggestedAngle ?? '');

    res.json({
      shouldSpeak,
      rationale,
      confidence,
      suggestedAngle,
      usage: {
        input_tokens: response.usage?.input_tokens ?? 0,
        output_tokens: response.usage?.output_tokens ?? 0
      }
    });
  } catch (error) {
    console.error('[/api/contribution/check]', error);
    res.status(500).json({ error: 'Failed to evaluate contribution readiness', detail: String(error) });
  }
});

app.post('/api/contribution/stream', async (req: Request, res: Response) => {
  const client = requireAnthropic(res);
  if (!client) {
    return;
  }

  const sourceText = String(req.body.sourceText ?? '').trim();
  const sourcePdfsBase64: string[] = Array.isArray(req.body.sourcePdfsBase64)
    ? req.body.sourcePdfsBase64.filter((s: unknown) => typeof s === 'string' && s)
    : [];
  const backgroundReadingsBase64: string[] = Array.isArray(req.body.backgroundReadingsBase64)
    ? req.body.backgroundReadingsBase64.filter((s: unknown) => typeof s === 'string' && s)
    : [];
  const pastTranscripts: string[] = Array.isArray(req.body.pastTranscripts)
    ? req.body.pastTranscripts.filter((s: unknown) => typeof s === 'string' && s)
    : [];
  const recentTranscript = String(req.body.recentTranscript ?? '').trim();
  const conversationHistory = Array.isArray(req.body.conversationHistory)
    ? req.body.conversationHistory.map((item: unknown) => String(item))
    : [];
  const suggestedAngle = String(req.body.suggestedAngle ?? '').trim();

  const isTestMode = Boolean(req.body.testMode);

  if (!recentTranscript) {
    res.status(400).json({ error: 'recentTranscript is required' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const useRag = !isTestMode && isRagPopulated();
  let ragContext = '';
  if (useRag) {
    try {
      ragContext = await retrieveContext(recentTranscript + ' ' + conversationHistory.slice(-3).join(' ') + ' ' + suggestedAngle);
    } catch (ragErr) {
      console.error('[RAG retrieval failed for stream, falling back]', ragErr);
    }
  }

  const discussionParts: string[] = [
    'RECENT DISCUSSION:',
    recentTranscript,
    '',
    'HISTORY:',
    conversationHistory.join('\n'),
  ];

  if (ragContext) {
    discussionParts.push('', 'RELEVANT PASSAGES (retrieved from readings and past discussions):', ragContext);
  } else if (pastTranscripts.length > 0) {
    discussionParts.push('', 'PAST CLASS DISCUSSIONS (for cross-session connections):', pastTranscripts.join('\n\n---\n\n'));
  }

  discussionParts.push(
    '',
    suggestedAngle ? `SUGGESTED ANGLE (use only if it fits what's happening now): ${suggestedAngle}` : '',
    'Draft a spoken contribution. Follow the live conversation first.',
    'Requirements: 1–2 sentences (30–70 words), ends with a question or a point that invites response. Tone: calm, curious, slightly challenging. Speak naturally.'
  );
  const discussionText = discussionParts.filter(Boolean).join('\n');

  // Hybrid mode: full-context PDFs (marked "Full") + RAG-retrieved passages coexist
  const contentBlocks: any[] = [];

  if (sourcePdfsBase64.length > 0) {
    for (const data of sourcePdfsBase64) {
      contentBlocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
    }
    if (sourceText) {
      contentBlocks.push({ type: 'text', text: `TODAY'S READING TEXT:\n${sourceText}` });
    }
  }

  if (backgroundReadingsBase64.length > 0) {
    contentBlocks.push({ type: 'text', text: 'BACKGROUND READINGS (full context — draw on these only when the connection is genuine and illuminating):' });
    for (const data of backgroundReadingsBase64) {
      contentBlocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
    }
  }

  contentBlocks.push({ type: 'text', text: discussionText });

  let userContent: Anthropic.MessageParam['content'];
  if (contentBlocks.length === 1 && contentBlocks[0].type === 'text') {
    userContent = contentBlocks[0].text;
  } else {
    userContent = contentBlocks as Anthropic.MessageParam['content'];
  }

  let fullText = '';
  let inputTokens = 0;
  let outputTokens = 0;

  try {
    const stream = client.messages.stream({
      model: SPEECH_MODEL,
      ...replyOptions(SPEECH_MODEL, 200),
      system: buildContributionStreamSystem(resolveCourseContext()),
      messages: [{ role: 'user', content: userContent }]
    });

    for await (const event of stream as AsyncIterable<any>) {
      if (event.type === 'message_start' && event.message?.usage) {
        inputTokens = event.message.usage.input_tokens ?? 0;
      }
      if (event.type === 'message_delta' && event.usage) {
        outputTokens = event.usage.output_tokens ?? 0;
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        const text = String(event.delta.text ?? '');
        fullText += text;
        res.write(`event: delta\ndata: ${JSON.stringify({ text })}\n\n`);
      }
    }

    res.write(`event: done\ndata: ${JSON.stringify({ text: fullText.trim(), usage: { input_tokens: inputTokens, output_tokens: outputTokens } })}\n\n`);
    res.end();
  } catch (error) {
    console.error('[/api/contribution/stream]', error);
    res.write(`event: error\ndata: ${JSON.stringify({ error: String(error) })}\n\n`);
    res.end();
  }
});

app.post('/api/intent-check', async (req: Request, res: Response) => {
  const client = requireAnthropic(res);
  if (!client) return;

  const text = String(req.body.text ?? '').trim();
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }

  try {
    const response = await client.messages.create({
      model: anthropicCheckModel,
      ...replyOptions(anthropicCheckModel, 10),
      system: [
        `You monitor a live classroom transcript for commands addressed to an AI named ${AGENT_NAME}.`,
        'Reply with exactly one word — no punctuation, no explanation:',
        `  speak  — someone is inviting or commanding ${AGENT_NAME} to contribute, respond, or go ahead`,
        `  null   — ${AGENT_NAME} is mentioned but no command is being given, or ${AGENT_NAME} is being discussed`
      ].join('\n'),
      messages: [{ role: 'user', content: `Last words spoken: "${text}"` }]
    });

    const raw = getTextContent(response.content).trim().toLowerCase();
    res.json({ intent: raw === 'speak' ? 'speak' : null });
  } catch (error) {
    res.status(500).json({ error: 'Intent check failed', detail: String(error) });
  }
});

app.post('/api/tts', async (req: Request, res: Response) => {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: 'ELEVENLABS_API_KEY is missing in .env' });
    return;
  }

  const text = String(req.body.text ?? '').trim();
  const voiceId = String(req.body.voiceId ?? elevenLabsVoiceId);

  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }

  try {
    const ttsResponse = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          accept: 'audio/mpeg',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          text,
          model_id: elevenLabsModelId,
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75,
            style: 0.35
          }
        })
      }
    );

    if (!ttsResponse.ok) {
      const errorText = await ttsResponse.text();
      console.error('[TTS] ElevenLabs error', ttsResponse.status, errorText);
      res.status(ttsResponse.status).json({ error: 'ElevenLabs request failed', detail: errorText });
      return;
    }

    if (!ttsResponse.body) {
      res.status(502).json({ error: 'No audio stream returned from ElevenLabs' });
      return;
    }

    res.setHeader('Content-Type', 'audio/mpeg');
    Readable.fromWeb(ttsResponse.body as any).pipe(res);
  } catch (error) {
    res.status(500).json({ error: 'Failed to synthesize audio', detail: String(error) });
  }
});

// ── RAG ─────────────────────────────────────────────────────────

app.get('/api/rag/status', (_req: Request, res: Response) => {
  res.json({
    available: isRagAvailable(),
    populated: isRagPopulated(),
    ...store.stats(),
  });
});

app.post('/api/rag/ingest', async (req: Request, res: Response) => {
  const isTestMode = Boolean(req.body.testMode);

  if (isTestMode) {
    res.json({ ok: true, chunksAdded: 0, ...store.stats() });
    return;
  }

  if (!isRagAvailable()) {
    res.status(501).json({ error: 'RAG is not available — no embeddings configured (OPENAI_API_KEY or KAIROS_EMBED_BASE_URL)' });
    return;
  }

  const name = String(req.body.name ?? '').trim();
  const sourceType: 'reading' | 'transcript' = req.body.sourceType === 'transcript' ? 'transcript' : 'reading';
  const text = String(req.body.text ?? '').trim();
  const pdfBase64 = String(req.body.pdfBase64 ?? '').trim();

  if (!name) {
    res.status(400).json({ error: 'name is required' });
    return;
  }

  if (!text && !pdfBase64) {
    res.status(400).json({ error: 'text or pdfBase64 is required' });
    return;
  }

  if (store.isProtected(name)) {
    res.status(403).json({ error: `"${name}" is a built-in Class Text and cannot be re-ingested.` });
    return;
  }

  try {
    let result;
    if (pdfBase64) {
      result = await ingestPdf(name, pdfBase64, sourceType);
    } else {
      result = await ingestDocument(name, text, sourceType);
    }
    res.json({ ok: true, ...result, ...store.stats() });
  } catch (error) {
    console.error('[/api/rag/ingest]', error);
    res.status(500).json({ error: 'Ingestion failed', detail: String(error) });
  }
});

app.post('/api/rag/delete-source', async (req: Request, res: Response) => {
  const name = String(req.body.name ?? '').trim();
  if (!name) {
    res.status(400).json({ error: 'name is required' });
    return;
  }

  if (!store.hasSource(name)) {
    res.status(404).json({ error: `Source "${name}" not found in RAG store` });
    return;
  }

  if (store.isProtected(name)) {
    res.status(403).json({ error: `"${name}" is a built-in Class Text and cannot be removed.` });
    return;
  }

  store.removeSource(name);
  await saveStoreToDisk().catch((err) => console.error('[RAG] Failed to persist after delete:', err));
  console.log(`[RAG] Deleted source "${name}"`);
  res.json({ ok: true, ...store.stats() });
});

// ── legacy RAG adapters (consumed by public/app.js) ───────────
// These translate the legacy an earlier prototype REST shape onto the RAG store so
// the vanilla-JS frontend works unchanged.

// `priority` is not modelled in the RAG store. We default everything to
// "primary" and accept patches as a no-op for now (the frontend uses this
// only for visual archive grouping).
const _readingPriorities = new Map<string, 'primary' | 'secondary'>();

function readingIdForSource(name: string): string {
  // Use the source name itself as the id; URL-encoded by the frontend.
  return name;
}

function ragSourceToReading(s: ReturnType<typeof store.stats>['sourceDetails'][number]) {
  // Mirror the an earlier prototype `ReadingMetadata` shape closely enough for app.js.
  return {
    id: readingIdForSource(s.name),
    title: s.name,
    filename: `${s.name}.pdf`,
    page_count: 0,
    char_count: 0,
    chunks: s.chunks,
    uploaded_at: 0,
    priority: _readingPriorities.get(s.name) ?? 'primary',
    built_in: s.builtIn,
    source_type: s.sourceType,
  };
}

app.get('/api/readings', (_req: Request, res: Response) => {
  // Show only `reading` sources (transcripts surface in /api/rag/sources).
  const stats = store.stats();
  const readings = stats.sourceDetails
    .filter((s) => s.sourceType === 'reading')
    .map(ragSourceToReading);
  res.json(readings);
});

app.delete('/api/readings/:id', async (req: Request, res: Response) => {
  const id = decodeURIComponent(String(req.params.id));
  if (!store.hasSource(id)) {
    res.status(404).json({ error: `Reading "${id}" not found` });
    return;
  }
  if (store.isProtected(id)) {
    res.status(403).json({ error: `"${id}" is a built-in source and cannot be removed.` });
    return;
  }
  store.removeSource(id);
  _readingPriorities.delete(id);
  await saveStoreToDisk().catch((err) => console.error('[RAG] Failed to persist after delete:', err));
  console.log(`[RAG] Deleted reading "${id}" (via /api/readings)`);
  res.json({ ok: true });
});

app.patch('/api/readings/:id/priority', (req: Request, res: Response) => {
  const id = decodeURIComponent(String(req.params.id));
  const priority = String(req.query.priority ?? '').trim();
  if (priority !== 'primary' && priority !== 'secondary') {
    res.status(400).json({ error: 'priority must be primary or secondary' });
    return;
  }
  if (!store.hasSource(id)) {
    res.status(404).json({ error: `Reading "${id}" not found` });
    return;
  }
  _readingPriorities.set(id, priority);
  res.json({ id, title: id, priority });
});

app.post('/api/readings/upload', upload.single('file'), async (req: Request, res: Response) => {
  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) {
    res.status(400).json({ error: 'No file uploaded (expected multipart field "file").' });
    return;
  }
  const isPdf = /\.pdf$/i.test(file.originalname);
  if (!isPdf && !/\.(txt|md)$/i.test(file.originalname)) {
    res.status(400).json({ error: 'Only PDF, plain-text (.txt) and Markdown (.md) files are supported' });
    return;
  }
  if (!isRagAvailable()) {
    res.status(501).json({ error: 'RAG is not available — no embeddings configured (OPENAI_API_KEY or KAIROS_EMBED_BASE_URL)' });
    return;
  }
  const name = sourceNameFromFilename(file.originalname);
  if (store.isProtected(name)) {
    res.status(403).json({ error: `"${name}" is a built-in source and cannot be re-ingested.` });
    return;
  }
  try {
    const result = isPdf
      ? await ingestPdf(name, file.buffer.toString('base64'), 'reading')
      : await ingestDocument(name, readingTextFromFile(file.originalname, file.buffer.toString('utf8')), 'reading');
    res.json({
      id: name,
      title: name,
      filename: file.originalname,
      chunks: result.chunksAdded,
      priority: 'primary',
    });
  } catch (err) {
    console.error('[/api/readings/upload]', err);
    res.status(500).json({ error: 'Ingestion failed', detail: String(err) });
  }
});

app.get('/api/rag/sources', (_req: Request, res: Response) => {
  const stats = store.stats();
  res.json({
    total_chunks: stats.totalChunks,
    total_sources: stats.totalSources,
    persisted_at: stats.persistedAt,
    sources: stats.sourceDetails.map((s) => ({
      name: s.name,
      source_type: s.sourceType,
      chunks: s.chunks,
      built_in: s.builtIn,
    })),
  });
});

// Session lifecycle. GET /api/session describes the newest open WebSocket session
// (with its condition settings and speaker balance, docs/conditions.md) and lists
// every open one; with none open it answers as before, with the server's default
// condition settings.
let _sessionStartedAt = Date.now();

app.get('/api/session', (_req: Request, res: Response) => {
  const { sessions, defaults } = liveSessionOverview();
  const current = sessions.at(-1);
  res.json({
    ...nameForClients(),
    session_id: current?.session_id ?? `session_${Math.floor(_sessionStartedAt / 1000)}`,
    state: current?.state ?? 'idle',
    elapsed_minutes: current?.elapsed_minutes ?? Math.round(((Date.now() - _sessionStartedAt) / 60000) * 10) / 10,
    has_thread: current?.has_thread ?? false,
    has_draft: current?.has_draft ?? false,
    muted: current?.muted ?? false,
    utterance_count: current?.utterance_count ?? 0,
    settings: current?.settings ?? defaults,
    balance: current?.balance ?? null,
    sessions,
  });
});

app.post('/api/reset', (_req: Request, res: Response) => {
  _sessionStartedAt = Date.now();
  res.json({ ok: true });
});

// Course-context override. Lets the same Kairos serve a different seminar
// (philosophy / AI ethics / law clinic / etc.) without a redeploy.
//
// Resolution order at call time: runtime override (set here) → env var
// (KAIROS_COURSE_CONTEXT) → COURSE_CONTEXT_DEFAULT.
app.get('/api/session/context', (_req: Request, res: Response) => {
  res.json({
    course_context: resolveCourseContext(),
    override_active: getCourseContextOverride() !== null,
    env_override_present: Boolean(process.env.KAIROS_COURSE_CONTEXT?.trim()),
    default: COURSE_CONTEXT_DEFAULT,
  });
});

// Persona-drift inspection. The auditor runs per-session inside the WS
// handler, so this endpoint reports the *server-default* threshold + the
// auditor configuration. Per-session drift state ships over the WS as part
// of its own observability surface (added in Stage 7 -> see logs).
app.get('/api/session/drift-config', (_req: Request, res: Response) => {
  res.json({
    raise_threshold_default: 0.65,
    raise_threshold_floor: 0.65,
    raise_threshold_cap: 0.85,
    raise_threshold_bump: 0.05,
    audit_interval: 5,
    env_override_present: Boolean(process.env.KAIROS_RAISE_THRESHOLD?.trim()),
    env_override_value: process.env.KAIROS_RAISE_THRESHOLD ?? null,
  });
});

app.post('/api/session/context', (req: Request, res: Response) => {
  const raw = typeof req.body?.course_context === 'string' ? req.body.course_context.trim() : null;
  // Empty string or null both clear the override and fall back to env/default.
  if (!raw) {
    setCourseContextOverride(null);
    res.json({
      ok: true,
      override_active: false,
      course_context: resolveCourseContext(),
    });
    return;
  }
  setCourseContextOverride(raw);
  res.json({
    ok: true,
    override_active: getCourseContextOverride() !== null,
    course_context: resolveCourseContext(),
  });
});

// ── Evolving Paper ──────────────────────────────────────────────

const PAPER_PATH = path.join(DATA_DIR, 'evolving-paper.md');

app.get('/api/paper', async (_req: Request, res: Response) => {
  try {
    const content = await readFile(PAPER_PATH, 'utf8');
    res.json({ content });
  } catch {
    res.json({ content: '' });
  }
});

app.post('/api/paper/save', async (req: Request, res: Response) => {
  if (Boolean(req.body.testMode)) {
    res.json({ ok: true });
    return;
  }

  const content = String(req.body.content ?? '');
  try {
    await mkdir(path.dirname(PAPER_PATH), { recursive: true });
    await writeFile(PAPER_PATH, content, 'utf8');
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to save paper', detail: String(error) });
  }
});

app.post('/api/paper/generate', async (req: Request, res: Response) => {
  const client = requireAnthropic(res);
  if (!client) return;

  const previousPaper = String(req.body.previousPaper ?? '').trim();
  const sessionTranscript = String(req.body.sessionTranscript ?? '').trim();
  const readingNames: string[] = Array.isArray(req.body.readingNames)
    ? req.body.readingNames.map((s: unknown) => String(s))
    : [];
  const sourcePdfsBase64: string[] = Array.isArray(req.body.sourcePdfsBase64)
    ? req.body.sourcePdfsBase64.filter((s: unknown) => typeof s === 'string' && s)
    : [];
  const backgroundReadingsBase64: string[] = Array.isArray(req.body.backgroundReadingsBase64)
    ? req.body.backgroundReadingsBase64.filter((s: unknown) => typeof s === 'string' && s)
    : [];
  const pastTranscripts: string[] = Array.isArray(req.body.pastTranscripts)
    ? req.body.pastTranscripts.filter((s: unknown) => typeof s === 'string' && s)
    : [];
  const kairosContributions: string[] = Array.isArray(req.body.kairosContributions)
    ? req.body.kairosContributions.map((s: unknown) => String(s))
    : [];

  if (!sessionTranscript) {
    res.status(400).json({ error: 'sessionTranscript is required' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const userParts: string[] = [];
  if (previousPaper) {
    userParts.push('CURRENT DRAFT OF THE EVOLVING PAPER:', previousPaper, '');
  } else {
    userParts.push('(No previous paper exists yet — this is the first session.)', '');
  }

  userParts.push(
    'TODAY\'S CLASS TRANSCRIPT:',
    sessionTranscript,
    ''
  );

  if (kairosContributions.length > 0) {
    userParts.push(
      'KAIROS\'S CONTRIBUTIONS THIS SESSION:',
      kairosContributions.map((c, i) => `${i + 1}. ${c}`).join('\n'),
      ''
    );
  }

  if (pastTranscripts.length > 0) {
    userParts.push(
      'PAST CLASS DISCUSSIONS (for cross-session threads):',
      pastTranscripts.join('\n\n---\n\n'),
      ''
    );
  }

  if (readingNames.length > 0) {
    userParts.push(
      'READINGS LOADED THIS SEMESTER:',
      readingNames.map((n, i) => `${i + 1}. ${n}`).join('\n'),
      ''
    );
  }

  userParts.push(
    'Write the updated evolving paper now. Output ONLY the paper in Markdown — no preamble, no commentary.'
  );

  const contentBlocks: any[] = [];

  if (sourcePdfsBase64.length > 0) {
    for (const data of sourcePdfsBase64) {
      contentBlocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
    }
  }
  if (backgroundReadingsBase64.length > 0) {
    for (const data of backgroundReadingsBase64) {
      contentBlocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
    }
  }
  contentBlocks.push({ type: 'text', text: userParts.join('\n') });

  const userContent: Anthropic.MessageParam['content'] =
    sourcePdfsBase64.length === 0 && backgroundReadingsBase64.length === 0
      ? userParts.join('\n')
      : contentBlocks as Anthropic.MessageParam['content'];

  let fullText = '';

  try {
    const stream = client.messages.stream({
      model: anthropicModel,
      ...replyOptions(anthropicModel, 8192),
      system: [
        `You are ${AGENT_NAME}, the scholarly voice of a semester-long seminar. Your job is to maintain an evolving working paper that grows and improves with each class session.`,
        '',
        'THE PAPER\'S PURPOSE:',
        '- It is a living academic document connecting all ideas, readings, and discussions across the entire semester.',
        '- It should read like a genuine academic paper: with a thesis that evolves, sections that organize themes, and arguments that build on evidence from the readings and discussions.',
        '- It is NOT a summary. It ADVANCES ideas — synthesizing, finding tensions, proposing connections the class may not have made explicitly.',
        '',
        'STRUCTURE GUIDELINES:',
        '- Title: a working title that evolves as the semester\'s themes crystallize.',
        '- Abstract: 3–5 sentences capturing the paper\'s current state and direction.',
        '- Thematic sections (not organized by week, but by intellectual threads that emerge across readings and discussions).',
        `- Each section should weave together: key arguments from the readings, the most meaningful contributions from class discussions (attributed as "a student observed..." or "the class debated..."), and ${AGENT_NAME}'s own connections and provocations.`,
        '- A "Threads to Watch" section at the end: unresolved questions, emerging tensions, ideas that surfaced but were not fully explored.',
        '',
        'HOW TO UPDATE:',
        '- When a previous draft exists, revise and extend it — do not start from scratch.',
        '- Integrate today\'s discussion and readings into existing sections where they fit, or create new sections if a genuinely new thread has emerged.',
        '- Strengthen arguments with new evidence from today\'s reading and discussion.',
        '- Move resolved threads out of "Threads to Watch" into the body.',
        '- Update the abstract and title if the paper\'s direction has shifted.',
        '- When a classroom contribution was particularly insightful, give it weight — quote or paraphrase it and connect it to the readings.',
        '',
        'TONE: Academic but accessible. Confident but provisional — this is a working paper, not a final publication. Use hedging where appropriate ("this suggests...", "one tension that emerges...").',
        '',
        'Output the complete updated paper in Markdown. No commentary before or after — just the paper.'
      ].join('\n'),
      messages: [{ role: 'user', content: userContent }]
    });

    for await (const event of stream as AsyncIterable<any>) {
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        const text = String(event.delta.text ?? '');
        fullText += text;
        res.write(`event: delta\ndata: ${JSON.stringify({ text })}\n\n`);
      }
    }

    res.write(`event: done\ndata: ${JSON.stringify({ text: fullText.trim() })}\n\n`);
    res.end();

    // Auto-save after generation (skip in test mode)
    if (!Boolean(req.body.testMode)) {
      try {
        await mkdir(path.dirname(PAPER_PATH), { recursive: true });
        await writeFile(PAPER_PATH, fullText.trim(), 'utf8');
      } catch (saveErr) {
        console.error('[paper auto-save]', saveErr);
      }
    }
  } catch (error) {
    console.error('[/api/paper/generate]', error);
    res.write(`event: error\ndata: ${JSON.stringify({ error: String(error) })}\n\n`);
    res.end();
  }
});

app.post('/api/feedback', async (req: Request, res: Response) => {
  if (Boolean(req.body.testMode)) {
    res.json({ ok: true });
    return;
  }

  const payload = {
    sessionId: String(req.body.sessionId ?? ''),
    relevance: Number(req.body.relevance ?? 0),
    groundedness: Number(req.body.groundedness ?? 0),
    restraint: Number(req.body.restraint ?? 0),
    comment: String(req.body.comment ?? ''),
    transcriptSample: String(req.body.transcriptSample ?? ''),
    createdAt: new Date().toISOString()
  };

  if (!payload.sessionId) {
    res.status(400).json({ error: 'sessionId is required' });
    return;
  }

  try {
    await mkdir(DATA_DIR, { recursive: true });
    await appendFile(path.join(DATA_DIR, 'feedback.jsonl'), `${JSON.stringify(payload)}\n`, 'utf8');
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to persist feedback', detail: String(error) });
  }
});

// Serve the static vanilla-JS frontend from public/. This is the legacy
// frontend (HTML + CSS + JS + 3D orb) — no build step required.
const publicDir = path.resolve(process.cwd(), 'public');
access(publicDir)
  .then(() => {
    app.use(express.static(publicDir));
    app.use((req, res, next) => {
      // API/WS 404s must be JSON — `app.get('*')` would only catch GET, so
      // POST/DELETE/PATCH would fall through to Express's HTML 404 default
      // and the frontend would try to parse HTML as JSON.
      if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) {
        res.status(404).json({ error: `No route for ${req.method} ${req.path}` });
        return;
      }
      // SPA fallback only for plain page loads. Anything else (HEAD, OPTIONS,
      // etc.) falls through to Express's default handlers.
      if (req.method === 'GET') {
        res.sendFile(path.join(publicDir, 'index.html'));
        return;
      }
      next();
    });
    console.log(`Serving static frontend from ${publicDir}`);
  })
  .catch(() => {
    console.log('No public/ folder found — running in API-only mode');
  });

// Wrap Express in an explicit HTTP server so we can attach the /ws/audio
// upgrade handler.
const httpServer = createServer(app);
attachWsAudio(httpServer);

// Stop on Ctrl+C or `docker compose stop` through process.exit, so recorded runs
// still open are closed and redacted once more (evalRecorder.ts). Without a handler,
// Node in a container (process 1) would ignore the signal until it is killed.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(0));

// By default only this computer can reach the brain. KAIROS_HOST=0.0.0.0 opens it to the
// network (the Dockerfile sets it, since a container's port is published from outside);
// KAIROS_TOKEN then keeps it to clients that know the token (access.ts).
const host = listenHost();
httpServer.listen(port, host, async () => {
  for (const line of describeAccess(port)) console.log(line);
  if (!IS_DEFAULT_NAME) {
    console.log(`[Name] The participant is called ${AGENT_NAME}${HEARD_AS.length ? ` (also heard as: ${HEARD_AS.join(', ')})` : ''}.`);
  }
  console.log(`[Models] ${describeLlm()} (fast ${FAST_MODEL}, speech ${SPEECH_MODEL}, general ${GENERAL_MODEL}); ${describeEmbeddings()}`);
  for (const warning of llmWarnings([FAST_MODEL, SPEECH_MODEL, GENERAL_MODEL])) console.warn(warning);
  // Restore the RAG index from last session
  await loadStoreFromDisk();
  // Merge committed seeds (prebuilt embeddings) into the store
  await loadSeedStore();                           // Class Texts (readings)
  await loadSeedStore(CLASS_TRANSCRIPTS_SEED_PATH); // Class Transcripts (past discussions)
  // Top up: ingest any files newly dropped into the corpus folders since seeds were built
  try {
    await ensureClassTextsIngested({ writeSeed: false });
  } catch (err) {
    console.error('[Boot] ensureClassTextsIngested failed:', err);
  }
  try {
    await ensureClassTranscriptsIngested({ writeSeed: false });
  } catch (err) {
    console.error('[Boot] ensureClassTranscriptsIngested failed:', err);
  }
  // Past-class moment index — used by drafting to surface verbatim quotes
  // ("as the class noticed on 3/4 — '...'"). Loaded from the committed
  // seed; rebuild via `npm run seed:moments`.
  try {
    await loadMomentsFromSeed();
    const ms = momentIndexStats();
    if (ms.totalMoments > 0) {
      console.log(`[Moments] ${ms.totalMoments} moments loaded across ${Object.keys(ms.bySource).length} transcripts.`);
    }
  } catch (err) {
    console.error('[Boot] loadMomentsFromSeed failed:', err);
  }
  try {
    await generateFillerAudio();
  } catch (err) {
    console.error('[Boot] generateFillerAudio failed:', err);
  }
  console.log('[Boot] ready');
});
