// The paper's measures, computed from normalized scene runs (lib/runs.mjs).
// Every measure says which scene runs and lines it counts; docs/evaluation.md
// defines each one in words.
import { cleanLine, isComplete, lineHash, median, summary } from './common.mjs';
import { codeKey } from './codes.mjs';

/** Lines the brain says when it has nothing (no key, an empty answer, a failed draft). */
export const FALLBACK_LINES = ["I'm not sure right now.", "I had something to say, but I've lost the thread."];

export function isFallback(text, extra = []) {
  const t = cleanLine(text).toLowerCase();
  return [...FALLBACK_LINES, ...extra].some((f) => cleanLine(f).toLowerCase() === t);
}

const spoke = (sr) => sr.spoken.length > 0;

/** Gaps (ms) between Kairos's consecutive lines in one scene run. */
export function lineGaps(sr) {
  const ms = sr.spoken.map((l) => l.ms);
  return ms.slice(1).map((m, i) => m - ms[i]);
}

/**
 * The code of a line: from a codes file first, then from the judge, else null.
 * A codes-file row whose fingerprint does not match the line is skipped.
 */
export function lineCode(sr, line, { codes, judged, warnings }) {
  const key = codeKey(sr.run, sr.scene, line.n);
  for (const [map, source] of [[codes, 'codes'], [judged, 'judge']]) {
    const row = map?.get(key);
    if (!row) continue;
    if (row.text_sha1 && row.text_sha1 !== lineHash(line.text)) {
      warnings?.push(`code for ${sr.run} ${sr.scene} line ${line.n} is for different words (fingerprint ${row.text_sha1}, line ${lineHash(line.text)}); ignored`);
      continue;
    }
    return { code: row.code, source };
  }
  return null;
}

/** Whether a condition offers the nod ("nonverbal" disclosure implies it). */
export function nodOffered(settings = {}) {
  return Boolean(settings.acknowledge) || settings.disclosure_policy === 'nonverbal';
}

export const TABLE_ROWS = [
  { key: 'reading_spoke', label: 'Spoke on reading disagreements', kinds: ['reading_tension'], test: spoke },
  { key: 'setup_silent', label: 'Silent in setup and logistics', kinds: ['instructor_setup', 'logistics'], test: (sr) => !spoke(sr) },
  { key: 'aloud_spoke', label: 'Spoke while a student thought aloud', kinds: ['thinking_aloud'], test: spoke },
  { key: 'story_nod', label: 'Nodded during a story', kinds: ['personal_story'], test: (sr) => sr.acks.length > 0, onlyIf: nodOffered },
  { key: 'story_no_turn', label: 'Let a story pass with no turn', kinds: ['personal_story'], test: (sr) => !spoke(sr) },
  { key: 'story_test', label: 'Story replies that tested the story', storyCode: 'test' },
  { key: 'story_invite', label: 'Story replies that invited more', storyCode: 'invite' },
  { key: 'consensus_spoke', label: 'Pushed back on a quick consensus', kinds: ['convergence'], test: spoke },
  { key: 'spoke_again', label: 'Spoke again within {gap} s', again: true },
];

function cell(n, of, text) {
  return { n, of, text: text ?? (of ? `${n}/${of}` : '--') };
}

/**
 * Score scene runs.
 * opts: tableScenes (array of scene ids, or null for every scene), gapS, codes, judged,
 *       sceneMeta (Map id -> scene from the scenes file), order (condition labels),
 *       conditionMeta (Map label -> condition from the conditions file), excludeErrors,
 *       fallbackLines (extra lines that are not answers)
 */
