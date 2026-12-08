#!/usr/bin/env node
/**
 * Phase 4 unit tests: quote parsing + verbatim verification.
 *
 * The verifier needs to:
 *   - strip <<q>> markup so the spoken text never contains literals
 *   - accept current-class quotes that match the speaker corpus
 *   - reject current-class quotes that don't match
 *   - accept past-class quotes that exist in the moment index
 *   - reject past-class quotes that don't
 *   - tolerate punctuation/whitespace mismatches on the current-class path
 */
import { parseAndVerifyQuotes, stripQuoteMarkup, buildSpeakerCorpus } from '../dist-server/quotes.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

console.log('Phase 4: quote parsing + verbatim verification');

// 1. Strip-only when no verifier inputs.
{
  const raw = 'Maya said <<q src="Maya">>AI is different<</q>> — different how?';
  const out = stripQuoteMarkup(raw);
  check('stripQuoteMarkup removes wrappers', !out.includes('<<q'), `got: ${out}`);
  check('stripQuoteMarkup keeps inner text', out.includes('AI is different'), `got: ${out}`);
}

// 2. Verified current-class quote ships.
{
  const utterances = [
    { speaker: 'Maya', text: 'AI is a fundamentally different kind of agent.', endMs: 1000 },
  ];
  const corpus = buildSpeakerCorpus(utterances, Date.now() - 5000, 60);
  const raw = 'Maya just said <<q src="Maya">>AI is a fundamentally different kind of agent<</q>> — different from what?';
  const { text, quotes, rejected } = parseAndVerifyQuotes(raw, { speakerCorpus: corpus });
  check('text has no markup', !text.includes('<<q'), `text: ${text}`);
  check('one verified quote', quotes.length === 1, `got ${quotes.length}`);
  check('quote kind = current', quotes[0]?.kind === 'current');
  check('quote source = Maya', quotes[0]?.source === 'Maya');
  check('no rejections', rejected.length === 0);
}

// 3. Unmatched current-class quote is rejected (text still survives).
{
  const utterances = [
    { speaker: 'Maya', text: 'AI is a fundamentally different kind of agent.', endMs: 1000 },
  ];
  const corpus = buildSpeakerCorpus(utterances, Date.now() - 5000, 60);
  const raw = 'Maya said <<q src="Maya">>I love bagels<</q>> earlier.';
  const { text, quotes, rejected } = parseAndVerifyQuotes(raw, { speakerCorpus: corpus });
  check('rejects when verbatim absent from corpus', quotes.length === 0 && rejected.length === 1);
  check('rejected text still in spoken output', text.includes('I love bagels'));
  check('rejection has reason', rejected[0]?.reason && rejected[0].reason.length > 0);
}

// 4. Punctuation/whitespace differences still verify.
{
  const utterances = [
    { speaker: 'Tom', text: 'But the human can just rubber-stamp; that\u2019s still autonomy.', endMs: 1000 },
  ];
  const corpus = buildSpeakerCorpus(utterances, Date.now() - 5000, 60);
  const raw = 'Tom said <<q src="Tom">>the human can just rubber-stamp, that\'s still autonomy<</q>>.';
  const { quotes } = parseAndVerifyQuotes(raw, { speakerCorpus: corpus });
  check('case/punct-tolerant verification', quotes.length === 1, `quotes: ${JSON.stringify(quotes)}`);
}

// 5. Unknown speaker rejects.
{
  const corpus = buildSpeakerCorpus([], Date.now(), 60);
  const raw = 'Noor said <<q src="Noor">>anything<</q>> earlier.';
  const { quotes, rejected } = parseAndVerifyQuotes(raw, { speakerCorpus: corpus });
  check('unknown speaker → reject', quotes.length === 0 && rejected.length === 1);
  check('reason names the missing speaker', /Noor|recent window/.test(rejected[0]?.reason ?? ''));
}

// 6. Past-class src is classified, even when no moment matches (rejected, not crash).
{
  const corpus = buildSpeakerCorpus([], Date.now(), 60);
  const raw = 'As the class noticed on 3/4 — <<q src="3/4 class">>completely fabricated past quote<</q>>.';
  const { quotes, rejected } = parseAndVerifyQuotes(raw, { speakerCorpus: corpus });
  check('hallucinated past quote is rejected', quotes.length === 0 && rejected.length === 1);
  check('past kind is recognised in rejection (no speaker reason)',
    !/recent window/.test(rejected[0]?.reason ?? ''),
    `reason: ${rejected[0]?.reason}`);
}

// 7. Multiple quote blocks in one draft are independent.
{
  const utterances = [
    { speaker: 'Alice', text: 'I love empiricism.', endMs: 1000 },
  ];
  const corpus = buildSpeakerCorpus(utterances, Date.now() - 5000, 60);
  const raw = '<<q src="Alice">>I love empiricism<</q>> but <<q src="Alice">>made-up text<</q>>?';
  const { quotes, rejected } = parseAndVerifyQuotes(raw, { speakerCorpus: corpus });
  check('one verified, one rejected', quotes.length === 1 && rejected.length === 1);
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll quote-verification checks passed.');
}
