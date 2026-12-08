#!/usr/bin/env bash
# Runs simulated seminars: one brain per condition and topic, a batch at a time,
# then stops the brains and summarizes the runs. Needs ANTHROPIC_API_KEY (or
# OPENAI_API_KEY with PROVIDER=openai) for the room, and the brain's own keys.
#
#   eval/simulate/run-all.sh
#   TURNS=30 TOPICS="responsibility confidant tutors" CONDS="A E P" eval/simulate/run-all.sh
#
# Settings (environment): CONDS (default "A E P"), TOPICS (default all three), TURNS (default 30),
#   PROVIDER and MODEL for the room, PARALLEL (default 6), BASE_PORT (default 8860), OUT
#   (default eval/simulate/runs/<date_time>), DRAFT_MODEL, CODE=anthropic|openai to have
#   analyze.mjs code uptake and story replies.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
CONDS=${CONDS:-"A E P"}
TOPICS=${TOPICS:-"responsibility confidant tutors"}
TURNS=${TURNS:-30}
PARALLEL=${PARALLEL:-6}
BASE_PORT=${BASE_PORT:-8860}
OUT=${OUT:-eval/simulate/runs/$(date +%Y%m%d_%H%M%S)}
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
# shellcheck source=../lib/brains.sh
. "$ROOT/eval/lib/brains.sh"
build_brain

JOBS=()
for c in $CONDS; do
  for t in $TOPICS; do JOBS+=("$c:$t"); done
done
trap stop_brains EXIT INT TERM

: > "$OUT/ports.txt"
anyfail=0
i=0
while [ $i -lt ${#JOBS[@]} ]; do
  batch=("${JOBS[@]:$i:$PARALLEL}")
  n=0
  for job in "${batch[@]}"; do
    cond=${job%%:*}; topic=${job##*:}
    start_brain "${cond}_${topic}" "$cond" $((BASE_PORT + n))
    n=$((n + 1))
  done
  hpids=()
  n=0
  for job in "${batch[@]}"; do
    cond=${job%%:*}; topic=${job##*:}; label="${cond}_${topic}"; port=$((BASE_PORT + n))
    n=$((n + 1))
    if ! wait_for_brain "$port"; then anyfail=1; continue; fi
    node eval/simulate/seminar.mjs --port "$port" --label "$label" --topic "$topic" --turns "$TURNS" \
      --condition "$cond" --out "$OUT" --brain-eval-dir "$OUT/brain_$label" \
      ${PROVIDER:+--provider "$PROVIDER"} ${MODEL:+--model "$MODEL"} \
      > "$OUT/$label.harness.log" 2>&1 &
    hpids+=($!)
  done
  failed=0
  for p in "${hpids[@]:-}"; do [ -n "$p" ] && { wait "$p" || failed=1; }; done
  stop_brains
  [ $failed -eq 0 ] || { echo "a seminar failed; see $OUT/*.harness.log" >&2; anyfail=1; }
  i=$((i + PARALLEL))
done
trap - EXIT INT TERM

echo "Seminars in $OUT"
node eval/simulate/analyze.mjs "$OUT" ${CODE:+--code "$CODE"}
exit $anyfail
