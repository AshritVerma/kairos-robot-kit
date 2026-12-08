/**
 * An after-class report of a recorded evaluation run (server/sessionReport.ts): the
 * settings, a timeline of what Kairos did, and a summary.
 *
 *   npm run report -- <run> [--md report.md] [--html report.html] [--gap 90] [--prices "MODEL=IN/OUT, ..."]
 *   npm run report                      lists the recorded runs
 *
 * <run> is a run id from data/eval-runs/ (KAIROS_EVAL_DIR moves it) or a run's
 * folder. Without --md or --html the report is printed as Markdown. --gap sets the
 * spacing the summary counts contributions within (default 90 s). --prices (or
 * KAIROS_MODEL_PRICES) gives what your models cost, in dollars per million tokens
 * in and out, and the report then estimates what the run's model calls cost.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { evalDir } from '../evalRecorder.js';
import { listRuns } from '../evalReport.js';
import { buildSessionReport, DEFAULT_GAP_S, renderHtml, renderMarkdown } from '../sessionReport.js';
import { parsePrices } from '../usage.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const USAGE = 'Usage: npm run report -- <run> [--md report.md] [--html report.html] [--gap 90] [--prices "MODEL=IN/OUT, ..."]';

function fail(problem: string, code = 2): never {
  console.error(`${problem}\n${USAGE}`);
  process.exit(code);
}

const args = process.argv.slice(2);
let run = '';
let md: string | null = null;
let html: string | null = null;
let gap = DEFAULT_GAP_S;
let priceText = process.env.KAIROS_MODEL_PRICES ?? '';
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  const next = (): string => args[++i] ?? fail(`${arg} needs a value`);
  if (arg === '--md') md = next();
  else if (arg === '--html') html = next();
  else if (arg === '--gap') gap = Number(next());
  else if (arg === '--prices') priceText = next();
  else if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (!arg.startsWith('--') && !run) run = arg;
  else fail(`Unknown option ${arg}`);
}
if (!(gap > 0)) fail('--gap must be a number of seconds');
const { prices, problems } = parsePrices(priceText);
if (problems.length) {
  fail(`Couldn't read ${problems.length === 1 ? 'this price' : 'these prices'}: ${problems.join('; ')}. `
    + 'Give each as MODEL=IN/OUT, in dollars per million tokens, such as my-model=0.40/2.00.');
}

if (!run) {
  const runs = listRuns();
  console.log(runs.length ? runs.join('\n') : 'No recorded runs yet.');
  console.log(`\n${USAGE}`);
  process.exit(0);
}

let report;
try {
  report = buildSessionReport(run, gap, prices);
} catch (err) {
  const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
  fail(missing ? `Couldn't read run ${run}: there is no such run in ${evalDir()} (npm run report lists them).`
    : `Couldn't read run ${run}: ${(err as Error).message}`, 1);
}

const write = (file: string, content: string) => {
  const target = path.resolve(file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
  console.log(`Wrote ${target}`);
};
if (md) write(md, renderMarkdown(report));
if (html) write(html, renderHtml(report));
if (!md && !html) process.stdout.write(renderMarkdown(report));
