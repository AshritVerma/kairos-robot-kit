#!/usr/bin/env node
/**
 * Kairos setup: writes brain/.env (from .env.example, or updates the .env you
 * have, keeping everything else in it), copies readings into "Class Texts", and
 * builds the reading index when embeddings are configured. It says what it skipped.
 *
 *   npm run setup                          asks, step by step
 *   npm run setup -- --yes [options]       asks nothing: options, then the current .env
 *
 * Options:
 *   --provider anthropic|openai   language models: Anthropic, or an OpenAI-compatible server
 *   --anthropic-key KEY
 *   --base-url URL                the OpenAI-compatible server, e.g. http://localhost:11434/v1
 *   --llm-key KEY                 its key, if it needs one
 *   --model NAME                  one model for every role (KAIROS_LLM_MODEL)
 *   --fast-model NAME             for quick decisions (ANTHROPIC_CHECK_MODEL)
 *   --speech-model NAME           for what Kairos says (KAIROS_DRAFTING_MODEL)
 *   --asr assemblyai|none         speech recognition in the brain, or none (the client does it)
 *   --assemblyai-key KEY
 *   --openai-key KEY              OpenAI, for finding passages in the readings
 *   --embed-base-url URL          or an OpenAI-compatible server for that
 *   --embed-model NAME            e.g. nomic-embed-text
 *   --embed-key KEY
 *   --elevenlabs-key KEY          Kairos's own synthesized voice (optional)
 *   --course "TEXT"               your course in a sentence or two
 *   --name NAME                   what people call it in your room, if not Kairos (KAIROS_NAME)
 *   --heard-as "A, B"             other ways speech recognition writes that name (KAIROS_NAME_HEARD_AS)
 *   --readings FOLDER             copy the readings in this folder into Class Texts (PDFs, and
 *                                 .txt or .md files named "Author Year - Title")
 *   --no-index                    don't build the reading index
 *   --no-install                  don't run npm install, even if the index needs it
 *   --dir FOLDER                  set up this brain folder instead (for tests)
 *
 * Uses Node's standard library only, so it runs before npm install.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const BRAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** "Author Year - Title.pdf" (or .txt, .md), as Class Texts/README.md asks. */
const READING_NAME = /^\p{L}[^]*?\s(?:19|20)\d{2}[a-z]?\s+-\s+\S[^]*\.(?:pdf|txt|md)$/iu;
/** What counts as a reading, as server/classTexts.ts decides it: any PDF, and a text or
 *  Markdown file named like a reading (so notes.txt and README.md are left alone). */
const isReading = (name) => /\.pdf$/i.test(name) || (/\.(?:txt|md)$/i.test(name) && READING_NAME.test(name));
const SECRET = /(KEY|TOKEN|SECRET|PASSWORD)$/;

// ── Options ──────────────────────────────────────────────────────

const VALUE_OPTIONS = {
  '--provider': 'provider', '--anthropic-key': 'anthropicKey', '--base-url': 'baseUrl', '--llm-key': 'llmKey',
  '--model': 'model', '--fast-model': 'fastModel', '--speech-model': 'speechModel', '--asr': 'asr',
  '--assemblyai-key': 'assemblyaiKey', '--openai-key': 'openaiKey', '--embed-base-url': 'embedBaseUrl',
  '--embed-model': 'embedModel', '--embed-key': 'embedKey', '--elevenlabs-key': 'elevenlabsKey',
  '--course': 'course', '--readings': 'readings', '--dir': 'dir', '--name': 'name', '--heard-as': 'heardAs',
};

function usage(problem) {
  const help = readFileSync(fileURLToPath(import.meta.url), 'utf8').match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, '');
  if (problem) console.error(`${problem}\n`);
  console.log(help.trim());
  process.exit(problem ? 2 : 0);
}

function parseArgs(argv) {
  const opts = { yes: false, index: true, install: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (flag === '--yes' || flag === '-y' || flag === '--non-interactive') opts.yes = true;
    else if (flag === '--no-index') opts.index = false;
    else if (flag === '--no-install') opts.install = false;
    else if (flag === '--help' || flag === '-h') usage();
    else if (VALUE_OPTIONS[flag]) {
      const value = inline ?? argv[++i];
      if (value === undefined) usage(`${flag} needs a value`);
      opts[VALUE_OPTIONS[flag]] = value;
    } else usage(`Unknown option ${arg}`);
  }
  if (opts.provider && !['anthropic', 'openai'].includes(opts.provider)) usage('--provider is anthropic or openai');
  if (opts.asr && !['assemblyai', 'none'].includes(opts.asr)) usage('--asr is assemblyai or none');
  return opts;
}

