#!/usr/bin/env node
/**
 * End to end, with no API keys: a brain with KAIROS_LLM_PROVIDER=openai pointed at
 * a stand-in OpenAI-compatible server (test/fake-openai-server.mjs), and a session
 * that recognizes speech itself ("asr":"client") and sends `utterance` messages.
 * Kairos raises its hand, is called on and says the stand-in's draft; then a raised
 * hand is dismissed and another is lowered by the timeout. The run is recorded:
 * its files hold pseudonyms and no names, and the session report tells the story.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BRAIN_ROOT, check, connect, filesUnder, finish, ports, sleep, startBrain } from './platform-helpers.mjs';
import { DRAFT_REPLY, EMBED_DIMS, startFakeModelServer } from './fake-openai-server.mjs';

const { brain: brainPort, fake: fakePort } = ports();
const dataDir = mkdtempSync(path.join(tmpdir(), 'kairos-e2e-provider-'));
const fake = await startFakeModelServer({ port: fakePort });
let brain = null;
let run = null;
/** How many chat requests the stand-in got, by model. */
let chatsByModel = {};

console.log('End to end: OpenAI-compatible models and client-side speech recognition');

try {
  brain = await startBrain({
    port: brainPort,
    dataDir,
    env: {
      KAIROS_LLM_PROVIDER: 'openai',
      KAIROS_LLM_BASE_URL: fake.url,
      KAIROS_LLM_API_KEY: 'test-llm-key',
      ANTHROPIC_CHECK_MODEL: 'fake-fast',
      KAIROS_DRAFTING_MODEL: 'fake-speech',
      ANTHROPIC_MODEL: 'fake-general',
      KAIROS_EMBED_BASE_URL: fake.url,
      KAIROS_EMBED_MODEL: 'fake-embed',
      KAIROS_EMBED_API_KEY: 'test-embed-key',
      // Set to make sure it never leaves for a server that isn't OpenAI's.
      OPENAI_API_KEY: 'openai-key-for-openai-only',
      KAIROS_HAND_DROP_MS: '2500',
      KAIROS_REDACT_NAMES: 'Noor',
    },
  });
  check('the brain names its models at boot', /\[Models\] language models: OpenAI-compatible server at http:\/\/127\.0\.0\.1:\d+\/v1 \(fast fake-fast, speech fake-speech/.test(brain.log())
    && /embeddings: fake-embed at/.test(brain.log()), brain.log().slice(0, 800));

  // A reading in the index, embedded by the stand-in.
  const ingest = await fetch(`http://127.0.0.1:${brainPort}/api/rag/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Okafor-Lind 2021 - Loneliness and health',
      text: 'Okafor-Lind argues that loneliness predicts early death more strongly than smoking does. Companions who only agree may not help.',
    }),
  }).then((r) => r.json());
  check('a reading is indexed through the configured embeddings', ingest.ok === true && ingest.chunksAdded >= 1, JSON.stringify(ingest));

  const url = `ws://127.0.0.1:${brainPort}/ws/audio`;
  const s = await connect(url);
  s.send({ type: 'start', sample_rate: 16000, client: 'test', asr: 'client', eval: true });
  const status = await s.waitFor((m) => m.type === 'eval_status' && m.on === true);
  run = status.run;
  check('the session starts and is recorded', Boolean(run) && s.messages.some((m) => m.type === 'ready'));
  check('no speech recognition stream is opened for a client that recognizes speech', /the client recognizes speech itself/.test(brain.log()));

  // 1. A raised hand, called on.
  s.send({ type: 'set_speaker', label: 'Maya Okafor' });
  s.send({ type: 'utterance', text: 'A companion chatbot is great for lonely people. Noor says it always listens.', start_ms: 0, end_ms: 3800 });
  const heard = await s.waitFor((m) => m.type === 'utterance' && m.speaker === 'Maya Okafor');
  // Timed by the brain's clock when it arrives, keeping the length the client measured (never before the session began).
  check('a client utterance goes out like a recognized one, with the current speaker',
    /always listens/.test(heard.text) && heard.start_ms === Math.max(0, heard.end_ms - 3800), JSON.stringify(heard));
  s.send({ type: 'utterance', speaker: 'Leo', text: "But it always agrees with you. That's not being listened to, that's a mirror." });
  const thread = await s.waitFor((m) => m.type === 'thread', 15_000);
  check("the stand-in's decision raises Kairos's hand", thread.hook === 'an always-agreeable chatbot as a companion' && thread.angle === 'challenge', JSON.stringify(thread));
  await s.waitFor((m) => m.type === 'state' && m.state === 'hand_raised');
  await sleep(600); // let the draft arrive
  let mark = s.messages.length;
  s.send({ type: 'call_on' });
  const line = await s.waitFor((m) => m.type === 'agent_utterance' && !m.filler, 15_000, mark);
  check("called on, Kairos says the stand-in's draft", line.text === DRAFT_REPLY, line.text);
  check('it answers to the speaker it responded to', JSON.stringify(line.trigger?.speakers) === '["Leo"]', JSON.stringify(line.trigger));
  await s.waitFor((m) => m.type === 'state' && m.state === 'listening', 10_000, mark);

  // 2. A raised hand, dismissed.
  mark = s.messages.length;
  s.send({ type: 'utterance', speaker: 'Maya Okafor', text: 'Maybe agreeing is exactly what lonely people need.' });
  await s.waitFor((m) => m.type === 'thread', 15_000, mark);
  await s.waitFor((m) => m.type === 'state' && m.state === 'hand_raised', 5000, mark);
  s.send({ type: 'dismiss' });
  await s.waitFor((m) => m.type === 'state' && m.state === 'listening', 5000, mark);

  // 3. A raised hand nobody calls on: lowered after KAIROS_HAND_DROP_MS.
  mark = s.messages.length;
  s.send({ type: 'utterance', speaker: 'Leo', text: 'Then nobody ever disagrees with them, Maya.' });
  await s.waitFor((m) => m.type === 'thread', 15_000, mark);
  const dropped = await s.waitFor((m) => m.type === 'hand_raised_dropped', 10_000, mark);
  check('an unanswered hand comes down by itself', dropped.reason === 'timeout');

  // 4. A direct question by the wake word, with no hand up: answered, describing this setup.
  mark = s.messages.length;
  s.send({ type: 'utterance', speaker: 'Maya Okafor', text: 'Hey Kairos, where do our words go?' });
  const answer = await s.waitFor((m) => m.type === 'agent_utterance' && !m.filler, 15_000, mark);
  check('a direct question gets an answer from the speech model', answer.text === DRAFT_REPLY);
  await s.waitFor((m) => m.type === 'state' && m.state === 'listening', 10_000, mark);

  // A session that didn't say "asr":"client" can't send utterances.
  const other = await connect(url);
  other.send({ type: 'start', sample_rate: 16000, client: 'test' });
  await other.waitFor((m) => m.type === 'ready');
  other.send({ type: 'utterance', text: 'typed in' });
  const refused = await other.waitFor((m) => m.type === 'error');
  check('utterance messages need "asr":"client"', /asr.*client/.test(refused.message) && !other.messages.some((m) => m.type === 'utterance'));
  await other.close();

  // What the session has used so far, while it is still open.
  const live = await fetch(`http://127.0.0.1:${brainPort}/api/session`).then((r) => r.json());
  const liveUse = live.sessions.find((x) => x.recording_run === run)?.usage;
  check('GET /api/session shows what the session has used so far',
    liveUse?.models?.['fake-fast']?.calls >= 3 && liveUse.models['fake-speech']?.calls >= 2 && liveUse.voice_characters === 0, JSON.stringify(liveUse));

  s.send({ type: 'end_eval' });
  await s.waitFor((m) => m.type === 'eval_status' && m.on === false);
  await s.close();
  const usedLine = /\[WS\] this session used fake-fast: \d+ calls, [\d,]+ tokens in, [\d,]+ out; fake-speech: \d+ calls?, /;
  for (let i = 0; i < 40 && !usedLine.test(brain.log()); i += 1) await sleep(50);
  check('when the session ends, the log says what it used', usedLine.test(brain.log()), brain.log().slice(-600));

  // What reached the stand-in server.
  const chats = fake.chats();
  for (const r of chats) chatsByModel[r.body.model] = (chatsByModel[r.body.model] ?? 0) + 1;
  check('every model call went to the configured server with its key',
    chats.length >= 5 && chats.every((r) => r.headers.authorization === 'Bearer test-llm-key'), `${chats.length} calls`);
  check('with the role models from the environment', ['fake-fast', 'fake-speech'].every((m) => chats.some((r) => r.body.model === m)));
  check('and nothing Anthropic-only in any request',
    chats.every((r) => !('thinking' in r.body) && !('output_config' in r.body) && typeof r.body.max_tokens === 'number' && r.body.messages[0].role === 'system'));
  const embeds = fake.embeddings();
  check('embeddings came from the configured model, as plain numbers, with its key',
    embeds.length >= 2 && embeds.every((r) => r.body.model === 'fake-embed' && r.body.encoding_format === 'float' && r.headers.authorization === 'Bearer test-embed-key'));
  check("the OpenAI key never went to this server", !JSON.stringify(fake.requests.map((r) => r.headers)).includes('openai-key-for-openai-only'));
  const sensemaking = chats.find((r) => r.body.model === 'fake-fast' && /Output the JSON object now/.test(r.body.messages.at(-1)?.content ?? ''));
  check('sense-making searched the reading', /Okafor-Lind 2021 - Loneliness and health/.test(sensemaking?.body.messages.at(-1)?.content ?? ''));
  const about = chats.find((r) => /ABOUT YOU/.test(r.body.messages[0]?.content ?? ''))?.body.messages[0].content ?? '';
  check('asked about itself, Kairos describes this setup, not the default one',
    about.includes('language models (fake-fast and fake-speech) running on a server on this computer')
    && about.includes('The device in the room turns what people say into text')
    && about.includes('What people say is sent to a model server on this computer')
    && !/Anthropic|AssemblyAI/.test(about), about.slice(about.indexOf('ABOUT YOU'), about.indexOf('ABOUT YOU') + 900));

  // A reading uploaded as a file: Markdown and plain text as well as PDF.
  const upload = async (filename, content) => {
    const form = new FormData();
    form.append('file', new Blob([content]), filename);
    const res = await fetch(`http://127.0.0.1:${brainPort}/api/readings/upload`, { method: 'POST', body: form });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const md = await upload('Halvorsen 1987 - Words That Act.md',
    '# Words That Act\n\n> A note for readers.\n\nA promise is made by saying so, in the right circumstances, by someone who can afterwards be held to it.\n');
  check('a Markdown reading can be uploaded, and is labelled by its name without the ending',
    md.status === 200 && md.body.id === 'Halvorsen 1987 - Words That Act' && md.body.chunks >= 1, JSON.stringify(md));
  const txt = await upload('Varga 1984 - The Obliging Machine.txt', 'Judgment is seldom seized. It is handed over, one sensible economy at a time.\n');
  check('so can a plain-text one', txt.status === 200 && txt.body.id === 'Varga 1984 - The Obliging Machine' && txt.body.chunks >= 1, JSON.stringify(txt));
  const listed = await fetch(`http://127.0.0.1:${brainPort}/api/rag/sources`).then((r) => r.json());
  check('both are in the index as readings', ['Halvorsen 1987 - Words That Act', 'Varga 1984 - The Obliging Machine']
    .every((n) => listed.sources.some((x) => x.name === n && x.source_type === 'reading' && x.chunks >= 1)), JSON.stringify(listed.sources));
  const refusedFile = await upload('Varga 1984 - The Obliging Machine.docx', 'not text');
  check('another kind of file is refused, with the kinds it takes',
    refusedFile.status === 400 && /Only PDF, plain-text \(\.txt\) and Markdown \(\.md\) files are supported/.test(refusedFile.body.error ?? ''), JSON.stringify(refusedFile));
} finally {
  await brain?.stop();
  await fake.close();
}

try {
  // ── The recorded run: pseudonyms, no names ──
  const runDir = path.join(dataDir, 'eval-runs', run);
  const files = filesUnder(runDir);
  const all = files.map((f) => f.text).join('\n');
  check('the run is on disk', files.some((f) => f.path.endsWith('events.jsonl')) && files.some((f) => f.path.endsWith('meta.json')));
  for (const name of ['Maya', 'Okafor', 'Leo', 'Noor']) {
    check(`"${name}" is nowhere in the run`, !new RegExp(name, 'i').test(all), all.match(new RegExp(`.{60}${name}.{60}`, 'i'))?.[0]);
  }
  check('speakers are P1 and P2, the listed name is [name]', all.includes('"speaker":"P1"') && all.includes('"speaker":"P2"') && all.includes('[name]'));
  check("Kairos's line is kept, with the pseudonym", all.includes(DRAFT_REPLY.replace('Leo', 'P2')));
  const meta = JSON.parse(readFileSync(path.join(runDir, 'meta.json'), 'utf8'));
  check('the run says which provider it used, and nothing about the names list',
    meta.settings.env.KAIROS_LLM_PROVIDER === 'openai' && !('KAIROS_REDACT_NAMES' in meta.settings.env) && meta.settings.fast_model === 'fake-fast');

  // ── The report ──
  const out = path.join(dataDir, 'report');
  const report = spawnSync(process.execPath, ['dist-server/scripts/sessionReport.js', run, '--md', `${out}.md`, '--html', `${out}.html`], {
    cwd: BRAIN_ROOT, env: { ...process.env, DATA_DIR: dataDir, KAIROS_EVAL_DIR: '' }, encoding: 'utf8',
  });
  check('the report is written', report.status === 0, report.stdout + report.stderr);
  const md = readFileSync(`${out}.md`, 'utf8');
  check('it shows three raised hands: called on, dismissed, lowered',
    (md.match(/\| Raised its hand \|/g) ?? []).length === 3 && /Called on \(button\) after waiting 0:0\d/.test(md)
    && /Dismissed after waiting/.test(md) && /Lowered its hand after 0:0[23]/.test(md), md);
  check('with the line spoken', md.includes(`"${DRAFT_REPLY.replace('Leo', 'P2')}"`));
  check('and the direct question', /\| Asked directly \(wake word\) \|/.test(md) && /\| Answered \(\d+ words\) \|/.test(md), md);
  check('and the summary', /\| Contributions \| 2 \(1 of its own, 1 answer to a direct question\) \|/.test(md) && /\| Hands raised \| 3 \|/.test(md)
    && /dismissed \| 1 \(33% of hands raised\) \|/.test(md) && /\| Speech recognition \| on the client \|/.test(md) && /\| Language models \| openai \|/.test(md), md);
  // What it used: the stand-in reports 12 tokens in and 8 out for every reply.
  const used = {};
  for (const line of readFileSync(path.join(runDir, 'events.jsonl'), 'utf8').trim().split('\n')) {
    const e = JSON.parse(line);
    if (e.type !== '_usage') continue;
    for (const [model, u] of Object.entries(e.msg.models)) {
      used[model] ??= { calls: 0, input_tokens: 0, output_tokens: 0 };
      for (const key of Object.keys(used[model])) used[model][key] += u[key];
    }
  }
  const asked = (model) => chatsByModel[model] ?? 0;
  check('the run keeps what each model used, and only the session\'s models',
    JSON.stringify(Object.keys(used).sort()) === '["fake-fast","fake-speech"]'
    && Object.values(used).every((u) => u.calls >= 2 && u.input_tokens === 12 * u.calls && u.output_tokens === 8 * u.calls), JSON.stringify(used));
  check('never more calls than the server got (a reply that was dropped is not counted)',
    used['fake-fast'].calls <= asked('fake-fast') && used['fake-speech'].calls <= asked('fake-speech'), `${JSON.stringify(used)} vs ${JSON.stringify(chatsByModel)}`);
  const row = (model) => `| ${model} | ${used[model].calls} calls, ${(12 * used[model].calls).toLocaleString('en-US')} tokens in, ${(8 * used[model].calls).toLocaleString('en-US')} out |`;
  check('the report says what it used', md.includes('## What it used') && md.includes(row('fake-fast')) && md.includes(row('fake-speech'))
    && /\| All language models \| \d+ calls, /.test(md) && !md.includes('Speech recognition in the brain') && !md.includes('Estimated cost'), md);
  const priced = spawnSync(process.execPath, ['dist-server/scripts/sessionReport.js', run, '--prices', 'fake-fast=1000000/2000000'], {
    cwd: BRAIN_ROOT, env: { ...process.env, DATA_DIR: dataDir, KAIROS_EVAL_DIR: '' }, encoding: 'utf8',
  });
  // Per call: 12 tokens in at $1 each and 8 out at $2 each.
  check('and, given prices, what that cost',
    priced.stdout.includes(`| Estimated cost of the language models | $${(28 * used['fake-fast'].calls).toFixed(2)} at fake-fast 1000000/2000000 dollars per million tokens in/out; no price given for fake-speech |`), priced.stdout);
  const html = readFileSync(`${out}.html`, 'utf8');
  check('the HTML report too, with no names in either', html.includes('Lowered its hand after') && !/Maya|Leo|Noor/.test(md + html));
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}

finish('OpenAI-compatible end-to-end');
