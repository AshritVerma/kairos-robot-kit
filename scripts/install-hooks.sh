#!/bin/sh
# Runs the anonymity check (scripts/anon_check.py --staged) before every commit in this clone.
#
#   scripts/install-hooks.sh                         # generic checks only
#   scripts/install-hooks.sh ~/private/terms.txt     # plus your private terms, kept outside the repo
#
# Undo with: git config --unset core.hooksPath
set -e
cd "$(git rev-parse --show-toplevel)"
git config core.hooksPath scripts/hooks
if [ -n "$1" ]; then
  [ -f "$1" ] || { echo "no such file: $1" >&2; exit 1; }
  git config kairos.anonTerms "$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
fi
echo "Anonymity check runs before every commit."
echo "Private terms: $(git config --get kairos.anonTerms || echo 'none set, generic checks only')"
