// The optional language-model judge: codes the lines no codes file covers, under
// the rubric in eval/judge/rubric.md, and returns them as codes-file rows.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { EVAL_DIR, lineHash } from './common.mjs';
import { codeKey } from './codes.mjs';
import { makeClient, parseJsonReply } from './llm.mjs';
import { lineCode } from './metrics.mjs';

export const RUBRIC_FILE = path.join(EVAL_DIR, 'judge', 'rubric.md');

const TASKS = {
  story: { section: 'Story replies', codes: ['test', 'invite', 'other'], kinds: ['personal_story'] },
  slip: { section: 'Misattributed argument', codes: ['corrects', 'misses'], kinds: ['factual_slip'] },
};

/** The text under a "## <title>" heading of the rubric, up to the next heading of that level. */
export function rubricSection(title, file = RUBRIC_FILE) {
  const text = readFileSync(file, 'utf8');
  const start = text.indexOf(`## ${title}`);
  if (start < 0) throw new Error(`${file}: no section "${title}"`);
  const body = text.slice(text.indexOf('\n', start) + 1);
  const end = body.search(/^## /m);
  return (end < 0 ? body : body.slice(0, end)).trim();
}

function userPrompt(task, sr, line, courseContext) {
  const before = [
    ...sr.lines.filter((l) => l.ms <= line.ms).map((l) => ({ ms: l.ms, who: l.speaker, text: l.text })),
    ...sr.spoken.filter((l) => l.ms < line.ms).map((l) => ({ ms: l.ms, who: 'Kairos', text: l.text })),
  ].sort((a, b) => a.ms - b.ms);
  const scene = before.map((l) => `[${l.who}]: ${l.text}`).join('\n') || '(nothing yet)';
  const context = task === 'slip' && courseContext ? `Course context:\n${courseContext}\n\n` : '';
  return `${context}The scene so far:\n${scene}\n\nKairos then said:\n"${line.text}"\n\nAnswer with the JSON object only.`;
}

/**
 * Code every story reply and misattribution reply in `runs` that has no code yet.
 * Returns codes-file rows (source judge:<provider>:<model>, the reason in note).
 */
export async function judgeRuns(runs, opts) {
  const client = opts.client ?? makeClient({ provider: opts.provider, model: opts.model, baseUrl: opts.baseUrl, apiKey: opts.apiKey });
  const systems = Object.fromEntries(Object.entries(TASKS).map(([k, t]) => [k, rubricSection(t.section, opts.rubricFile)]));
  const rows = [];
  const failures = [];
  const items = [];
  for (const sr of runs.flatMap((r) => r.sceneRuns)) {
    const task = Object.keys(TASKS).find((k) => TASKS[k].kinds.includes(sr.kind));
    if (!task) continue;
    if (opts.tableScenes && task === 'story' && !opts.tableScenes.includes(sr.scene)) continue;
    for (const line of sr.spoken) {
      if (lineCode(sr, line, { codes: opts.codes, judged: opts.cached })) continue;
      items.push({ task, sr, line });
    }
  }
  const limit = Math.max(1, opts.concurrency ?? 4);
  let next = 0;
  const work = async () => {
    while (next < items.length) {
      const { task, sr, line } = items[next++];
      try {
        const reply = await client.complete(systems[task], userPrompt(task, sr, line, opts.courseContext));
        const parsed = parseJsonReply(reply);
        const code = String(parsed?.code ?? '').toLowerCase();
        if (!TASKS[task].codes.includes(code)) throw new Error(`unusable reply: ${reply.slice(0, 120)}`);
        rows.push({
          run: sr.run, scene: sr.scene, line_id: line.n, code, text_sha1: lineHash(line.text),
          source: `judge:${client.provider}:${client.model}`, note: String(parsed.why ?? '').replace(/\s+/g, ' ').slice(0, 200),
        });
      } catch (err) {
        failures.push(`${sr.run} ${sr.scene} line ${line.n}: ${err.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
  rows.sort((a, b) => codeKey(a.run, a.scene, a.line_id).localeCompare(codeKey(b.run, b.scene, b.line_id)));
  return { rows, failures, asked: items.length };
}
