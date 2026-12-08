#!/usr/bin/env node
/**
 * Readings as files (server/classTexts.ts): which files in the readings folder
 * count (any PDF; a .txt or .md named "Author Year - Title"), what text a
 * Markdown reading gives, and two files with one label. Then the six invented
 * sample readings in eval/readings: each is a reading the loader takes, says at
 * its start that it is invented, and matches what the scripted scenes
 * (eval/scenes.json) say about it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const brainRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { isReadingFile, readingFilesIn, readingTextFromFile, sourceNameFromFilename } = await import('../dist-server/classTexts.js');
const { splitIntoChunks } = await import('../dist-server/rag.js');
const { readingAuthorNames } = await import('../dist-server/ingestion.js');

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${String(detail).slice(0, 900)}` : ''}`);
    failed += 1;
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('Readings as files');

// ── Which files are readings ────────────────────────────────────────────
const names = JSON.parse(readFileSync(path.join(brainRoot, 'test', 'reading-names.json'), 'utf8'));
check('PDFs, and text or Markdown named like a reading, are readings', names.readings.every(isReadingFile), names.readings.filter((n) => !isReadingFile(n)).join(' | '));
check('other files are not: a README, notes, a name without a year', !names.others.some(isReadingFile), names.others.filter(isReadingFile).join(' | '));
check("the label is the file's name without its ending",
  sourceNameFromFilename('Halvorsen 1987 - Words That Act.md') === 'Halvorsen 1987 - Words That Act'
  && sourceNameFromFilename('Varga 1984 - The Obliging Machine.TXT') === 'Varga 1984 - The Obliging Machine'
  && sourceNameFromFilename('Okafor 2022 - Why friendship matters.pdf') === 'Okafor 2022 - Why friendship matters'
  && sourceNameFromFilename('Halvorsen 1987 - Vol. 2.pdf') === 'Halvorsen 1987 - Vol. 2');
{
  const { files, shadowed } = readingFilesIn(['notes.txt', 'Varga 1984 - The Obliging Machine.txt', 'README.md', 'b.pdf', 'Varga 1984 - The Obliging Machine.md', 'varga 1984 - the obliging machine.pdf', 'a.pdf']);
  check('a folder listing gives its readings in order, and one file per label',
    same(files, ['Varga 1984 - The Obliging Machine.md', 'a.pdf', 'b.pdf'])
    && same(shadowed, ['Varga 1984 - The Obliging Machine.txt', 'varga 1984 - the obliging machine.pdf']), JSON.stringify({ files, shadowed }));
  check('an empty folder has none', same(readingFilesIn([]), { files: [], shadowed: [] }));
}

// ── The text of a text or Markdown reading ──────────────────────────────
{
  const md = '﻿> A note.\r\n> More of it.\r\n\r\n# The Title?\r\n\r\n## A part\r\n<!-- for editors\r\nonly -->\r\nA line with a # sign, 2 > 1, and *emphasis* kept.\r\n   ### Indented heading\r\n';
  const text = readingTextFromFile('A 2020 - T.md', md);
  check('Markdown loses its heading and quote marks and its comments, and nothing else',
    text === 'A note.\nMore of it.\n\nThe Title?\n\nA part\n\nA line with a # sign, 2 > 1, and *emphasis* kept.\nIndented heading\n', JSON.stringify(text));
  const txt = '# not a heading here\r\n> nor a quote\n<!-- kept -->\n';
  check('plain text is kept as written, with its line ends made the same',
    readingTextFromFile('A 2020 - T.txt', `﻿${txt}`) === '# not a heading here\n> nor a quote\n<!-- kept -->\n');
}

// ── The sample readings ─────────────────────────────────────────────────
const samplesDir = path.join(brainRoot, '..', 'eval', 'readings');
const scenes = JSON.parse(readFileSync(path.join(brainRoot, '..', 'eval', 'scenes.json'), 'utf8'));
const inFolder = readdirSync(samplesDir).sort();
const { files: samples, shadowed } = readingFilesIn(inFolder);
const plain = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
// The readings the scenes name: Author, "Title": in the course context.
const named = [...scenes.course_context.matchAll(/(\p{Lu}[\p{L}-]+), "([^"]+)":/gu)].map((m) => ({ author: m[1], title: m[2] }));
check('the scenes name six invented readings', named.length === 6, JSON.stringify(named));
check('the folder holds exactly those six, each once, and a README that is not one of them',
  samples.length === 6 && shadowed.length === 0 && inFolder.includes('README.md') && !samples.includes('README.md')
  && inFolder.every((n) => n === 'README.md' || samples.includes(n)), inFolder.join(' | '));
const fileFor = (r) => samples.find((f) => {
  const m = /^(.+?) ((?:19|20)\d{2}) - (.+)\.md$/.exec(f);
  return m && m[1] === r.author && plain(m[3]) === plain(r.title);
});
check('each is a file named "Author Year - Title.md", with the author and title the scenes use', named.every(fileFor), named.filter((r) => !fileFor(r)).map((r) => r.author).join(', '));
check('file names work on every system', samples.every((f) => /^[A-Za-z0-9 .\-]+$/.test(f)), samples.join(' | '));
check('the authors come out of the names, for speech recognition to spell',
  same(readingAuthorNames(samples.map(sourceNameFromFilename)).sort(), named.map((r) => r.author).sort()), readingAuthorNames(samples.map(sourceNameFromFilename)).join(', '));

// What the scenes rely on each reading to say (eval/scenes.json: the course context and scenes S01-S14).
const relies = {
  'Okafor-Lind': [/should not be deployed/, /\bprogrammers\b/, /\bcommander\b/, /The third is the machine/, /follow the laws of war better/, /The reply still fails/],
  Lindqvist: [/\bit be a crime to make or to deploy a forged person\b/, /\bcounterfeit/i, /\btrust\b/, /\bWatermarks are worth having\b/, /software can remove/, /\bactor\b/],
  Moreau: [/\bsurveys\b/, /Among the people who lost/, /\bheard\b/, /\bcomply\b/, /self-report/, /cannot tell whether anyone listened/],
  Halvorsen: [/\bconstatives\b/, /\bperformatives\b/, /true if the gate is locked and false if it is not/, /\bfelicitous\b/, /\binfelicitous\b/, /\bmisfires\b/, /I now pronounce you married/, /I promise/],
  Ferreira: [/\bPENNY\b/, /\bMy secretary\b/, /whether I would mind leaving the room/, /she was not fooled/, /\balarmed\b/],
  Varga: [/\bJudgment is seldom seized\b/, /handed over/, /machines made of people/, /Efficiency can be counted/, /\bdiminishing\b/],
};
for (const r of named) {
  const file = fileFor(r);
  if (!file) continue;
  const raw = readFileSync(path.join(samplesDir, file), 'utf8');
  const text = readingTextFromFile(file, raw);
  const label = sourceNameFromFilename(file);
  const chunks = splitIntoChunks(text, label, 'reading');
  const problems = [];
  if (!/^Invented reading, written for the scripted evaluation scenes in this kit/.test(text)) problems.push('does not open by saying it is invented');
  if (!/made up/.test(text.slice(0, 400)) || !/No such publication exists/.test(text.slice(0, 400))) problems.push('the opening note is incomplete');
  if (!/End of an invented reading\. See the note at the top\.\s*$/.test(text)) problems.push('does not close by saying it is invented');
  if (!new RegExp(`^${r.author} \\((?:19|20)\\d{2}\\)$`, 'm').test(text)) problems.push('no author and year line');
  if (!text.includes(`\n${r.title}\n`)) problems.push('its title is not the one the scenes use');
  if (!new RegExp(`\\((${/(?:19|20)\d{2}/.exec(file)[0]})\\)`).test(text)) problems.push('the year in the text is not the year in the file name');
  if (/[^\x00-\x7F]/.test(raw)) problems.push('has characters outside ASCII');
  if (/^[ \t]*[#>]/m.test(text)) problems.push('Markdown marks left in the text');
  const words = text.split(/\s+/).length;
  if (words < 600 || words > 1200) problems.push(`${words} words`);
  if (chunks.length < 3 || !chunks.every((c) => c.source === label && c.text.length > 200)) problems.push(`${chunks.length} passages`);
  if (!chunks[0]?.text.startsWith('Invented reading')) problems.push('the first passage does not carry the note');
  const missing = (relies[r.author] ?? [/$^/]).filter((re) => !re.test(text));
  if (missing.length) problems.push(`does not say: ${missing.map(String).join(' ')}`);
  check(`${label}: invented and labelled so, and says what the scenes rely on`, problems.length === 0, problems.join('; '));
}
// Every author a scene mentions by name has a reading here.
const authors = new Set(named.map((r) => r.author));
const mentioned = new Set(scenes.scenes.flatMap((s) => s.lines.map((l) => l[1])).flatMap((line) => [...authors].filter((a) => line.includes(a))));
check('every author the students mention has a reading', mentioned.size === 6, [...mentioned].join(', '));
check('no real author or title is named in them', (() => {
  const all = samples.map((f) => readFileSync(path.join(samplesDir, f), 'utf8')).join('\n');
  // Capitalized words that follow "by" or precede a year in brackets would be citations: there should be none but the six.
  const cited = [...all.matchAll(/\b(\p{Lu}[\p{L}-]+) \((?:19|20)\d{2}\)/gu)].map((m) => m[1]);
  return cited.every((a) => authors.has(a)) && cited.length === 6;
})());

if (failed) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll reading checks passed.');
