/**
 * Compares two evaluation runs (server/evalRecorder.ts) side by side.
 *
 *   npm run eval:compare -- <runA> <runB>
 *   npm run eval:compare -- <replay>      the replay against the run it replayed
 *   npm run eval:compare                  lists the recorded runs
 */

import path from 'node:path';
import dotenv from 'dotenv';
import { loadRun } from '../evalRecorder.js';
import { compareRuns, listRuns } from '../evalReport.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const [first, second] = process.argv.slice(2);
if (!first) {
  const runs = listRuns();
  console.log(runs.length ? runs.join('\n') : 'No recorded runs yet.');
  console.log('\nUsage: npm run eval:compare -- <runA> <runB>, or -- <replay> to compare a replay with its original.');
  process.exit(0);
}
try {
  if (second) {
    console.log(compareRuns(first, second));
  } else {
    const original = loadRun(first).meta.replay_of;
    if (!original) {
      console.error(`${first} isn't a replay, so name the run to compare it with.`);
      process.exit(2);
    }
    console.log(compareRuns(original, first));
  }
} catch (err) {
  console.error(`Couldn't compare: ${(err as Error).message}`);
  process.exit(1);
}
