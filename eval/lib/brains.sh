# Starting and stopping brains for evaluation runs; sourced by eval/run-all.sh and
# eval/simulate/run-all.sh. The caller sets ROOT (the repository root) and OUT (an
# absolute output folder), and may set KEYLESS=1, DRAFT_MODEL and COURSE_CONTEXT.
# Each brain gets KAIROS_ALLOW_INJECT=1, its own DATA_DIR and KAIROS_EVAL_DIR under
# OUT, the condition's environment variables (eval/conditions.json), and no speech
# recognition or synthesized voice. It listens on this computer only, asks for no token
# and answers to Kairos, as the scenes call it, whatever brain/.env says.

BRAIN_PIDS=()

build_brain() {
  if [ ! -f "$ROOT/brain/dist-server/index.js" ]; then
    echo "Building the brain (brain/dist-server is missing)..."
    (cd "$ROOT/brain" && { [ -d node_modules ] || npm ci; } && npm run build) >/dev/null
  fi
}

# The condition's environment, as NAME=value lines.
condition_env() {
  (cd "$ROOT" && node --input-type=module -e '
    import { conditionEnv, loadConditions } from "./eval/lib/common.mjs";
    const data = loadConditions();
    const c = data.conditions.find((x) => x.label === process.argv[1]);
    if (!c) { console.error(`unknown condition ${process.argv[1]}`); process.exit(1); }
    for (const [k, v] of Object.entries(conditionEnv(c, data.env))) console.log(`${k}=${v}`);
  ' "$1")
}

start_brain() { # label condition port
  local label=$1 cond=$2 port=$3 condenv
  condenv="$(condition_env "$cond")" || return 1
  local keys=()
  if [ "${KEYLESS:-0}" = "1" ]; then keys=(ANTHROPIC_API_KEY= OPENAI_API_KEY=); fi
  mkdir -p "$OUT/data_$label" "$OUT/brain_$label"
  # shellcheck disable=SC2086
  (cd "$ROOT/brain" && exec env $condenv ${keys[@]+"${keys[@]}"} \
      KAIROS_ALLOW_INJECT=1 KAIROS_NO_PAST_CLASSES=1 \
      KAIROS_HOST=127.0.0.1 KAIROS_TOKEN= KAIROS_ALLOWED_ORIGINS= KAIROS_NAME= KAIROS_NAME_HEARD_AS= \
      KAIROS_EVAL_DIR="$OUT/brain_$label" DATA_DIR="$OUT/data_$label" \
      ${COURSE_CONTEXT:+"KAIROS_COURSE_CONTEXT=$COURSE_CONTEXT"} \
      ${DRAFT_MODEL:+KAIROS_DRAFTING_MODEL=$DRAFT_MODEL} \
      ASSEMBLYAI_API_KEY= ELEVENLABS_API_KEY= PORT="$port" \
      node dist-server/index.js) > "$OUT/$label.server.log" 2>&1 &
  BRAIN_PIDS+=($!)
  echo "$label $port $cond" >> "$OUT/ports.txt"
}

wait_for_brain() { # port
  for _ in $(seq 1 120); do
    if curl -s -o /dev/null "http://127.0.0.1:$1/api/health"; then return 0; fi
    sleep 0.5
  done
  echo "brain on port $1 did not start" >&2
  return 1
}

stop_brains() {
  local p
  for p in "${BRAIN_PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  for p in "${BRAIN_PIDS[@]:-}"; do [ -n "$p" ] && wait "$p" 2>/dev/null || true; done
  BRAIN_PIDS=()
}
