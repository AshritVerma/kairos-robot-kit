import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import {
  CLASS_TRANSCRIPTS_SEED_PATH,
  ingestBuiltInSource,
  isRagAvailable,
  store,
  writeSeedStoreScoped,
} from './rag.js';
import { DISTILL_MODEL, replyOptions } from './models.js';

/**
 * Permanent past class transcripts. Every .txt or .rtf file in this folder becomes a
 * built-in, non-deletable RAG transcript source on boot (full-text chunks + one
 * Claude-generated distillation each).
 */
export const CLASS_TRANSCRIPTS_DIR = path.resolve(process.cwd(), 'Class Transcripts');

const SUPPORTED_EXTENSIONS = ['.txt', '.rtf'];

const DISTILL_MAX_INPUT_CHARS = 100_000;
const DISTILL_MAX_TOKENS = 1024;

function sourceNameFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  for (const ext of SUPPORTED_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return filename.slice(0, filename.length - ext.length).trim();
    }
  }
  return filename.trim();
}

async function listTranscriptFiles(): Promise<string[]> {
  try {
    const entries = await readdir(CLASS_TRANSCRIPTS_DIR);
    return entries
      .filter((name) => SUPPORTED_EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext)))
      .sort();
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      console.log(`[ClassTranscripts] Directory not found at ${CLASS_TRANSCRIPTS_DIR} — skipping.`);
      return [];
    }
    throw err;
  }
}

/**
 * Minimal RTF-to-plaintext conversion. Strips font/color/style tables, drops control
 * words, converts \\par and \\line into newlines, decodes \'xx hex escapes, and removes
 * grouping braces. Good enough for speech transcripts exported from macOS TextEdit.
 */
export function stripRtf(rtf: string): string {
  let s = rtf;

  // Strip common header groups entirely (font table, color table, stylesheet, info, etc.).
  const killGroups = [
    /\{\\fonttbl[\s\S]*?\}\s*/g,
    /\{\\colortbl[\s\S]*?\}\s*/g,
    /\{\\\*\\expandedcolortbl[\s\S]*?\}\s*/g,
    /\{\\stylesheet[\s\S]*?\}\s*/g,
    /\{\\\*\\listtable[\s\S]*?\}\s*/g,
    /\{\\\*\\listoverridetable[\s\S]*?\}\s*/g,
    /\{\\info[\s\S]*?\}\s*/g,
    /\{\\\*\\generator[^}]*\}\s*/g,
    /\{\\\*\\[a-zA-Z]+[^{}]*\}\s*/g,
  ];
  for (const re of killGroups) s = s.replace(re, '');

  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/\\par[d]?\b/g, '\n');
  s = s.replace(/\\line\b/g, '\n');
  s = s.replace(/\\tab\b/g, '\t');
  s = s.replace(/\\'([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
  s = s.replace(/\\u(-?\d+)\??/g, (_m, code) => {
    let n = parseInt(code, 10);
    if (n < 0) n += 65536;
    return String.fromCharCode(n);
  });
  s = s.replace(/\\[a-zA-Z]+-?\d*\s?/g, '');
  s = s.replace(/\\[^a-zA-Z]/g, '');
  s = s.replace(/[{}]/g, '');
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  return s;
}

async function extractTranscriptText(filePath: string, filename: string): Promise<string> {
  const raw = await readFile(filePath, 'utf8');
  if (filename.toLowerCase().endsWith('.rtf')) {
    return stripRtf(raw);
  }
  return raw;
}

