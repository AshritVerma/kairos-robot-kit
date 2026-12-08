#!/usr/bin/env node
/**
 * The setup wizard (scripts/setup.mjs, `npm run setup`), run without questions in
 * temporary folders: it writes .env from .env.example in place, readable by dotenv
 * and private to the user; copies readings (PDFs, and text or Markdown files named
 * like a reading) and warns about names that aren't "Author Year - Title.pdf"; updates an existing .env without losing anything; says
 * what it skipped; and builds the reading index against a stand-in embeddings server.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { BLANK_ENV, BRAIN_ROOT, check, finish, minimalPdf, ports } from './platform-helpers.mjs';
import { EMBED_DIMS, SUMMARY_REPLY, startFakeModelServer } from './fake-openai-server.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'kairos-setup-test-'));

/** Run the wizard with no terminal; resolves with its exit code and output. */
function setup(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(BRAIN_ROOT, 'scripts', 'setup.mjs'), ...args], {
      env: { ...process.env, ...BLANK_ENV },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

console.log('Setup wizard');

try {
  // ── A first run, everything from options ──
  const brain = path.join(root, 'brain');
  const readings = path.join(root, 'my readings');
  mkdirSync(brain);
  mkdirSync(readings);
  writeFileSync(path.join(readings, 'Okafor 2022 - Why friendship matters for health.pdf'), minimalPdf('Friendship matters for health.'));
  writeFileSync(path.join(readings, 'Lindqvist and Moreau 2000 - What people need.pdf'), minimalPdf('Relatedness is a basic need.'));
  writeFileSync(path.join(readings, 'reading3.pdf'), minimalPdf('A reading with a poor name.'));
  writeFileSync(path.join(readings, 'Halvorsen 1987 - Words That Act.md'), '# Words That Act\n\nSome utterances do things.\n');
  writeFileSync(path.join(readings, 'Varga 1984 - The Obliging Machine.txt'), 'Judgment is handed over.\n');
  writeFileSync(path.join(readings, 'notes.txt'), 'not a reading');
  writeFileSync(path.join(readings, 'README.md'), 'about this folder');
  const course = 'A seminar on friendship, loneliness and "social" robots # not a comment';
  const first = await setup([
    '--dir', brain, '--yes', '--provider', 'openai', '--base-url', 'http://localhost:11434/v1', '--model', 'llama3.1:8b',
    '--asr', 'none', '--embed-base-url', 'http://localhost:11434/v1', '--embed-model', 'nomic-embed-text',
    '--course', course, '--readings', readings, '--no-index',
  ]);
  check('it finishes', first.code === 0, first.out);
  const envPath = path.join(brain, '.env');
  const text = readFileSync(envPath, 'utf8');
  const parsed = dotenv.parse(text);
  check('.env is written from .env.example, comments kept',
    text.startsWith('# Copy to .env and fill in.') && text.includes('# Speech recognition of the room'), text.slice(0, 200));
  check('settings fill the lines .env.example has for them',
    /^KAIROS_LLM_PROVIDER=openai$/m.test(text) && !/^# KAIROS_LLM_PROVIDER=/m.test(text) && !text.includes('# Added by npm run setup'), text);
  check('values come back the same through dotenv',
    parsed.KAIROS_LLM_PROVIDER === 'openai' && parsed.KAIROS_LLM_BASE_URL === 'http://localhost:11434/v1' && parsed.KAIROS_LLM_MODEL === 'llama3.1:8b'
    && parsed.KAIROS_ASR === 'none' && parsed.KAIROS_EMBED_MODEL === 'nomic-embed-text' && parsed.KAIROS_COURSE_CONTEXT === course, JSON.stringify(parsed));
  check('only you can read it', process.platform === 'win32' || (statSync(envPath).mode & 0o777) === 0o600, (statSync(envPath).mode & 0o777).toString(8));
  const texts = readdirSync(path.join(brain, 'Class Texts')).sort();
  check('the readings are copied: PDFs, and text or Markdown named like a reading; nothing else',
    JSON.stringify(texts) === JSON.stringify(['Halvorsen 1987 - Words That Act.md', 'Lindqvist and Moreau 2000 - What people need.pdf',
      'Okafor 2022 - Why friendship matters for health.pdf', 'Varga 1984 - The Obliging Machine.txt', 'reading3.pdf']), texts.join(' | '));
  check('it says how many files it left out', /Copied 5 readings into Class Texts; 2 files that aren't readings were left out\./.test(first.out), first.out);
  const warned = [...first.out.matchAll(/! "(.+?)" isn't named "Author Year - Title\.pdf"/g)].map((m) => m[1]);
  check('it warns about a reading named the wrong way, and only that one', JSON.stringify(warned) === '["reading3.pdf"]', first.out);
  check('it says what it skipped', /Skipped:[\s\S]*the reading index \(--no-index\)/.test(first.out));
  check('it says when nothing will recognize speech here only if that is so', !/no AssemblyAI key/.test(first.out));
  check('keys are never printed', !/llama3\.1:8b.*hidden/.test(first.out));

  // ── Again, changing one thing ──
  // The folder as a terminal gives it when dragged in: quoted (its name has a space).
  const second = await setup(['--dir', brain, '--yes', '--model', 'qwen2.5:7b', '--llm-key', 'local-secret', '--readings', `'${readings}'`, '--no-index',
    '--name', 'Robin', '--heard-as', 'robyn, robbin']);
  const text2 = readFileSync(envPath, 'utf8');
  const parsed2 = dotenv.parse(text2);
  check('a second run updates .env in place', second.code === 0 && /updating/.test(second.out)
    && parsed2.KAIROS_LLM_MODEL === 'qwen2.5:7b' && parsed2.KAIROS_COURSE_CONTEXT === course && parsed2.KAIROS_ASR === 'none', text2);
  check('no setting appears twice', text2.split('\n').filter((l) => /^KAIROS_LLM_MODEL=/.test(l)).length === 1);
  check('a first run leaves the name alone; --name and --heard-as fill the lines .env.example has for them',
    parsed.KAIROS_NAME === undefined && /^# KAIROS_NAME=Robin$/m.test(text)
    && parsed2.KAIROS_NAME === 'Robin' && parsed2.KAIROS_NAME_HEARD_AS === 'robyn, robbin'
    && /^KAIROS_NAME=Robin$/m.test(text2) && !/^# KAIROS_NAME=/m.test(text2) && !text2.includes('# Added by npm run setup'), text2);
  check('a key is reported as hidden, not shown', /KAIROS_LLM_API_KEY \(hidden\)/.test(second.out) && !second.out.includes('local-secret'));
  check('a quoted folder is found; readings already there are not copied again', /Copied 0 readings into Class Texts \(5 already there\)/.test(second.out), second.out);

  // ── What counts as a reading: the same files the brain's loader takes (reading-names.json) ──
  {
    const names = JSON.parse(readFileSync(path.join(BRAIN_ROOT, 'test', 'reading-names.json'), 'utf8'));
    const mixed = path.join(root, 'mixed');
    const sorted = path.join(root, 'sorted');
    mkdirSync(mixed);
    mkdirSync(sorted);
    for (const name of [...names.readings, ...names.others]) writeFileSync(path.join(mixed, name), `${name}\n`);
    const run = await setup(['--dir', sorted, '--yes', '--readings', mixed, '--no-index']);
    const copied = existsSync(path.join(sorted, 'Class Texts')) ? readdirSync(path.join(sorted, 'Class Texts')).sort() : [];
    check('it copies exactly the files the brain will load as readings',
      run.code === 0 && JSON.stringify(copied) === JSON.stringify([...names.readings].sort()), `${copied.join(' | ')}\n${run.out}`);
    check('and counts the rest', run.out.includes(`Copied ${names.readings.length} readings into Class Texts; ${names.others.length} files that aren't readings were left out.`), run.out);
    const warned2 = [...run.out.matchAll(/! "(.+?)" isn't named "Author Year - Title\.pdf"/g)].map((m) => m[1]).sort();
    check('only a PDF can be a reading with a poor name', JSON.stringify(warned2) === JSON.stringify(['SCAN0001.PDF', 'reading3.pdf']), warned2.join(' | '));
  }

  // ── Nothing to embed with ──
  const bare = path.join(root, 'bare');
  mkdirSync(path.join(bare, 'Class Texts'), { recursive: true });
  writeFileSync(path.join(bare, 'Class Texts', 'Okafor 2022 - Why friendship matters for health.pdf'), minimalPdf('Friendship matters.'));
  const skipped = await setup(['--dir', bare, '--yes']);
  check('without embeddings it skips the index and says how to build it later',
    skipped.code === 0 && /Skipped:[\s\S]*the reading index: no embeddings configured[\s\S]*npm run seed:class-texts/.test(skipped.out), skipped.out);
  check('and that Kairos will pass on everything without a language model', /language models: none configured/.test(skipped.out));
  check('and that nothing recognizes speech', /speech recognition: no AssemblyAI key/.test(skipped.out));
  check('no index was built', !existsSync(path.join(bare, 'server', 'seeds', 'class-texts-store.json')));

  // ── Building the index, against a stand-in server ──
  const fake = await startFakeModelServer({ port: ports().fake });
  try {
    const built = path.join(root, 'built');
    const builtReadings = path.join(root, 'built readings');
    mkdirSync(built);
    mkdirSync(builtReadings);
    writeFileSync(path.join(builtReadings, 'Okafor-Lind 2021 - Loneliness and health.pdf'),
      minimalPdf('Okafor-Lind argues that loneliness predicts early death more strongly than smoking does, and that friendship protects health.'));
    const run = await setup([
      '--dir', built, '--yes', '--provider', 'openai', '--base-url', fake.url, '--model', 'fake-general', '--llm-key', 'test-llm-key',
      '--embed-base-url', fake.url, '--embed-model', 'fake-embed', '--embed-key', 'test-embed-key', '--readings', builtReadings,
    ]);
    check('it builds the reading index', run.code === 0 && /Built the reading index/.test(run.out), run.out);
    const seedPath = path.join(built, 'server', 'seeds', 'class-texts-store.json');
    const seed = existsSync(seedPath) ? JSON.parse(readFileSync(seedPath, 'utf8')) : { chunks: [] };
    const full = seed.chunks.filter((c) => c.kind === 'full');
    const summary = seed.chunks.find((c) => c.kind === 'distillation');
    check('the index has the reading, embedded by the configured server',
      full.length >= 1 && full.every((c) => c.source === 'Okafor-Lind 2021 - Loneliness and health' && c.embedding.length === EMBED_DIMS && c.builtIn), JSON.stringify(seed).slice(0, 400));
    check('and a summary of it from the configured language model', summary?.text === SUMMARY_REPLY);
    const embeds = fake.embeddings();
    check('embeddings were asked for with the configured model, as plain numbers, with its key',
      embeds.length >= 1 && embeds.every((r) => r.body.model === 'fake-embed' && r.body.encoding_format === 'float' && r.headers.authorization === 'Bearer test-embed-key'),
      JSON.stringify(embeds.map((r) => [r.body.model, r.body.encoding_format, r.headers.authorization])));
    check('the summary came from the configured model', fake.chats().some((r) => r.body.model === 'fake-general' && r.headers.authorization === 'Bearer test-llm-key'));

    // The kit's six sample readings (eval/readings), which are Markdown.
    const samples = path.join(root, 'samples');
    mkdirSync(samples);
    const sampleRun = await setup([
      '--dir', samples, '--yes', '--provider', 'openai', '--base-url', fake.url, '--model', 'fake-general', '--llm-key', 'test-llm-key',
      '--embed-base-url', fake.url, '--embed-model', 'fake-embed', '--embed-key', 'test-embed-key', '--readings', path.join(BRAIN_ROOT, '..', 'eval', 'readings'),
    ]);
    check('the sample readings are copied without their README, and indexed',
      sampleRun.code === 0 && /Copied 6 readings into Class Texts; 1 file that isn't a reading was left out\./.test(sampleRun.out)
      && /Built the reading index/.test(sampleRun.out) && !/isn't named/.test(sampleRun.out), sampleRun.out);
    const sampleSeedPath = path.join(samples, 'server', 'seeds', 'class-texts-store.json');
    const sampleSeed = existsSync(sampleSeedPath) ? JSON.parse(readFileSync(sampleSeedPath, 'utf8')) : { chunks: [] };
    const bySource = {};
    for (const c of sampleSeed.chunks) (bySource[c.source] ??= []).push(c);
    const labels = Object.keys(bySource).sort();
    check('the index has the six, under "Author Year - Title"',
      JSON.stringify(labels) === JSON.stringify(['Ferreira 1979 - The PENNY Experiment', 'Halvorsen 1987 - Words That Act', 'Lindqvist 2023 - Forged Persons',
        'Moreau 2011 - Heard and Judged', 'Okafor-Lind 2019 - Who Answers for the Machine', 'Varga 1984 - The Obliging Machine']), labels.join(' | '));
    check('each in several passages and with a summary',
      labels.length === 6 && labels.every((l) => bySource[l].filter((c) => c.kind === 'full').length >= 3 && bySource[l].filter((c) => c.kind === 'distillation').length === 1),
      labels.map((l) => `${l}: ${bySource[l].length}`).join(' | '));
    check("each reading's first passage says it is invented, without Markdown marks",
      labels.length === 6 && labels.every((l) => bySource[l].find((c) => c.id === `${l}::0`)?.text.startsWith('Invented reading, written for the scripted evaluation scenes')),
      labels.map((l) => bySource[l][0]?.text.slice(0, 40)).join(' | '));
  } finally {
    await fake.close();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

finish('setup wizard');
