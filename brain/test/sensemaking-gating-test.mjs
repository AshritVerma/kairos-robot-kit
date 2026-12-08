#!/usr/bin/env node
/**
 * Stage 4 unit test: sensemaking confidence gating + anti-repetition wiring.
 *
 * Boots up a mock Anthropic client that returns scripted JSON responses,
 * runs SenseMakingService.run, and asserts on:
 *   - confidence parsing
 *   - threshold gating (raise -> pass below KAIROS_RAISE_THRESHOLD)
 *   - the user message embeds Kairos's recent contributions
 *   - threshold env override is respected
 */
import { SenseMakingService } from '../dist-server/sensemaking.js';
import { SessionState } from '../dist-server/state.js';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed += 1;
  }
}

class MockAnthropic {
  constructor(scriptedResponse) {
    this.scriptedResponse = scriptedResponse;
    this.lastUserMessage = '';
    this.callCount = 0;
    this.messages = {
      create: async (req) => {
        this.callCount += 1;
        this.lastUserMessage = req.messages[0].content;
        return {
          content: [{ type: 'text', text: this.scriptedResponse }],
        };
      },
    };
  }
}

async function runScenario(name, opts) {
  const session = new SessionState();
  if (opts.priorContribs) {
    for (const c of opts.priorContribs) {
      session.recentlySpokenHooks.push({ hook: c, spokenAt: Date.now() - 30000 });
    }
  }
  const mock = new MockAnthropic(opts.scriptedResponse);
  const svc = new SenseMakingService(session, mock, () => '(readings)');
  const utt = {
    speaker: 'user',
    text: opts.utterance,
    startMs: 0,
    endMs: 1000,
  };
  const result = await svc.run(utt);
  return { result, mock };
}

console.log('Stage 4: sensemaking confidence gating + anti-repetition');

// Reset env to a known threshold.
const prevThreshold = process.env.KAIROS_RAISE_THRESHOLD;
delete process.env.KAIROS_RAISE_THRESHOLD;

// 1. Raise with high confidence passes through.
{
  const { result } = await runScenario('high confidence raise', {
    utterance: 'Student A: I think AI is just like humans.',
    scriptedResponse: JSON.stringify({
      action: 'raise',
      hook: 'AI as just like humans',
      angle: 'challenge',
      source_passage: '',
      confidence: 0.85,
      reason: 'concrete claim begs sharpening',
    }),
  });
  check('high-confidence raise stays as raise', result.action === 'raise',
    `got action=${result.action}`);
  check('confidence parsed', result.confidence === 0.85, `got conf=${result.confidence}`);
}

// 2. Raise with low confidence is downgraded to pass.
{
  const { result } = await runScenario('low confidence raise', {
    utterance: 'Some claim',
    scriptedResponse: JSON.stringify({
      action: 'raise',
      hook: 'something',
      angle: 'question',
      source_passage: '',
      confidence: 0.4,
      reason: 'not sure but maybe',
    }),
  });
  check('low-confidence raise downgrades to pass', result.action === 'pass');
  check('reason annotates the gating', /gated/i.test(result.reason),
    `reason=${result.reason}`);
  check('confidence preserved on downgrade', result.confidence === 0.4);
}

// 3. Pass actions are unchanged.
{
  const { result } = await runScenario('pass', {
    utterance: 'logistics',
    scriptedResponse: JSON.stringify({
      action: 'pass',
      reason: 'logistics',
      confidence: 0.95,
    }),
  });
  check('pass remains pass', result.action === 'pass');
}

// 4. Threshold env override is respected.
process.env.KAIROS_RAISE_THRESHOLD = '0.3';
{
  const { result } = await runScenario('lowered threshold', {
    utterance: 'mid-conf',
    scriptedResponse: JSON.stringify({
      action: 'raise',
      hook: 'h',
      angle: 'q',
      source_passage: '',
      confidence: 0.4,
      reason: 'r',
    }),
  });
  check(
    'threshold=0.3 lets conf=0.4 raise pass through',
    result.action === 'raise',
    `got action=${result.action}`,
  );
}
delete process.env.KAIROS_RAISE_THRESHOLD;

// 5. Recent kairos contributions are embedded in the user message.
{
  const { mock } = await runScenario('with prior contributions', {
    utterance: 'a new student claim',
    priorContribs: [
      'Are chatbots replacing friends or filling empty time?',
      'What would a robot have to do for it to count as "real" connection?',
    ],
    scriptedResponse: JSON.stringify({
      action: 'pass',
      reason: 'instructor still mid-explain',
      confidence: 0.9,
    }),
  });
  check(
    'user message includes Kairos contributions section',
    mock.lastUserMessage.includes('Recent Kairos contributions'),
  );
  check(
    'user message includes prior contribution text',
    mock.lastUserMessage.includes('Are chatbots replacing friends or filling empty time?'),
  );
}

// 6. Empty prior contributions renders fallback.
{
  const { mock } = await runScenario('no prior contributions', {
    utterance: 'first utterance',
    scriptedResponse: JSON.stringify({
      action: 'pass',
      reason: 'session just started',
      confidence: 0.95,
    }),
  });
  check(
    'empty contributions renders the "not spoken yet" fallback',
    mock.lastUserMessage.includes('You have not spoken yet this session.'),
  );
}

// Restore env.
if (prevThreshold !== undefined) process.env.KAIROS_RAISE_THRESHOLD = prevThreshold;

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
} else {
  console.log('\nAll sensemaking gating checks passed.');
}