async function distillTranscriptWithClaude(name: string, fullText: string): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.warn(`[ClassTranscripts] ANTHROPIC_API_KEY missing — skipping distillation for "${name}".`);
    return null;
  }

  const client = new Anthropic({ apiKey });
  const truncated = fullText.length > DISTILL_MAX_INPUT_CHARS
    ? fullText.slice(0, DISTILL_MAX_INPUT_CHARS) + '\n\n[... truncated for distillation ...]'
    : fullText;

  try {
    const response = await client.messages.create({
      model: DISTILL_MODEL,
      ...replyOptions(DISTILL_MODEL, DISTILL_MAX_TOKENS),
      system: [
        'You produce tight distillations of class discussion transcripts for a Socratic discussion bot.',
        'Your output must be plain prose that an embedding model can match against future discussion topics.',
        'Do not use markdown headings, bullet lists, or numbered lists — write continuous paragraphs.',
        'No preamble. No sign-off.',
      ].join(' '),
      messages: [
        {
          role: 'user',
          content: [
            `Produce a ~500-word distillation of the class discussion titled "${name}". Write flowing prose that covers, in this order:`,
            '1. The readings or topics that anchored the conversation (name works/authors if identifiable).',
            '2. The main threads of argument the class pursued, including the strongest tensions or disagreements that surfaced.',
            '3. Four to six key ideas, concepts, or examples the group returned to (each named and glossed in one sentence).',
            '4. Two or three memorable or quotable moments (paraphrase if verbatim attribution is ambiguous).',
            '5. One sentence on what threads were left unresolved or worth picking up next time.',
            '',
            'The goal is a dense, embedding-friendly summary that helps a Socratic bot notice when future discussions echo this one.',
            '',
            'Full transcript between <TRANSCRIPT> tags:',
            '',
            '<TRANSCRIPT>',
            truncated,
            '</TRANSCRIPT>',
          ].join('\n'),
        },
      ],
    });

    const text = response.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('')
      .trim();

    return text || null;
  } catch (err) {
    console.error(`[ClassTranscripts] Distillation failed for "${name}":`, err);
    return null;
  }
}

export type EnsureOptions = {
  writeSeed?: boolean;
  forceRebuild?: boolean;
};

export async function ensureClassTranscriptsIngested(opts: EnsureOptions = {}): Promise<{
  ingested: string[];
  skipped: string[];
}> {
  const { writeSeed = false, forceRebuild = false } = opts;

  const filenames = await listTranscriptFiles();
  if (filenames.length === 0) {
    return { ingested: [], skipped: [] };
  }

  const missing: string[] = [];
  const skipped: string[] = [];
  for (const filename of filenames) {
    const name = sourceNameFromFilename(filename);
    if (!forceRebuild && store.hasSource(name)) {
      skipped.push(name);
    } else {
      missing.push(filename);
    }
  }

  if (missing.length === 0) {
    console.log(`[ClassTranscripts] All ${filenames.length} transcript(s) already in store.`);
    return { ingested: [], skipped };
  }

  if (!isRagAvailable()) {
    console.warn(
      `[ClassTranscripts] OPENAI_API_KEY missing — cannot embed ${missing.length} missing transcript(s). ` +
      `Run \`npm run seed:class-transcripts\` locally with keys set to commit embeddings.`
    );
    return { ingested: [], skipped };
  }

  console.log(`[ClassTranscripts] Ingesting ${missing.length} missing transcript(s) from ${CLASS_TRANSCRIPTS_DIR}...`);

  const ingested: string[] = [];
  for (const filename of missing) {
    const name = sourceNameFromFilename(filename);
    const filePath = path.join(CLASS_TRANSCRIPTS_DIR, filename);
    try {
      const fullText = (await extractTranscriptText(filePath, filename)).trim();

      if (!fullText) {
        console.warn(`[ClassTranscripts] No text extracted from "${filename}" — skipping.`);
        continue;
      }

      const distillation = await distillTranscriptWithClaude(name, fullText);
      await ingestBuiltInSource(name, fullText, distillation, 'transcript');
      ingested.push(name);
    } catch (err) {
      console.error(`[ClassTranscripts] Failed to ingest "${filename}":`, err);
    }
  }

  if (writeSeed && ingested.length > 0) {
    const corpusSources = new Set([...ingested, ...skipped]);
    await writeSeedStoreScoped(CLASS_TRANSCRIPTS_SEED_PATH, (chunk) => corpusSources.has(chunk.source));
  }

  console.log(
    `[ClassTranscripts] Done. Ingested ${ingested.length}, skipped ${skipped.length}. ` +
    (writeSeed ? `Seed updated at ${CLASS_TRANSCRIPTS_SEED_PATH}.` : 'Seed NOT rewritten (runtime top-up only).')
  );

  return { ingested, skipped };
}
