#!/usr/bin/env node
/**
 * Reading authors as AssemblyAI key terms (server/ingestion.ts): the names
 * come from reading names like "Lindqvist and Moreau 2000 - What people need to stay motivated",
 * and the list stays inside AssemblyAI's limits (100 terms, 50 characters).
 */
import { readingAuthorNames, transcriptionKeyterms } from '../dist-server/ingestion.js';
import { courseReadingNames, loadSeedStore } from '../dist-server/rag.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('Reading authors as key terms');

for (const [reading, want] of [
  ['Tanaka 2023 - Talking with machines', ['Tanaka']],
  ['Okafor-Lind 2022 - Why friendship matters for health', ['Okafor-Lind']],
  ['Lindqvist and Moreau 2000 - What people need to stay motivated', ['Lindqvist', 'Moreau']],
  ['Brennan et al 2023 - Robots at the family dinner table', ['Brennan']],
  ['Halvorsen et al. 2026 - Friends and memory in later life', ['Halvorsen']],
  ['Novak, Iyer & Ruiz 2019 - A made-up reading', ['Novak', 'Iyer', 'Ruiz']],
  ['Week 3 discussion notes', []],
  ['the 2020 census - tables', []],
]) {
  const got = readingAuthorNames([reading]);
  check(`"${reading}" → ${want.join(', ') || 'no names'}`, same(got, want), JSON.stringify(got));
}

check('an author of two readings is listed once',
  same(readingAuthorNames(['Okafor-Lind 2018 - Why', 'Okafor-Lind 2022 - Social']), ['Okafor-Lind']));

{
  const terms = transcriptionKeyterms(['Tanaka 2023 - Talking with machines']);
  check('Kairos\'s name comes first, then the authors', same(terms, ['Kairos', 'Hey Kairos', 'Tanaka']), JSON.stringify(terms));
}

{
  const letters = (i) => String.fromCharCode(97 + Math.floor(i / 26)) + String.fromCharCode(97 + (i % 26));
  const terms = transcriptionKeyterms(Array.from({ length: 150 }, (_, i) => `N${letters(i)} 2020 - A reading`));
  check('at most 100 key terms', terms.length === 100, `${terms.length}`);
  check('Kairos\'s name survives the cut', terms[0] === 'Kairos' && terms[1] === 'Hey Kairos');
}

{
  process.env.KAIROS_ASR_KEYTERMS = 'Jibo, Abara, ' + 'x'.repeat(51);
  process.env.KAIROS_ASR_AUTHOR_KEYTERMS = '0';
  const terms = transcriptionKeyterms(['Tanaka 2023 - Talking with machines']);
  check('KAIROS_ASR_KEYTERMS adds terms; =0 leaves the authors out; long terms are dropped',
    same(terms, ['Kairos', 'Hey Kairos', 'Jibo', 'Abara']), JSON.stringify(terms));
  delete process.env.KAIROS_ASR_KEYTERMS;
  delete process.env.KAIROS_ASR_AUTHOR_KEYTERMS;
}

{
  await loadSeedStore();
  const readings = courseReadingNames();
  const terms = transcriptionKeyterms(readings);
  console.log(`  (the course's ${readings.length} readings give ${terms.length} key terms: ${terms.join(', ')})`);
  if (readings.length) {
    check('every course reading gives at least one author',
      readings.every((r) => readingAuthorNames([r]).length > 0),
      readings.filter((r) => !readingAuthorNames([r]).length).join(' | '));
  }
  check('within AssemblyAI\'s limits', terms.length <= 100 && terms.every((t) => t.length <= 50));
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll key term checks passed.');
}
