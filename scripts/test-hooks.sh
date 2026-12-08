#!/bin/sh
# Checks that the pre-commit hook blocks identifying content and lets clean commits through.
set -e
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
git init -q repo && cd repo
git config user.name test && git config user.email test@example.com
mkdir scripts && cp -r "$here/anon_check.py" "$here/hooks" "$here/install-hooks.sh" scripts/
printf 'Zorblax\n/quux-lab/\n' > "$tmp/terms.txt"
sh scripts/install-hooks.sh "$tmp/terms.txt" >/dev/null
fail=0
expect() { # expect ok|blocked "message"
  if git commit -q -m "$2" >/dev/null 2>&1; then got=ok; else got=blocked; fi
  if [ "$got" = "$1" ]; then echo "  PASS  $2 -> $got"; else echo "  FAIL  $2 -> $got (expected $1)"; fail=1; fi
}
echo "hello" > README.md && git add README.md scripts && expect ok "a clean first commit"
echo "Thanks to Zorblax for the robot." > notes.md && git add notes.md && expect blocked "a private term"
echo "Built at the Quux-Lab." > notes.md && git add notes.md && expect blocked "a private regex term"
printf "Write to %s@%s\n" someone university.edu > notes.md && git add notes.md && expect blocked "an e-mail address"
echo "Thanks to the robot." > notes.md && git add notes.md && expect ok "the fixed file"
echo "Mail test@example.com for help." > notes.md && git add notes.md && expect ok "a documentation address is allowed"
echo "Zorblax again" > draft.md && echo "more" > clean.md && git add clean.md && expect ok "an unstaged file is not checked"
git config --unset kairos.anonTerms
echo "Zorblax" > other.md && git add other.md && expect ok "without a terms file only generic checks run"
[ "$fail" = 0 ] && echo "All hook checks passed." || { echo "Hook checks failed."; exit 1; }