// ── .env ─────────────────────────────────────────────────────────

/** KEY=value lines that are set (not commented out), as a map. */
function readValues(lines) {
  const values = {};
  for (const line of lines) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^"(.*)"$/.test(v) || /^'(.*)'$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    values[m[1]] = v;
  }
  return values;
}

/** A value as dotenv and Docker Compose both read it, on one line. */
function formatValue(value) {
  const v = String(value).replace(/[\r\n]+/g, ' ').trim();
  if (/^[A-Za-z0-9_./:@,+=-]*$/.test(v)) return v;
  if (!v.includes('"')) return `"${v}"`;
  if (!v.includes("'")) return `'${v}'`;
  return `"${v.replace(/"/g, "'")}"`;
}

/** Set each key where the file has it (or has it commented out), else add it at the end. null comments a key out. */
function applyValues(lines, updates) {
  const out = [...lines];
  const added = [];
  for (const [key, value] of Object.entries(updates)) {
    const set = out.findIndex((l) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(l));
    const commented = out.findIndex((l) => new RegExp(`^\\s*#\\s*${key}\\s*=`).test(l));
    if (value === null) {
      if (set >= 0) out[set] = `# ${out[set].trim()}`;
      continue;
    }
    const line = `${key}=${formatValue(value)}`;
    if (set >= 0) out[set] = line;
    else if (commented >= 0) out[commented] = line;
    else added.push(line);
  }
  if (added.length) {
    while (out.length && !out[out.length - 1].trim()) out.pop();
    out.push('', '# Added by npm run setup', ...added);
  }
  return out;
}

// ── Questions ────────────────────────────────────────────────────

class Asker {
  constructor(interactive) {
    this.interactive = interactive;
    // Everything readline writes goes through here, so typing a key can be kept off the screen.
    this.muted = false;
    const output = new Writable({
      write: (chunk, encoding, done) => {
        if (!this.muted) process.stdout.write(chunk, encoding);
        done();
      },
    });
    output.isTTY = process.stdout.isTTY;
    output.columns = process.stdout.columns;
    this.rl = interactive ? createInterface({ input: process.stdin, output, terminal: true }) : null;
  }

  async ask(question, fallback = '') {
    if (!this.interactive) return fallback;
    const shown = fallback ? ` [${fallback}]` : '';
    const answer = (await this.rl.question(`${question}${shown}: `)).trim();
    return answer || fallback;
  }

  /** A key, typed without echo. Enter keeps the current one. */
  async secret(question, current) {
    if (!this.interactive) return current;
    process.stdout.write(`${question} [${current ? 'set; Enter keeps it' : 'not set'}; typing is hidden]: `);
    this.muted = true;
    try {
      const answer = (await this.rl.question('')).trim();
      return answer || current;
    } finally {
      this.muted = false;
      process.stdout.write('\n');
    }
  }

  async choose(question, choices, current) {
    if (!this.interactive) return current;
    console.log(question);
    choices.forEach(([, label], i) => console.log(`  ${i + 1}) ${label}`));
    const index = Math.max(0, choices.findIndex(([value]) => value === current));
    for (;;) {
      const answer = await this.ask('Which', String(index + 1));
      const n = Number(answer);
      if (Number.isInteger(n) && n >= 1 && n <= choices.length) return choices[n - 1][0];
      console.log(`  Type a number from 1 to ${choices.length}.`);
    }
  }

  close() {
    this.rl?.close();
    this.rl = null;
  }
}

// ── Readings ─────────────────────────────────────────────────────

function sameFile(a, b) {
  const sa = statSync(a);
  const sb = statSync(b);
  return sa.size === sb.size && readFileSync(a).equals(readFileSync(b));
}

/** Copy the readings in `from` into `to`; never overwrites a different file of the same name. */
function copyReadings(from, to, report) {
  if (!existsSync(from) || !statSync(from).isDirectory()) {
    report.problems.push(`No folder at ${from}, so no readings were copied.`);
    return;
  }
  const files = readdirSync(from, { withFileTypes: true }).filter((e) => e.isFile());
  const pdfs = files.filter((e) => isReading(e.name)).map((e) => e.name).sort();
  mkdirSync(to, { recursive: true });
  let copied = 0;
  for (const name of pdfs) {
    const src = path.join(from, name);
    const dest = path.join(to, name);
    if (existsSync(dest)) {
      if (!sameFile(src, dest)) report.problems.push(`"${name}": a different file with this name is already in Class Texts; left it as it is.`);
      continue;
    }
    copyFileSync(src, dest);
    copied += 1;
  }
  const others = files.length - pdfs.length;
  report.done.push(`Copied ${copied} reading${copied === 1 ? '' : 's'} into Class Texts` +
    (pdfs.length > copied ? ` (${pdfs.length - copied} already there)` : '') +
    (others ? `; ${others} file${others === 1 ? ' that isn\'t a reading was' : 's that aren\'t readings were'} left out` : '') + '.');
}

