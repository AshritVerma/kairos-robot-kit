// Loads recorded scene runs into one shape, from either format:
//   - this harness: <label>.events.jsonl with a {"kind":"run"} header (eval/run.mjs);
//   - the earlier harness: <label>.json (what the harness saw, per scene) next to
//     <label>.events.jsonl (the server's decision log, {t, session, event, ...}),
//     with the conditions in ports.txt ("label port threshold friction [ack [policy]]");
//     a "policy" event there is the disclosure rule turning a decision into a nod.
// The earlier format names Kairos's lines `<name>_utterance`; any message type
// of that form counts as a Kairos line.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export function isAgentLineType(type) {
  return typeof type === 'string' && type !== 'utterance' && type !== '_inject_utterance' && /^[a-z]+_utterance$/.test(type);
}

const API_ERROR_RE = /^\s*Error:|credit balance|^critic errored:/i;
const PARSE_ERROR_RE = /parse error/i;
const KEYLESS_RE = /API_KEY missing/i;

function readLines(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function firstLine(file) {
  const text = readFileSync(file, 'utf8');
  const nl = text.indexOf('\n');
  try {
    return JSON.parse(nl < 0 ? text : text.slice(0, nl));
  } catch {
    return null;
  }
}

function emptySceneRun(fields) {
  return {
    lines: [],
    agent: [],
    callOns: [],
    states: [],
    threads: [],
    acks: [],
    gates: [],
    decisions: [],
    critic: [],
    brainCalls: [],
    brainGates: [],
    errors: [],
    warnings: [],
    echoes: 0,
    hasDecisions: false,
    conditionAck: null,
    ...fields,
  };
}

function decision(ms, d) {
  const reason = String(d.reason ?? '');
  return {
    ms,
    action: d.action,
    confidence: typeof d.confidence === 'number' ? d.confidence : null,
    reason,
    angle: d.angle ?? null,
    gated: Boolean(d.gated_from) || /^gated:/.test(reason),
    apiError: API_ERROR_RE.test(reason),
    parseError: PARSE_ERROR_RE.test(reason),
    keyless: KEYLESS_RE.test(reason),
    disclosure: typeof d.disclosure === 'boolean' ? d.disclosure : null,
  };
}

/** Wire messages the client received, the same in both formats. */
function addIncoming(sr, ms, type, msg) {
  if (type === 'state') sr.states.push({ ms, state: msg.state });
  else if (type === 'thread') sr.threads.push({ ms, hook: msg.hook ?? '', angle: msg.angle ?? '' });
  else if (isAgentLineType(type)) sr.agent.push({ ms, text: String(msg.text ?? ''), filler: Boolean(msg.filler), repeat: Boolean(msg.repeat) });
  else if (type === 'acknowledge') sr.acks.push({ ms, speaker: msg.speaker ?? null, reason: msg.reason ?? null });
  else if (type === 'gate') sr.gates.push({ ms, rule: msg.rule ?? null, detail: msg.detail ?? null });
  else if (type === 'utterance') sr.echoes += 1;
  else if (type === 'condition_ack') sr.conditionAck = msg.settings ?? {};
  else if (type === 'error') sr.errors.push({ ms, source: 'brain', message: String(msg.message ?? '') });
}

// ── This harness ──────────────────────────────────────────────

export function loadNewRun(file, batch) {
  const rows = readLines(file);
  const header = rows.find((r) => r.kind === 'run') ?? {};
  const label = header.label ?? path.basename(file).replace(/\.events\.jsonl$/, '');
  const condition = { ...(header.condition ?? { label: label.split('_')[0] }), source: header.condition ? 'run header' : 'label' };
  const run = `${batch}/${label}`;
  const scenes = new Map();
  const out = [];
  for (const r of rows) {
    if (r.kind === 'scene_start') {
      const sr = emptySceneRun({
        run, batch, label, condition, format: 'kairos-scenes', keyless: false,
        scene: r.scene, kind: r.scene_kind ?? null, expect: r.expect ?? null, t0: r.t0 ?? null,
      });
      scenes.set(r.scene, sr);
      out.push(sr);
    } else if (r.kind === 'event') {
      const sr = scenes.get(r.scene);
      if (!sr) continue;
      const msg = r.msg ?? {};
      if (r.dir === 'out') {
        if (r.type === 'line') sr.lines.push({ ms: r.ms, speaker: msg.speaker ?? '', text: msg.text ?? '' });
        else if (r.type === 'call_on') sr.callOns.push({ ms: r.ms });
      } else if (r.dir === 'in') {
        addIncoming(sr, r.ms, r.type, msg);
      } else if (r.dir === 'brain') {
        sr.hasDecisions = true;
        if (r.type === '_eval.sense') sr.decisions.push(decision(r.ms, msg));
        else if (r.type === '_eval.critic') sr.critic.push({ ms: r.ms, ship: msg.verdict === 'ship', reason: String(msg.reason ?? ''), apiError: API_ERROR_RE.test(String(msg.reason ?? '')) });
        else if (r.type === '_eval.call') sr.brainCalls.push({ ms: r.ms, mode: msg.mode ?? null, source: msg.source ?? null });
        else if (r.type === '_eval.gate') sr.brainGates.push({ ms: r.ms, rule: msg.rule ?? null, detail: msg.detail ?? null });
      }
    } else if (r.kind === 'scene_end') {
      const sr = scenes.get(r.scene);
      if (!sr) continue;
      sr.end = r;
      if (r.condition_ack && !sr.conditionAck) sr.conditionAck = r.condition_ack;
      for (const w of r.warnings ?? []) sr.warnings.push(w);
    } else if (r.kind === 'scene_error') {
      out.push(emptySceneRun({ run, batch, label, condition, format: 'kairos-scenes', scene: r.scene, kind: null, failed: r.error }));
    }
  }
  for (const sr of out) finishSceneRun(sr);
  return { run, batch, label, condition, header, sceneRuns: out, warnings: header.warnings ?? [] };
}

// ── The earlier harness ───────────────────────────────────────

function readPorts(dir) {
  const file = path.join(dir, 'ports.txt');
  const map = new Map();
  if (!existsSync(file)) return map;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p.length < 3 || !p[0]) continue;
    map.set(p[0], {
      port: Number(p[1]),
      raise_threshold: Number(p[2]),
      friction_moves: p[3] === '1',
      acknowledge: p[4] === '1',
      disclosure_policy: p[5] === '1' ? 'nonverbal' : 'off',
    });
  }
  return map;
}

