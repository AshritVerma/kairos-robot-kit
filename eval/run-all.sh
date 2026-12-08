#!/usr/bin/env bash
# Plays the scripted scenes under each condition: one brain per condition and
# repetition, each on its own port, a batch of them at a time; then stops the
# brains and scores the runs.
#
#   eval/run-all.sh                                  # conditions A-E, P, T and F, 2 repetitions
#   REPS=3 CONDS="A E F" eval/run-all.sh
#   KEYLESS=1 CONDS=F REPS=1 ONLY=S04,S14 SPEED=10 eval/run-all.sh   # no API keys, a quick check
#
# Settings (environment):
#   CONDS       condition labels from eval/conditions.json (default "A B C D E P T F")
#   REPS        repetitions per condition (default 2)
#   ONLY        scenes to play, e.g. S01,S07 or S01-S05 (default all)
#   SPEED       divide the harness's waits by this, for smoke tests (default 1: speaking pace)
#   PARALLEL    brains running at once (default 6)
#   BASE_PORT   first port (default 8850); ports BASE_PORT .. BASE_PORT+PARALLEL-1 are used
#   OUT         output folder (default eval/runs/<date_time>)
#   KEYLESS=1   start the brains without any API key (they pass on every line and answer with a fallback)
#   DRAFT_MODEL a speech model for the brains (sets KAIROS_DRAFTING_MODEL)
# The brains get KAIROS_ALLOW_INJECT=1, their own DATA_DIR and KAIROS_EVAL_DIR under OUT, the
# condition's environment variables, and the scenes' course context; no speech recognition and no
# synthesized voice (ASSEMBLYAI_API_KEY and ELEVENLABS_API_KEY are blanked).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
CONDS=${CONDS:-"A B C D E P T F"}
REPS=${REPS:-2}
PARALLEL=${PARALLEL:-6}
BASE_PORT=${BASE_PORT:-8850}
SPEED=${SPEED:-1}
OUT=${OUT:-eval/runs/$(date +%Y%m%d_%H%M%S)}
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

if [ ! -f brain/dist-server/index.js ]; then
  echo "Building the brain (brain/dist-server is missing)..."
  (cd brain && { [ -d node_modules ] || npm ci; } && npm run build) >/dev/null
fi

# label, then the condition's environment as NAME=value words.
JOBS=()
for c in $CONDS; do
  for r in $(seq 1 "$REPS"); do JOBS+=("$c:$r"); done
done
COURSE_CONTEXT="$(node -e 'const s=require(process.argv[1]); process.stdout.write(s.course_context||"")' "$ROOT/eval/scenes.json")"

pids=()
cleanup() {
  for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  for p in "${pids[@]:-}"; do [ -n "$p" ] && wait "$p" 2>/dev/null || true; done
  pids=()
}
trap cleanup EXIT INT TERM

start_brain() { # label condition port
  local label=$1 cond=$2 port=$3
  local condenv
  condenv="$(node --input-type=module -e '
    import { conditionEnv, loadConditions } from "./eval/lib/common.mjs";
    const data = loadConditions();
    const c = data.conditions.find((x) => x.label === process.argv[1]);
    if (!c) { console.error(`unknown condition ${process.argv[1]}`); process.exit(1); }
    for (const [k, v] of Object.entries(conditionEnv(c, data.env))) console.log(`${k}=${v}`);
  ' "$cond")"
  local keys=()
  if [ "${KEYLESS:-0}" = "1" ]; then keys=(ANTHROPIC_API_KEY= OPENAI_API_KEY=); fi
  mkdir -p "$OUT/data_$label" "$OUT/brain_$label"
  # shellcheck disable=SC2086
  (cd brain && exec env $condenv ${keys[@]+"${keys[@]}"} \
      KAIROS_ALLOW_INJECT=1 KAIROS_NO_PAST_CLASSES=1 \
      KAIROS_EVAL_DIR="$OUT/brain_$label" DATA_DIR="$OUT/data_$label" \
      KAIROS_COURSE_CONTEXT="$COURSE_CONTEXT" \
      ${DRAFT_MODEL:+KAIROS_DRAFTING_MODEL=$DRAFT_MODEL} \
      ASSEMBLYAI_API_KEY= ELEVENLABS_API_KEY= PORT="$port" \
      node dist-server/index.js) > "$OUT/$label.server.log" 2>&1 &
  pids+=($!)
  echo "$label $port $cond" >> "$OUT/ports.txt"
}

wait_for() { # port
  for _ in $(seq 1 120); do
    if curl -s -o /dev/null "http://127.0.0.1:$1/api/health"; then return 0; fi
    sleep 0.5
  done
  echo "brain on port $1 did not start" >&2
  return 1
}

: > "$OUT/ports.txt"
i=0
while [ $i -lt ${#JOBS[@]} ]; do
  batch=("${JOBS[@]:$i:$PARALLEL}")
  hpids=()
  n=0
  for job in "${batch[@]}"; do
    cond=${job%%:*}; rep=${job##*:}; label="${cond}_r${rep}"
    start_brain "$label" "$cond" $((BASE_PORT + n))
    n=$((n + 1))
  done
  n=0
  for job in "${batch[@]}"; do
    cond=${job%%:*}; rep=${job##*:}; label="${cond}_r${rep}"; port=$((BASE_PORT + n))
    n=$((n + 1))
    if ! wait_for "$port"; then continue; fi
    node eval/run.mjs --port "$port" --label "$label" --condition "$cond" --out "$OUT" \
      --brain-eval-dir "$OUT/brain_$label" --speed "$SPEED" ${ONLY:+--only "$ONLY"} \
      > "$OUT/$label.harness.log" 2>&1 &
    hpids+=($!)
  done
  failed=0
  for p in "${hpids[@]:-}"; do [ -n "$p" ] && { wait "$p" || failed=1; }; done
  cleanup
  [ $failed -eq 0 ] || echo "a harness failed; see $OUT/*.harness.log" >&2
  i=$((i + PARALLEL))
done
trap - EXIT INT TERM

echo "Runs in $OUT"
node eval/score.mjs "$OUT" --json "$OUT/scores.json"
