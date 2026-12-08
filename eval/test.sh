#!/usr/bin/env bash
# Tests for the evaluation harness; none needs an API key.
#   eval/test.sh          unit tests, then an end-to-end run against a keyless brain
#   eval/test.sh --unit   unit tests only
# The unit tests start stand-in servers on ports 8866-8869; the end-to-end run
# starts one keyless brain on BASE_PORT (default 8850), plays scenes S04 and S14
# under condition F at ten times speaking pace, scores them and checks the output.
set -euo pipefail
cd "$(dirname "$0")/.."
node --test eval/test/*.test.mjs
if [ "${1:-}" = "--unit" ]; then exit 0; fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
echo "End-to-end: keyless brain on port ${BASE_PORT:-8850}, scenes S04 and S14, condition F"
if ! KEYLESS=1 CONDS=F REPS=1 ONLY=S04,S14 SPEED=10 PARALLEL=1 BASE_PORT="${BASE_PORT:-8850}" OUT="$TMP/runs" \
    eval/run-all.sh > "$TMP/run-all.log" 2>&1; then
  cat "$TMP/run-all.log"
  exit 1
fi
node eval/test/smoke-check.mjs "$TMP/runs"
