#!/usr/bin/env bash
# Git pre-commit check: stops a commit that stages Rust under src-tauri/ while `cargo fmt --check`
# fails there, so unformatted code isn't committed and pushed. Like CI's fmt step, it checks the
# working tree. Without cargo on PATH it says so and lets the commit through.
#
# Off until someone turns it on: add this line to the end of the checkout's pre-commit hook
# (`$(git config core.hooksPath)/pre-commit`, else .git/hooks/pre-commit), after beads' END marker.
# The if (not `[ -f ] &&`, whose false test would fail the hook) lets a branch without this script
# commit as before:
#   if [ -f scripts/pre-commit-fmt.sh ]; then bash scripts/pre-commit-fmt.sh || exit 1; fi
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 0
git diff --cached --quiet --diff-filter=ACMR -- 'src-tauri/*.rs' && exit 0
if ! cargo fmt --version >/dev/null 2>&1; then
  echo "pre-commit: cargo isn't on PATH, so Rust formatting wasn't checked (run . ~/.cargo/env first)." >&2
  exit 0
fi
(cd src-tauri && cargo fmt --check) >&2 && exit 0
echo "pre-commit: Rust isn't formatted. Run cargo fmt in src-tauri, stage the result, and commit again." >&2
exit 1