export function loadOldRun(dir, label, batch) {
  const harness = JSON.parse(readFileSync(path.join(dir, `${label}.json`), 'utf8')).results ?? [];
  const server = readLines(path.join(dir, `${label}.events.jsonl`));
  const ports = readPorts(dir).get(label);
  const condition = { label: label.split('_')[0], ...(ports ?? {}), source: ports ? 'ports.txt' : 'label' };
  delete condition.port;
  const run = `${batch}/${label}`;
  const warnings = [];

  // Each scene was its own server session. Give each session to the scene that
  // had started when the session's first event was logged.
  const starts = harness.map((r) => r.startedAt);
  const firstT = new Map();
  for (const e of server) if (!firstT.has(e.session)) firstT.set(e.session, e.t);
  const sessionScene = new Map();
  for (const [session, t] of firstT) {
    let idx = -1;
    for (let i = 0; i < starts.length; i++) if (starts[i] <= t + 500) idx = i;
    sessionScene.set(session, idx);
  }
  const perScene = harness.map(() => []);
  const seen = new Map();
  for (const e of server) {
    const idx = sessionScene.get(e.session);
    if (idx === undefined || idx < 0) continue;
    perScene[idx].push(e);
    if (!seen.has(idx)) seen.set(idx, new Set());
    seen.get(idx).add(e.session);
  }
  for (const [idx, sessions] of seen) {
    if (sessions.size > 1) warnings.push(`${run} ${harness[idx].scene}: ${sessions.size} server sessions fell in one scene`);
  }

  const sceneRuns = harness.map((r, i) => {
    const sr = emptySceneRun({
      run, batch, label, condition, format: 'earlier', keyless: false,
      scene: r.scene, kind: r.kind ?? null, expect: r.expect ?? null, t0: r.startedAt ?? null,
    });
    for (const e of r.events ?? []) {
      const { ms, dir, type } = e;
      if (dir === 'out') {
        if (type === 'line') sr.lines.push({ ms, speaker: e.speaker ?? '', text: e.text ?? '' });
        else if (type === 'call_on') sr.callOns.push({ ms });
      } else if (dir === 'in') {
        addIncoming(sr, ms, type, e);
      } else if (dir === 'err') {
        sr.errors.push({ ms, source: 'harness', message: String(e.message ?? '') });
      }
    }
    for (const e of perScene[i]) {
      const ms = e.t - r.startedAt;
      if (e.event === 'sensemaking') sr.decisions.push(decision(ms, e));
      else if (e.event === 'critic') sr.critic.push({ ms, ship: Boolean(e.ship), reason: String(e.reason ?? ''), apiError: API_ERROR_RE.test(String(e.reason ?? '')) });
      else if (e.event === 'call_on') sr.brainCalls.push({ ms, mode: e.mode ?? null, source: null });
      else if (e.event === 'policy') sr.gates.push({ ms, rule: 'disclosure', detail: { converted: e.converted ?? null, utterance_id: e.utterance_id ?? null }, from: 'log' });
    }
    sr.hasDecisions = server.length > 0;
    finishSceneRun(sr);
    return sr;
  });
  return { run, batch, label, condition, header: null, sceneRuns, warnings };
}