function pdfsIn(dir) {
  try {
    return readdirSync(dir).filter(isReading).sort();
  } catch {
    return [];
  }
}

// ── Building the index ───────────────────────────────────────────

function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell: process.platform === 'win32' && command === 'npm' });
  return result.status === 0;
}

function isOpenAIUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return false;
  }
}

/** Mirrors server/embeddings.ts and server/llm.ts: what the brain will be able to do with these settings. */
function capabilities(v) {
  const embedBase = v.KAIROS_EMBED_BASE_URL || '';
  const embedKey = v.KAIROS_EMBED_API_KEY || (!embedBase || isOpenAIUrl(embedBase) ? v.OPENAI_API_KEY || '' : '');
  const provider = (v.KAIROS_LLM_PROVIDER || 'anthropic').toLowerCase();
  const llmBase = v.KAIROS_LLM_BASE_URL || '';
  const llmKey = v.KAIROS_LLM_API_KEY || (!llmBase || isOpenAIUrl(llmBase) ? v.OPENAI_API_KEY || '' : '');
  return {
    embeddings: Boolean(embedBase || embedKey),
    llm: provider === 'openai' ? Boolean(llmBase || llmKey) : Boolean(v.ANTHROPIC_API_KEY),
    provider,
    hears: (v.KAIROS_ASR || '').toLowerCase() === 'none' ? 'client' : v.ASSEMBLYAI_API_KEY ? 'assemblyai' : 'nothing',
  };
}

function buildIndex(dir, values, opts, report) {
  const seed = path.join(BRAIN, 'dist-server', 'scripts', 'buildClassTextsSeed.js');
  if (!existsSync(path.join(BRAIN, 'node_modules'))) {
    if (!opts.install) {
      report.skipped.push('the reading index: the brain\'s packages aren\'t installed (--no-install). Run npm install, then npm run seed:class-texts.');
      return;
    }
    console.log('\nInstalling the brain\'s packages (npm install)...');
    if (!run('npm', ['install', '--no-audit', '--no-fund'], BRAIN, process.env)) {
      report.problems.push('npm install failed, so the reading index wasn\'t built. Fix that, then run npm run seed:class-texts.');
      return;
    }
  }
  if (!existsSync(seed)) {
    console.log('\nBuilding the brain (npm run build)...');
    if (!run('npm', ['run', 'build'], BRAIN, process.env)) {
      report.problems.push('npm run build failed, so the reading index wasn\'t built.');
      return;
    }
  }
  console.log('\nBuilding the reading index...');
  const env = { ...process.env };
  for (const [k, v] of Object.entries(values)) if (v !== '') env[k] = v;
  if (run(process.execPath, [seed], dir, env)) report.done.push('Built the reading index.');
  else report.problems.push('Building the reading index failed (see above). Fix it, then run npm run seed:class-texts.');
}

