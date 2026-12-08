#!/usr/bin/env node
/**
 * Stage 6 unit test: critic verdict parsing + graceful degradation.
 *
 * Verifies:
 *   1. parseVerdict("SHIP") → ship=true.
 *   2. parseVerdict("REVISE: too long") → ship=false, reason captured.
 *   3. Garbled output ships (we never silence Kairos on critic failure).
 *   4. runCritic with no Anthropic client ships immediately.
 *   5. runCritic with mock client returns parsed verdict.
 *   6. isCriticEnabled honors KAIROS_CRITIC_ENABLED=0.
 *   7. looksComplete catches a revision that stops mid-sentence.
 */
import { parseVerdict, runCritic, isCriticEnabled, looksComplete } from '../dist-server/critic.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

console.log('Stage 6: critic gate');

// 1. parseVerdict — SHIP
{
  const v = parseVerdict('SHIP');
  check('SHIP parses as ship=true', v.ship === true);
}
{
  const v = parseVerdict('  SHIP  ');
  check('SHIP with whitespace still ships', v.ship === true);
}
{
  const v = parseVerdict('ship');
  check('lowercase ship still parses', v.ship === true);
}

// 2. parseVerdict — REVISE
{
  const v = parseVerdict('REVISE: too long, 35 words');
  check('REVISE parses as ship=false', v.ship === false);
  check('REVISE reason is captured', v.reason === 'too long, 35 words');
}
{
  const v = parseVerdict('REVISE no colon, restates the transcript');
  check(
    'REVISE without colon still parses (whitespace separator)',
    v.ship === false,
  );
}

// 3. Garbled output ships (fail-open).
{
  const v = parseVerdict('hmm I think it is ok');
  check('garbled output ships (fail-open)', v.ship === true);
}
{
  const v = parseVerdict('');
  check('empty output ships (fail-open)', v.ship === true);
}

// 4. runCritic with no client ships.
{
  const v = await runCritic(null, {
    proposedContribution: 'anything',
    recentTranscript: '',
    recentKairosContributions: '',
  });
  check('runCritic with null client ships', v.ship === true);
  check(
    'runCritic with null client says key missing',
    v.reason.includes('ANTHROPIC_API_KEY missing'),
  );
}

// 5. runCritic with empty draft does NOT ship.
{
  const v = await runCritic(null, {
    proposedContribution: '   ',
    recentTranscript: '',
    recentKairosContributions: '',
  });
  check('runCritic with empty draft refuses to ship', v.ship === false);
}

// 6. runCritic happy path with mock.
{
  class MockAnthropic {
    constructor(scriptedResponse) {
      this.lastSystem = '';
      this.lastUser = '';
      this.messages = {
        create: async (req) => {
          this.lastSystem = req.system;
          this.lastUser = req.messages[0].content;
          return { content: [{ type: 'text', text: scriptedResponse }] };
        },
      };
    }
  }
  const ship = new MockAnthropic('SHIP');
  const r1 = await runCritic(ship, {
    proposedContribution: 'Is the chatbot replacing the friendships it claims to support?',
    recentTranscript: 'Student: I think chatbots make people lonelier.',
    recentKairosContributions: '',
  });
  check('mock SHIP → ship=true', r1.ship === true);
  check(
    'critic system prompt mentions banned jargon',
    /problematize/.test(ship.lastSystem),
  );

  const revise = new MockAnthropic('REVISE: it just restates the transcript');
  const r2 = await runCritic(revise, {
    proposedContribution: 'Chatbots make people lonelier.',
    recentTranscript: 'Student: I think chatbots make people lonelier.',
    recentKairosContributions: '',
  });
  check('mock REVISE → ship=false', r2.ship === false);
  check('mock REVISE captures reason', /restates/.test(r2.reason));

  check('provocations need a closing question', /Ends with a specific, answerable question/.test(revise.lastSystem));
  const answer = new MockAnthropic('SHIP');
  await runCritic(answer, {
    proposedContribution: 'Okafor-Lind found weak social ties raise mortality risk about as much as smoking.',
    kind: 'answer',
    recentTranscript: 'Student: Kairos, what did Okafor-Lind find?',
    recentKairosContributions: '',
  });
  check('answers use the direct-answer rubric', /direct question/.test(answer.lastSystem));
  check('answers are not asked for a closing question', !/Ends with a specific, answerable question/.test(answer.lastSystem));

  const cited = new MockAnthropic('SHIP');
  await runCritic(cited, {
    proposedContribution: 'Petrov and Ahn would ask why the bot pretends to be a friend at all. Would you trust it less if it didn\'t?',
    recentTranscript: 'Student: I like that it feels like a friend.',
    recentKairosContributions: '',
    courseReadings: ['Petrov and Ahn 2023 - On AI anthropomorphism', 'Tanaka 2023 - Talking with machines'],
  });
  check('the critic sees the course readings', /## Course readings[\s\S]*- Petrov and Ahn 2023/.test(cited.lastUser));
  check('the critic is told citing a reading is fine', /Never revise a contribution for citing a reading/.test(cited.lastSystem));
  check('the critic is given the word count', /## Proposed contribution \(23 words\)/.test(cited.lastUser), cited.lastUser.match(/## Proposed.*/)?.[0]);
  check('both rubrics use the given count', /going by the count in its heading/.test(cited.lastSystem) && /going by the count in its heading/.test(answer.lastSystem));
}

// 7. isCriticEnabled
const prev = process.env.KAIROS_CRITIC_ENABLED;
delete process.env.KAIROS_CRITIC_ENABLED;
check('default critic is enabled', isCriticEnabled() === true);
process.env.KAIROS_CRITIC_ENABLED = '0';
check('KAIROS_CRITIC_ENABLED=0 disables critic', isCriticEnabled() === false);
process.env.KAIROS_CRITIC_ENABLED = '1';
check('KAIROS_CRITIC_ENABLED=1 enables critic', isCriticEnabled() === true);
if (prev === undefined) delete process.env.KAIROS_CRITIC_ENABLED;
else process.env.KAIROS_CRITIC_ENABLED = prev;


// 7. A revision cut off mid-sentence is not shipped in place of the original.
{
  check('a finished question is complete', looksComplete('Would you trust it less if it said so?'));
  check('a finished statement is complete', looksComplete('That is the tension.'));
  check('closing quotes after the stop are fine', looksComplete('She called it \u201cfake.\u201d'));
  check('an ellipsis counts as an ending', looksComplete('Unless\u2026'));
  check('quote markup is ignored', looksComplete('Maya said <<q src="Maya">>it was fake.<</q>>'));
  check('a quote mid-line does not end it', !looksComplete('If <<q src="Maya">>it was fake<</q>> then'));
  check('a line cut mid-word is incomplete', !looksComplete('If the bot remembers your birthday, does that make it a frie'));
  check('a line cut after a comma is incomplete', !looksComplete('Okafor-Lind found weak ties matter,'));
  check('an empty line is incomplete', !looksComplete('   '));
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll critic checks passed.');
}