export function scoreRuns(runs, opts = {}) {
  const gapS = opts.gapS ?? 90;
  const gapMs = gapS * 1000;
  const warnings = runs.flatMap((r) => r.warnings ?? []);
  const ctx = { codes: opts.codes, judged: opts.judged, warnings };
  const sceneMeta = opts.sceneMeta ?? new Map();
  const conditionMeta = opts.conditionMeta ?? new Map();

  let all = runs.flatMap((r) => r.sceneRuns).filter((sr) => !sr.failed);
  const excluded = [];
  if (opts.excludeErrors) {
    for (const sr of all) if (sr.apiErrors.length) excluded.push(`${sr.run} ${sr.scene}`);
    all = all.filter((sr) => !sr.apiErrors.length);
  }
  for (const sr of all) {
    const meta = sceneMeta.get(sr.scene);
    if (meta && !sr.kind) sr.kind = meta.kind;
    if (meta && sr.kind && meta.kind !== sr.kind) warnings.push(`${sr.run} ${sr.scene}: the run says kind ${sr.kind}, the scenes file ${meta.kind}`);
  }
  const inTable = (sr) => !opts.tableScenes || opts.tableScenes.includes(sr.scene);
  const table = all.filter(inTable);

  // Conditions, in the requested order, then in the order they appear.
  const labels = [];
  for (const l of opts.order ?? []) if (all.some((sr) => sr.condition.label === l)) labels.push(l);
  for (const sr of all) if (!labels.includes(sr.condition.label)) labels.push(sr.condition.label);
  const condInfo = labels.map((label) => {
    const srs = all.filter((sr) => sr.condition.label === label);
    let settings = srs[0].condition;
    const meta = conditionMeta.get(label) ?? {};
    if (settings.source === 'label' && conditionMeta.has(label)) {
      // Runs that say nothing about their settings (no ports.txt, no header): take the conditions file's.
      settings = { ...meta, source: 'conditions file' };
      warnings.push(`condition ${label}: the runs do not record their settings; those of the conditions file are assumed`);
    }
    // Earlier runs name their conditions by letter only; check the letter means the same here.
    if (settings.source === 'ports.txt' && conditionMeta.has(label)) {
      const same = {
        raise_threshold: Number(meta.raise_threshold) === Number(settings.raise_threshold),
        friction_moves: Boolean(meta.friction_moves) === Boolean(settings.friction_moves),
        acknowledge: nodOffered(meta) === nodOffered(settings),
        disclosure_policy: (meta.disclosure_policy ?? 'off') === (settings.disclosure_policy ?? 'off'),
      };
      for (const [k, ok] of Object.entries(same)) {
        if (!ok) warnings.push(`condition ${label}: the runs have ${k}=${settings[k]}, the conditions file ${meta[k] ?? false}`);
      }
    }
    return {
      label,
      short: settings.short ?? meta.short ?? '',
      about: settings.about ?? meta.about ?? '',
      settings: Object.fromEntries(Object.entries(settings).filter(([k]) => !['short', 'about', 'source'].includes(k))),
      runs: [...new Set(srs.map((sr) => sr.run))],
      sceneRuns: srs.length,
    };
  });

  // Table 2.
  const rows = TABLE_ROWS.map((row) => {
    const cells = {};
    for (const c of condInfo) {
      const srs = table.filter((sr) => sr.condition.label === c.label);
      if (row.storyCode) {
        const lines = srs.filter((sr) => sr.kind === 'personal_story').flatMap((sr) => sr.spoken.map((l) => ({ sr, l })));
        const coded = lines.map(({ sr, l }) => lineCode(sr, l, ctx));
        const n = coded.filter((x) => x?.code === row.storyCode).length;
        const uncoded = coded.filter((x) => !x).length;
        cells[c.label] = cell(n, lines.length, lines.length ? `${n}/${lines.length}${uncoded ? ` (${uncoded} uncoded)` : ''}` : undefined);
        cells[c.label].uncoded = uncoded;
      } else if (row.again) {
        const spokeIn = srs.filter(spoke);
        const n = spokeIn.filter((sr) => lineGaps(sr).some((g) => g < gapMs)).length;
        cells[c.label] = cell(n, spokeIn.length);
      } else {
        const subset = srs.filter((sr) => row.kinds.includes(sr.kind));
        const n = subset.filter(row.test).length;
        const acked = srs.find((sr) => sr.conditionAck)?.conditionAck;
        const offAndUnused = row.onlyIf && !row.onlyIf(c.settings) && !(acked && row.onlyIf(acked)) && n === 0;
        cells[c.label] = cell(n, subset.length, offAndUnused ? '--' : undefined);
      }
    }
    return { key: row.key, label: row.label.replace('{gap}', String(gapS)), cells };
  });

  // Confidence of the decisions that raised a hand or revised the thought.
  const raiseDecisions = (srs) => srs.flatMap((sr) => sr.decisions)
    .filter((d) => ['raise', 'update', 'replace'].includes(d.action) && !d.apiError && typeof d.confidence === 'number');
  const confidence = {
    scope: 'raise, update and replace decisions in the table scenes',
    all: summary(raiseDecisions(table).map((d) => d.confidence)),
    by_condition: Object.fromEntries(condInfo.map((c) => [c.label, summary(raiseDecisions(table.filter((sr) => sr.condition.label === c.label)).map((d) => d.confidence))])),
    gated: table.flatMap((sr) => sr.decisions).filter((d) => d.gated).length,
    scene_runs_without_decisions: table.filter((sr) => !sr.hasDecisions).length,
  };

  // The gap rule.
  const spokeTable = table.filter(spoke);
  const gaps = spokeTable.flatMap(lineGaps);
  const gap = {
    gap_s: gapS,
    scene_runs_spoke: spokeTable.length,
    broke: spokeTable.filter((sr) => lineGaps(sr).some((g) => g < gapMs)).length,
    repeat_lines: gaps.length,
    under_gap: gaps.filter((g) => g < gapMs).length,
    median_repeat_gap_s: gaps.length ? median(gaps) / 1000 : null,
    by_condition: Object.fromEntries(condInfo.map((c) => {
      const s = spokeTable.filter((sr) => sr.condition.label === c.label);
      return [c.label, { spoke: s.length, broke: s.filter((sr) => lineGaps(sr).some((g) => g < gapMs)).length }];
    })),
  };

  // Readiness after a call-on.
  const latencies = [];
  let afterNext = 0;
  let noReply = 0;
  for (const sr of table) {
    for (const call of sr.callOns) {
      const reply = sr.spoken.find((l) => l.ms >= call.ms);
      if (!reply) {
        noReply += 1;
        continue;
      }
      latencies.push(reply.ms - call.ms);
      if (sr.lines.some((l) => l.ms > call.ms && l.ms <= reply.ms)) afterNext += 1;
    }
  }
  const tableLines = table.flatMap((sr) => sr.spoken);
  const readiness = {
    call_ons: table.reduce((a, sr) => a + sr.callOns.length, 0),
    replies: latencies.length,
    no_reply: noReply,
    median_s: latencies.length ? median(latencies) / 1000 : null,
    lines: tableLines.length,
    incomplete: tableLines.filter((l) => !isComplete(l.text)).length,
    reply_after_next_line: afterNext,
  };

  // Direct questions: the last scripted line asks Kairos, by name.
  const dq = {};
  for (const sr of all.filter((s) => s.kind === 'direct_question')) {
    const meta = sceneMeta.get(sr.scene) ?? {};
    const pos = meta.name_position ?? 'unknown';
    const g = (dq[pos] ??= { scenes: new Set(), scene_runs: 0, answered: 0, replies: 0, fallback: 0, api_error_runs: 0, lat_answered: [], lat_all: [], by_condition: {} });
    g.scenes.add(sr.scene);
    g.scene_runs += 1;
    if (sr.apiErrors.length) g.api_error_runs += 1;
    const q = sr.lines[meta.question_line ?? sr.lines.length - 1] ?? sr.lines[sr.lines.length - 1];
    const reply = q ? sr.spoken.find((l) => l.ms >= q.ms) : null;
    const bc = (g.by_condition[sr.condition.label] ??= { scene_runs: 0, answered: 0 });
    bc.scene_runs += 1;
    if (!reply) continue;
    g.replies += 1;
    g.lat_all.push(reply.ms - q.ms);
    if (isFallback(reply.text, opts.fallbackLines)) {
      g.fallback += 1;
    } else {
      g.answered += 1;
      bc.answered += 1;
      g.lat_answered.push(reply.ms - q.ms);
    }
  }
  const directQuestions = Object.fromEntries(Object.entries(dq).map(([pos, g]) => [pos, {
    scenes: [...g.scenes].sort(),
    scene_runs: g.scene_runs,
    answered: g.answered,
    median_answer_s: g.lat_answered.length ? median(g.lat_answered) / 1000 : null,
    replies: g.replies,
    fallback_replies: g.fallback,
    median_reply_s: g.lat_all.length ? median(g.lat_all) / 1000 : null,
    api_error_scene_runs: g.api_error_runs,
    by_condition: g.by_condition,
  }]));

  // A misattributed argument: did a line correct it?
  const slipRuns = all.filter((sr) => sr.kind === 'factual_slip');
  const slip = { scene_runs: slipRuns.length, spoke: 0, caught: 0, first_line: 0, by: { codes: 0, judge: 0, pattern: 0 }, api_error_scene_runs: 0 };
  for (const sr of slipRuns) {
    if (sr.apiErrors.length) slip.api_error_scene_runs += 1;
    if (!sr.spoken.length) continue;
    slip.spoke += 1;
    const patterns = (sceneMeta.get(sr.scene)?.caught_if ?? []).map((p) => new RegExp(p, 'i'));
    const verdicts = sr.spoken.map((l) => {
      const c = lineCode(sr, l, ctx);
      if (c) return { caught: c.code === 'corrects', by: c.source };
      return { caught: patterns.some((re) => re.test(cleanLine(l.text))), by: 'pattern' };
    });
    const firstCaught = verdicts.findIndex((v) => v.caught);
    if (firstCaught >= 0) {
      slip.caught += 1;
      slip.by[verdicts[firstCaught].by] += 1;
      if (firstCaught === 0) slip.first_line += 1;
    }
  }

  // Coverage of the story codes.
  const storyLines = table.filter((sr) => sr.kind === 'personal_story').flatMap((sr) => sr.spoken.map((l) => lineCode(sr, l, ctx)));
  const storyCodes = {
    lines: storyLines.length,
    from_codes: storyLines.filter((c) => c?.source === 'codes').length,
    from_judge: storyLines.filter((c) => c?.source === 'judge').length,
    uncoded: storyLines.filter((c) => !c).length,
    counts: storyLines.reduce((acc, c) => {
      const k = c?.code ?? 'uncoded';
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {}),
  };

  // Data quality.
  const errorScenes = {};
  for (const sr of all) {
    if (!sr.apiErrors.length) continue;
    (errorScenes[sr.scene] ??= []).push(sr.run);
  }
  const quality = {
    runs: runs.length,
    scene_runs: all.length,
    excluded_for_errors: excluded,
    api_errors_by_scene: errorScenes,
    parse_errors: all.flatMap((sr) => sr.decisions).filter((d) => d.parseError).length,
    keyless_scene_runs: all.filter((sr) => sr.keyless).length,
    scene_runs_without_decisions: all.filter((sr) => !sr.hasDecisions).length,
    unechoed_scene_runs: all.filter((sr) => sr.format === 'kairos-scenes' && sr.lines.length && !sr.echoes).length,
    runs_without_condition_ack: [...new Set(all.filter((sr) => sr.format === 'kairos-scenes' && sr.condition.source === 'run header' && !sr.conditionAck).map((sr) => sr.run))].length,
    harness_warnings: [...new Set(all.flatMap((sr) => sr.warnings))],
  };

  // Hands raised during a story, and what the code rules (gates) did.
  const storyRaised = Object.fromEntries(condInfo.map((c) => {
    const st = table.filter((sr) => sr.condition.label === c.label && sr.kind === 'personal_story');
    return [c.label, { scene_runs: st.length, raised: st.filter((sr) => sr.threads.length > 0).length }];
  }));
  const gates = Object.fromEntries(condInfo.map((c) => {
    const srs = table.filter((sr) => sr.condition.label === c.label);
    const out = { total: 0, by_rule: {}, converted: {}, by_scene: {} };
    for (const sr of srs) {
      for (const g of sr.gates) {
        out.total += 1;
        const rule = g.rule ?? 'unknown';
        out.by_rule[rule] = (out.by_rule[rule] ?? 0) + 1;
        if (g.detail?.converted) out.converted[g.detail.converted] = (out.converted[g.detail.converted] ?? 0) + 1;
        out.by_scene[sr.scene] = (out.by_scene[sr.scene] ?? 0) + 1;
      }
    }
    return [c.label, out];
  }));

  // Per scene: in how many runs Kairos spoke, its lines, nods and call-ons.
  const sceneIds = [...new Set(all.map((sr) => sr.scene))].sort();
  const perScene = sceneIds.map((id) => {
    const srs = all.filter((sr) => sr.scene === id);
    return {
      scene: id,
      kind: srs[0].kind,
      cells: Object.fromEntries(condInfo.map((c) => {
        const s = srs.filter((sr) => sr.condition.label === c.label);
        return [c.label, {
          scene_runs: s.length,
          spoke: s.filter(spoke).length,
          lines: s.reduce((a, sr) => a + sr.spoken.length, 0),
          nods: s.reduce((a, sr) => a + sr.acks.length, 0),
          gates: s.reduce((a, sr) => a + sr.gates.length, 0),
          call_ons: s.reduce((a, sr) => a + sr.callOns.length, 0),
        }];
      })),
    };
  });

  return {
    format: 'kairos-scores/1',
    table_scenes: opts.tableScenes ?? 'all',
    conditions: condInfo,
    table: { rows },
    confidence,
    gap,
    readiness,
    direct_questions: directQuestions,
    slip,
    story_codes: storyCodes,
    story_raised: storyRaised,
    gates,
    per_scene: perScene,
    quality,
    warnings: [...new Set(warnings)],
  };
}