// ── The wizard ───────────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dir = path.resolve(opts.dir ?? BRAIN);
  const envPath = path.join(dir, '.env');
  const updating = existsSync(envPath);
  const templatePath = updating ? envPath : [path.join(dir, '.env.example'), path.join(BRAIN, '.env.example')].find(existsSync);
  if (!templatePath) usage(`No .env.example in ${dir}`);
  const lines = readFileSync(templatePath, 'utf8').replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const current = readValues(lines);

  const interactive = !opts.yes && Boolean(process.stdin.isTTY);
  if (!opts.yes && !interactive) console.log('No terminal to ask in, so using the options given and the current values.');
  const ask = new Asker(interactive);
  const u = {};
  const set = (key, value) => {
    if (value !== undefined && value !== null && value !== (current[key] ?? '')) u[key] = value;
  };
  const report = { done: [], skipped: [], problems: [] };

  console.log(`Kairos setup: ${updating ? 'updating' : 'writing'} ${envPath}${interactive ? '. Press Enter to keep what is in brackets.\n' : ''}`);
  try {
    // Language models
    const provider = await ask.choose('Language models (deciding when to speak, and what to say):', [
      ['anthropic', 'Anthropic (Claude), with an API key'],
      ['openai', 'An OpenAI-compatible server: OpenAI itself, or one on your computer (Ollama, LM Studio, vLLM)'],
    ], opts.provider ?? ((current.KAIROS_LLM_PROVIDER || 'anthropic').toLowerCase() === 'openai' ? 'openai' : 'anthropic'));
    set('KAIROS_LLM_PROVIDER', opts.provider || interactive ? provider : undefined); // asked or given: say it in .env
    if (provider === 'anthropic') {
      set('ANTHROPIC_API_KEY', opts.anthropicKey ?? (await ask.secret('Anthropic API key', current.ANTHROPIC_API_KEY ?? '')));
    } else {
      set('KAIROS_LLM_BASE_URL', opts.baseUrl ?? (await ask.ask('Server URL (Ollama: http://localhost:11434/v1; OpenAI: https://api.openai.com/v1)', current.KAIROS_LLM_BASE_URL || 'http://localhost:11434/v1')));
      set('KAIROS_LLM_API_KEY', opts.llmKey ?? (await ask.secret('Its API key (leave empty for a server on your computer)', current.KAIROS_LLM_API_KEY ?? '')));
      set('KAIROS_LLM_MODEL', opts.model ?? (await ask.ask('Model for everything (for example llama3.1:8b, or gpt-4.1-mini)', current.KAIROS_LLM_MODEL ?? '')));
      if (interactive && !opts.fastModel) {
        const fast = await ask.ask('A faster model for the quick decisions (Enter: the same one)', current.ANTHROPIC_CHECK_MODEL ?? '');
        set('ANTHROPIC_CHECK_MODEL', fast);
      }
    }
    set('ANTHROPIC_CHECK_MODEL', opts.fastModel);
    set('KAIROS_DRAFTING_MODEL', opts.speechModel);

    // Speech recognition
    const asr = await ask.choose('\nSpeech recognition of the room:', [
      ['assemblyai', 'In the brain, with AssemblyAI (needs a key)'],
      ['none', 'None in the brain: the bridge or another client recognizes speech itself'],
    ], opts.asr ?? ((current.KAIROS_ASR || '').toLowerCase() === 'none' ? 'none' : 'assemblyai'));
    set('KAIROS_ASR', opts.asr || interactive ? asr : undefined); // asked or given: say it in .env
    if (asr === 'assemblyai') set('ASSEMBLYAI_API_KEY', opts.assemblyaiKey ?? (await ask.secret('AssemblyAI API key', current.ASSEMBLYAI_API_KEY ?? '')));

    // Embeddings
    const embedDefault = opts.embedBaseUrl ? 'server' : opts.openaiKey ? 'openai'
      : current.KAIROS_EMBED_BASE_URL ? 'server' : current.OPENAI_API_KEY ? 'openai' : interactive ? 'openai' : 'unchanged';
    const embedding = await ask.choose('\nFinding passages in the readings (embeddings):', [
      ['openai', 'OpenAI (needs an OpenAI API key)'],
      ['server', 'An OpenAI-compatible server, for example Ollama with nomic-embed-text'],
      ['unchanged', 'Leave it as it is for now'],
    ], embedDefault);
    if (embedding === 'openai') {
      set('OPENAI_API_KEY', opts.openaiKey ?? (await ask.secret('OpenAI API key', current.OPENAI_API_KEY ?? '')));
      set('KAIROS_EMBED_MODEL', opts.embedModel);
      // A server set up earlier would otherwise still be used.
      if (current.KAIROS_EMBED_BASE_URL) u.KAIROS_EMBED_BASE_URL = null;
    } else if (embedding === 'server') {
      const llmBase = u.KAIROS_LLM_BASE_URL ?? current.KAIROS_LLM_BASE_URL ?? '';
      set('KAIROS_EMBED_BASE_URL', opts.embedBaseUrl ?? (await ask.ask('Server URL', current.KAIROS_EMBED_BASE_URL || llmBase || 'http://localhost:11434/v1')));
      set('KAIROS_EMBED_MODEL', opts.embedModel ?? (await ask.ask('Embedding model', current.KAIROS_EMBED_MODEL || 'nomic-embed-text')));
      set('KAIROS_EMBED_API_KEY', opts.embedKey ?? (await ask.secret('Its API key (leave empty for a server on your computer)', current.KAIROS_EMBED_API_KEY ?? '')));
    }
    if (embedding === 'unchanged') {
      set('OPENAI_API_KEY', opts.openaiKey);
      set('KAIROS_EMBED_MODEL', opts.embedModel);
      set('KAIROS_EMBED_API_KEY', opts.embedKey);
    }

    // Voice and course
    set('ELEVENLABS_API_KEY', opts.elevenlabsKey ?? (interactive
      ? await ask.secret('\nElevenLabs API key, for Kairos\'s own voice (optional; leave empty when a robot speaks in its own voice)', current.ELEVENLABS_API_KEY ?? '')
      : undefined));
    set('KAIROS_COURSE_CONTEXT', opts.course ?? (interactive
      ? await ask.ask('\nYour course in a sentence or two (Kairos reads it before every decision)', current.KAIROS_COURSE_CONTEXT ?? '')
      : undefined));
    // Its name, when the command line gives one (the wizard doesn't ask: most rooms keep Kairos).
    set('KAIROS_NAME', opts.name);
    set('KAIROS_NAME_HEARD_AS', opts.heardAs);
    // A folder dragged into a terminal comes quoted, or with its spaces escaped.
    const readings = (opts.readings ?? (interactive ? await ask.ask('\nA folder of readings (PDFs, or text files named the same way) to copy into Class Texts (Enter to skip)', '') : ''))
      .trim().replace(/^(['"])(.*)\1$/, '$2').replace(/\\ /g, ' ');
    ask.close();

    // Write .env
    const output = applyValues(lines, u);
    writeFileSync(envPath, `${output.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(envPath, 0o600);
    } catch {
      // not every file system has modes
    }
    const changed = Object.keys(u);
    report.done.push(`${updating ? 'Updated' : 'Wrote'} ${envPath}` +
      (changed.length ? `: ${changed.map((k) => (SECRET.test(k) ? `${k} (hidden)` : k)).join(', ')}.` : ' (nothing changed).'));

    // Readings
    const textsDir = path.join(dir, 'Class Texts');
    if (readings) copyReadings(path.resolve(readings.replace(/^~(?=$|\/)/, process.env.HOME ?? '~')), textsDir, report);
    const pdfs = pdfsIn(textsDir);
    const misnamed = pdfs.filter((n) => !READING_NAME.test(n));
    for (const name of misnamed) {
      report.problems.push(`"${name}" isn't named "Author Year - Title.pdf". Kairos shows the file name as the reading's label and ` +
        'takes the authors from it, so rename it (for example "Okafor 2022 - Why friendship matters.pdf").');
    }

    // The reading index
    const values = readValues(output);
    const can = capabilities(values);
    if (can.provider === 'openai' && !values.KAIROS_LLM_MODEL && !(values.ANTHROPIC_CHECK_MODEL && values.KAIROS_DRAFTING_MODEL && values.ANTHROPIC_MODEL)) {
      report.problems.push('No model name for the OpenAI-compatible server: set KAIROS_LLM_MODEL in .env (or run setup again with --model).');
    }
    if (!opts.index) report.skipped.push('the reading index (--no-index). Build it with npm run seed:class-texts.');
    else if (!can.embeddings) {
      report.skipped.push('the reading index: no embeddings configured. Set OPENAI_API_KEY, or KAIROS_EMBED_BASE_URL and ' +
        'KAIROS_EMBED_MODEL, in .env, then run npm run seed:class-texts.');
    } else if (!pdfs.length) {
      report.skipped.push('the reading index: Class Texts has no readings yet. Add them, then run npm run seed:class-texts.');
    } else {
      buildIndex(dir, values, opts, report);
      if (!can.llm) report.skipped.push('reading summaries in the index: no language model configured, so it has the full text only.');
    }
    if (!can.llm) report.skipped.push('language models: none configured, so Kairos will pass on everything and answer with a fallback line.');
    if (can.hears === 'nothing') report.skipped.push('speech recognition: no AssemblyAI key, so the brain hears nothing itself; a client that recognizes speech ("asr":"client") still works.');

    console.log('\nDone:');
    for (const line of report.done) console.log(`  ${line}`);
    if (report.skipped.length) {
      console.log('Skipped:');
      for (const line of report.skipped) console.log(`  ${line}`);
    }
    if (report.problems.length) {
      console.log('Check:');
      for (const line of report.problems) console.log(`  ! ${line}`);
    }
    console.log('\nNext: npm start in brain/ (or, from the repository root, docker compose up -d --build).');
  } finally {
    ask.close();
  }
}

main().catch((err) => {
  console.error(`Setup failed: ${err?.message ?? err}`);
  process.exit(1);
});