function finishSceneRun(sr) {
  const sortMs = (a, b) => a.ms - b.ms;
  for (const k of ['lines', 'agent', 'callOns', 'states', 'threads', 'acks', 'gates', 'decisions', 'critic', 'brainCalls', 'errors']) sr[k].sort(sortMs);
  sr.spoken = sr.agent.filter((a) => !a.filler && !a.repeat).map((a, i) => ({ ...a, n: i + 1 }));
  sr.apiErrors = [
    ...sr.decisions.filter((d) => d.apiError).map((d) => ({ ms: d.ms, message: d.reason })),
    ...sr.critic.filter((c) => c.apiError).map((c) => ({ ms: c.ms, message: c.reason })),
    ...sr.errors,
  ].sort((a, b) => a.ms - b.ms);
  sr.keyless = sr.decisions.length > 0 && sr.decisions.every((d) => d.keyless);
}

// ── Finding runs ──────────────────────────────────────────────

/** Every run under the given files and folders (folders are searched two levels down). */
export function findRuns(paths, { depth = 2 } = {}) {
  const found = [];
  const warnings = [];
  const visit = (p, level) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      warnings.push(`not found: ${p}`);
      return;
    }
    if (st.isFile()) {
      classify(p);
      return;
    }
    if (!st.isDirectory()) return;
    const entries = readdirSync(p).sort();
    for (const name of entries) {
      const full = path.join(p, name);
      if (/^.+\.events\.jsonl$/.test(name)) classify(full);
    }
    if (level < depth) {
      for (const name of entries) {
        const full = path.join(p, name);
        if (/^(brain|data)_/.test(name) || name === 'node_modules') continue;
        try {
          if (statSync(full).isDirectory()) visit(full, level + 1);
        } catch {
          // vanished
        }
      }
    }
  };
  const classify = (file) => {
    const dir = path.dirname(file);
    const batch = path.basename(dir);
    const label = path.basename(file).replace(/\.events\.jsonl$/, '');
    const head = firstLine(file);
    if (!head) {
      warnings.push(`empty or unreadable: ${file}`);
    } else if (head.kind === 'run' && String(head.format ?? '').startsWith('kairos-scenes/')) {
      found.push({ type: 'new', file, batch, label });
    } else if ('event' in head && 'session' in head) {
      if (existsSync(path.join(dir, `${label}.json`))) found.push({ type: 'earlier', file, dir, batch, label });
      else warnings.push(`${file}: a server log without its harness file ${label}.json`);
    } else {
      warnings.push(`${file}: not a scene run`);
    }
  };
  for (const p of paths) visit(path.resolve(p), 0);
  const runs = [];
  for (const f of found) {
    try {
      runs.push(f.type === 'new' ? loadNewRun(f.file, f.batch) : loadOldRun(f.dir, f.label, f.batch));
    } catch (err) {
      warnings.push(`${f.file}: ${err.message}`);
    }
  }
  return { runs, warnings };
}
